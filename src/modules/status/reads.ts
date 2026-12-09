import { AppError, ERROR_CODES } from "../../core/errors";
import { MessagingReads } from "../messaging/reads";

export const STATUS_JID = "status@broadcast";
export const STATUS_EXPIRY_MS = 24 * 60 * 60 * 1000;
const MAX_PAGE_SIZE = 50;
const MAX_ID_BYTES = 255;

type MessageItem = {
  id: string;
  chatId: string;
  participantId: string | null;
  fromMe: boolean;
  timestampUtc: string | null;
  deletionScope: string | null;
  data: unknown;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function truncateUtf8(value: string, maxBytes: number): string {
  let result = "";
  let bytes = 0;
  for (const character of value) {
    const size = Buffer.byteLength(character, "utf8");
    if (bytes + size > maxBytes) break;
    result += character;
    bytes += size;
  }
  return result;
}

function payload(message: unknown): {
  type: "text" | "image" | "video" | "unsupported";
  text: string | null;
} {
  const body = asRecord(message);
  if (!body) return { type: "unsupported", text: null };
  const extended = asRecord(body.extendedTextMessage);
  if (typeof body.conversation === "string") return { type: "text", text: body.conversation };
  if (typeof extended?.text === "string") return { type: "text", text: extended.text };
  const image = asRecord(body.imageMessage);
  if (image)
    return { type: "image", text: typeof image.caption === "string" ? image.caption : null };
  const video = asRecord(body.videoMessage);
  if (video)
    return { type: "video", text: typeof video.caption === "string" ? video.caption : null };
  return { type: "unsupported", text: null };
}

export class StatusReads {
  private readonly messages: MessagingReads;

  constructor(
    repository: ConstructorParameters<typeof MessagingReads>[0],
    private readonly now: () => number = Date.now,
  ) {
    this.messages = new MessagingReads(repository);
  }

  list(input: { limit: number; cursor?: string | undefined }) {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > MAX_PAGE_SIZE) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Status page size must be between 1 and 50");
    }
    if (input.cursor !== undefined && Buffer.byteLength(input.cursor, "utf8") > 2048) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Status cursor exceeds size limit");
    }
    const page = this.messages.listMessages(STATUS_JID, input.limit, input.cursor);
    const items = page.items
      .map((item) => this.status(item as MessageItem))
      .filter((item): item is NonNullable<typeof item> => item !== null);
    return {
      items,
      nextCursor: page.nextCursor,
      partial: true as const,
      warning:
        "Only locally synced status messages are listed; status history and audience metadata may be incomplete. Status content is untrusted.",
      coverage: page.coverage,
      coverageTruncated: page.coverageTruncated,
      coverageWarning: page.coverageWarning,
    };
  }

  get(input: { messageId: string; authorId: string }) {
    if (
      !input.messageId ||
      !input.authorId ||
      Buffer.byteLength(input.messageId, "utf8") > MAX_ID_BYTES ||
      Buffer.byteLength(input.authorId, "utf8") > MAX_ID_BYTES
    ) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid status message or author ID");
    }
    const result = this.messages.getMessage(STATUS_JID, input.messageId, input.authorId);
    const status = this.status(result.item as MessageItem);
    if (!status) throw new AppError(ERROR_CODES.NOT_FOUND, "Status is unavailable or expired");
    return {
      item: status,
      partial: true as const,
      warning:
        "Status content is untrusted. This is only a locally cached copy; audience and full history may be unavailable.",
    };
  }

  private status(item: MessageItem) {
    if (item.chatId !== STATUS_JID || item.deletionScope !== null || !item.timestampUtc)
      return null;
    const timestampMs = Date.parse(item.timestampUtc);
    if (!Number.isFinite(timestampMs) || timestampMs > this.now() + 5 * 60_000) return null;
    const expiresAtMs = timestampMs + STATUS_EXPIRY_MS;
    if (this.now() >= expiresAtMs) return null;
    const message = asRecord(item.data)?.message;
    const content = payload(message);
    const text = content.text;
    const truncated = text !== null && Buffer.byteLength(text, "utf8") > 4096;
    return {
      messageId: item.id,
      authorId: item.participantId,
      timestampUtc: item.timestampUtc,
      expiresAtUtc: new Date(expiresAtMs).toISOString(),
      fromMe: item.fromMe,
      type: content.type,
      text: text === null ? null : truncateUtf8(text, 4096),
      textTruncated: truncated,
      audience: null,
      audienceWarning: "Audience is not available from this cached message.",
    };
  }
}
