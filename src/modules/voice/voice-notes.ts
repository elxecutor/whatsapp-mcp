import { createHash } from "node:crypto";
import { BufferJSON } from "@whiskeysockets/baileys";
import { AppError, ERROR_CODES } from "../../core/errors";
import type { WhatsAppRepository } from "../../storage/repository";
import { MediaDownloads, type MediaStreamFactory } from "../media/download";
import { MediaReads } from "../media/reads";

const chatPattern = /^[a-zA-Z0-9_.:-]+@(s\.whatsapp\.net|g\.us|lid)$/;
type VoiceRow = {
  chat_jid: string;
  message_id: string;
  participant_jid: string;
  timestamp_ms: number | null;
  from_me: number;
  provenance: string;
  declared_mime: string | null;
  declared_size: number | null;
};

function binding(accountId: string, chatId?: string): string {
  return createHash("sha256")
    .update(JSON.stringify([accountId, chatId ?? null]))
    .digest("hex");
}

function encodeCursor(row: VoiceRow, cursorBinding: string): string {
  return Buffer.from(
    JSON.stringify([
      cursorBinding,
      row.timestamp_ms ?? 0,
      row.chat_jid,
      row.message_id,
      row.participant_jid,
    ]),
  ).toString("base64url");
}

function decodeCursor(
  value: string | undefined,
  expectedBinding: string,
): [number, string, string, string] | undefined {
  if (value === undefined) return undefined;
  try {
    const [cursorBinding, timestamp, chatId, messageId, participant] = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    ) as unknown[];
    if (
      cursorBinding !== expectedBinding ||
      !Number.isSafeInteger(timestamp) ||
      typeof chatId !== "string" ||
      Buffer.byteLength(chatId, "utf8") > 255 ||
      typeof messageId !== "string" ||
      !messageId ||
      Buffer.byteLength(messageId, "utf8") > 255 ||
      typeof participant !== "string" ||
      Buffer.byteLength(participant, "utf8") > 255
    ) {
      throw new Error();
    }
    return [timestamp as number, chatId, messageId, participant];
  } catch {
    throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid voice-note cursor");
  }
}

/**
 * Read and download only direct, locally indexed WhatsApp voice notes
 * (audioMessage.ptt === true). Ordinary audio files are intentionally excluded.
 */
export class VoiceNotes {
  private readonly downloads: MediaDownloads;
  private readonly mediaReads: MediaReads;

  constructor(
    private readonly repo: WhatsAppRepository,
    mediaDirectory: string,
    streamFactory?: MediaStreamFactory,
  ) {
    this.mediaReads = new MediaReads(repo);
    this.downloads = new MediaDownloads(repo, mediaDirectory, streamFactory);
  }

