import type { Database } from "bun:sqlite";
import {
  type AuthenticationCreds,
  BufferJSON,
  type SignalDataSet,
  type SignalDataType,
} from "@whiskeysockets/baileys";
import { AppError, ERROR_CODES } from "../core/errors";
import type { Logger } from "../core/logger";
import { safeStringify } from "../core/serialize";
import { applyMigrations } from "./migrations";

export type ConnectionState =
  | "disconnected"
  | "connecting"
  | "qr"
  | "open"
  | "reconnecting"
  | "logged_out"
  | "error";

export type EventProvenance = "event" | "history" | "history_request";

export interface SyncCoverage {
  readonly syncType: string;
  readonly status: "in_progress" | "complete" | "paused" | "error";
  readonly explicit: boolean;
  readonly progress?: number;
  readonly startedAt?: string;
  readonly completedAt?: string;
}

function isoNow(): string {
  return new Date().toISOString();
}

function parseStoredAuth<T>(json: string, message: string, details: Record<string, string>): T {
  try {
    return JSON.parse(json, BufferJSON.reviver) as T;
  } catch (cause) {
    throw new AppError(ERROR_CODES.UNAVAILABLE, message, { details, cause });
  }
}

/** Local repository for Baileys auth and normalized, deduplicated event data. */
export class WhatsAppRepository {
  readonly #db: Database;
  readonly #accountId: string;
  readonly #logger: Logger | undefined;
  readonly #now: () => Date;

