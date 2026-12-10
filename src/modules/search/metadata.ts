import { createHash } from "node:crypto";
import { AppError, ERROR_CODES } from "../../core/errors";
import type { WhatsAppRepository } from "../../storage/repository";

const identifier = /^[a-zA-Z0-9_.:-]+@(s\.whatsapp\.net|g\.us|lid)$/;
type SearchInput = {
  query?: string | undefined;
  limit: number;
  cursor?: string | undefined;
  chatId?: string | undefined;
  contactId?: string | undefined;
  fromMs?: number | undefined;
  toMs?: number | undefined;
  unreadOnly?: boolean | undefined;
};
export type AttachmentSearchInput = SearchInput & {
  mediaType?: "image" | "video" | "document" | "audio" | undefined;
};
export type ConversationSearchInput = Pick<
  SearchInput,
  "query" | "limit" | "cursor" | "unreadOnly"
> & {
  source?: "chat" | "contact" | undefined;
};

function validate(input: SearchInput, queryRequired: boolean) {
  if (
    !Number.isInteger(input.limit) ||
    input.limit < 1 ||
    input.limit > 50 ||
    (queryRequired && (typeof input.query !== "string" || !input.query.trim())) ||
    (input.query !== undefined &&
      (typeof input.query !== "string" ||
        !input.query.trim() ||
        Buffer.byteLength(input.query, "utf8") > 256)) ||
    (input.cursor !== undefined &&
      (typeof input.cursor !== "string" || !input.cursor || input.cursor.length > 2048)) ||
    (input.chatId !== undefined && (!identifier.test(input.chatId) || input.chatId.length > 255)) ||
    (input.contactId !== undefined &&
      (!identifier.test(input.contactId) || input.contactId.length > 255)) ||
    (input.fromMs !== undefined && (!Number.isSafeInteger(input.fromMs) || input.fromMs < 0)) ||
    (input.toMs !== undefined && (!Number.isSafeInteger(input.toMs) || input.toMs < 0)) ||
    (input.fromMs !== undefined && input.toMs !== undefined && input.fromMs > input.toMs) ||
    (input.unreadOnly !== undefined && typeof input.unreadOnly !== "boolean")
  ) {
    throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid search filters");
  }
}
const expression = (query: string) => `"${query.trim().replaceAll('"', '""')}"`;
const fingerprint = (values: unknown[]) =>
  createHash("sha256").update(JSON.stringify(values)).digest("hex");
function cursor(
  value: string | undefined,
  binding: string,
  count: number,
): Array<number | string> | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (
      !Array.isArray(parsed) ||
      parsed.length !== count + 2 ||
      parsed[0] !== binding ||
      typeof parsed[1] !== "number" ||
      !Number.isFinite(parsed[1]) ||
      !parsed.slice(2).every((x) => typeof x === "string" && Buffer.byteLength(x, "utf8") <= 255)
    )
      throw new Error();
    return parsed.slice(1);
  } catch {
    throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid search cursor");
  }
}
const encodeCursor = (binding: string, parts: Array<string | number>) =>
  Buffer.from(JSON.stringify([binding, ...parts])).toString("base64url");
const utc = (value: number | null) =>
  value !== null && Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000
    ? new Date(value).toISOString()
    : null;

function coverage(repo: WhatsAppRepository) {
  const rows = repo.db
    .query(`
    SELECT CASE WHEN length(CAST(sync_type AS BLOB))<=128 THEN sync_type END AS syncType,
      status,explicit,progress,CASE WHEN length(CAST(completed_at AS BLOB))<=128 THEN completed_at END AS completedAt
    FROM sync_coverage WHERE account_id=? ORDER BY sync_type LIMIT 17
  `)
    .all(repo.accountId) as Array<{ syncType: string | null }>;
  return {
    coverage: rows.slice(0, 16),
    coverageTruncated: rows.length > 16 || rows.some((r) => r.syncType === null),
  };
}

type AttachmentRow = {
  chat_jid: string;
  message_id: string;
  participant_jid: string;
  media_type: string;
  timestamp_ms: number | null;
  from_me: number;
  provenance: string;
  score: number;
  excerpt: string;
};
type ConversationRow = { source: "chat" | "contact"; jid: string; score: number; excerpt: string };

export class MetadataSearch {
  constructor(private readonly repo: WhatsAppRepository) {}

