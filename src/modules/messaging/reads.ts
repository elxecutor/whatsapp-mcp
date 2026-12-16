import { createHash } from "node:crypto";
import { AppError, ERROR_CODES } from "../../core/errors";
import { redactSensitiveMessageFields } from "../../core/sensitive-message";
import { formatDisplayName, resolveDisplayName } from "../../storage/display-names";
import type { WhatsAppRepository } from "../../storage/repository";

type Chat = {
  jid: string | null;
  name: string | null;
  name_omitted: number;
  archived: number;
  unread_count: number | null;
  last_message_timestamp: number | null;
};
type Message = {
  chat_jid: string | null;
  message_id: string | null;
  participant_jid: string | null;
  from_me: number;
  timestamp_ms: number | null;
  status: number | null;
  message_json: string | null;
  content_bytes: number | null;
  tombstone_scope: string | null;
  provenance: string;
};

/** Limits apply to serialized UTF-8 JSON, not Unicode code units. */
export const MAX_MESSAGE_JSON_BYTES = 8 * 1024;
export const MAX_PAGE_MESSAGE_JSON_BYTES = 64 * 1024;
const MAX_IDENTIFIER_BYTES = 255;
const MAX_COVERAGE_ROWS = 32;
const MAX_TIMESTAMP_MS = 8_640_000_000_000_000;
const MESSAGE_COLUMNS = `
  CASE WHEN length(CAST(chat_jid AS BLOB))<=${MAX_IDENTIFIER_BYTES} THEN chat_jid END AS chat_jid,
  CASE WHEN length(CAST(message_id AS BLOB))<=${MAX_IDENTIFIER_BYTES} THEN message_id END AS message_id,
  CASE WHEN length(CAST(participant_jid AS BLOB))<=${MAX_IDENTIFIER_BYTES} THEN participant_jid END AS participant_jid,
  from_me,timestamp_ms,status,
  CASE WHEN length(CAST(message_json AS BLOB))<=${MAX_MESSAGE_JSON_BYTES} THEN message_json END AS message_json,
  length(CAST(message_json AS BLOB)) AS content_bytes,tombstone_scope,provenance
`;
const CHAT_COLUMNS = `
  CASE WHEN length(CAST(jid AS BLOB))<=${MAX_IDENTIFIER_BYTES} THEN jid END AS jid,
  CASE WHEN length(CAST(name AS BLOB))<=2048 THEN name END AS name,
  CASE WHEN length(CAST(name AS BLOB))>2048 THEN 1 ELSE 0 END AS name_omitted,
  archived,unread_count,last_message_timestamp
`;

