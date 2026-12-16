import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { MessagingReads } from "../../src/modules/messaging/reads";
import { applyMigrations } from "../../src/storage/migrations";
import { WhatsAppRepository } from "../../src/storage/repository";

describe("message date ranges", () => {
  test("paginates across chats and timestamp ties, excluding statuses, deletions and other accounts", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "account-a");
      const other = new WhatsAppRepository(db, "account-b");
      repo.saveChat({ id: "a@s.whatsapp.net", name: "Alpha" });
      repo.saveContact({ id: "b@s.whatsapp.net", name: "Bravo" });
      const save = (chat: string, id: string, timestamp: number, participant = "", target = repo) =>
        target.saveMessage(
          {
            key: { remoteJid: chat, id, participant, fromMe: false },
            messageTimestamp: timestamp,
            message: { conversation: id },
          },
          "event",
        );
      save("a@s.whatsapp.net", "old", 99);
      save("a@s.whatsapp.net", "same", 100, "a@lid");
      save("a@s.whatsapp.net", "same", 100, "b@lid");
      save("b@s.whatsapp.net", "same", 100);
      save("b@s.whatsapp.net", "new", 101);
      save("b@s.whatsapp.net", "outside", 102);
      save("status@broadcast", "status", 101);
      save("a@s.whatsapp.net", "deleted", 101);
      repo.tombstoneMessage({ remoteJid: "a@s.whatsapp.net", id: "deleted" }, "local");
      save("a@s.whatsapp.net", "other-account", 101, "", other);
      const reads = new MessagingReads(repo);
      const input = { fromMs: 100_000, toMs: 101_000, limit: 2 };
      const first = reads.listRange(input);
      expect(first.items.map((item) => [item.chatId, item.id, item.participantId])).toEqual([
        ["b@s.whatsapp.net", "new", null],
        ["a@s.whatsapp.net", "same", "a@lid"],
      ]);
      expect(first.items.map((item) => item.chatName)).toEqual(["Bravo", "Alpha"]);
      expect(first.partial).toBe(true);
      expect(first.warning).toContain("untrusted");
      expect(first.nextCursor).toBeTruthy();
      const second = reads.listRange({ ...input, cursor: first.nextCursor ?? undefined });
      expect(second.items.map((item) => [item.chatId, item.id, item.participantId])).toEqual([
        ["a@s.whatsapp.net", "same", "b@lid"],
        ["b@s.whatsapp.net", "same", null],
      ]);
      expect(second.nextCursor).toBeNull();
      expect(reads.listRange({ ...input, jid: "a@s.whatsapp.net" }).items).toHaveLength(2);
      expect(reads.listRange({ toMs: 99_000, limit: 5 }).items.map((item) => item.id)).toEqual([
        "old",
      ]);
      expect(reads.listRange({ fromMs: 102_000, limit: 5 }).items.map((item) => item.id)).toEqual([
        "outside",
      ]);
      const cursor = first.nextCursor ?? "";
      expect(() => reads.listRange({ ...input, fromMs: 99_000, cursor })).toThrow(
        "Invalid message range cursor",
      );
      expect(() => reads.listRange({ ...input, jid: "a@s.whatsapp.net", cursor })).toThrow(
        "Invalid message range cursor",
      );
      expect(() => new MessagingReads(other).listRange({ ...input, cursor })).toThrow(
        "Invalid message range cursor",
      );
      for (const invalid of ["", "bogus", "x".repeat(2049)]) {
        expect(() => reads.listRange({ ...input, cursor: invalid })).toThrow();
      }
      for (const invalid of [
        { limit: 1 },
        { fromMs: -1, limit: 1 },
        { fromMs: 1.5, limit: 1 },
        { fromMs: 8_640_000_000_000_001, limit: 1 },
        { fromMs: 2, toMs: 1, limit: 1 },
        { fromMs: 1, jid: "", limit: 1 },
        { fromMs: 1, limit: 201 },
      ]) {
        expect(() => reads.listRange(invalid)).toThrow();
      }
    } finally {
      db.close();
    }
  });

  test("retains redaction, content limits and the new index when upgrading v12", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "account");
      const secret = Buffer.from("private-range-fixture");
      repo.saveMessage(
        {
          key: { remoteJid: "chat@s.whatsapp.net", id: "secret", fromMe: false },
          messageTimestamp: 100,
          message: {
            conversation: "visible fixture",
            messageContextInfo: { messageSecret: secret },
          },
        },
        "event",
      );
      repo.saveMessage(
        {
          key: { remoteJid: "chat@s.whatsapp.net", id: "large", fromMe: false },
          messageTimestamp: 101,
          message: { conversation: "x".repeat(9000) },
        },
        "event",
      );
      db.exec("DROP INDEX messages_account_time");
      // v0.2.1 applied migration 14 without the unpublished migration 13.
      db.query("DELETE FROM schema_migrations WHERE version IN (13,15)").run();
      applyMigrations(db);
      const result = new MessagingReads(repo).listRange({ fromMs: 0, limit: 10 });
      expect(result.items.map((item) => item.id)).toEqual(["large", "secret"]);
      expect(result.items[0]?.contentTruncated).toBe(true);
      expect(result.items[1]?.contentRedacted).toBe(true);
      expect(JSON.stringify(result)).not.toContain(secret.toString("base64"));
      expect(JSON.stringify(result)).toContain("visible fixture");
      expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      const plan = db
        .query(
          `EXPLAIN QUERY PLAN SELECT message_id FROM messages
           WHERE account_id=? AND timestamp_ms IS NOT NULL AND timestamp_ms>=? AND timestamp_ms<=?
             AND tombstone_scope IS NULL AND chat_jid<>'status@broadcast'
           ORDER BY timestamp_ms DESC,chat_jid,message_id,participant_jid LIMIT 10`,
        )
        .all("account", 0, 200_000);
      expect(JSON.stringify(plan)).toContain("messages_account_time");
    } finally {
      db.close();
    }
  });

  test("keeps cursors bounded for maximum-size identifiers with control characters", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "account");
      const chat = "\u0001".repeat(255);
      const participant = "\u0002".repeat(255);
      const firstId = `${"\u0003".repeat(254)}a`;
      const secondId = `${"\u0003".repeat(254)}b`;
      for (const id of [firstId, secondId]) {
        repo.saveMessage(
          {
            key: { remoteJid: chat, id, participant, fromMe: false },
            messageTimestamp: 100,
            message: { conversation: "fixture" },
          },
          "event",
        );
      }
      const reads = new MessagingReads(repo);
      const first = reads.listRange({ fromMs: 0, limit: 1 });
      expect(first.items[0]?.id).toBe(firstId);
      expect(first.nextCursor?.length).toBeLessThanOrEqual(2048);
      const second = reads.listRange({
        fromMs: 0,
        limit: 1,
        cursor: first.nextCursor ?? undefined,
      });
      expect(second.items[0]?.id).toBe(secondId);
      expect(second.nextCursor).toBeNull();
    } finally {
      db.close();
    }
  });
});
