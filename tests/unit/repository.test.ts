import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { initAuthCreds } from "@whiskeysockets/baileys";
import { applyMigrations } from "../../src/storage/migrations";
import { WhatsAppRepository } from "../../src/storage/repository";
import { createAuthState } from "../../src/whatsapp/auth-state";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    try {
      db.close();
    } catch {
      // Already closed by a failing test.
    }
  }
});

function createRepository(): WhatsAppRepository {
  const db = new Database(":memory:");
  databases.push(db);
  return new WhatsAppRepository(db, "test-account");
}

describe("WhatsAppRepository", () => {
  test("indexes decimal-string message timestamps and rejects unsafe values", () => {
    const repository = createRepository();
    for (const [id, timestamp] of [
      ["valid", "1796754359"],
      ["invalid", "999999999999999999999999"],
    ] as const) {
      repository.saveMessage(
        {
          key: { remoteJid: "123@s.whatsapp.net", id, fromMe: true },
          messageTimestamp: timestamp,
          message: { conversation: "fixture" },
        },
        "event",
      );
    }
    expect(
      repository.db.query("SELECT timestamp_ms FROM messages WHERE message_id=?").get("valid"),
    ).toEqual({ timestamp_ms: 1796754359000 });
    expect(
      repository.db.query("SELECT timestamp_ms FROM messages WHERE message_id=?").get("invalid"),
    ).toEqual({ timestamp_ms: null });
  });
  test("migrations apply once and are forward-compatible", () => {
    const repository = createRepository();
    expect(repository.db.query("SELECT version FROM schema_migrations").all()).toEqual([
      { version: 1 },
      { version: 2 },
      { version: 3 },
      { version: 4 },
      { version: 5 },
      { version: 6 },
      { version: 7 },
      { version: 8 },
      { version: 9 },
      { version: 10 },
      { version: 11 },
      { version: 12 },
      { version: 13 },
      { version: 14 },
      { version: 15 },
    ]);
    new WhatsAppRepository(repository.db, "test-account");
    expect(repository.db.query("SELECT count(*) AS n FROM schema_migrations").get()).toEqual({
      n: 15,
    });
  });

  test("migration 9 preserves indexed message vectors from a populated v8 database", () => {
    const repository = createRepository();
    repository.saveMessage(
      {
        key: { remoteJid: "123@s.whatsapp.net", id: "migrated", fromMe: false },
        message: { conversation: "migration fixture" },
      },
      "event",
    );
    const db = repository.db;
    db.exec(`
      DROP INDEX messages_account_time;
      DROP TABLE restored_account_quarantine;
      DROP TABLE semantic_embedding_models;
      DROP TRIGGER semantic_vectors_transcript_delete;
      DROP TRIGGER semantic_vectors_message_tombstone;
      DROP INDEX semantic_vectors_account_model;
      DROP TABLE semantic_vectors;
      CREATE TABLE semantic_vectors (
        account_id TEXT NOT NULL, chat_jid TEXT NOT NULL, message_id TEXT NOT NULL,
        participant_jid TEXT NOT NULL DEFAULT '', model TEXT NOT NULL,
        text_sha256 TEXT NOT NULL, dimensions INTEGER NOT NULL, vector_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(account_id,chat_jid,message_id,participant_jid,model),
        FOREIGN KEY(account_id,chat_jid,message_id,participant_jid)
          REFERENCES messages(account_id,chat_jid,message_id,participant_jid) ON DELETE CASCADE
      );
      CREATE INDEX semantic_vectors_account_model ON semantic_vectors(account_id,model);
      CREATE TRIGGER semantic_vectors_message_tombstone AFTER UPDATE OF tombstone_scope ON messages
        WHEN NEW.tombstone_scope IS NOT NULL BEGIN
        DELETE FROM semantic_vectors WHERE account_id=OLD.account_id
          AND chat_jid=OLD.chat_jid AND message_id=OLD.message_id
          AND participant_jid=OLD.participant_jid;
      END;
    `);
    db.query(
      `INSERT INTO semantic_vectors(account_id,chat_jid,message_id,participant_jid,model,
        text_sha256,dimensions,vector_json,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`,
    ).run(
      repository.accountId,
      "123@s.whatsapp.net",
      "migrated",
      "",
      "model-v8",
      "a".repeat(64),
      2,
      "[0.25,0.75]",
      new Date(0).toISOString(),
    );
    db.query("DELETE FROM schema_migrations WHERE version>=9").run();

    applyMigrations(db);

    expect(
      db
        .query(
          `SELECT source,model,text_sha256,dimensions,vector_json FROM semantic_vectors
           WHERE account_id=? AND message_id='migrated'`,
        )
        .get(repository.accountId),
    ).toEqual({
      source: "message",
      model: "model-v8",
      text_sha256: "a".repeat(64),
      dimensions: 2,
      vector_json: "[0.25,0.75]",
    });
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(
      db
        .query(
          `SELECT backend_id,backend_version,model FROM semantic_embedding_models
           WHERE account_id=? AND model='model-v8'`,
        )
        .get(repository.accountId),
    ).toEqual({ backend_id: "legacy", backend_version: "unknown", model: "model-v8" });
  });

  test("migration 10 rolls back partial provenance schema on failure and can retry", () => {
    const repository = createRepository();
    const db = repository.db;
    db.exec(
      "DROP INDEX messages_account_time; DROP TABLE restored_account_quarantine; DROP TABLE semantic_embedding_models",
    );
    db.query("DELETE FROM schema_migrations WHERE version>=10").run();
    // Simulate an incompatible pre-existing object that makes migration 10 fail.
    db.exec("CREATE TABLE semantic_embedding_models (conflict TEXT)");

    expect(() => applyMigrations(db)).toThrow();
    expect(
      db.query("SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1").get(),
    ).toEqual({ version: 9 });
    expect(db.query("PRAGMA table_info(semantic_embedding_models)").all()).toEqual([
      expect.objectContaining({ name: "conflict" }),
    ]);
    expect(
      db
        .query(
          "SELECT name FROM sqlite_master WHERE type='index' AND name='semantic_embedding_models_account'",
        )
        .get(),
    ).toBeNull();

    db.exec("DROP TABLE semantic_embedding_models");
    applyMigrations(db);
    expect(
      db.query("SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1").get(),
    ).toEqual({ version: 15 });
    expect(
      db
        .query(
          "SELECT name FROM sqlite_master WHERE type='index' AND name='semantic_embedding_models_account'",
        )
        .get(),
    ).toEqual({ name: "semantic_embedding_models_account" });
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  test("persists Baileys auth creds and Uint8Array key values", async () => {
    const repository = createRepository();
    repository.saveCreds(initAuthCreds());
    const auth = createAuthState(repository);
    await auth.state.keys.set({
      session: { "peer.1": new Uint8Array([1, 2, 255]) },
      "identity-key": { identity: new Uint8Array([4, 5, 6]) },
    });
    const read = await auth.state.keys.get("session", ["peer.1"]);
    expect(read["peer.1"]).toBeInstanceOf(Uint8Array);
    expect(Array.from(read["peer.1"] as Uint8Array)).toEqual([1, 2, 255]);
    const listIds = auth.state.keys.listIds;
    const list = auth.state.keys.list;
    expect(listIds).toBeDefined();
    expect(list).toBeDefined();
    if (!listIds || !list) throw new Error("key enumeration not implemented");
    expect(await Array.fromAsync(listIds("session"))).toEqual(["peer.1"]);
    const pairs = await Array.fromAsync(list("session"));
    expect(pairs[0]?.[0]).toBe("peer.1");
    expect(Array.from(pairs[0]?.[1] as Uint8Array)).toEqual([1, 2, 255]);
  });

  test("deletes auth key values transactionally", async () => {
    const repository = createRepository();
    repository.saveCreds(initAuthCreds());
    const auth = createAuthState(repository);
    await auth.state.keys.set({ session: { "peer.1": new Uint8Array([1]) } });
    await auth.state.keys.set({ session: { "peer.1": null } });
    expect(await auth.state.keys.get("session", ["peer.1"])).toEqual({});
  });

  test("rehydrates app-state keys consistently for lookup and enumeration", async () => {
    const repository = createRepository();
    repository.saveCreds(initAuthCreds());
    const auth = createAuthState(repository);
    await auth.state.keys.set({
      "app-state-sync-key": {
        fixture: { keyData: new Uint8Array([1, 2, 3]), timestamp: 42 },
      },
    });
    const read = await auth.state.keys.get("app-state-sync-key", ["fixture"]);
    const list = auth.state.keys.list;
    if (!list) throw new Error("key enumeration not implemented");
    const pairs = await Array.fromAsync(list("app-state-sync-key"));
    expect(read.fixture?.constructor.name).toBe("AppStateSyncKeyData");
    expect(pairs[0]?.[1]?.constructor.name).toBe("AppStateSyncKeyData");
    expect(Array.from(read.fixture?.keyData ?? [])).toEqual([1, 2, 3]);
    expect(Array.from(pairs[0]?.[1]?.keyData ?? [])).toEqual([1, 2, 3]);
  });

  test("deduplicates messages and preserves tombstones against replay", () => {
    const repository = createRepository();
    const message = {
      key: { remoteJid: "123@s.whatsapp.net", id: "m1", fromMe: false },
      messageTimestamp: 1_700_000_000,
      message: { conversation: "private body" },
    };
    expect(repository.saveMessage(message, "event")).toBe(true);
    expect(repository.saveMessage(message, "event")).toBe(false);
    repository.tombstoneMessage(message.key, "everyone");
    expect(repository.saveMessage(message, "history")).toBe(false);
    const row = repository.db
      .query("SELECT message_json,tombstone_scope,timestamp_ms FROM messages WHERE message_id='m1'")
      .get() as { message_json: string | null; tombstone_scope: string; timestamp_ms: number };
    expect(row.message_json).toBeNull();
    expect(row.tombstone_scope).toBe("everyone");
    expect(row.timestamp_ms).toBe(1_700_000_000_000);
  });

  test("records connection identity and sync coverage", () => {
    const repository = createRepository();
    repository.setConnectionState("open", "123@s.whatsapp.net", "abc@lid");
    expect(repository.getConnectionState()).toBe("open");
    expect(repository.getIdentity()).toEqual({
      meJid: "123@s.whatsapp.net",
      meLid: "abc@lid",
    });
    repository.setSyncCoverage({
      syncType: "INITIAL",
      status: "complete",
      explicit: true,
      progress: 100,
    });
    expect(repository.listSyncCoverage()[0]).toMatchObject({
      syncType: "INITIAL",
      status: "complete",
      explicit: 1,
      progress: 100,
    });
  });
});