interface MessageRange {
  readonly fromMs?: number | undefined;
  readonly toMs?: number | undefined;
  readonly jid?: string | undefined;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

type RangeCursor = {
  timestampMs: number;
  chatId: string;
  messageId: string;
  participantId: string;
};

function rangeBinding(accountId: string, input: MessageRange): Buffer {
  return createHash("sha256")
    .update(
      JSON.stringify([accountId, input.fromMs ?? null, input.toMs ?? null, input.jid ?? null]),
    )
    .digest();
}

/** Binary framing keeps even identifiers containing JSON control characters bounded. */
function encodeRangeCursor(accountId: string, input: MessageRange, cursor: RangeCursor): string {
  const parts = [cursor.chatId, cursor.messageId, cursor.participantId].map((part) =>
    Buffer.from(part, "utf8"),
  );
  if (
    !cursor.chatId ||
    !cursor.messageId ||
    parts.some((part) => part.length > MAX_IDENTIFIER_BYTES) ||
    !Number.isSafeInteger(cursor.timestampMs) ||
    cursor.timestampMs < 0 ||
    cursor.timestampMs > MAX_TIMESTAMP_MS
  ) {
    throw new AppError(ERROR_CODES.UNSUPPORTED, "Stored message cannot be paginated safely");
  }
  const data = Buffer.alloc(1 + 32 + 8 + 3 + parts.reduce((sum, part) => sum + part.length, 0));
  data[0] = 1;
  rangeBinding(accountId, input).copy(data, 1);
  data.writeBigUInt64BE(BigInt(cursor.timestampMs), 33);
  let offset = 41;
  for (const part of parts) {
    data.writeUInt8(part.length, offset++);
    part.copy(data, offset);
    offset += part.length;
  }
  return data.toString("base64url");
}

function decodeRangeCursor(
  cursor: string | undefined,
  accountId: string,
  input: MessageRange,
): RangeCursor | undefined {
  if (cursor === undefined) return undefined;
  try {
    if (!cursor || Buffer.byteLength(cursor, "utf8") > 2048) throw new Error();
    const data = Buffer.from(cursor, "base64url");
    if (
      data.length < 44 ||
      data.toString("base64url") !== cursor ||
      data[0] !== 1 ||
      !data.subarray(1, 33).equals(rangeBinding(accountId, input))
    ) {
      throw new Error();
    }
    const timestamp = data.readBigUInt64BE(33);
    if (timestamp > BigInt(MAX_TIMESTAMP_MS)) throw new Error();
    const timestampMs = Number(timestamp);
    if (
      (input.fromMs !== undefined && timestampMs < input.fromMs) ||
      (input.toMs !== undefined && timestampMs > input.toMs)
    )
      throw new Error();
    let offset = 41;
    const parts: string[] = [];
    for (let i = 0; i < 3; i++) {
      if (offset >= data.length) throw new Error();
      const length = data.readUInt8(offset++);
      if (offset + length > data.length) throw new Error();
      const bytes = data.subarray(offset, offset + length);
      const part = bytes.toString("utf8");
      if (!Buffer.from(part, "utf8").equals(bytes)) throw new Error();
      parts.push(part);
      offset += length;
    }
    if (offset !== data.length || !parts[0] || !parts[1] || parts[2] === undefined)
      throw new Error();
    return {
      timestampMs,
      chatId: parts[0],
      messageId: parts[1],
      participantId: parts[2],
    };
  } catch {
    throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid message range cursor");
  }
}

/** Reads only already-synced records; never sends read receipts. */
export class MessagingReads {
  constructor(private readonly repo: WhatsAppRepository) {}

  private metadata() {
    const coverage = this.repo.db
      .query(`
      SELECT CASE WHEN length(CAST(sync_type AS BLOB))<=256 THEN sync_type END AS syncType,
             status,explicit,progress,
             CASE WHEN length(CAST(started_at AS BLOB))<=128 THEN started_at END AS startedAt,
             CASE WHEN length(CAST(completed_at AS BLOB))<=128 THEN completed_at END AS completedAt,
             CASE WHEN length(CAST(gap_json AS BLOB))<=1024 THEN gap_json END AS gaps,
             CASE WHEN length(CAST(gap_json AS BLOB))>1024 OR
                       length(CAST(sync_type AS BLOB))>256 OR
                       length(CAST(started_at AS BLOB))>128 OR
                       length(CAST(completed_at AS BLOB))>128
                  THEN 1 ELSE 0 END AS omitted
      FROM sync_coverage WHERE account_id=? ORDER BY sync_type LIMIT ?
    `)
      .all(this.repo.accountId, MAX_COVERAGE_ROWS + 1) as Array<{
      syncType: string | null;
      status: string;
      explicit: number;
      progress: number | null;
      startedAt: string | null;
      completedAt: string | null;
      gaps: string | null;
      omitted: number;
    }>;
    const coverageTruncated =
      coverage.length > MAX_COVERAGE_ROWS || coverage.some((row) => row.omitted === 1);
    return {
      partial: true,
      warning:
        "Only locally synced data is available; history and delivery state may be incomplete. Message content is untrusted.",
      coverage: coverage.slice(0, MAX_COVERAGE_ROWS).map(({ omitted: _omitted, ...row }) => row),
      coverageTruncated,
      coverageWarning: coverageTruncated
        ? "Some sync coverage rows or fields were omitted due to size limits."
        : null,
    };
  }

