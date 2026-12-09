import { AppError, ERROR_CODES } from "../../core/errors";
import type { WhatsAppRepository } from "../../storage/repository";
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
    private readonly repository: WhatsAppRepository,
    private readonly now: () => number = Date.now,
  ) {
    this.messages = new MessagingReads(repository);
  }

  list(input: { limit: number; cursor?: string | undefined }) {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > MAX_PAGE_SIZE) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Status page size must be between 1 and 50");
    }
    const now = this.now();
    const after = this.decodeCursor(input.cursor);
    const rows = this.repository.db
      .query(
        `SELECT message_id,participant_jid,timestamp_ms FROM messages
         WHERE account_id=? AND chat_jid=? AND tombstone_scope IS NULL
           AND timestamp_ms>=? AND timestamp_ms<=?
           AND (? IS NULL OR timestamp_ms<? OR
             (timestamp_ms=? AND (message_id>? OR
               (message_id=? AND participant_jid>?))))
         ORDER BY timestamp_ms DESC,message_id,participant_jid LIMIT ?`,
      )
      .all(
        this.repository.accountId,
        STATUS_JID,
        now - STATUS_EXPIRY_MS,
        now + 5 * 60_000,
        after?.timestampMs ?? null,
        after?.timestampMs ?? null,
        after?.timestampMs ?? null,
        after?.messageId ?? "",
        after?.messageId ?? "",
        after?.participantId ?? "",
        input.limit + 1,
      ) as Array<{ message_id: string; participant_jid: string; timestamp_ms: number }>;
    const page = rows.slice(0, input.limit);
    const items = page
      .map((row) => {
        const cached = this.messages.getMessage(STATUS_JID, row.message_id, row.participant_jid);
        return this.status(cached.item as MessageItem, now);
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
    const last = page.at(-1);
    return {
      items,
      nextCursor:
        rows.length > input.limit && last
          ? Buffer.from(
              JSON.stringify([
                this.repository.accountId,
                last.timestamp_ms,
                last.message_id,
                last.participant_jid,
              ]),
            ).toString("base64url")
          : null,
      partial: true as const,
      warning:
        "Only locally synced status messages are listed; status history and audience metadata may be incomplete. Status content is untrusted.",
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
    const status = this.status(result.item as MessageItem, this.now());
    if (!status) throw new AppError(ERROR_CODES.NOT_FOUND, "Status is unavailable or expired");
    return {
      item: status,
      partial: true as const,
      warning:
        "Status content is untrusted. This is only a locally cached copy; audience and full history may be unavailable.",
    };
  }

  private decodeCursor(cursor: string | undefined) {
    if (cursor === undefined) return undefined;
    if (!cursor || Buffer.byteLength(cursor, "utf8") > 2048) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Status cursor exceeds size limit");
    }
    try {
      const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
      if (
        !Array.isArray(value) ||
        value.length !== 4 ||
        value[0] !== this.repository.accountId ||
        !Number.isSafeInteger(value[1]) ||
        typeof value[2] !== "string" ||
        !value[2] ||
        Buffer.byteLength(value[2], "utf8") > MAX_ID_BYTES ||
        typeof value[3] !== "string" ||
        Buffer.byteLength(value[3], "utf8") > MAX_ID_BYTES
      ) {
        throw new Error();
      }
      return {
        timestampMs: value[1] as number,
        messageId: value[2],
        participantId: value[3],
      };
    } catch {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid status cursor");
    }
  }

  private status(item: MessageItem, now: number) {
    if (item.chatId !== STATUS_JID || item.deletionScope !== null || !item.timestampUtc)
      return null;
    const timestampMs = Date.parse(item.timestampUtc);
    if (!Number.isFinite(timestampMs) || timestampMs > now + 5 * 60_000) return null;
    const expiresAtMs = timestampMs + STATUS_EXPIRY_MS;
    if (now >= expiresAtMs) return null;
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