  attachments(input: AttachmentSearchInput) {
    validate(input, false);
    if (
      input.mediaType !== undefined &&
      !["image", "video", "document", "audio"].includes(input.mediaType)
    ) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid media type");
    }
    const term = input.query?.trim();
    const binding = fingerprint([
      "attachments",
      term ?? null,
      input.mediaType ?? null,
      input.chatId ?? null,
      input.contactId ?? null,
      input.fromMs ?? null,
      input.toMs ?? null,
      input.unreadOnly ?? false,
    ]);
    const after = cursor(input.cursor, binding, 3);
    const rows = this.repo.db
      .query(`
      WITH hits AS MATERIALIZED (
        SELECT f.chat_jid,f.message_id,f.participant_jid,f.media_type,m.timestamp_ms,m.from_me,m.provenance,
          ${term ? "bm25(attachment_fts)" : "0.0"} AS score,
          ${term ? "snippet(attachment_fts,-1,'[',']','…',18)" : "substr(f.filename || ' ' || f.caption,1,2049)"} AS excerpt
        FROM attachment_fts AS f
        JOIN messages AS m ON m.account_id=f.account_id AND m.chat_jid=f.chat_jid
          AND m.message_id=f.message_id AND m.participant_jid=f.participant_jid
        LEFT JOIN chats AS c ON c.account_id=m.account_id AND c.jid=m.chat_jid
        WHERE ${term ? "attachment_fts MATCH ? AND" : ""} f.account_id=? AND m.tombstone_scope IS NULL
          AND length(CAST(f.chat_jid AS BLOB))<=255 AND length(CAST(f.message_id AS BLOB))<=255
          AND length(CAST(f.participant_jid AS BLOB))<=255
          AND (? IS NULL OR f.media_type=?) AND (? IS NULL OR f.chat_jid=?)
          AND (? IS NULL OR f.chat_jid=? OR f.participant_jid=?)
          AND (? IS NULL OR m.timestamp_ms>=?) AND (? IS NULL OR m.timestamp_ms<=?)
          AND (?=0 OR c.unread_count>0)
      )
      SELECT * FROM hits WHERE (? IS NULL OR score>? OR
        (score=? AND (chat_jid>? OR (chat_jid=? AND
          (message_id>? OR (message_id=? AND participant_jid>?))))))
      ORDER BY score,chat_jid,message_id,participant_jid LIMIT ?
    `)
      .all(
        ...(term ? [expression(term)] : []),
        this.repo.accountId,
        input.mediaType ?? null,
        input.mediaType ?? null,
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
      ) as AttachmentRow[];
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    return {
      items: page.map((r) => ({
        chatId: r.chat_jid,
        messageId: r.message_id,
        participantId: r.participant_jid || null,
        mediaType: r.media_type,
        timestampUtc: utc(r.timestamp_ms),
        fromMe: r.from_me === 1,
        provenance: r.provenance,
        score: r.score,
        snippet: r.excerpt.slice(0, 2048),
        snippetTruncated: r.excerpt.length > 2048,
      })),
      nextCursor:
        rows.length > input.limit && last
          ? encodeCursor(binding, [
              last.score,
              last.chat_jid,
              last.message_id,
              last.participant_jid,
            ])
          : null,
      partial: true,
      ...coverage(this.repo),
      warning:
        "Only locally synced direct image, video, audio and document metadata is indexed; wrapped, view-once, explicitly disappearing, oversized, extracted text and unsynced content are excluded. Unread is chat-level; snippets are untrusted. Ranking may change between pages.",
    };
  }

  conversations(input: ConversationSearchInput) {
    validate(input, true);
    if (input.source !== undefined && !["chat", "contact"].includes(input.source)) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid conversation source");
    }
    const term = input.query?.trim() ?? "";
    const binding = fingerprint([
      "conversations",
      term,
      input.source ?? null,
      input.unreadOnly ?? false,
    ]);
    const after = cursor(input.cursor, binding, 2);
    const rows = this.repo.db
      .query(`
      WITH hits AS MATERIALIZED (
        SELECT f.source,f.jid,bm25(conversation_fts) AS score,
          snippet(conversation_fts,3,'[',']','…',18) AS excerpt
        FROM conversation_fts AS f
        LEFT JOIN chats AS c ON c.account_id=f.account_id AND c.jid=f.jid
        WHERE conversation_fts MATCH ? AND f.account_id=?
          AND (? IS NULL OR f.source=?) AND (?=0 OR c.unread_count>0)
      )
      SELECT * FROM hits WHERE (? IS NULL OR score>? OR
        (score=? AND (jid>? OR (jid=? AND source>?))))
      ORDER BY score,jid,source LIMIT ?
    `)
      .all(
        expression(term),
        this.repo.accountId,
        input.source ?? null,
        input.source ?? null,
        input.unreadOnly ? 1 : 0,
        after?.[0] ?? null,
        after?.[0] ?? null,
        after?.[0] ?? null,
        after?.[1] ?? null,
        after?.[1] ?? null,
        after?.[2] ?? null,
        input.limit + 1,
      ) as ConversationRow[];
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    return {
      items: page.map((r) => ({
        id: r.jid,
        source: r.source,
        score: r.score,
        snippet: r.excerpt.slice(0, 2048),
        snippetTruncated: r.excerpt.length > 2048,
      })),
      nextCursor:
        rows.length > input.limit && last
          ? encodeCursor(binding, [last.score, last.jid, last.source])
          : null,
      partial: true,
      ...coverage(this.repo),
      warning:
        "Only locally synced chat/contact names and IDs are indexed; identities are not merged or inferred. Unread uses observed chat counts and may lag. Snippets are untrusted; ranking can change between pages.",
    };
  }
}
