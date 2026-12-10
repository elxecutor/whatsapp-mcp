import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { MetadataSearch } from "../../src/modules/search/metadata";
import { MIGRATIONS } from "../../src/storage/migrations";
import { WhatsAppRepository } from "../../src/storage/repository";

describe("attachment and conversation search", () => {
  test("indexes safe attachment metadata, filters and pages, and applies updates and deletions", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "a");
      const other = new WhatsAppRepository(db, "b");
      repo.saveChat({ id: "123@g.us", unreadCount: 1, name: "Project Café" });
      repo.saveChat({ id: "456@s.whatsapp.net", unreadCount: 0 });
      const add = (
        id: string,
        message: object,
        chat = "123@g.us",
        participant = "9@lid",
        timestamp = 1700000000,
      ) =>
        repo.saveMessage(
          {
            key: { remoteJid: chat, id, fromMe: false, ...(participant ? { participant } : {}) },
            messageTimestamp: timestamp,
            message,
          },
          "event",
        );
      add("1", {
        documentMessage: {
          fileName: "Résumé plan.pdf",
          caption: "alpha report",
          mediaKey: Buffer.from("private-key"),
          url: "https://secret.invalid/path",
        },
      });
      add("2", { imageMessage: { caption: "alpha photo" } }, "123@g.us", "9@lid", 1700000001);
      add("3", { videoMessage: { caption: "alpha video", viewOnce: true } });
      add("4", { viewOnceMessage: { message: { imageMessage: { caption: "alpha hidden" } } } });
      add("5", { audioMessage: { mimetype: "audio/ogg" } }, "456@s.whatsapp.net", "", 1700000002);
      other.saveMessage(
        {
          key: { remoteJid: "123@g.us", id: "other", fromMe: false },
          message: { documentMessage: { fileName: "alpha other.pdf" } },
        },
        "event",
      );
      const search = new MetadataSearch(repo);
      const first = search.attachments({
        query: "alpha",
        limit: 1,
        chatId: "123@g.us",
        contactId: "9@lid",
        fromMs: 1700000000000,
        toMs: 1700000001000,
        unreadOnly: true,
      });
      expect(first.items).toHaveLength(1);
      expect(first.nextCursor).toBeTruthy();
      expect(first.partial).toBe(true);
      const second = search.attachments({
        query: "alpha",
        limit: 1,
        chatId: "123@g.us",
        contactId: "9@lid",
        fromMs: 1700000000000,
        toMs: 1700000001000,
        unreadOnly: true,
        cursor: first.nextCursor ?? undefined,
      });
      expect(second.items).toHaveLength(1);
      expect(second.items[0]?.messageId).not.toBe(first.items[0]?.messageId);
      expect(second.nextCursor).toBeNull();
      expect(
        search.attachments({ query: "resume", limit: 10, mediaType: "document" }).items[0]
          ?.messageId,
      ).toBe("1");
      expect(
        search.attachments({ limit: 10, mediaType: "audio" }).items.map((x) => x.messageId),
      ).toEqual(["5"]);
      expect(search.attachments({ query: "alpha OR other", limit: 10 }).items).toEqual([]);
      expect(JSON.stringify(search.attachments({ query: "alpha", limit: 10 }))).not.toContain(
        "private-key",
      );
      expect(JSON.stringify(search.attachments({ query: "alpha", limit: 10 }))).not.toContain(
        Buffer.from("private-key").toString("base64"),
      );
      expect(JSON.stringify(search.attachments({ query: "alpha", limit: 10 }))).not.toContain(
        "secret.invalid",
      );
      expect(() =>
        search.attachments({ query: "different", limit: 1, cursor: first.nextCursor ?? undefined }),
      ).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
      repo.updateMessage(
        { remoteJid: "123@g.us", id: "1", fromMe: false, participant: "9@lid" },
        { message: { documentMessage: { fileName: "revised.pdf" } } },
      );
      expect(search.attachments({ query: "resume", limit: 10 }).items).toEqual([]);
      expect(search.attachments({ query: "revised", limit: 10 }).items).toHaveLength(1);
      repo.tombstoneMessage(
        { remoteJid: "123@g.us", id: "1", fromMe: false, participant: "9@lid" },
        "everyone",
      );
      expect(search.attachments({ query: "revised", limit: 10 }).items).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("conversation records remain distinct, scoped, ranked and updated", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "a");
      const other = new WhatsAppRepository(db, "b");
      repo.saveChat({ id: "123@s.whatsapp.net", name: "Café Study", unreadCount: 2 });
      repo.saveContact({ id: "123@s.whatsapp.net", name: "Café Contact" });
      repo.saveContact({ id: "456@lid", name: "Café Other" });
      other.saveChat({ id: "999@g.us", name: "Café Secret" });
      const search = new MetadataSearch(repo);
      const first = search.conversations({ query: "cafe", limit: 1 });
      expect(first.items).toHaveLength(1);
      const second = search.conversations({
        query: "cafe",
        limit: 1,
        cursor: first.nextCursor ?? undefined,
      });
      expect(second.items).toHaveLength(1);
      expect([first.items[0]?.source, second.items[0]?.source].every(Boolean)).toBe(true);
      expect(search.conversations({ query: "cafe", limit: 10 }).items).toHaveLength(3);
      expect(
        search
          .conversations({ query: "123", limit: 10 })
          .items.map((item) => item.source)
          .sort(),
      ).toEqual(["chat", "contact"]);
      expect(
        search.conversations({ query: "cafe", limit: 10, source: "contact" }).items,
      ).toHaveLength(2);
      expect(
        search.conversations({ query: "cafe", limit: 10, source: "chat", unreadOnly: true }).items,
      ).toHaveLength(1);
      expect(search.conversations({ query: "cafe OR Secret", limit: 10 }).items).toHaveLength(0);
      repo.saveChat({ id: "123@s.whatsapp.net", name: "New title", unreadCount: 2 });
      expect(search.conversations({ query: "study", limit: 10 }).items).toHaveLength(0);
      expect(search.conversations({ query: "new title", limit: 10 }).items).toHaveLength(1);
      repo.tombstoneChat("123@s.whatsapp.net");
      expect(search.conversations({ query: "new title", limit: 10 }).items).toHaveLength(0);
      expect(search.conversations({ query: "contact", limit: 10 }).items).toHaveLength(1);
      repo.saveContact({ id: "123@s.whatsapp.net", name: "Updated person" });
      expect(search.conversations({ query: "contact", limit: 10 }).items).toHaveLength(0);
      expect(search.conversations({ query: "updated person", limit: 10 }).items).toHaveLength(1);
      db.query("DELETE FROM contacts WHERE account_id=? AND jid=?").run("a", "123@s.whatsapp.net");
      expect(search.conversations({ query: "updated person", limit: 10 }).items).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("migration backfills existing attachment and conversation records", () => {
    const db = new Database(":memory:");
    try {
      db.exec(
        "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)",
      );
      for (const m of MIGRATIONS.slice(0, 3)) {
        db.exec(m.sql);
        db.query("INSERT INTO schema_migrations VALUES(?,?,?)").run(
          m.version,
          m.name,
          "2026-01-01",
        );
      }
      db.query(
        "INSERT INTO accounts(account_id,connection_updated_at,created_at,updated_at) VALUES(?,?,?,?)",
      ).run("a", "2026", "2026", "2026");
      db.query("INSERT INTO chats(account_id,jid,name,raw_json,updated_at) VALUES(?,?,?,?,?)").run(
        "a",
        "123@g.us",
        "legacy group",
        "{}",
        "2026",
      );
      db.query(`INSERT INTO messages(account_id,chat_jid,message_id,participant_jid,from_me,message_json,provenance,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(
        "a",
        "123@g.us",
        "id",
        "",
        0,
        JSON.stringify({ message: { documentMessage: { fileName: "legacy-file.pdf" } } }),
        "history",
        "2026",
        "2026",
      );
      const repo = new WhatsAppRepository(db, "a");
      const search = new MetadataSearch(repo);
      expect(search.attachments({ query: "legacy", limit: 10 }).items).toHaveLength(1);
      expect(search.conversations({ query: "legacy", limit: 10 }).items).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test("version 5 rebuild removes stale explicitly disappearing content", () => {
    const db = new Database(":memory:");
    try {
      db.exec(
        "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)",
      );
      for (const m of MIGRATIONS.slice(0, 4)) {
        db.exec(m.sql);
        db.query("INSERT INTO schema_migrations VALUES(?,?,?)").run(
          m.version,
          m.name,
          "2026-01-01",
        );
      }
      db.query(
        "INSERT INTO accounts(account_id,connection_updated_at,created_at,updated_at) VALUES(?,?,?,?)",
      ).run("a", "2026", "2026", "2026");
      db.query(`INSERT INTO messages(account_id,chat_jid,message_id,participant_jid,from_me,message_json,provenance,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(
        "a",
        "123@g.us",
        "id",
        "",
        0,
        JSON.stringify({
          message: { imageMessage: { caption: "staleexpiry", contextInfo: { expiration: 60 } } },
        }),
        "history",
        "2026",
        "2026",
      );
      db.query(
        "INSERT INTO attachment_fts(account_id,chat_jid,message_id,participant_jid,media_type,filename,caption) VALUES(?,?,?,?,?,?,?)",
      ).run("a", "123@g.us", "id", "", "image", "", "staleexpiry");
      db.query(`INSERT INTO messages(account_id,chat_jid,message_id,participant_jid,from_me,message_json,provenance,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(
        "a",
        "123@g.us",
        "text",
        "",
        0,
        JSON.stringify({
          message: {
            extendedTextMessage: { text: "expiringtext", contextInfo: { expiration: 60 } },
          },
        }),
        "history",
        "2026",
        "2026",
      );
      db.query(
        "INSERT INTO message_fts(account_id,chat_jid,message_id,participant_jid,body) VALUES(?,?,?,?,?)",
      ).run("a", "123@g.us", "text", "", "expiringtext");
      expect(db.query("SELECT count(*) AS n FROM attachment_fts").get()).toEqual({ n: 1 });
      expect(db.query("SELECT count(*) AS n FROM message_fts").get()).toEqual({ n: 1 });
      new WhatsAppRepository(db, "a");
      expect(db.query("SELECT count(*) AS n FROM attachment_fts").get()).toEqual({ n: 0 });
      expect(db.query("SELECT count(*) AS n FROM message_fts").get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  test("metadata index updates roll back and malformed or view-once documents are excluded", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "a");
      expect(() =>
        db.transaction(() => {
          repo.saveChat({ id: "123@g.us", name: "rollbackchat" });
          repo.saveMessage(
            {
              key: { remoteJid: "123@g.us", id: "1", fromMe: false },
              message: { documentMessage: { fileName: "rollbackfile" } },
            },
            "event",
          );
          throw new Error("rollback");
        })(),
      ).toThrow();
      expect(
        new MetadataSearch(repo).conversations({ query: "rollbackchat", limit: 10 }).items,
      ).toHaveLength(0);
      expect(
        new MetadataSearch(repo).attachments({ query: "rollbackfile", limit: 10 }).items,
      ).toHaveLength(0);
      repo.saveMessage(
        {
          key: { remoteJid: "123@g.us", id: "once", fromMe: false },
          message: { documentMessage: { fileName: "hiddenfile", viewOnce: true } },
        },
        "event",
      );
      repo.saveMessage(
        {
          key: { remoteJid: "123@g.us", id: "expire", fromMe: false },
          message: { imageMessage: { caption: "hiddenexpiry", contextInfo: { expiration: 3600 } } },
        },
        "event",
      );
      expect(
        new MetadataSearch(repo).attachments({ query: "hiddenfile", limit: 10 }).items,
      ).toHaveLength(0);
      expect(
        new MetadataSearch(repo).attachments({ query: "hiddenexpiry", limit: 10 }).items,
      ).toHaveLength(0);
      db.query("UPDATE messages SET message_json='broken' WHERE message_id='once'").run();
      expect(new MetadataSearch(repo).attachments({ limit: 10 }).items).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});
