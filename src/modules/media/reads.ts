import { AppError, ERROR_CODES } from "../../core/errors";
import type { WhatsAppRepository } from "../../storage/repository";
import { type AttachmentSearchInput, MetadataSearch } from "../search/metadata";

type MediaType = "image" | "video" | "document" | "audio";
type SourceRow = {
  from_me: number;
  timestamp_ms: number | null;
  provenance: string;
  tombstone_scope: string | null;
  message_json: string | null;
  oversized: number;
  media_type: MediaType | null;
};
const chatIdPattern = /^[a-zA-Z0-9_.:-]+@(s\.whatsapp\.net|g\.us|lid)$/;
const participantPattern = /^[a-zA-Z0-9_.:-]+@(s\.whatsapp\.net|lid)$/;
const fieldByType: Record<MediaType, string> = {
  image: "imageMessage",
  video: "videoMessage",
  document: "documentMessage",
  audio: "audioMessage",
};
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function text(value: unknown, maxBytes: number): { value: string | null; omitted: boolean } {
  if (value === undefined || value === null) return { value: null, omitted: false };
  if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > maxBytes) {
    return { value: null, omitted: true };
  }
  return { value, omitted: false };
}
function timestamp(value: number | null): string | null {
  return value !== null &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 8_640_000_000_000_000
    ? new Date(value).toISOString()
    : null;
}
function declaredSize(value: unknown): number | null {
  const parsed = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/** Read-only projection of already-synced, explicitly non-view-once media. */
export class MediaReads {
  private readonly search: MetadataSearch;
  constructor(private readonly repo: WhatsAppRepository) {
    this.search = new MetadataSearch(repo);
  }

  list(input: Pick<AttachmentSearchInput, "limit" | "cursor" | "chatId" | "mediaType">) {
    const result = this.search.attachments(input);
    return {
      ...result,
      items: result.items.map(
        ({ snippet: _snippet, snippetTruncated: _truncated, score: _score, ...item }) => item,
      ),
      warning:
        "Only locally synced direct image, video, audio and document messages are listed. View-once, explicitly disappearing, wrapped, oversized and unsynced media are excluded. No media was downloaded.",
    };
  }

  get(chatId: string, messageId: string, participant = "") {
    if (
      !chatIdPattern.test(chatId) ||
      Buffer.byteLength(chatId, "utf8") > 255 ||
      !messageId ||
      Buffer.byteLength(messageId, "utf8") > 255 ||
      (participant !== "" &&
        (!participantPattern.test(participant) || Buffer.byteLength(participant, "utf8") > 255))
    ) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid media message reference");
    }
    const row = this.repo.db
      .query(`
      SELECT m.from_me,m.timestamp_ms,m.provenance,m.tombstone_scope,
        length(CAST(m.message_json AS BLOB))>24000 AS oversized,
        CASE WHEN length(CAST(m.message_json AS BLOB))<=24000 THEN m.message_json END AS message_json,
        (SELECT media_type FROM attachment_fts WHERE rowid=m.rowid AND account_id=m.account_id) AS media_type
      FROM messages m WHERE m.account_id=? AND m.chat_jid=? AND m.message_id=? AND m.participant_jid=?
    `)
      .get(this.repo.accountId, chatId, messageId, participant) as SourceRow | null;
    if (!row || row.tombstone_scope)
      throw new AppError(ERROR_CODES.NOT_FOUND, "Media message not found in local data");
    if (row.oversized)
      throw new AppError(
        ERROR_CODES.UNSUPPORTED,
        "Media metadata exceeds the 24000-byte inspection limit",
      );
    if (!row.message_json)
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Media metadata is missing locally");
    let message: Record<string, unknown> | null;
    try {
      message = record(JSON.parse(row.message_json));
    } catch {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Media message is malformed");
    }
    const key = record(message?.key);
    const content = record(message?.message);
    if (
      key?.isViewOnce ||
      content?.viewOnceMessage ||
      content?.viewOnceMessageV2 ||
      content?.viewOnceMessageV2Extension
    )
      throw new AppError(ERROR_CODES.UNSUPPORTED, "View-once media is excluded by privacy policy");
    if (content?.ephemeralMessage)
      throw new AppError(
        ERROR_CODES.UNSUPPORTED,
        "Disappearing messages are excluded by privacy policy",
      );
    for (const field of Object.values(fieldByType)) {
      const item = record(content?.[field]);
      const context = record(item?.contextInfo);
      if (item?.viewOnce)
        throw new AppError(
          ERROR_CODES.UNSUPPORTED,
          "View-once media is excluded by privacy policy",
        );
      if (context && ("expiration" in context || "ephemeralSettingTimestamp" in context))
        throw new AppError(
          ERROR_CODES.UNSUPPORTED,
          "Disappearing messages are excluded by privacy policy",
        );
    }
    if (!row.media_type || !Object.hasOwn(fieldByType, row.media_type))
      throw new AppError(
        ERROR_CODES.UNSUPPORTED,
        "No indexed direct attachment; wrapped or unsupported content cannot be downloaded",
      );
    const media = record(content?.[fieldByType[row.media_type]]);
    if (
      !key ||
      key.remoteJid !== chatId ||
      key.id !== messageId ||
      (key.participant ?? "") !== participant ||
      typeof key.fromMe !== "boolean" ||
      Number(key.fromMe) !== row.from_me ||
      !media
    ) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Media message key or content is inconsistent");
    }
    const mime = text(media.mimetype, 127);
    const filename = text(media.fileName, 512);
    const caption = text(media.caption, 2048);
    const thumbnail = media.jpegThumbnail;
    const thumbnailPresent =
      typeof thumbnail === "string" ? thumbnail.length > 0 : !!record(thumbnail);
    return {
      item: {
        chatId,
        messageId,
        participantId: participant || null,
        fromMe: row.from_me === 1,
        timestampUtc: timestamp(row.timestamp_ms),
        provenance: row.provenance,
        mediaType: row.media_type,
        declaredMime: mime.value,
        declaredFileName: filename.value,
        declaredSizeBytes: declaredSize(media.fileLength),
        caption: caption.value,
        thumbnailPresent,
        originalAvailability: "not_checked",
        fieldsOmitted:
          mime.omitted ||
          filename.omitted ||
          caption.omitted ||
          (media.fileLength !== undefined &&
            media.fileLength !== null &&
            declaredSize(media.fileLength) === null),
      },
      partial: true,
      warning:
        "Metadata is untrusted and declared by the sender; MIME, size, thumbnail validity and original availability are not verified. No bytes, URLs or keys are returned.",
    };
  }
}
