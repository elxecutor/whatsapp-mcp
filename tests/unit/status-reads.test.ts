import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { AppError } from "../../src/core/errors";
import { STATUS_EXPIRY_MS, STATUS_JID, StatusReads } from "../../src/modules/status/reads";
import { WhatsAppRepository } from "../../src/storage/repository";

describe("cached WhatsApp status reads", () => {
  test("lists only unexpired cached status stories with safe text metadata and cursor", () => {
    const db = new Database(":memory:");
    try {
      const now = 1_700_000_000_000;
      const repository = new WhatsAppRepository(db, "status-test", { now: () => new Date(now) });
      const add = (id: string, secondsAgo: number, message: Record<string, unknown>) =>
        repository.saveMessage(
          {
            key: {
              remoteJid: STATUS_JID,
              id,
              participant: "15550000001@s.whatsapp.net",
              fromMe: false,
            },
            messageTimestamp: now / 1000 - secondsAgo,
            message,
          },
          "event",
        );
      add("story-1", 30, { extendedTextMessage: { text: "untrusted status text" } });
      add("story-2", 60, { imageMessage: { caption: "a photo" } });
      add("story-expired", STATUS_EXPIRY_MS / 1000 + 1, { conversation: "old" });
      add("story-video", 90, { videoMessage: {} });

      const reads = new StatusReads(repository, () => now);
      const first = reads.list({ limit: 2 });
      expect(first.items).toHaveLength(2);
      expect(first.items.map((item) => item.messageId)).toEqual(["story-1", "story-2"]);
      expect(first.items[0]).toMatchObject({
        authorId: "15550000001@s.whatsapp.net",
        type: "text",
        text: "untrusted status text",
        expiresAtUtc: new Date(now - 30_000 + STATUS_EXPIRY_MS).toISOString(),
        audience: null,
      });
      expect(first.nextCursor).toBeTruthy();
      const second = reads.list({ limit: 2, cursor: first.nextCursor ?? undefined });
      expect(second.items).toMatchObject([{ messageId: "story-video", type: "video" }]);
      expect(second.items.some((item) => item.messageId === "story-expired")).toBe(false);
      expect(first.partial).toBe(true);
    } finally {
      db.close();
    }
  });

  test("gets a status by exact author and rejects expired or wrong-author records", () => {
    const db = new Database(":memory:");
    try {
      const now = 1_700_000_000_000;
      const repository = new WhatsAppRepository(db, "status-test", { now: () => new Date(now) });
      const save = (id: string, participant: string, secondsAgo: number) =>
        repository.saveMessage(
          {
            key: {
              remoteJid: STATUS_JID,
              id,
              participant,
              fromMe: false,
            },
            messageTimestamp: now / 1000 - secondsAgo,
            message: { conversation: id },
          },
          "event",
        );
      save("fresh", "15550000001@s.whatsapp.net", 10);
      save("expired", "15550000002@s.whatsapp.net", STATUS_EXPIRY_MS / 1000 + 1);
      const reads = new StatusReads(repository, () => now);
      expect(
        reads.get({ messageId: "fresh", authorId: "15550000001@s.whatsapp.net" }).item,
      ).toMatchObject({
        messageId: "fresh",
        type: "text",
        text: "fresh",
      });
      expect(() =>
        reads.get({ messageId: "fresh", authorId: "15550000002@s.whatsapp.net" }),
      ).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
      expect(() =>
        reads.get({ messageId: "expired", authorId: "15550000002@s.whatsapp.net" }),
      ).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
      expect(() => reads.get({ messageId: "", authorId: "" })).toThrow(AppError);
    } finally {
      db.close();
    }
  });
});