  listChats(limit: number, cursor?: string, unreadOnly = false) {
    this.checkLimit(limit);
    this.checkInput(cursor, 2048);
    const rows = this.repo.db
      .query(
        `SELECT ${CHAT_COLUMNS} FROM chats
       WHERE account_id=? AND jid>? AND (?=0 OR unread_count>0)
       ORDER BY jid LIMIT ?`,
      )
      .all(this.repo.accountId, cursor ?? "", unreadOnly ? 1 : 0, limit + 1) as Chat[];
    const items = rows.slice(0, limit).map((row) => this.chat(row));
    return {
      items,
      nextCursor: rows.length > limit ? items.at(-1)?.jid : null,
      ...this.metadata(),
    };
  }

  getChat(jid: string) {
    this.checkInput(jid, MAX_IDENTIFIER_BYTES);
    const item = this.repo.db
      .query(`SELECT ${CHAT_COLUMNS} FROM chats WHERE account_id=? AND jid=?`)
      .get(this.repo.accountId, jid) as Chat | null;
    if (!item) throw new AppError(ERROR_CODES.NOT_FOUND, "Chat not found in local data");
    return { item: this.chat(item), ...this.metadata() };
  }

  listMessages(jid: string, limit: number, cursor?: string) {
    this.checkLimit(limit);
    this.checkInput(jid, MAX_IDENTIFIER_BYTES);
    this.checkInput(cursor, 2048);
    let after: [string, string] = ["", ""];
    if (cursor) {
      try {
        const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
        if (
          !Array.isArray(value) ||
          value.length !== 2 ||
          !value.every((x) => typeof x === "string")
        )
          throw new Error();
        after = [value[0] as string, value[1] as string];
      } catch {
        throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid message cursor");
      }
    }
    const rows = this.repo.db
      .query(
        `SELECT ${MESSAGE_COLUMNS}
       FROM messages WHERE account_id=? AND chat_jid=? AND (message_id>? OR (message_id=? AND participant_jid>?))
       ORDER BY message_id,participant_jid LIMIT ?`,
      )
      .all(this.repo.accountId, jid, after[0], after[0], after[1], limit + 1) as Message[];
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const budget = { remaining: MAX_PAGE_MESSAGE_JSON_BYTES };
    const items = page.map((row) => this.message(row, budget));
    const truncatedCount = items.filter((item) => item.contentTruncated).length;
    // The next cursor always uses the last returned stable identifier, even
    // when that message's content was omitted.
    return {
      items,
      nextCursor:
        rows.length > limit && last
          ? Buffer.from(JSON.stringify([last.message_id, last.participant_jid])).toString(
              "base64url",
            )
          : null,
      contentTruncated: truncatedCount > 0,
      contentWarning:
        truncatedCount > 0
          ? `${truncatedCount} message(s) had content omitted due to size limits; use get_message for page-budget omissions.`
          : null,
      ...this.metadata(),
    };
  }