  list(input: { limit: number; cursor?: string | undefined; chatId?: string | undefined }) {
    if (
      !Number.isInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > 50 ||
      (input.chatId !== undefined &&
        (!chatPattern.test(input.chatId) || Buffer.byteLength(input.chatId, "utf8") > 255)) ||
      (input.cursor !== undefined && (!input.cursor || input.cursor.length > 2048))
    ) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid voice-note list filters");
    }
    const bindingHash = binding(this.repo.accountId, input.chatId);
    const after = decodeCursor(input.cursor, bindingHash);
    const rows = this.repo.db
      .query(`
        SELECT m.chat_jid,m.message_id,m.participant_jid,m.timestamp_ms,m.from_me,m.provenance,
          CASE WHEN json_type(m.message_json,'$.message.audioMessage.mimetype')='text'
            AND length(CAST(json_extract(m.message_json,'$.message.audioMessage.mimetype') AS BLOB))<=127
            THEN json_extract(m.message_json,'$.message.audioMessage.mimetype') END AS declared_mime,
          CASE WHEN json_type(m.message_json,'$.message.audioMessage.fileLength') IN ('integer','text')
            AND CAST(json_extract(m.message_json,'$.message.audioMessage.fileLength') AS INTEGER) BETWEEN 0 AND 10485760
            THEN CAST(json_extract(m.message_json,'$.message.audioMessage.fileLength') AS INTEGER) END AS declared_size
        FROM messages AS m
        JOIN attachment_fts AS f ON f.account_id=m.account_id AND f.chat_jid=m.chat_jid
          AND f.message_id=m.message_id AND f.participant_jid=m.participant_jid
        WHERE m.account_id=? AND m.tombstone_scope IS NULL AND f.media_type='audio'
          AND json_valid(m.message_json)
          AND json_type(m.message_json,'$.message.audioMessage')='object'
          AND json_extract(m.message_json,'$.message.audioMessage.ptt') IS 1
          AND (? IS NULL OR m.chat_jid=?)
          AND (? IS NULL OR COALESCE(m.timestamp_ms,0) < ?
            OR (COALESCE(m.timestamp_ms,0)=? AND (m.chat_jid>? OR
              (m.chat_jid=? AND (m.message_id>? OR
                (m.message_id=? AND m.participant_jid>?))))))
        ORDER BY COALESCE(m.timestamp_ms,0) DESC,m.chat_jid,m.message_id,m.participant_jid
        LIMIT ?
      `)
      .all(
        this.repo.accountId,
        input.chatId ?? null,
        input.chatId ?? null,
        after?.[0] ?? null,
        after?.[0] ?? null,
        after?.[0] ?? null,
        after?.[1] ?? null,
        after?.[1] ?? null,
        after?.[2] ?? null,
        after?.[2] ?? null,
        after?.[3] ?? null,
        input.limit + 1,
      ) as VoiceRow[];
    const items = rows.slice(0, input.limit);
    const last = items.at(-1);
    return {
      items: items.map((row) => ({
        chatId: row.chat_jid,
        messageId: row.message_id,
        participantId: row.participant_jid || null,
        timestampUtc:
          row.timestamp_ms !== null &&
          Number.isSafeInteger(row.timestamp_ms) &&
          row.timestamp_ms >= 0 &&
          row.timestamp_ms <= 8_640_000_000_000_000
            ? new Date(row.timestamp_ms).toISOString()
            : null,
        fromMe: row.from_me === 1,
        provenance: row.provenance,
        declaredMime: row.declared_mime,
        declaredSizeBytes: row.declared_size,
      })),
      nextCursor: rows.length > input.limit && last ? encodeCursor(last, bindingHash) : null,
      partial: true,
      warning:
        "Only locally synced, directly indexed audioMessage.ptt voice notes are listed. History may be incomplete; ordinary audio, wrapped, view-once, explicitly disappearing, tombstoned and unsynced messages are excluded. Metadata is sender-declared.",
    };
  }

  async download(chatId: string, messageId: string, participant = "") {
    this.requireVoiceNote(chatId, messageId, participant);
    return this.downloads.download(chatId, messageId, participant);
  }

  private requireVoiceNote(chatId: string, messageId: string, participant: string): void {
    const metadata = this.mediaReads.get(chatId, messageId, participant).item;
    if (metadata.mediaType !== "audio") {
      throw new AppError(ERROR_CODES.UNSUPPORTED, "Message is not an audio voice note");
    }
    const row = this.repo.db
      .query(
        `SELECT message_json FROM messages
         WHERE account_id=? AND chat_jid=? AND message_id=? AND participant_jid=?
           AND tombstone_scope IS NULL`,
      )
      .get(this.repo.accountId, chatId, messageId, participant) as {
      message_json: string | null;
    } | null;
    if (!row?.message_json) {
      throw new AppError(ERROR_CODES.NOT_FOUND, "Voice note not found in local data");
    }
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(row.message_json, BufferJSON.reviver) as Record<string, unknown>;
    } catch {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Voice-note message is malformed");
    }
    const content = message.message as Record<string, unknown> | undefined;
    const audio = content?.audioMessage as Record<string, unknown> | undefined;
    if (audio?.ptt !== true) {
      throw new AppError(ERROR_CODES.UNSUPPORTED, "Message is not a WhatsApp voice note");
    }
  }
}
