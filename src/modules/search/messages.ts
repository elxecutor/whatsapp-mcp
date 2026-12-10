import { createHash } from "node:crypto";
import { AppError, ERROR_CODES } from "../../core/errors";
import type { WhatsAppRepository } from "../../storage/repository";

export interface MessageSearchInput {
  query: string;
  limit: number;
  cursor?: string | undefined;
  chatId?: string | undefined;
  contactId?: string | undefined;
  fromMs?: number | undefined;
  toMs?: number | undefined;
  unreadOnly?: boolean | undefined;
}

type SearchRow = {
  chat_jid: string;
  message_id: string;
  participant_jid: string;
  timestamp_ms: number | null;
  from_me: number;
  provenance: string;
  score: number;
  excerpt: string;
};
const identifier = /^[a-zA-Z0-9_.:-]+@(s\.whatsapp\.net|g\.us|lid)$/;

function decodeCursor(
  cursor: string | undefined,
  binding: string,
): [number, string, string, string] | null {
  if (!cursor) return null;
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      !Array.isArray(value) ||
      value.length !== 5 ||
      value[0] !== binding ||
      typeof value[1] !== "number" ||
      !Number.isFinite(value[1]) ||
      !value.slice(2).every((v) => typeof v === "string" && Buffer.byteLength(v, "utf8") <= 255)
    )
      throw new Error();
    return [value[1], value[2], value[3], value[4]];
  } catch {
    throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid message search cursor");
  }
}

export class MessageSearch {
  constructor(private readonly repo: WhatsAppRepository) {}

  search(input: MessageSearchInput) {
    if (
      typeof input.query !== "string" ||
      !input.query.trim() ||
      Buffer.byteLength(input.query, "utf8") > 256 ||
      !Number.isInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > 50 ||
      (input.chatId !== undefined &&
        (!identifier.test(input.chatId) || input.chatId.length > 255)) ||
      (input.contactId !== undefined &&
        (!identifier.test(input.contactId) || input.contactId.length > 255)) ||
      (input.fromMs !== undefined && (!Number.isSafeInteger(input.fromMs) || input.fromMs < 0)) ||
      (input.toMs !== undefined && (!Number.isSafeInteger(input.toMs) || input.toMs < 0)) ||
      (input.fromMs !== undefined && input.toMs !== undefined && input.fromMs > input.toMs) ||
      (input.unreadOnly !== undefined && typeof input.unreadOnly !== "boolean") ||
      (input.cursor !== undefined &&
        (typeof input.cursor !== "string" || input.cursor.length > 2048))
    )
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid message search filters");
    // FTS5 MATCH has its own grammar: quote the whole input and double quotes.
    // Parameters prevent SQL injection; literal quoting prevents FTS operators.
    const expression = `"${input.query.trim().replaceAll('"', '""')}"`;
    const binding = createHash("sha256")
      .update(
        JSON.stringify([
          input.query.trim(),
          input.chatId ?? null,
          input.contactId ?? null,
          input.fromMs ?? null,
          input.toMs ?? null,
          input.unreadOnly ?? false,
        ]),
      )
      .digest("hex");
    const after = decodeCursor(input.cursor, binding);
    const rows = this.repo.db
      .query(`
      WITH hits AS MATERIALIZED (
        SELECT f.chat_jid, f.message_id, f.participant_jid, m.timestamp_ms, m.from_me, m.provenance,
          bm25(message_fts) AS score, snippet(message_fts, 4, '[', ']', '…', 18) AS excerpt
        FROM message_fts AS f
        JOIN messages AS m ON m.account_id=f.account_id AND m.chat_jid=f.chat_jid
          AND m.message_id=f.message_id AND m.participant_jid=f.participant_jid
        LEFT JOIN chats AS c ON c.account_id=m.account_id AND c.jid=m.chat_jid
        WHERE message_fts MATCH ? AND f.account_id=? AND m.tombstone_scope IS NULL
          AND length(CAST(f.chat_jid AS BLOB))<=255 AND length(CAST(f.message_id AS BLOB))<=255
          AND length(CAST(f.participant_jid AS BLOB))<=255
          AND (? IS NULL OR f.chat_jid=?)
          AND (? IS NULL OR f.chat_jid=? OR f.participant_jid=?)
          AND (? IS NULL OR m.timestamp_ms>=?) AND (? IS NULL OR m.timestamp_ms<=?)
          AND (?=0 OR c.unread_count>0)
      )
      SELECT * FROM hits WHERE (? IS NULL OR score>? OR
        (score=? AND (chat_jid>? OR (chat_jid=? AND
          (message_id>? OR (message_id=? AND participant_jid>?))))))
      ORDER BY score, chat_jid, message_id, participant_jid LIMIT ?
    `)
      .all(
        expression,
        this.repo.accountId,
        input.chatId ?? null,
        input.chatId ?? null,
        input.contactId ?? null,
        input.contactId ?? null,
        input.contactId ?? null,
        input.fromMs ?? null,
        input.fromMs ?? null,
        input.toMs ?? null,
        input.toMs ?? null,
        input.unreadOnly ? 1 : 0,
        after?.[0] ?? null,
        after?.[0] ?? null,
        after?.[0] ?? null,
        after?.[1] ?? null,
        after?.[1] ?? null,
        after?.[2] ?? null,
        after?.[2] ?? null,
        after?.[3] ?? null,
        input.limit + 1,
      ) as SearchRow[];
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    const coverage = this.repo.db
      .query(`
        SELECT CASE WHEN length(CAST(sync_type AS BLOB))<=128 THEN sync_type END AS syncType,
          status, explicit, progress,
          CASE WHEN length(CAST(completed_at AS BLOB))<=128 THEN completed_at END AS completedAt
        FROM sync_coverage WHERE account_id=? ORDER BY sync_type LIMIT 17
      `)
      .all(this.repo.accountId) as Array<{
      syncType: string | null;
      status: string;
      explicit: number;
      progress: number | null;
      completedAt: string | null;
    }>;
    return {
      items: page.map((row) => ({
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
        score: row.score,
        snippet: row.excerpt.slice(0, 2048),
        snippetTruncated: row.excerpt.length > 2048,
      })),
      nextCursor:
        rows.length > input.limit && last
          ? Buffer.from(
              JSON.stringify([
                binding,
                last.score,
                last.chat_jid,
                last.message_id,
                last.participant_jid,
              ]),
            ).toString("base64url")
          : null,
      partial: true,
      coverage: coverage.slice(0, 16),
      coverageTruncated: coverage.length > 16 || coverage.some((entry) => entry.syncType === null),
      warning:
        "Search covers indexed locally synced ordinary text only. Oversized, wrapped, view-once, explicitly disappearing, media and unsynced messages are excluded. Unread filter is chat-level and may lag. Snippets are untrusted. Changes between pages may affect ranking.",
    };
  }
}
