import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { MessageSearch } from "../../src/modules/search/messages";
import { MetadataSearch } from "../../src/modules/search/metadata";
import { applyMigrations, MIGRATIONS } from "../../src/storage/migrations";
import { WhatsAppRepository } from "../../src/storage/repository";

describe("search index rowid migration", () => {
  test("upgrades populated version 5 data and keeps updates, deletions and account isolation correct", () => {
    const db = new Database(":memory:");
    try {
      db.exec(
        "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT NOT NULL,applied_at TEXT NOT NULL)",
      );
      for (const m of MIGRATIONS.slice(0, 5)) {
        db.exec(m.sql);
        db.query("INSERT INTO schema_migrations VALUES(?,?,?)").run(m.version, m.name, "2026");
      }
      for (const account of ["a", "b"]) {
        db.query(
          "INSERT INTO accounts(account_id,connection_updated_at,created_at,updated_at) VALUES(?,?,?,?)",
        ).run(account, "2026", "2026", "2026");
        db.query(
          "INSERT INTO chats(account_id,jid,name,raw_json,updated_at) VALUES(?,?,?,?,?)",
        ).run(account, "123@g.us", "shared fixture", "{}", "2026");
        db.query(
          "INSERT INTO contacts(account_id,jid,name,raw_json,updated_at) VALUES(?,?,?,?,?)",
        ).run(account, "123@g.us", "contact fixture", "{}", "2026");
        for (const [id, message] of [
          ["text", { conversation: "oldtoken fixture" }],
          ["file", { documentMessage: { fileName: "oldfile.pdf" } }],
        ] as const) {
          db.query(`INSERT INTO messages(account_id,chat_jid,message_id,participant_jid,from_me,message_json,provenance,created_at,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?)`).run(
            account,
            "123@g.us",
            id,
            "",
            0,
            JSON.stringify({ message }),
            "history",
            "2026",
            "2026",
          );
        }
      }
      applyMigrations(db);
      const repo = new WhatsAppRepository(db, "a");
      const messages = new MessageSearch(repo);
      const metadata = new MetadataSearch(repo);
      expect(messages.search({ query: "oldtoken", limit: 10 }).items).toHaveLength(1);
      expect(metadata.attachments({ query: "oldfile", limit: 10 }).items).toHaveLength(1);
      expect(metadata.conversations({ query: "fixture", limit: 10 }).items).toHaveLength(2);
      const plan = db
        .query("EXPLAIN QUERY PLAN DELETE FROM message_fts WHERE rowid=?")
        .all(1) as Array<{ detail: string }>;
      expect(plan[0]?.detail).toContain("INDEX 0:=");
      const before = (db.query("SELECT total_changes() AS n").get() as { n: number }).n;
      db.query("UPDATE messages SET message_json=? WHERE account_id=? AND message_id=?").run(
        JSON.stringify({ message: { conversation: "oldtoken fixture" }, status: 2 }),
        "a",
        "text",
      );
      const after = (db.query("SELECT total_changes() AS n").get() as { n: number }).n;
      expect(after - before).toBe(1); // The underlying message only; no FTS rewrite.
      expect(messages.search({ query: "oldtoken", limit: 10 }).items).toHaveLength(1);
      db.query("UPDATE messages SET message_json=? WHERE account_id=? AND message_id=?").run(
        JSON.stringify({
          message: { conversation: "oldtoken fixture" },
          padding: "x".repeat(24000),
        }),
        "a",
        "text",
      );
      expect(messages.search({ query: "oldtoken", limit: 10 }).items).toHaveLength(0);
      db.query("UPDATE messages SET message_json=? WHERE account_id=? AND message_id=?").run(
        JSON.stringify({ message: { conversation: "newtoken fixture" } }),
        "a",
        "text",
      );
      expect(messages.search({ query: "oldtoken", limit: 10 }).items).toHaveLength(0);
      expect(messages.search({ query: "newtoken", limit: 10 }).items).toHaveLength(1);
      db.query("DELETE FROM messages WHERE account_id=? AND message_id=?").run("a", "file");
      expect(metadata.attachments({ query: "oldfile", limit: 10 }).items).toHaveLength(0);
      expect(
        new MetadataSearch(new WhatsAppRepository(db, "b")).attachments({
          query: "oldfile",
          limit: 10,
        }).items,
      ).toHaveLength(1);
      db.query("DELETE FROM chats WHERE account_id=? AND jid=?").run("a", "123@g.us");
      expect(metadata.conversations({ query: "shared", limit: 10 }).items).toHaveLength(0);
      expect(metadata.conversations({ query: "contact", limit: 10 }).items).toHaveLength(1);
      db.query("DELETE FROM contacts WHERE account_id=? AND jid=?").run("a", "123@g.us");
      expect(metadata.conversations({ query: "contact", limit: 10 }).items).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});
