import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { MessageSearch } from "../../src/modules/search/messages";
import { WhatsAppRepository } from "../../src/storage/repository";

describe("literal indexed message search", () => {
  test("filters account, chat, contact, time and observed unread with stable pages", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "a");
      const other = new WhatsAppRepository(db, "b");
      repo.setSyncCoverage({ syncType: "history", status: "in_progress", explicit: false });
      repo.saveChat({ id: "123@g.us", unreadCount: 2 });
      repo.saveChat({ id: "456@s.whatsapp.net", unreadCount: 0 });
      for (const [id, chat, participant, seconds] of [
        ["1", "123@g.us", "9@lid", 1700000000],
        ["2", "123@g.us", "9@lid", 1700000001],
        ["3", "456@s.whatsapp.net", "", 1700000002],
      ] as const) {
        repo.saveMessage(
          {
            key: { remoteJid: chat, id, fromMe: false, ...(participant ? { participant } : {}) },
            messageTimestamp: seconds,
            message: { conversation: "Café search fixture" },
          },
          "event",
        );
      }
      other.saveMessage(
        {
          key: { remoteJid: "123@g.us", id: "other", fromMe: false },
          message: { conversation: "cafe other account" },
        },
        "event",
      );
      const service = new MessageSearch(repo);
      const filter = {
        query: "cafe",
        limit: 1,
        chatId: "123@g.us",
        contactId: "9@lid",
        fromMs: 1700000000000,
        toMs: 1700000001000,
        unreadOnly: true,
      };
      const first = service.search(filter);
      expect(first.items).toHaveLength(1);
      expect(first.items[0]?.snippet.toLowerCase()).toContain("café");
      expect(first.partial).toBe(true);
      expect(first.coverage).toEqual([
        {
          syncType: "history",
          status: "in_progress",
          explicit: 0,
          progress: null,
          completedAt: null,
        },
      ]);
      expect(first.nextCursor).toBeTruthy();
      const second = service.search({ ...filter, cursor: first.nextCursor ?? undefined });
      expect(second.items).toHaveLength(1);
      expect(second.items[0]?.messageId).not.toBe(first.items[0]?.messageId);
      expect(second.nextCursor).toBeNull();
      expect(service.search({ query: "cafe", limit: 50 }).items).toHaveLength(3);
      expect(() =>
        service.search({ ...filter, query: "other", cursor: first.nextCursor ?? undefined }),
      ).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    } finally {
      db.close();
    }
  });

  test("treats FTS operators literally, rejects invalid filters, and omits tombstones", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "a");
      const key = { remoteJid: "123@s.whatsapp.net", id: "1", fromMe: false };
      repo.saveMessage({ key, message: { conversation: "safe OR secret" } }, "event");
      const service = new MessageSearch(repo);
      expect(service.search({ query: "safe OR secret", limit: 10 }).items).toHaveLength(1);
      expect(service.search({ query: 'safe" OR secret', limit: 10 }).items).toHaveLength(1);
      expect(service.search({ query: "safe OR nonexistent", limit: 10 }).items).toHaveLength(0);
      expect(() => service.search({ query: "x", limit: 10, fromMs: 20, toMs: 10 })).toThrow(
        expect.objectContaining({ code: "INVALID_INPUT" }),
      );
      repo.tombstoneMessage(key, "everyone");
      expect(service.search({ query: "safe", limit: 10 }).items).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});