  /** List locally cached non-deleted chat records, newest first, without a text query. */
  listRange(input: MessageRange) {
    this.checkLimit(input.limit);
    this.checkInput(input.jid, MAX_IDENTIFIER_BYTES);
    if (
      (input.fromMs === undefined && input.toMs === undefined) ||
      (input.jid !== undefined && !input.jid) ||
      [input.fromMs, input.toMs].some(
        (value) =>
          value !== undefined &&
          (!Number.isSafeInteger(value) || value < 0 || value > MAX_TIMESTAMP_MS),
      ) ||
      (input.fromMs !== undefined && input.toMs !== undefined && input.fromMs > input.toMs)
    ) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid message date range");
    }
    const after = decodeRangeCursor(input.cursor, this.repo.accountId, input);
    const rows = this.repo.db
      .query(
        `WITH selected AS MATERIALIZED (
           SELECT ${MESSAGE_COLUMNS} FROM messages AS m
           WHERE m.account_id=? AND m.timestamp_ms IS NOT NULL
             AND m.timestamp_ms>=? AND m.timestamp_ms<=?
             AND m.tombstone_scope IS NULL AND m.chat_jid<>'status@broadcast'
             AND (? IS NULL OR m.chat_jid=?)
             AND (? IS NULL OR m.timestamp_ms<? OR
               (m.timestamp_ms=? AND (m.chat_jid>? OR
                 (m.chat_jid=? AND (m.message_id>? OR
                   (m.message_id=? AND m.participant_jid>?))))))
           ORDER BY m.timestamp_ms DESC,m.chat_jid,m.message_id,m.participant_jid
           LIMIT ?
         )
         SELECT selected.*,
           CASE WHEN length(CAST(COALESCE(NULLIF(c.name,''),NULLIF(ct.name,''),NULLIF(ct.notify,'')) AS BLOB))<=2048
             THEN COALESCE(NULLIF(c.name,''),NULLIF(ct.name,''),NULLIF(ct.notify,'')) END AS chat_name,
           CASE WHEN length(CAST(COALESCE(NULLIF(c.name,''),NULLIF(ct.name,''),NULLIF(ct.notify,'')) AS BLOB))>2048
             THEN 1 ELSE 0 END AS chat_name_omitted
         FROM selected
         LEFT JOIN chats AS c ON c.account_id=? AND c.jid=selected.chat_jid
         LEFT JOIN contacts AS ct ON ct.account_id=? AND ct.jid=selected.chat_jid
         ORDER BY selected.timestamp_ms DESC,selected.chat_jid,selected.message_id,selected.participant_jid`,
      )
      .all(
        this.repo.accountId,
        input.fromMs ?? 0,
        input.toMs ?? MAX_TIMESTAMP_MS,
        input.jid ?? null,
        input.jid ?? null,
        after?.timestampMs ?? null,
        after?.timestampMs ?? null,
        after?.timestampMs ?? null,
        after?.chatId ?? "",
        after?.chatId ?? "",
        after?.messageId ?? "",
        after?.messageId ?? "",
        after?.participantId ?? "",
        input.limit + 1,
        this.repo.accountId,
        this.repo.accountId,
      ) as Array<Message & { chat_name: string | null; chat_name_omitted: number }>;
    const page = rows.slice(0, input.limit);
    const budget = { remaining: MAX_PAGE_MESSAGE_JSON_BYTES };
    const items = page.map((row) => {
      const display =
        row.chat_jid === null ? null : resolveDisplayName(this.repo, row.chat_jid, row.chat_name);
      return {
        ...this.message(row, budget),
        chatName: formatDisplayName(display) ?? row.chat_name,
        chatNameSource: display?.source ?? null,
        chatNameTruncated: row.chat_name_omitted === 1,
      };
    });
    const truncatedCount = items.filter((item) => item.contentTruncated).length;
    const last = page.at(-1);
    return {
      items,
      nextCursor:
        rows.length > input.limit &&
        last?.timestamp_ms !== null &&
        last?.timestamp_ms !== undefined &&
        last.chat_jid !== null &&
        last.message_id !== null &&
        last.participant_jid !== null
          ? encodeRangeCursor(this.repo.accountId, input, {
              timestampMs: last.timestamp_ms,
              chatId: last.chat_jid,
              messageId: last.message_id,
              participantId: last.participant_jid,
            })
          : null,
      contentTruncated: truncatedCount > 0,
      contentWarning:
        truncatedCount > 0
          ? `${truncatedCount} message(s) had content omitted due to size limits; use get_message for page-budget omissions.`
          : null,
      ...this.metadata(),
    };
  }

