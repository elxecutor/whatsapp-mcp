import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { MIGRATIONS } from "../../src/storage/migrations";
import { WhatsAppRepository } from "../../src/storage/repository";

describe("transactional message FTS", () => {
  test("migration backfills old account data without indexing tombstones", () => {
    const db = new Database(":memory:");
    try {
      db.exec(
        "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)",
      );
      for (const migration of MIGRATIONS.slice(0, 2)) {
        db.exec(migration.sql);
        db.query("INSERT INTO schema_migrations VALUES(?,?,?)").run(
          migration.version,
          migration.name,
          "2026-01-01",
        );
      }
      db.query(
        "INSERT INTO accounts(account_id,connection_updated_at,created_at,updated_at) VALUES(?,?,?,?)",
      ).run("old", "2026-01-01", "2026-01-01", "2026-01-01");
      db.query(`INSERT INTO messages(account_id,chat_jid,message_id,participant_jid,from_me,message_json,provenance,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(
        "old",
        "123@s.whatsapp.net",
        "id",
        "",
        0,
        JSON.stringify({ message: { conversation: "backfill fixture" } }),
        "history",
        "2026-01-01",
        "2026-01-01",
      );
      new WhatsAppRepository(db, "old");
      expect(
        db.query("SELECT body FROM message_fts WHERE message_fts MATCH ?").all('"backfill"'),
      ).toEqual([{ body: "backfill fixture" }]);
    } finally {
      db.close();
    }
  });
  test("indexes ordinary text and removes stale content on edits and tombstones", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "a");
      const other = new WhatsAppRepository(db, "b");
      const key = { remoteJid: "123@s.whatsapp.net", id: "id", fromMe: false };
      repo.saveMessage(
        {
          key,
          message: {
            conversation: "alpha résumé",
            messageContextInfo: { messageSecret: "neverindexsecret" },
          },
        },
        "event",
      );
      other.saveMessage({ key, message: { conversation: "alpha other" } }, "event");
      const find = (account: string, q: string) =>
        db
          .query("SELECT body FROM message_fts WHERE account_id=? AND message_fts MATCH ?")
          .all(account, q);
      expect(find("a", '"resume"')).toEqual([{ body: "alpha résumé" }]);
      expect(find("a", '"neverindexsecret"')).toEqual([]);
      repo.updateMessage(key, { message: { extendedTextMessage: { text: "beta edited" } } });
      expect(find("a", '"alpha"')).toEqual([]);
      expect(find("a", '"beta"')).toEqual([{ body: "beta edited" }]);
      expect(find("b", '"alpha"')).toHaveLength(1);
      repo.tombstoneMessage(key, "everyone");
      expect(find("a", '"beta"')).toEqual([]);
      repo.saveMessage({ key, message: { conversation: "alpha replay" } }, "history");
      expect(find("a", '"alpha"')).toEqual([]);
      expect(find("b", '"alpha"')).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test("excludes wrapped, view-once, oversized and malformed messages", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "a");
      for (const [id, keyExtra, message] of [
        ["wrapped", {}, { viewOnceMessage: { message: { conversation: "hiddenwrapped" } } }],
        ["once", { isViewOnce: true }, { conversation: "hiddenonce" }],
        [
          "ephemeral",
          {},
          { extendedTextMessage: { text: "hiddenexpiry", contextInfo: { expiration: 3600 } } },
        ],
        ["large", {}, { conversation: "x".repeat(9000) }],
      ] as const) {
        repo.saveMessage(
          { key: { remoteJid: "123@s.whatsapp.net", id, fromMe: false, ...keyExtra }, message },
          "event",
        );
      }
      expect(db.query("SELECT count(*) AS n FROM message_fts").get()).toEqual({ n: 0 });
      db.query("UPDATE messages SET message_json='broken' WHERE message_id='wrapped'").run();
      expect(db.query("SELECT count(*) AS n FROM message_fts").get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  test("message and index writes roll back together", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "a");
      expect(() =>
        db.transaction(() => {
          repo.saveMessage(
            {
              key: { remoteJid: "123@s.whatsapp.net", id: "id", fromMe: true },
              message: { conversation: "rollback" },
            },
            "event",
          );
          throw new Error("rollback");
        })(),
      ).toThrow();
      expect(db.query("SELECT count(*) AS n FROM message_fts").get()).toEqual({ n: 0 });
      expect(db.query("SELECT count(*) AS n FROM messages").get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });
});
