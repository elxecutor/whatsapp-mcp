import type { Database } from "bun:sqlite";
import { AppError, ERROR_CODES } from "../core/errors";

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

// Only direct, ordinary text is indexed. In particular, never index protocol
// metadata, quoted content, media captions, or view-once/enveloped messages.
const plainMessageText = `CASE
  WHEN json_valid(message_json) THEN
    CASE
      WHEN json_extract(message_json, '$.key.isViewOnce') IS 1 THEN NULL
      WHEN json_type(message_json, '$.message.extendedTextMessage.contextInfo.expiration') IS NOT NULL
        OR json_type(message_json, '$.message.extendedTextMessage.contextInfo.ephemeralSettingTimestamp') IS NOT NULL THEN NULL
      WHEN json_type(message_json, '$.message.conversation')='text'
        THEN json_extract(message_json, '$.message.conversation')
      WHEN json_type(message_json, '$.message.extendedTextMessage.text')='text'
        THEN json_extract(message_json, '$.message.extendedTextMessage.text')
      ELSE NULL
    END
  ELSE NULL
END`;
const searchInsert = `
  INSERT INTO message_fts(account_id,chat_jid,message_id,participant_jid,body)
  SELECT account_id,chat_jid,message_id,participant_jid,${plainMessageText}
  FROM messages
  WHERE account_id=NEW.account_id AND chat_jid=NEW.chat_jid
    AND message_id=NEW.message_id AND participant_jid=NEW.participant_jid
    AND tombstone_scope IS NULL
    AND length(CAST(message_json AS BLOB))<=24000
    AND length(CAST((${plainMessageText}) AS BLOB)) BETWEEN 1 AND 8192;
`;
// Index only allowlisted attachment fields; never index URLs, keys, binary
// values, quoted messages, view-once content or wrapped message envelopes.
const attachmentType = `CASE WHEN json_valid(message_json) THEN CASE
  WHEN json_extract(message_json, '$.key.isViewOnce') IS 1 THEN NULL
  WHEN json_type(message_json, '$.message.imageMessage')='object'
    AND json_extract(message_json, '$.message.imageMessage.viewOnce') IS NOT 1
    AND json_type(message_json, '$.message.imageMessage.contextInfo.expiration') IS NULL
    AND json_type(message_json, '$.message.imageMessage.contextInfo.ephemeralSettingTimestamp') IS NULL THEN 'image'
  WHEN json_type(message_json, '$.message.videoMessage')='object'
    AND json_extract(message_json, '$.message.videoMessage.viewOnce') IS NOT 1
    AND json_type(message_json, '$.message.videoMessage.contextInfo.expiration') IS NULL
    AND json_type(message_json, '$.message.videoMessage.contextInfo.ephemeralSettingTimestamp') IS NULL THEN 'video'
  WHEN json_type(message_json, '$.message.documentMessage')='object'
    AND json_extract(message_json, '$.message.documentMessage.viewOnce') IS NOT 1
    AND json_type(message_json, '$.message.documentMessage.contextInfo.expiration') IS NULL
    AND json_type(message_json, '$.message.documentMessage.contextInfo.ephemeralSettingTimestamp') IS NULL THEN 'document'
  WHEN json_type(message_json, '$.message.audioMessage')='object'
    AND json_extract(message_json, '$.message.audioMessage.viewOnce') IS NOT 1
    AND json_type(message_json, '$.message.audioMessage.contextInfo.expiration') IS NULL
    AND json_type(message_json, '$.message.audioMessage.contextInfo.ephemeralSettingTimestamp') IS NULL THEN 'audio'
  ELSE NULL END ELSE NULL END`;
const boundedJsonText = (path: string, max: number) => `CASE
  WHEN json_type(message_json, '${path}')='text'
    AND length(CAST(json_extract(message_json, '${path}') AS BLOB))<=${max}
  THEN json_extract(message_json, '${path}') ELSE '' END`;
const attachmentName = `CASE (${attachmentType})
  WHEN 'document' THEN ${boundedJsonText("$.message.documentMessage.fileName", 512)}
  WHEN 'video' THEN ${boundedJsonText("$.message.videoMessage.fileName", 512)}
  WHEN 'audio' THEN ${boundedJsonText("$.message.audioMessage.fileName", 512)}
  ELSE '' END`;
const attachmentCaption = `CASE (${attachmentType})
  WHEN 'image' THEN ${boundedJsonText("$.message.imageMessage.caption", 8192)}
  WHEN 'video' THEN ${boundedJsonText("$.message.videoMessage.caption", 8192)}
  WHEN 'document' THEN ${boundedJsonText("$.message.documentMessage.caption", 8192)}
  ELSE '' END`;