  constructor(
    db: Database,
    accountId: string,
    options: { logger?: Logger; now?: () => Date } = {},
  ) {
    this.#db = db;
    this.#accountId = accountId;
    this.#logger = options.logger;
    this.#now = options.now ?? (() => new Date());
    applyMigrations(db, this.#now);
    this.ensureAccount();
  }

  private ensureAccount(): void {
    const now = this.#now().toISOString();
    this.#db
      .query(
        `INSERT INTO accounts(account_id, connection_state, connection_updated_at, created_at, updated_at)
         VALUES (?, 'disconnected', ?, ?, ?)
         ON CONFLICT(account_id) DO NOTHING`,
      )
      .run(this.#accountId, now, now, now);
  }

  get accountId(): string {
    return this.#accountId;
  }

  get db(): Database {
    return this.#db;
  }

  getConnectionState(): ConnectionState {
    const row = this.#db
      .query("SELECT connection_state FROM accounts WHERE account_id = ?")
      .get(this.#accountId) as { connection_state: ConnectionState } | null;
    return row?.connection_state ?? "disconnected";
  }

  isRestoredAccountQuarantined(): boolean {
    return (
      this.#db
        .query("SELECT 1 FROM restored_account_quarantine WHERE account_id=?")
        .get(this.#accountId) !== null
    );
  }

  setConnectionState(state: ConnectionState, meJid?: string, meLid?: string): void {
    const now = this.#now().toISOString();
    this.#db
      .query(
        `UPDATE accounts
         SET connection_state = ?, connection_updated_at = ?, updated_at = ?,
             me_jid = COALESCE(?, me_jid), me_lid = COALESCE(?, me_lid)
         WHERE account_id = ?`,
      )
      .run(state, now, now, meJid ?? null, meLid ?? null, this.#accountId);
    this.#logger?.info("connection state changed", { state });
  }

  getIdentity(): { meJid: string | null; meLid: string | null } {
    const row = this.#db
      .query("SELECT me_jid, me_lid FROM accounts WHERE account_id = ?")
      .get(this.#accountId) as { me_jid: string | null; me_lid: string | null } | null;
    return { meJid: row?.me_jid ?? null, meLid: row?.me_lid ?? null };
  }

  loadCreds(): AuthenticationCreds | undefined {
    const row = this.#db
      .query("SELECT value_json FROM auth_creds WHERE account_id = ?")
      .get(this.#accountId) as { value_json: string } | null;
    if (!row) return undefined;
    return parseStoredAuth<AuthenticationCreds>(
      row.value_json,
      "Stored authentication credentials are corrupt",
      { accountId: this.#accountId },
    );
  }

  saveCreds(creds: AuthenticationCreds): void {
    this.#db
      .query(
        `INSERT INTO auth_creds(account_id, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(account_id) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(this.#accountId, JSON.stringify(creds, BufferJSON.replacer), this.#now().toISOString());
  }

  getKeys<T extends SignalDataType>(type: T, ids: string[]): Record<string, unknown> {
    const select = this.#db.query(
      "SELECT value_json FROM signal_keys WHERE account_id = ? AND type = ? AND id = ?",
    );
    const result: Record<string, unknown> = {};
    for (const id of ids) {
      const row = select.get(this.#accountId, type, id) as { value_json: string } | null;
      if (row) {
        result[id] = parseStoredAuth(row.value_json, "Stored authentication key is corrupt", {
          type,
        });
      }
    }
    return result;
  }

  setKeys(data: SignalDataSet): void {
    const upsert = this.#db.query(
      `INSERT INTO signal_keys(account_id, type, id, value_json) VALUES (?, ?, ?, ?)
       ON CONFLICT(account_id, type, id) DO UPDATE SET value_json = excluded.value_json`,
    );
    const remove = this.#db.query(
      "DELETE FROM signal_keys WHERE account_id = ? AND type = ? AND id = ?",
    );
    this.#db.transaction(() => {
      for (const [type, bucket] of Object.entries(data)) {
        if (!bucket) continue;
        for (const [id, value] of Object.entries(bucket)) {
          if (value === null || value === undefined) {
            remove.run(this.#accountId, type, id);
          } else {
            upsert.run(this.#accountId, type, id, JSON.stringify(value, BufferJSON.replacer));
          }
        }
      }
    })();
  }

  async *listKeyIds(type: SignalDataType): AsyncIterable<string> {
    const rows = this.#db
      .query("SELECT id FROM signal_keys WHERE account_id = ? AND type = ? ORDER BY id")
      .all(this.#accountId, type) as Array<{ id: string }>;
    for (const row of rows) yield row.id;
  }

  async *listKeys(type: SignalDataType): AsyncIterable<readonly [string, unknown]> {
    const rows = this.#db
      .query("SELECT id, value_json FROM signal_keys WHERE account_id = ? AND type = ? ORDER BY id")
      .all(this.#accountId, type) as Array<{ id: string; value_json: string }>;
    for (const row of rows) yield [row.id, JSON.parse(row.value_json, BufferJSON.reviver)];
  }

  clearSignalKeys(): void {
    this.#db.query("DELETE FROM signal_keys WHERE account_id = ?").run(this.#accountId);
  }

  saveChat(chat: Record<string, unknown>): void {
    const jid = typeof chat.id === "string" ? chat.id : undefined;
    if (!jid) return;
    const name = typeof chat.name === "string" ? chat.name : null;
    const archived = chat.archive === true || chat.archived === true ? 1 : 0;
    const unread = typeof chat.unreadCount === "number" ? chat.unreadCount : null;
    const timestamp =
      typeof chat.lastMessageRecvTimestamp === "number" ? chat.lastMessageRecvTimestamp : null;
    const now = this.#now().toISOString();
    this.#db
      .query(
        `INSERT INTO chats(account_id,jid,name,archived,unread_count,last_message_timestamp,raw_json,updated_at)
         VALUES(?,?,?,?,?,?,?,?)
         ON CONFLICT(account_id,jid) DO UPDATE SET name=COALESCE(excluded.name,chats.name),
         archived=excluded.archived, unread_count=COALESCE(excluded.unread_count,chats.unread_count),
         last_message_timestamp=COALESCE(excluded.last_message_timestamp,chats.last_message_timestamp),
         raw_json=excluded.raw_json, updated_at=excluded.updated_at`,
      )
      .run(this.#accountId, jid, name, archived, unread, timestamp, safeStringify(chat), now);
  }

  saveContact(contact: Record<string, unknown>): void {
    const jid =
      typeof contact.id === "string"
        ? contact.id
        : typeof contact.phoneNumber === "string"
          ? contact.phoneNumber
          : undefined;
    if (!jid) return;
    const fields = ["lid", "phoneNumber", "name", "notify", "username"] as const;
    const values = fields.map((field) =>
      typeof contact[field] === "string" ? contact[field] : null,
    );
    this.#db
      .query(
        `INSERT INTO contacts(account_id,jid,lid,phone_number,name,notify,username,raw_json,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?)
         ON CONFLICT(account_id,jid) DO UPDATE SET lid=COALESCE(excluded.lid,contacts.lid),
         phone_number=COALESCE(excluded.phone_number,contacts.phone_number),
         name=COALESCE(excluded.name,contacts.name), notify=COALESCE(excluded.notify,contacts.notify),
         username=COALESCE(excluded.username,contacts.username), raw_json=excluded.raw_json,
         updated_at=excluded.updated_at`,
      )
      .run(this.#accountId, jid, ...values, safeStringify(contact), this.#now().toISOString());
  }

  saveMessage(message: Record<string, unknown>, provenance: EventProvenance): boolean {
    const key = message.key;
    if (typeof key !== "object" || key === null) return false;
    const messageKey = key as Record<string, unknown>;
    const chatJid = typeof messageKey.remoteJid === "string" ? messageKey.remoteJid : undefined;
    const messageId = typeof messageKey.id === "string" ? messageKey.id : undefined;
    if (!chatJid || !messageId) return false;
    const participant = typeof messageKey.participant === "string" ? messageKey.participant : "";
    const timestamp = this.timestampMs(message.messageTimestamp);
    const fromMe = messageKey.fromMe === true ? 1 : 0;
    const status = typeof message.status === "number" ? message.status : null;
    const now = this.#now().toISOString();
    const previouslyStored = this.#db
      .query(
        `SELECT tombstone_scope FROM messages
         WHERE account_id=? AND chat_jid=? AND message_id=? AND participant_jid=?`,
      )
      .get(this.#accountId, chatJid, messageId, participant) as {
      tombstone_scope: string | null;
    } | null;
    if (previouslyStored?.tombstone_scope) return false;
    const inserted = this.#db
      .query(
        `INSERT INTO messages(account_id,chat_jid,message_id,participant_jid,from_me,timestamp_ms,status,
          message_json,provenance,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(account_id,chat_jid,message_id,participant_jid) DO UPDATE SET
          from_me=excluded.from_me,timestamp_ms=COALESCE(excluded.timestamp_ms,messages.timestamp_ms),
          status=COALESCE(excluded.status,messages.status),
          message_json=COALESCE(excluded.message_json,messages.message_json),
          provenance=CASE WHEN excluded.provenance='history' THEN 'history' ELSE messages.provenance END,
          updated_at=excluded.updated_at
         WHERE messages.tombstone_scope IS NULL`,
      )
      .run(
        this.#accountId,
        chatJid,
        messageId,
        participant,
        fromMe,
        timestamp,
        status,
        JSON.stringify(message, BufferJSON.replacer),
        provenance,
        now,
        now,
      );
    this.recordEvent("message", `${chatJid}/${messageId}`, provenance);
    return !previouslyStored && inserted.changes > 0;
  }

  saveVoiceTranscript(input: {
    readonly chatId: string;
    readonly messageId: string;
    readonly participantId?: string | undefined;
    readonly text: string;
    readonly language: string | null;
    readonly model: string;
  }): void {
    const participant = input.participantId ?? "";
    if (
      !input.chatId ||
      Buffer.byteLength(input.chatId, "utf8") > 255 ||
      !input.messageId ||
      Buffer.byteLength(input.messageId, "utf8") > 255 ||
      Buffer.byteLength(participant, "utf8") > 255 ||
      Buffer.byteLength(input.text, "utf8") > 65_536 ||
      Buffer.byteLength(input.model, "utf8") < 1 ||
      Buffer.byteLength(input.model, "utf8") > 128 ||
      (input.language !== null && Buffer.byteLength(input.language, "utf8") > 64)
    ) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Voice transcript fields exceed their limits");
    }
    const messageRow = this.#db
      .query(
        `SELECT message_json FROM messages
         WHERE account_id=? AND chat_jid=? AND message_id=? AND participant_jid=?
           AND tombstone_scope IS NULL`,
      )
      .get(this.#accountId, input.chatId, input.messageId, participant) as {
      message_json: string | null;
    } | null;
    if (!messageRow?.message_json) {
      throw new AppError(ERROR_CODES.NOT_FOUND, "Voice note not found in local data");
    }
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(messageRow.message_json, BufferJSON.reviver) as Record<string, unknown>;
    } catch {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Voice-note message is malformed");
    }
    const audio = (message.message as Record<string, unknown> | undefined)?.audioMessage as
      | Record<string, unknown>
      | undefined;
    if (audio?.ptt !== true) {
      throw new AppError(ERROR_CODES.UNSUPPORTED, "Transcript can only be stored for a voice note");
    }
    const now = this.#now().toISOString();
    this.#db
      .query(
        `INSERT INTO voice_transcripts(
           account_id,chat_jid,message_id,participant_jid,transcript,language,model,created_at,updated_at
         ) VALUES(?,?,?,?,?,?,?,?,?)
         ON CONFLICT(account_id,chat_jid,message_id,participant_jid) DO UPDATE SET
           transcript=excluded.transcript,language=excluded.language,model=excluded.model,
           updated_at=excluded.updated_at`,
      )
      .run(
        this.#accountId,
        input.chatId,
        input.messageId,
        participant,
        input.text,
        input.language,
        input.model,
        now,
        now,
      );
  }

  getVoiceTranscript(
    chatId: string,
    messageId: string,
    participantId = "",
  ):
    | {
        readonly text: string;
        readonly language: string | null;
        readonly model: string;
        readonly createdAt: string;
        readonly updatedAt: string;
      }
    | undefined {
    const row = this.#db
      .query(
        `SELECT transcript,language,model,created_at,updated_at FROM voice_transcripts
         WHERE account_id=? AND chat_jid=? AND message_id=? AND participant_jid=?`,
      )
      .get(this.#accountId, chatId, messageId, participantId) as {
      transcript: string;
      language: string | null;
      model: string;
      created_at: string;
      updated_at: string;
    } | null;
    if (!row) return undefined;
    return {
      text: row.transcript,
      language: row.language,
      model: row.model,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  updateMessage(key: Record<string, unknown>, update: Record<string, unknown>): void {
    const chatJid = typeof key.remoteJid === "string" ? key.remoteJid : undefined;
    const messageId = typeof key.id === "string" ? key.id : undefined;
    if (!chatJid || !messageId) return;
    const participant = typeof key.participant === "string" ? key.participant : "";
    const row = this.#db
      .query(
        `SELECT message_json FROM messages
         WHERE account_id=? AND chat_jid=? AND message_id=? AND participant_jid=?`,
      )
      .get(this.#accountId, chatJid, messageId, participant) as {
      message_json: string | null;
    } | null;
    if (!row) return;
    let oldMessage: Record<string, unknown> = {};
    try {
      oldMessage = row.message_json
        ? (JSON.parse(row.message_json, BufferJSON.reviver) as Record<string, unknown>)
        : {};
    } catch {
      // A malformed prior record is replaced by the update payload and reindexed later.
    }
    const merged = { ...oldMessage, ...update, key };
    this.#db
      .query(
        `UPDATE messages SET message_json=?, status=COALESCE(?,status), updated_at=?
         WHERE account_id=? AND chat_jid=? AND message_id=? AND participant_jid=?`,
      )
      .run(
        JSON.stringify(merged, BufferJSON.replacer),
        typeof update.status === "number" ? update.status : null,
        this.#now().toISOString(),
        this.#accountId,
        chatJid,
        messageId,
        participant,
      );
  }

  tombstoneMessage(
    key: Record<string, unknown>,
    scope: "local" | "everyone",
    provenance: EventProvenance = "event",
  ): void {
    const chatJid = typeof key.remoteJid === "string" ? key.remoteJid : undefined;
    const messageId = typeof key.id === "string" ? key.id : undefined;
    if (!chatJid || !messageId) return;
    const participant = typeof key.participant === "string" ? key.participant : "";
    const now = this.#now().toISOString();
    this.#db
      .query(
        `INSERT INTO messages(account_id,chat_jid,message_id,participant_jid,from_me,
          tombstone_scope,tombstone_at,provenance,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(account_id,chat_jid,message_id,participant_jid) DO UPDATE SET
          message_json=NULL,tombstone_scope=excluded.tombstone_scope,tombstone_at=excluded.tombstone_at,
          updated_at=excluded.updated_at`,
      )
      .run(
        this.#accountId,
        chatJid,
        messageId,
        participant,
        key.fromMe === true ? 1 : 0,
        scope,
        now,
        provenance,
        now,
        now,
      );
    this.recordEvent("message_tombstone", `${chatJid}/${messageId}`, provenance);
  }

  tombstoneChat(chatJid: string, provenance: EventProvenance = "event"): void {
    const now = this.#now().toISOString();
    this.#db
      .query(
        `UPDATE messages SET message_json=NULL,tombstone_scope='chat',tombstone_at=?,updated_at=?
         WHERE account_id=? AND chat_jid=?`,
      )
      .run(now, now, this.#accountId, chatJid);
    this.#db.query("DELETE FROM chats WHERE account_id=? AND jid=?").run(this.#accountId, chatJid);
    this.recordEvent("chat_tombstone", chatJid, provenance);
  }

  saveReceipt(key: Record<string, unknown>, receipt: Record<string, unknown>): void {
    const chatJid = typeof key.remoteJid === "string" ? key.remoteJid : undefined;
    const messageId = typeof key.id === "string" ? key.id : undefined;
    if (!chatJid || !messageId) return;
    const participant =
      typeof receipt.userJid === "string"
        ? receipt.userJid
        : typeof receipt.participant === "string"
          ? receipt.participant
          : "";
    this.#db
      .query(
        `INSERT INTO message_receipts(account_id,chat_jid,message_id,participant_jid,receipt_json,updated_at)
         VALUES(?,?,?,?,?,?)
         ON CONFLICT(account_id,chat_jid,message_id,participant_jid) DO UPDATE SET
         receipt_json=excluded.receipt_json,updated_at=excluded.updated_at`,
      )
      .run(
        this.#accountId,
        chatJid,
        messageId,
        participant,
        safeStringify(receipt),
        this.#now().toISOString(),
      );
  }

  setSyncCoverage(coverage: SyncCoverage): void {
    const now = this.#now().toISOString();
    this.#db
      .query(
        `INSERT INTO sync_coverage(account_id,sync_type,status,explicit,progress,started_at,completed_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?)
         ON CONFLICT(account_id,sync_type) DO UPDATE SET status=excluded.status,explicit=excluded.explicit,
         progress=CASE WHEN excluded.status='in_progress' THEN excluded.progress
           ELSE COALESCE(excluded.progress,sync_coverage.progress) END,
         started_at=COALESCE(sync_coverage.started_at,excluded.started_at),
         completed_at=CASE WHEN excluded.status='complete'
           THEN COALESCE(excluded.completed_at,sync_coverage.completed_at) END,updated_at=excluded.updated_at`,
      )
      .run(
        this.#accountId,
        coverage.syncType,
        coverage.status,
        coverage.explicit ? 1 : 0,
        coverage.progress ?? null,
        coverage.startedAt ?? null,
        coverage.completedAt ?? null,
        now,
      );
  }

  listSyncCoverage(): Array<Record<string, unknown>> {
    return this.#db
      .query(
        `SELECT sync_type AS syncType,status,explicit,progress,started_at AS startedAt,
          completed_at AS completedAt,updated_at AS updatedAt,gap_json AS gaps FROM sync_coverage
         WHERE account_id=? ORDER BY sync_type`,
      )
      .all(this.#accountId) as Array<Record<string, unknown>>;
  }

  recordEvent(eventType: string, entityKey: string | null, provenance: EventProvenance): void {
    this.#db
      .query(
        "INSERT INTO event_ingestion(account_id,event_type,entity_key,provenance,occurred_at) VALUES(?,?,?,?,?)",
      )
      .run(this.#accountId, eventType, entityKey, provenance, isoNow());
  }

  private timestampMs(value: unknown): number | null {
    if (typeof value === "string" && /^\d+$/.test(value)) return this.timestampMs(Number(value));
    if (typeof value === "number") {
      if (!Number.isSafeInteger(value) || value <= 0) return null;
      const milliseconds = value < 10_000_000_000 ? value * 1000 : value;
      return Number.isSafeInteger(milliseconds) ? milliseconds : null;
    }
    if (typeof value === "bigint") {
      const asNumber = Number(value);
      return Number.isFinite(asNumber)
        ? asNumber < 10_000_000_000
          ? asNumber * 1000
          : asNumber
        : null;
    }
    if (typeof value === "object" && value !== null && "toNumber" in value) {
      const toNumber = (value as { toNumber?: () => number }).toNumber;
      if (typeof toNumber === "function") return this.timestampMs(toNumber.call(value));
    }
    return null;
  }

  purgeAccount(): void {
    this.#db.query("DELETE FROM accounts WHERE account_id=?").run(this.#accountId);
  }
}
