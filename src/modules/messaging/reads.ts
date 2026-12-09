import { AppError, ERROR_CODES } from "../../core/errors";
import { redactSensitiveMessageFields } from "../../core/sensitive-message";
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
    return {
      ...item,
      jid: row.jid,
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