const attachmentSelect = `
  SELECT account_id,chat_jid,message_id,participant_jid,${attachmentType},
    ${attachmentName},${attachmentCaption}
  FROM messages WHERE tombstone_scope IS NULL AND length(CAST(message_json AS BLOB))<=24000
    AND (${attachmentType}) IS NOT NULL
`;
const attachmentInsert = `
  INSERT INTO attachment_fts(account_id,chat_jid,message_id,participant_jid,media_type,filename,caption)
  ${attachmentSelect} AND account_id=NEW.account_id AND chat_jid=NEW.chat_jid
    AND message_id=NEW.message_id AND participant_jid=NEW.participant_jid;
`;
const boundedColumn = (column: string, max: number) =>
  `CASE WHEN length(CAST(${column} AS BLOB))<=${max} THEN COALESCE(${column},'') ELSE '' END`;
const chatSearchText = `jid || ' ' || ${boundedColumn("name", 512)}`;
const contactSearchText = `jid || ' ' || ${boundedColumn("name", 512)} || ' ' ||
  ${boundedColumn("notify", 512)} || ' ' || ${boundedColumn("username", 512)}`;
const fastMessageInsert = `
  INSERT INTO message_fts(rowid,account_id,chat_jid,message_id,participant_jid,body)
  SELECT rowid,account_id,chat_jid,message_id,participant_jid,${plainMessageText}
  FROM messages WHERE rowid=NEW.rowid AND tombstone_scope IS NULL
    AND length(CAST(message_json AS BLOB))<=24000
    AND length(CAST((${plainMessageText}) AS BLOB)) BETWEEN 1 AND 8192;
`;
const fastAttachmentInsert = `
  INSERT INTO attachment_fts(rowid,account_id,chat_jid,message_id,participant_jid,media_type,filename,caption)
  SELECT rowid,account_id,chat_jid,message_id,participant_jid,${attachmentType},${attachmentName},${attachmentCaption}
  FROM messages WHERE rowid=NEW.rowid AND tombstone_scope IS NULL
    AND length(CAST(message_json AS BLOB))<=24000 AND (${attachmentType}) IS NOT NULL;
`;
const messageIdentityChanged = `OLD.rowid IS NOT NEW.rowid OR OLD.account_id IS NOT NEW.account_id OR
  OLD.chat_jid IS NOT NEW.chat_jid OR OLD.message_id IS NOT NEW.message_id OR
  OLD.participant_jid IS NOT NEW.participant_jid OR
  OLD.tombstone_scope IS NOT NEW.tombstone_scope`;
const oldExpression = (value: string) => value.replaceAll("message_json", "OLD.message_json");
const newExpression = (value: string) => value.replaceAll("message_json", "NEW.message_json");
const sizeEligibilityChanged = `(
  CASE WHEN length(CAST(OLD.message_json AS BLOB))<=24000 THEN 1 ELSE 0 END
  IS NOT CASE WHEN length(CAST(NEW.message_json AS BLOB))<=24000 THEN 1 ELSE 0 END
)`;
const messageIndexChanged = `${messageIdentityChanged} OR ${sizeEligibilityChanged}
  OR (${oldExpression(plainMessageText)}) IS NOT (${newExpression(plainMessageText)})`;
const attachmentIndexChanged = `${messageIdentityChanged} OR ${sizeEligibilityChanged}
  OR (${oldExpression(attachmentType)}) IS NOT (${newExpression(attachmentType)})
  OR (${oldExpression(attachmentName)}) IS NOT (${newExpression(attachmentName)})
  OR (${oldExpression(attachmentCaption)}) IS NOT (${newExpression(attachmentCaption)})`;
