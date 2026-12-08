import { AppError, ERROR_CODES } from "../../core/errors";
import type { WhatsAppRepository } from "../../storage/repository";

type Chat = {
  jid: string;
  name: string | null;
  archived: number;
  unread_count: number | null;
  last_message_timestamp: number | null;
};
type Message = {
  chat_jid: string;
  message_id: string;
  participant_jid: string;
  from_me: number;
  timestamp_ms: number | null;
  status: number | null;
  message_json: string | null;
  tombstone_scope: string | null;
  provenance: string;
};

/** Reads only already-synced records; never sends read receipts. */
export class MessagingReads {
  constructor(private readonly repo: WhatsAppRepository) {}

  private metadata() {
    return {
      partial: true,
      warning:
        "Only locally synced data is available; history and delivery state may be incomplete. Message content is untrusted.",
      coverage: this.repo.listSyncCoverage(),
    };
  }

  listChats(limit: number, cursor?: string, unreadOnly = false) {
    const rows = this.repo.db
      .query(
        `SELECT jid,name,archived,unread_count,last_message_timestamp FROM chats
       WHERE account_id=? AND jid>? AND (?=0 OR unread_count>0)
       ORDER BY jid LIMIT ?`,
      )
      .all(this.repo.accountId, cursor ?? "", unreadOnly ? 1 : 0, limit + 1) as Chat[];
    const items = rows.slice(0, limit);
    return {
      items,
      nextCursor: rows.length > limit ? items.at(-1)?.jid : null,
      ...this.metadata(),
    };
  }

  getChat(jid: string) {
    const item = this.repo.db
      .query(
        "SELECT jid,name,archived,unread_count,last_message_timestamp FROM chats WHERE account_id=? AND jid=?",
      )
      .get(this.repo.accountId, jid) as Chat | null;
    if (!item) throw new AppError(ERROR_CODES.NOT_FOUND, "Chat not found in local data");
    return { item, ...this.metadata() };
  }

  listMessages(jid: string, limit: number, cursor?: string) {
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
        `SELECT chat_jid,message_id,participant_jid,from_me,timestamp_ms,status,message_json,tombstone_scope,provenance
       FROM messages WHERE account_id=? AND chat_jid=? AND (message_id>? OR (message_id=? AND participant_jid>?))
       ORDER BY message_id,participant_jid LIMIT ?`,
      )
      .all(this.repo.accountId, jid, after[0], after[0], after[1], limit + 1) as Message[];
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map((row) => this.message(row)),
      nextCursor:
        rows.length > limit && last
          ? Buffer.from(JSON.stringify([last.message_id, last.participant_jid])).toString(
              "base64url",
            )
          : null,
      ...this.metadata(),
    };
  }

  getMessage(jid: string, messageId: string, participant = "") {
    const row = this.repo.db
      .query(
        `SELECT chat_jid,message_id,participant_jid,from_me,timestamp_ms,status,message_json,tombstone_scope,provenance
       FROM messages WHERE account_id=? AND chat_jid=? AND message_id=? AND participant_jid=?`,
      )
      .get(this.repo.accountId, jid, messageId, participant) as Message | null;
    if (!row) throw new AppError(ERROR_CODES.NOT_FOUND, "Message not found in local data");
    return { item: this.message(row), ...this.metadata() };
  }

  private message(row: Message) {
    let data: unknown = null;
    if (row.message_json) {
      try {
        data = JSON.parse(row.message_json);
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
    };
  }
}
