import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { MessagingReads } from "../../src/modules/messaging/reads";
import { WhatsAppRepository } from "../../src/storage/repository";

describe("messaging reads", () => {
  test("paginates scoped chats and messages without read receipts", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "a");
      const other = new WhatsAppRepository(db, "b");
      repo.saveChat({ id: "one", unreadCount: 2 });
      repo.saveChat({ id: "two", unreadCount: 0 });
      other.saveChat({ id: "secret" });
      for (const id of ["a", "b", "c"])
        repo.saveMessage(
          {
            key: { remoteJid: "one", id },
            messageTimestamp: 1700000000,
            message: { conversation: id },
          },
          "event",
        );
      const reads = new MessagingReads(repo);
      const first = reads.listChats(1);
      expect(first.items.map((x) => x.jid)).toEqual(["one"]);
      expect(reads.listChats(1, first.nextCursor ?? undefined).items.map((x) => x.jid)).toEqual([
        "two",
      ]);
      expect(reads.listChats(10, undefined, true).items.map((x) => x.jid)).toEqual(["one"]);
      const messages = reads.listMessages("one", 2);
      expect(messages.items.map((x) => x.id)).toEqual(["a", "b"]);
      expect(
        reads.listMessages("one", 2, messages.nextCursor ?? undefined).items.map((x) => x.id),
      ).toEqual(["c"]);
      expect(reads.getMessage("one", "a").item.timestampUtc).toBe("2023-11-14T22:13:20.000Z");
      expect(() => reads.listMessages("one", 2, "bogus")).toThrow();
      expect(reads.getChat("one").partial).toBe(true);
      expect(() => reads.getChat("secret")).toThrow();
    } finally {
      db.close();
    }
  });
});