const chatIndexChanged = `OLD.account_id IS NOT NEW.account_id OR OLD.jid IS NOT NEW.jid OR OLD.name IS NOT NEW.name`;
const contactIndexChanged = `${chatIndexChanged} OR OLD.notify IS NOT NEW.notify OR OLD.username IS NOT NEW.username`;
const conversationTrigger = (
  table: "chats" | "contacts",
  source: "chat" | "contact",
  body: string,
  changed: string,
) => `
  CREATE TRIGGER conversation_${table}_insert AFTER INSERT ON ${table} BEGIN
    INSERT INTO conversation_search_keys(account_id,source,jid)
      SELECT account_id,'${source}',jid FROM ${table}
      WHERE rowid=NEW.rowid AND length(CAST(jid AS BLOB))<=255;
    INSERT INTO conversation_fts(rowid,account_id,source,jid,body)
      SELECT (SELECT id FROM conversation_search_keys k WHERE k.account_id=${table}.account_id
        AND k.source='${source}' AND k.jid=${table}.jid),
        account_id,'${source}',jid,${body} FROM ${table}
      WHERE rowid=NEW.rowid AND length(CAST(jid AS BLOB))<=255;
  END;
  CREATE TRIGGER conversation_${table}_update AFTER UPDATE ON ${table} WHEN ${changed} BEGIN
    DELETE FROM conversation_fts WHERE rowid=(SELECT id FROM conversation_search_keys
      WHERE account_id=OLD.account_id AND source='${source}' AND jid=OLD.jid);
    DELETE FROM conversation_search_keys WHERE account_id=OLD.account_id AND source='${source}' AND jid=OLD.jid;
    INSERT INTO conversation_search_keys(account_id,source,jid)
      SELECT account_id,'${source}',jid FROM ${table}
      WHERE rowid=NEW.rowid AND length(CAST(jid AS BLOB))<=255;
    INSERT INTO conversation_fts(rowid,account_id,source,jid,body)
      SELECT (SELECT id FROM conversation_search_keys k WHERE k.account_id=${table}.account_id
        AND k.source='${source}' AND k.jid=${table}.jid),
        account_id,'${source}',jid,${body} FROM ${table}
      WHERE rowid=NEW.rowid AND length(CAST(jid AS BLOB))<=255;
  END;
  CREATE TRIGGER conversation_${table}_delete AFTER DELETE ON ${table} BEGIN
    DELETE FROM conversation_fts WHERE rowid=(SELECT id FROM conversation_search_keys
      WHERE account_id=OLD.account_id AND source='${source}' AND jid=OLD.jid);
    DELETE FROM conversation_search_keys WHERE account_id=OLD.account_id AND source='${source}' AND jid=OLD.jid;
  END;
`;

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "auth_state_and_account",
    sql: `
      CREATE TABLE accounts (
        account_id TEXT PRIMARY KEY,
        me_jid TEXT,
        me_lid TEXT,
        connection_state TEXT NOT NULL DEFAULT 'disconnected'
          CHECK (connection_state IN ('disconnected','connecting','qr','open','reconnecting','logged_out','error')),
        connection_updated_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE auth_creds (
        account_id TEXT PRIMARY KEY REFERENCES accounts(account_id) ON DELETE CASCADE,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE signal_keys (
        account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        id TEXT NOT NULL,
        value_json TEXT NOT NULL,
        PRIMARY KEY (account_id, type, id)
      );
      CREATE INDEX signal_keys_type ON signal_keys(account_id, type);

      CREATE TABLE chats (
        account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
        jid TEXT NOT NULL,
        name TEXT,
        archived INTEGER NOT NULL DEFAULT 0,
        unread_count INTEGER,
        last_message_timestamp INTEGER,
        raw_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (account_id, jid)
      );

      CREATE TABLE contacts (
        account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
        jid TEXT NOT NULL,
        lid TEXT,
        phone_number TEXT,
        name TEXT,
        notify TEXT,
        username TEXT,
        raw_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (account_id, jid)
      );
      CREATE INDEX contacts_phone ON contacts(account_id, phone_number);
      CREATE INDEX contacts_lid ON contacts(account_id, lid);

      CREATE TABLE messages (
        account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
        chat_jid TEXT NOT NULL,
        message_id TEXT NOT NULL,
        participant_jid TEXT NOT NULL DEFAULT '',
        from_me INTEGER NOT NULL DEFAULT 0,
        timestamp_ms INTEGER,
        status INTEGER,
        message_json TEXT,
        tombstone_scope TEXT CHECK (tombstone_scope IN ('local','everyone','chat')),
        tombstone_at TEXT,
        provenance TEXT NOT NULL DEFAULT 'event'
          CHECK (provenance IN ('event','history','history_request')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (account_id, chat_jid, message_id, participant_jid)
      );
      CREATE INDEX messages_chat_time ON messages(account_id, chat_jid, timestamp_ms DESC, message_id);

      CREATE TABLE message_receipts (
        account_id TEXT NOT NULL,
        chat_jid TEXT NOT NULL,
        message_id TEXT NOT NULL,
        participant_jid TEXT NOT NULL DEFAULT '',
        receipt_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (account_id, chat_jid, message_id, participant_jid)
      );

      CREATE TABLE sync_coverage (
        account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
        sync_type TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('in_progress','complete','paused','error')),
        explicit INTEGER NOT NULL DEFAULT 0,
        progress INTEGER,
        started_at TEXT,
        completed_at TEXT,
        gap_json TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (account_id, sync_type)
      );

      CREATE TABLE event_ingestion (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
        event_type TEXT NOT NULL,
        entity_key TEXT,
        provenance TEXT NOT NULL CHECK (provenance IN ('event','history','history_request')),
        occurred_at TEXT NOT NULL
      );
      CREATE INDEX event_ingestion_account ON event_ingestion(account_id, sequence);
    `,
  },
  {
    version: 2,
    name: "local_action_approvals",
    sql: `
      CREATE TABLE action_approvals (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
        account_identity TEXT NOT NULL,
        action TEXT NOT NULL,
        recipient TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        digest TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending','approved','rejected','consumed')),
        created_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        decided_at_ms INTEGER,
        consumed_at_ms INTEGER
      );
      CREATE INDEX action_approvals_account ON action_approvals(account_id, state);
      CREATE TABLE action_approval_audit (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        approval_id TEXT NOT NULL,
        account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
        action TEXT NOT NULL,
        event TEXT NOT NULL,
        occurred_at_ms INTEGER NOT NULL
      );
    `,
  },
  {
    version: 3,
    name: "local_message_fts",
    sql: `
      CREATE VIRTUAL TABLE message_fts USING fts5(
        account_id UNINDEXED, chat_jid UNINDEXED, message_id UNINDEXED,
        participant_jid UNINDEXED, body, tokenize='unicode61'
      );
      CREATE TRIGGER message_fts_insert AFTER INSERT ON messages BEGIN
        ${searchInsert}
      END;
      CREATE TRIGGER message_fts_update AFTER UPDATE ON messages BEGIN
        DELETE FROM message_fts WHERE account_id=OLD.account_id AND chat_jid=OLD.chat_jid
          AND message_id=OLD.message_id AND participant_jid=OLD.participant_jid;
        ${searchInsert}
      END;
      CREATE TRIGGER message_fts_delete AFTER DELETE ON messages BEGIN
        DELETE FROM message_fts WHERE account_id=OLD.account_id AND chat_jid=OLD.chat_jid
          AND message_id=OLD.message_id AND participant_jid=OLD.participant_jid;
      END;
      INSERT INTO message_fts(account_id,chat_jid,message_id,participant_jid,body)
      SELECT account_id,chat_jid,message_id,participant_jid,${plainMessageText}
      FROM messages
      WHERE tombstone_scope IS NULL AND length(CAST(message_json AS BLOB))<=24000
        AND length(CAST((${plainMessageText}) AS BLOB)) BETWEEN 1 AND 8192;
    `,
  },
  {
    version: 4,
    name: "local_attachment_conversation_fts",
    sql: `
      CREATE VIRTUAL TABLE attachment_fts USING fts5(
        account_id UNINDEXED,chat_jid UNINDEXED,message_id UNINDEXED,participant_jid UNINDEXED,
        media_type UNINDEXED,filename,caption,tokenize='unicode61'
      );
      CREATE TRIGGER attachment_fts_insert AFTER INSERT ON messages BEGIN
        ${attachmentInsert}
      END;
      CREATE TRIGGER attachment_fts_update AFTER UPDATE ON messages BEGIN
        DELETE FROM attachment_fts WHERE account_id=OLD.account_id AND chat_jid=OLD.chat_jid
          AND message_id=OLD.message_id AND participant_jid=OLD.participant_jid;
        ${attachmentInsert}
      END;
      CREATE TRIGGER attachment_fts_delete AFTER DELETE ON messages BEGIN
        DELETE FROM attachment_fts WHERE account_id=OLD.account_id AND chat_jid=OLD.chat_jid
          AND message_id=OLD.message_id AND participant_jid=OLD.participant_jid;
      END;
      INSERT INTO attachment_fts(account_id,chat_jid,message_id,participant_jid,media_type,filename,caption)
      ${attachmentSelect};

      CREATE VIRTUAL TABLE conversation_fts USING fts5(
        account_id UNINDEXED,source UNINDEXED,jid UNINDEXED,body,tokenize='unicode61'
      );
      CREATE TRIGGER conversation_chats_insert AFTER INSERT ON chats BEGIN
        INSERT INTO conversation_fts(account_id,source,jid,body)
          SELECT account_id,'chat',jid,${chatSearchText} FROM chats
          WHERE account_id=NEW.account_id AND jid=NEW.jid AND length(CAST(jid AS BLOB))<=255;
      END;
      CREATE TRIGGER conversation_chats_update AFTER UPDATE ON chats BEGIN
        DELETE FROM conversation_fts WHERE account_id=OLD.account_id AND source='chat' AND jid=OLD.jid;
        INSERT INTO conversation_fts(account_id,source,jid,body)
          SELECT account_id,'chat',jid,${chatSearchText} FROM chats
          WHERE account_id=NEW.account_id AND jid=NEW.jid AND length(CAST(jid AS BLOB))<=255;
      END;
      CREATE TRIGGER conversation_chats_delete AFTER DELETE ON chats BEGIN
        DELETE FROM conversation_fts WHERE account_id=OLD.account_id AND source='chat' AND jid=OLD.jid;
      END;
      CREATE TRIGGER conversation_contacts_insert AFTER INSERT ON contacts BEGIN
        INSERT INTO conversation_fts(account_id,source,jid,body)
          SELECT account_id,'contact',jid,${contactSearchText} FROM contacts
          WHERE account_id=NEW.account_id AND jid=NEW.jid AND length(CAST(jid AS BLOB))<=255;
      END;
      CREATE TRIGGER conversation_contacts_update AFTER UPDATE ON contacts BEGIN
        DELETE FROM conversation_fts WHERE account_id=OLD.account_id AND source='contact' AND jid=OLD.jid;
        INSERT INTO conversation_fts(account_id,source,jid,body)
          SELECT account_id,'contact',jid,${contactSearchText} FROM contacts
          WHERE account_id=NEW.account_id AND jid=NEW.jid AND length(CAST(jid AS BLOB))<=255;
      END;
      CREATE TRIGGER conversation_contacts_delete AFTER DELETE ON contacts BEGIN
        DELETE FROM conversation_fts WHERE account_id=OLD.account_id AND source='contact' AND jid=OLD.jid;
      END;
      INSERT INTO conversation_fts(account_id,source,jid,body)
        SELECT account_id,'chat',jid,${chatSearchText} FROM chats WHERE length(CAST(jid AS BLOB))<=255;
      INSERT INTO conversation_fts(account_id,source,jid,body)
        SELECT account_id,'contact',jid,${contactSearchText} FROM contacts WHERE length(CAST(jid AS BLOB))<=255;
    `,
  },
  {
    version: 5,
    name: "exclude_disappearing_search_content",
    sql: `
      DROP TRIGGER message_fts_insert;
      DROP TRIGGER message_fts_update;
      DROP TRIGGER message_fts_delete;
      DROP TRIGGER attachment_fts_insert;
      DROP TRIGGER attachment_fts_update;
      DROP TRIGGER attachment_fts_delete;
      DELETE FROM message_fts;
      DELETE FROM attachment_fts;
      CREATE TRIGGER message_fts_insert AFTER INSERT ON messages BEGIN ${searchInsert} END;
      CREATE TRIGGER message_fts_update AFTER UPDATE ON messages BEGIN
        DELETE FROM message_fts WHERE account_id=OLD.account_id AND chat_jid=OLD.chat_jid
          AND message_id=OLD.message_id AND participant_jid=OLD.participant_jid;
        ${searchInsert}
      END;
      CREATE TRIGGER message_fts_delete AFTER DELETE ON messages BEGIN
        DELETE FROM message_fts WHERE account_id=OLD.account_id AND chat_jid=OLD.chat_jid
          AND message_id=OLD.message_id AND participant_jid=OLD.participant_jid;
      END;
      CREATE TRIGGER attachment_fts_insert AFTER INSERT ON messages BEGIN ${attachmentInsert} END;
      CREATE TRIGGER attachment_fts_update AFTER UPDATE ON messages BEGIN
        DELETE FROM attachment_fts WHERE account_id=OLD.account_id AND chat_jid=OLD.chat_jid
          AND message_id=OLD.message_id AND participant_jid=OLD.participant_jid;
        ${attachmentInsert}
      END;
      CREATE TRIGGER attachment_fts_delete AFTER DELETE ON messages BEGIN
        DELETE FROM attachment_fts WHERE account_id=OLD.account_id AND chat_jid=OLD.chat_jid
          AND message_id=OLD.message_id AND participant_jid=OLD.participant_jid;
      END;
      INSERT INTO message_fts(account_id,chat_jid,message_id,participant_jid,body)
      SELECT account_id,chat_jid,message_id,participant_jid,${plainMessageText}
      FROM messages WHERE tombstone_scope IS NULL AND length(CAST(message_json AS BLOB))<=24000
        AND length(CAST((${plainMessageText}) AS BLOB)) BETWEEN 1 AND 8192;
      INSERT INTO attachment_fts(account_id,chat_jid,message_id,participant_jid,media_type,filename,caption)
      ${attachmentSelect};
    `,
  },
  {
    version: 6,
    name: "indexed_fts_write_keys",
    sql: `
      DROP TRIGGER message_fts_insert;
      DROP TRIGGER message_fts_update;
      DROP TRIGGER message_fts_delete;
      DROP TRIGGER attachment_fts_insert;
      DROP TRIGGER attachment_fts_update;
      DROP TRIGGER attachment_fts_delete;
      DROP TRIGGER conversation_chats_insert;
      DROP TRIGGER conversation_chats_update;
      DROP TRIGGER conversation_chats_delete;
      DROP TRIGGER conversation_contacts_insert;
      DROP TRIGGER conversation_contacts_update;
      DROP TRIGGER conversation_contacts_delete;
      DELETE FROM message_fts;
      DELETE FROM attachment_fts;
      DELETE FROM conversation_fts;
      CREATE TABLE conversation_search_keys (
        id INTEGER PRIMARY KEY,
        account_id TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('chat','contact')),
        jid TEXT NOT NULL,
        UNIQUE(account_id,source,jid)
      );
      CREATE TRIGGER message_fts_insert AFTER INSERT ON messages BEGIN ${fastMessageInsert} END;
      CREATE TRIGGER message_fts_update AFTER UPDATE ON messages WHEN ${messageIndexChanged} BEGIN
        DELETE FROM message_fts WHERE rowid=OLD.rowid;
        ${fastMessageInsert}
      END;
      CREATE TRIGGER message_fts_delete AFTER DELETE ON messages BEGIN
        DELETE FROM message_fts WHERE rowid=OLD.rowid;
      END;
      CREATE TRIGGER attachment_fts_insert AFTER INSERT ON messages BEGIN ${fastAttachmentInsert} END;
      CREATE TRIGGER attachment_fts_update AFTER UPDATE ON messages WHEN ${attachmentIndexChanged} BEGIN
        DELETE FROM attachment_fts WHERE rowid=OLD.rowid;
        ${fastAttachmentInsert}
      END;
      CREATE TRIGGER attachment_fts_delete AFTER DELETE ON messages BEGIN
        DELETE FROM attachment_fts WHERE rowid=OLD.rowid;
      END;
      ${conversationTrigger("chats", "chat", chatSearchText, chatIndexChanged)}
      ${conversationTrigger("contacts", "contact", contactSearchText, contactIndexChanged)}
      INSERT INTO message_fts(rowid,account_id,chat_jid,message_id,participant_jid,body)
        SELECT rowid,account_id,chat_jid,message_id,participant_jid,${plainMessageText}
        FROM messages WHERE tombstone_scope IS NULL AND length(CAST(message_json AS BLOB))<=24000
          AND length(CAST((${plainMessageText}) AS BLOB)) BETWEEN 1 AND 8192;
      INSERT INTO attachment_fts(rowid,account_id,chat_jid,message_id,participant_jid,media_type,filename,caption)
        SELECT rowid,account_id,chat_jid,message_id,participant_jid,${attachmentType},${attachmentName},${attachmentCaption}
        FROM messages WHERE tombstone_scope IS NULL AND length(CAST(message_json AS BLOB))<=24000
          AND (${attachmentType}) IS NOT NULL;
      INSERT INTO conversation_search_keys(account_id,source,jid)
        SELECT account_id,'chat',jid FROM chats WHERE length(CAST(jid AS BLOB))<=255;
      INSERT INTO conversation_search_keys(account_id,source,jid)
        SELECT account_id,'contact',jid FROM contacts WHERE length(CAST(jid AS BLOB))<=255;
      INSERT INTO conversation_fts(rowid,account_id,source,jid,body)
        SELECT (SELECT id FROM conversation_search_keys k WHERE k.account_id=chats.account_id
          AND k.source='chat' AND k.jid=chats.jid),account_id,'chat',jid,${chatSearchText}
        FROM chats WHERE length(CAST(jid AS BLOB))<=255;
      INSERT INTO conversation_fts(rowid,account_id,source,jid,body)
        SELECT (SELECT id FROM conversation_search_keys k WHERE k.account_id=contacts.account_id
          AND k.source='contact' AND k.jid=contacts.jid),account_id,'contact',jid,${contactSearchText}
        FROM contacts WHERE length(CAST(jid AS BLOB))<=255;
    `,
  },
  {
    version: 7,
    name: "local_voice_transcripts",
    sql: `
      CREATE TABLE voice_transcripts (
        account_id TEXT NOT NULL,
        chat_jid TEXT NOT NULL,
        message_id TEXT NOT NULL,
        participant_jid TEXT NOT NULL DEFAULT '',
        transcript TEXT NOT NULL CHECK(length(CAST(transcript AS BLOB))<=65536),
        language TEXT,
        model TEXT NOT NULL CHECK(length(CAST(model AS BLOB))<=128),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(account_id,chat_jid,message_id,participant_jid),
        FOREIGN KEY(account_id,chat_jid,message_id,participant_jid)
          REFERENCES messages(account_id,chat_jid,message_id,participant_jid) ON DELETE CASCADE
      );
      CREATE VIRTUAL TABLE voice_transcript_fts USING fts5(
        account_id UNINDEXED,chat_jid UNINDEXED,message_id UNINDEXED,
        participant_jid UNINDEXED,transcript,tokenize='unicode61'
      );
      CREATE TRIGGER voice_transcript_fts_insert AFTER INSERT ON voice_transcripts BEGIN
        INSERT INTO voice_transcript_fts(rowid,account_id,chat_jid,message_id,participant_jid,transcript)
        VALUES(NEW.rowid,NEW.account_id,NEW.chat_jid,NEW.message_id,NEW.participant_jid,NEW.transcript);
      END;
      CREATE TRIGGER voice_transcript_fts_update AFTER UPDATE ON voice_transcripts BEGIN
        DELETE FROM voice_transcript_fts WHERE rowid=OLD.rowid;
        INSERT INTO voice_transcript_fts(rowid,account_id,chat_jid,message_id,participant_jid,transcript)
        VALUES(NEW.rowid,NEW.account_id,NEW.chat_jid,NEW.message_id,NEW.participant_jid,NEW.transcript);
      END;
      CREATE TRIGGER voice_transcript_fts_delete AFTER DELETE ON voice_transcripts BEGIN
        DELETE FROM voice_transcript_fts WHERE rowid=OLD.rowid;
      END;
      CREATE TRIGGER voice_transcripts_message_tombstone AFTER UPDATE OF tombstone_scope ON messages
        WHEN NEW.tombstone_scope IS NOT NULL BEGIN
        DELETE FROM voice_transcripts
        WHERE account_id=OLD.account_id AND chat_jid=OLD.chat_jid
          AND message_id=OLD.message_id AND participant_jid=OLD.participant_jid;
      END;
    `,
  },
  {
    version: 8,
    name: "local_semantic_vectors",
    sql: `
      CREATE TABLE semantic_vectors (
        account_id TEXT NOT NULL,
        chat_jid TEXT NOT NULL,
        message_id TEXT NOT NULL,
        participant_jid TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL CHECK(length(CAST(model AS BLOB))<=128),
        text_sha256 TEXT NOT NULL CHECK(length(text_sha256)=64),
        dimensions INTEGER NOT NULL CHECK(dimensions BETWEEN 1 AND 65536),
        vector_json TEXT NOT NULL CHECK(length(CAST(vector_json AS BLOB))<=2097152),
        updated_at TEXT NOT NULL,
        PRIMARY KEY(account_id,chat_jid,message_id,participant_jid,model),
        FOREIGN KEY(account_id,chat_jid,message_id,participant_jid)
          REFERENCES messages(account_id,chat_jid,message_id,participant_jid) ON DELETE CASCADE
      );
      CREATE INDEX semantic_vectors_account_model
        ON semantic_vectors(account_id,model);
      CREATE TRIGGER semantic_vectors_message_tombstone AFTER UPDATE OF tombstone_scope ON messages
        WHEN NEW.tombstone_scope IS NOT NULL BEGIN
        DELETE FROM semantic_vectors
        WHERE account_id=OLD.account_id AND chat_jid=OLD.chat_jid
          AND message_id=OLD.message_id AND participant_jid=OLD.participant_jid;
      END;
    `,
  },
  {
    version: 9,
    name: "semantic_transcript_source",
    sql: `
      DROP TRIGGER semantic_vectors_message_tombstone;
      DROP INDEX semantic_vectors_account_model;
      ALTER TABLE semantic_vectors RENAME TO semantic_vectors_v8;
      CREATE TABLE semantic_vectors (
        account_id TEXT NOT NULL,
        chat_jid TEXT NOT NULL,
        message_id TEXT NOT NULL,
        participant_jid TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL CHECK(source IN ('message','transcript')),
        model TEXT NOT NULL CHECK(length(CAST(model AS BLOB))<=128),
        text_sha256 TEXT NOT NULL CHECK(length(text_sha256)=64),
        dimensions INTEGER NOT NULL CHECK(dimensions BETWEEN 1 AND 65536),
        vector_json TEXT NOT NULL CHECK(length(CAST(vector_json AS BLOB))<=2097152),
        updated_at TEXT NOT NULL,
        PRIMARY KEY(account_id,chat_jid,message_id,participant_jid,source,model),
        FOREIGN KEY(account_id,chat_jid,message_id,participant_jid)
          REFERENCES messages(account_id,chat_jid,message_id,participant_jid) ON DELETE CASCADE
      );
      INSERT INTO semantic_vectors(account_id,chat_jid,message_id,participant_jid,source,model,
        text_sha256,dimensions,vector_json,updated_at)
      SELECT account_id,chat_jid,message_id,participant_jid,'message',model,
        text_sha256,dimensions,vector_json,updated_at FROM semantic_vectors_v8;
      DROP TABLE semantic_vectors_v8;
      CREATE INDEX semantic_vectors_account_model ON semantic_vectors(account_id,model);
      CREATE TRIGGER semantic_vectors_message_tombstone AFTER UPDATE OF tombstone_scope ON messages
        WHEN NEW.tombstone_scope IS NOT NULL BEGIN
        DELETE FROM semantic_vectors
        WHERE account_id=OLD.account_id AND chat_jid=OLD.chat_jid
          AND message_id=OLD.message_id AND participant_jid=OLD.participant_jid;
      END;
      CREATE TRIGGER semantic_vectors_transcript_delete AFTER DELETE ON voice_transcripts BEGIN
        DELETE FROM semantic_vectors
        WHERE account_id=OLD.account_id AND chat_jid=OLD.chat_jid
          AND message_id=OLD.message_id AND participant_jid=OLD.participant_jid
          AND source='transcript';
      END;
    `,
  },
  {
    version: 10,
    name: "semantic_backend_provenance",
    sql: `
      CREATE TABLE semantic_embedding_models (
        account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
        model_key TEXT NOT NULL CHECK(length(CAST(model_key AS BLOB))<=128),
        backend_id TEXT NOT NULL CHECK(length(CAST(backend_id AS BLOB))<=128),
        backend_version TEXT NOT NULL CHECK(length(CAST(backend_version AS BLOB))<=128),
        model TEXT NOT NULL CHECK(length(CAST(model AS BLOB))<=128),
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        PRIMARY KEY(account_id,model_key)
      );
      INSERT INTO semantic_embedding_models(
        account_id,model_key,backend_id,backend_version,model,first_seen_at,last_seen_at
      )
      SELECT account_id,model,'legacy','unknown',model,
        MIN(updated_at),MAX(updated_at)
      FROM semantic_vectors GROUP BY account_id,model;
      CREATE INDEX semantic_embedding_models_account
        ON semantic_embedding_models(account_id,backend_id,model);
    `,
  },
  {
    version: 11,
    name: "restored_account_quarantine",
    sql: `
      CREATE TABLE restored_account_quarantine (
        account_id TEXT PRIMARY KEY REFERENCES accounts(account_id) ON DELETE CASCADE
      );
    `,
  },
  {
    version: 12,
    name: "restore_expected_identity",
    sql: `
      ALTER TABLE restored_account_quarantine ADD COLUMN expected_jid TEXT;
      ALTER TABLE restored_account_quarantine ADD COLUMN expected_lid TEXT;
    `,
  },
  {
    version: 13,
    name: "messages_account_time",
    sql: `
      CREATE INDEX messages_account_time
      ON messages(account_id, timestamp_ms DESC, chat_jid, message_id, participant_jid)
      WHERE timestamp_ms IS NOT NULL AND tombstone_scope IS NULL
        AND chat_jid <> 'status@broadcast';
    `,
  },
  {
    version: 14,
    name: "nonexpiring_action_approvals",
    sql: `
      INSERT INTO action_approval_audit(approval_id,account_id,action,event,occurred_at_ms)
      SELECT id,account_id,action,'expired_on_upgrade',CAST(unixepoch('subsec') * 1000 AS INTEGER)
      FROM action_approvals
      WHERE state IN ('pending','approved')
        AND expires_at_ms <= CAST(unixepoch('subsec') * 1000 AS INTEGER);
      UPDATE action_approvals SET state='rejected'
      WHERE state IN ('pending','approved')
        AND expires_at_ms <= CAST(unixepoch('subsec') * 1000 AS INTEGER);
    `,
  },
  {
    version: 15,
    name: "ensure_messages_account_time",
    sql: `
      CREATE INDEX IF NOT EXISTS messages_account_time
      ON messages(account_id, timestamp_ms DESC, chat_jid, message_id, participant_jid)
      WHERE timestamp_ms IS NOT NULL AND tombstone_scope IS NULL
        AND chat_jid <> 'status@broadcast';
    `,
  },
];

/** Apply each numbered migration atomically and refuse unknown future schemas. */
export function applyMigrations(db: Database, now: () => Date = () => new Date()): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )
  `);
  const current = db
    .query("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations")
    .get() as { version: number } | null;
  const currentVersion = current?.version ?? 0;
  const latestVersion = MIGRATIONS.at(-1)?.version ?? 0;
  if (currentVersion > latestVersion) {
    throw new AppError(ERROR_CODES.UNAVAILABLE, "Database schema is newer than this application", {
      details: { currentVersion, latestVersion },
    });
  }

  for (const migration of MIGRATIONS) {
    if (migration.version <= currentVersion) continue;
    db.transaction(() => {
      db.exec(migration.sql);
      db.query("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)").run(
        migration.version,
        migration.name,
        now().toISOString(),
      );
    })();
  }
}
