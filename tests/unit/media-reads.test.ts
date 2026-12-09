import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { MediaReads } from "../../src/modules/media/reads";
import { WhatsAppRepository } from "../../src/storage/repository";

describe("local media metadata", () => {
  test("lists bounded, account-scoped references without downloading or leaking captions", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "a");
      const other = new WhatsAppRepository(db, "b");
      const add = (id: string, message: object, target = repo) =>
        target.saveMessage(
          {
            key: { remoteJid: "123@g.us", id, participant: "9@lid", fromMe: false },
            messageTimestamp: 1700000000,
            message,
          },
          "event",
        );
      add("1", { imageMessage: { caption: "private caption" } });
      add("2", { documentMessage: { fileName: "fixture.pdf" } });
      add("3", { imageMessage: { caption: "expired", contextInfo: { expiration: 60 } } });
      add("4", { viewOnceMessage: { message: { imageMessage: { caption: "private" } } } });
      add("5", { videoMessage: { caption: "private", viewOnce: true } });
      add("other", { imageMessage: { caption: "other account" } }, other);
      const reads = new MediaReads(repo);
      const first = reads.list({ limit: 1, chatId: "123@g.us" });
      expect(first.items).toHaveLength(1);
      expect(first.items[0]?.messageId).toBe("1");
      expect(JSON.stringify(first)).not.toContain("private caption");
      expect(first.nextCursor).toBeTruthy();
      expect(
        reads.list({ limit: 1, chatId: "123@g.us", cursor: first.nextCursor ?? undefined }).items[0]
          ?.messageId,
      ).toBe("2");
      expect(reads.list({ limit: 10, mediaType: "document" }).items).toHaveLength(1);
      expect(first.partial).toBe(true);
    } finally {
      db.close();
    }
  });

  test("allowlists declared fields and never returns raw URLs, keys or thumbnail bytes", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "a");
      const secret = Buffer.from("private-media-key");
      const thumbnail = Buffer.from("private-thumbnail");
      repo.saveMessage(
        {
          key: { remoteJid: "123@s.whatsapp.net", id: "id", fromMe: true },
          messageTimestamp: "1700000000",
          message: {
            documentMessage: {
              fileName: "résumé.pdf",
              mimetype: "application/pdf",
              fileLength: "1234",
              caption: "fixture",
              mediaKey: secret,
              jpegThumbnail: thumbnail,
              url: "https://secret.invalid/token",
              directPath: "/private",
            },
          },
        },
        "event",
      );
      const result = new MediaReads(repo).get("123@s.whatsapp.net", "id");
      expect(result.item).toMatchObject({
        mediaType: "document",
        declaredMime: "application/pdf",
        declaredFileName: "résumé.pdf",
        declaredSizeBytes: 1234,
        thumbnailPresent: true,
        originalAvailability: "not_checked",
      });
      const raw = JSON.stringify(result);
      expect(raw).not.toContain(secret.toString("base64"));
      expect(raw).not.toContain(thumbnail.toString("base64"));
      expect(raw).not.toContain("secret.invalid");
      expect(raw).not.toContain("directPath");
      expect(result.partial).toBe(true);
    } finally {
      db.close();
    }
  });

  test("rejects unknown, deleted, oversized, and inconsistent sources without guessing", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "a");
      const key = { remoteJid: "123@s.whatsapp.net", id: "id", fromMe: true };
      repo.saveMessage(
        {
          key,
          message: {
            documentMessage: {
              fileName: "x".repeat(600),
              mimetype: "y".repeat(200),
              fileLength: "999999999999999999999999",
            },
          },
        },
        "event",
      );
      const reads = new MediaReads(repo);
      const item = reads.get(key.remoteJid, key.id).item;
      expect(item.fieldsOmitted).toBe(true);
      expect(item.declaredFileName).toBeNull();
      expect(item.declaredMime).toBeNull();
      expect(item.declaredSizeBytes).toBeNull();
      expect(() => reads.get(key.remoteJid, "missing")).toThrow(
        expect.objectContaining({ code: "NOT_FOUND" }),
      );
      expect(() => reads.get("../bad", "id")).toThrow(
        expect.objectContaining({ code: "INVALID_INPUT" }),
      );
      db.query("UPDATE messages SET message_json=? WHERE account_id=? AND message_id=?").run(
        JSON.stringify({
          key: { ...key, id: "different" },
          message: { documentMessage: { fileName: "fixture" } },
        }),
        "a",
        "id",
      );
      expect(() => reads.get(key.remoteJid, key.id)).toThrow(
        expect.objectContaining({ code: "UNAVAILABLE" }),
      );
      repo.tombstoneMessage(key, "everyone");
      expect(() => reads.get(key.remoteJid, key.id)).toThrow(
        expect.objectContaining({ code: "NOT_FOUND" }),
      );
    } finally {
      db.close();
    }
  });
});