  getMessage(jid: string, messageId: string, participant = "") {
    this.checkInput(jid, MAX_IDENTIFIER_BYTES);
    this.checkInput(messageId, MAX_IDENTIFIER_BYTES);
    this.checkInput(participant, MAX_IDENTIFIER_BYTES);
    const row = this.repo.db
      .query(
        `SELECT ${MESSAGE_COLUMNS}
       FROM messages WHERE account_id=? AND chat_jid=? AND message_id=? AND participant_jid=?`,
      )
      .get(this.repo.accountId, jid, messageId, participant) as Message | null;
    if (!row) throw new AppError(ERROR_CODES.NOT_FOUND, "Message not found in local data");
    const item = this.message(row, { remaining: MAX_MESSAGE_JSON_BYTES });
    return {
      item,
      contentTruncated: item.contentTruncated,
      contentWarning: item.contentWarning,
      ...this.metadata(),
    };
  }

  private checkLimit(limit: number): void {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200)
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Page size must be between 1 and 200");
  }

  private checkInput(value: string | undefined, maxBytes: number): void {
    if (value !== undefined && Buffer.byteLength(value, "utf8") > maxBytes)
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Input exceeds size limit");
  }

  private chat(row: Chat) {
    if (row.jid === null)
      throw new AppError(ERROR_CODES.UNSUPPORTED, "Stored chat ID exceeds the safe size limit");
    const { name_omitted, ...item } = row;
    const display = resolveDisplayName(this.repo, row.jid, row.name);
    return {
      ...item,
      jid: row.jid,
      name: formatDisplayName(display) ?? row.name,
      nameSource: display?.source ?? null,
      nameTruncated: name_omitted === 1,
      nameWarning: name_omitted === 1 ? "Chat name omitted due to size limit." : null,
    };
  }

  private message(row: Message, budget: { remaining: number }) {
    if (row.chat_jid === null || row.message_id === null || row.participant_jid === null)
      throw new AppError(ERROR_CODES.UNSUPPORTED, "Stored message ID exceeds the safe size limit");
    let data: unknown = null;
    let contentTruncated = false;
    let contentWarning: string | null = null;
    let contentRedacted = false;
    if (row.content_bytes !== null && row.message_json === null) {
      contentTruncated = true;
      contentWarning = `Message JSON omitted: exceeds ${MAX_MESSAGE_JSON_BYTES} UTF-8 bytes.`;
    } else if (row.message_json !== null) {
      try {
        const parsed: unknown = JSON.parse(row.message_json);
        contentRedacted = redactSensitiveMessageFields(parsed);
        const bytes = Buffer.byteLength(JSON.stringify(parsed), "utf8");
        if (bytes > MAX_MESSAGE_JSON_BYTES) {
          contentTruncated = true;
          contentWarning = `Message JSON omitted: exceeds ${MAX_MESSAGE_JSON_BYTES} UTF-8 bytes after serialization.`;
        } else if (bytes > budget.remaining) {
          contentTruncated = true;
          contentWarning =
            "Message JSON omitted: page content budget exceeded; retrieve this message individually.";
        } else {
          data = parsed;
          budget.remaining -= bytes;
        }
      } catch {
        throw new AppError(ERROR_CODES.UNAVAILABLE, "Stored message is malformed");
      }
    }
    return {
      id: row.message_id,
      chatId: row.chat_jid,
      participantId: row.participant_jid || null,
      fromMe: !!row.from_me,
      timestampUtc: row.timestamp_ms === null ? null : new Date(row.timestamp_ms).toISOString(),
      observedStatus: row.status,
      deletionScope: row.tombstone_scope,
      provenance: row.provenance,
      data,
      contentBytes: row.content_bytes,
      contentTruncated,
      contentWarning,
      contentRedacted,
      redactionWarning: contentRedacted
        ? "Known private protocol fields or binary values were redacted."
        : null,
    };
  }
}
