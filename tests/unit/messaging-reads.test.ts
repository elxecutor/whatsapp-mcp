import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  MAX_MESSAGE_JSON_BYTES,
  MAX_PAGE_MESSAGE_JSON_BYTES,
  MessagingReads,
} from "../../src/modules/messaging/reads";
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

  test("omits oversized JSON and page-budget overflow without losing stable pagination", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "bounded");
      for (let i = 0; i < 14; i++) {
        repo.saveMessage(
          {
            key: { remoteJid: "chat", id: String(i).padStart(2, "0"), fromMe: false },
            message: { conversation: i === 2 ? "😀".repeat(6000) : "x".repeat(7700) },
          },
          "event",
        );
      }
      const reads = new MessagingReads(repo);
      const page = reads.listMessages("chat", 10);
      expect(page.items.map((item) => item.id)).toEqual(
        Array.from({ length: 10 }, (_, i) => String(i).padStart(2, "0")),
      );
      expect(page.contentTruncated).toBe(true);
      expect(page.contentWarning).toContain("omitted");
      const huge = page.items.find((item) => item.id === "02");
      expect(huge?.data).toBeNull();
      expect(huge?.contentBytes).toBeGreaterThan(MAX_MESSAGE_JSON_BYTES);
      expect(huge?.contentTruncated).toBe(true);
      expect(huge?.contentWarning).toContain("8192");
      const directHuge = reads.getMessage("chat", "02");
      expect(directHuge.contentTruncated).toBe(true);
      expect(directHuge.item.data).toBeNull();
      const budgeted = page.items.find((item) =>
        item.contentWarning?.includes("page content budget"),
      );
      expect(budgeted).toBeDefined();
      if (!budgeted) throw new Error("Expected a page-budget omission");
      expect(reads.getMessage("chat", budgeted.id).item.contentTruncated).toBe(false);
      expect(reads.getMessage("chat", budgeted.id).item.data).not.toBeNull();
      const used = page.items.reduce(
        (sum, item) =>
          sum + (item.data === null ? 0 : Buffer.byteLength(JSON.stringify(item.data), "utf8")),
        0,
      );
      expect(used).toBeLessThanOrEqual(MAX_PAGE_MESSAGE_JSON_BYTES);
      expect(page.nextCursor).toBeTruthy();
      const next = reads.listMessages("chat", 10, page.nextCursor ?? undefined);
      expect(next.items.map((item) => item.id)).toEqual(["10", "11", "12", "13"]);
      expect(next.nextCursor).toBeNull();
    } finally {
      db.close();
    }
  });

  test("reports exact UTF-8 limits, tombstones, malformed content and oversized metadata", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "bounded");
      repo.saveChat({ id: "chat", name: "😀".repeat(600) });
      const reads = new MessagingReads(repo);
      expect(reads.getChat("chat").item).toMatchObject({ name: null, nameTruncated: true });
      for (const [id, payload] of [
        ["small", "😀".repeat(100)],
        ["big", "😀".repeat(3000)],
        ["deleted", "fixture"],
      ]) {
        repo.saveMessage(
          { key: { remoteJid: "chat", id, fromMe: false }, message: { conversation: payload } },
          "event",
        );
      }
      const small = reads.getMessage("chat", "small");
      expect(small.item.contentTruncated).toBe(false);
      expect(small.item.data).toMatchObject({ message: { conversation: "😀".repeat(100) } });
      const big = reads.getMessage("chat", "big");
      expect(big.item.contentBytes).toBeGreaterThan(MAX_MESSAGE_JSON_BYTES);
      expect(big.item.contentWarning).toContain("omitted");
      repo.tombstoneMessage({ remoteJid: "chat", id: "deleted", fromMe: false }, "local");
      expect(reads.getMessage("chat", "deleted").item).toMatchObject({
        data: null,
        contentBytes: null,
        contentTruncated: false,
        deletionScope: "local",
      });
      const overhead = Buffer.byteLength(JSON.stringify({ value: "" }), "utf8");
      const boundary = JSON.stringify({ value: "x".repeat(MAX_MESSAGE_JSON_BYTES - overhead) });
      expect(Buffer.byteLength(boundary, "utf8")).toBe(MAX_MESSAGE_JSON_BYTES);
      db.query("UPDATE messages SET message_json=? WHERE account_id=? AND message_id=?").run(
        boundary,
        "bounded",
        "small",
      );
      expect(reads.getMessage("chat", "small").item.contentTruncated).toBe(false);
      const overBoundary = JSON.stringify({
        value: "x".repeat(MAX_MESSAGE_JSON_BYTES - overhead + 1),
      });
      db.query("UPDATE messages SET message_json=? WHERE account_id=? AND message_id=?").run(
        overBoundary,
        "bounded",
        "small",
      );
      expect(reads.getMessage("chat", "small").item.contentTruncated).toBe(true);
      db.query("UPDATE messages SET message_json=? WHERE account_id=? AND message_id=?").run(
        "{broken",
        "bounded",
        "small",
      );
      expect(() => reads.getMessage("chat", "small")).toThrow(
        expect.objectContaining({ code: "UNAVAILABLE" }),
      );
      // Oversized malformed JSON is not returned to or parsed by the application.
      db.query("UPDATE messages SET message_json=? WHERE account_id=? AND message_id=?").run(
        "{".repeat(9000),
        "bounded",
        "small",
      );
      expect(reads.getMessage("chat", "small").item).toMatchObject({
        contentTruncated: true,
        data: null,
      });
      expect(() => reads.listMessages("chat", 201)).toThrow();
      expect(() => reads.listMessages("chat", 0)).toThrow();
      repo.saveMessage(
        {
          key: { remoteJid: "evil", id: "x".repeat(256), fromMe: false },
          message: { conversation: "fixture" },
        },
        "event",
      );
      expect(() => reads.listMessages("evil", 1)).toThrow(
        expect.objectContaining({ code: "UNSUPPORTED" }),
      );
    } finally {
      db.close();
    }
  });

  test("bounds coverage metadata and reports omissions", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "bounded");
      for (let i = 0; i < 35; i++) {
        repo.setSyncCoverage({
          syncType: String(i).padStart(2, "0"),
          status: "paused",
          explicit: false,
        });
      }
      const metadata = new MessagingReads(repo).listChats(1);
      expect(metadata.coverage).toHaveLength(32);
      expect(metadata.coverageTruncated).toBe(true);
      expect(metadata.coverageWarning).toContain("omitted");
      db.query("UPDATE sync_coverage SET gap_json=? WHERE account_id=? AND sync_type=?").run(
        "x".repeat(2000),
        "bounded",
        "00",
      );
      const coverage = new MessagingReads(repo).listChats(1);
      expect(coverage.coverage[0]?.gaps).toBeNull();
      expect(coverage.coverageTruncated).toBe(true);
    } finally {
      db.close();
    }
  });

  test("paginates duplicate message IDs by participant without skipping a truncated row", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "bounded");
      for (const participant of ["a@lid", "b@lid", "c@lid"]) {
        repo.saveMessage(
          {
            key: { remoteJid: "123@g.us", id: "same-id", participant, fromMe: false },
            message: { conversation: participant === "b@lid" ? "x".repeat(9000) : "fixture" },
          },
          "event",
        );
      }
      const reads = new MessagingReads(repo);
      const first = reads.listMessages("123@g.us", 2);
      expect(first.items.map((item) => item.participantId)).toEqual(["a@lid", "b@lid"]);
      expect(first.items[1]?.contentTruncated).toBe(true);
      const next = reads.listMessages("123@g.us", 2, first.nextCursor ?? undefined);
      expect(next.items.map((item) => item.participantId)).toEqual(["c@lid"]);
      expect(next.nextCursor).toBeNull();
    } finally {
      db.close();
    }
  });

  test("redacts private protocol secrets and binary payloads from read output", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "bounded");
      const secret = Buffer.from("private-protocol-secret-fixture");
      repo.saveMessage(
        {
          key: { remoteJid: "chat", id: "secret", fromMe: true },
          message: {
            conversation: "visible text",
            messageContextInfo: { messageSecret: secret },
            imageMessage: { jpegThumbnail: Buffer.from("private-binary") },
          },
        },
        "event",
      );
      const result = new MessagingReads(repo).getMessage("chat", "secret");
      expect(result.item.contentRedacted).toBe(true);
      expect(result.item.redactionWarning).toContain("redacted");
      expect(JSON.stringify(result)).not.toContain(secret.toString("base64"));
      expect(JSON.stringify(result)).not.toContain(
        Buffer.from("private-binary").toString("base64"),
      );
      expect(JSON.stringify(result)).toContain("visible text");
      expect(JSON.stringify(result)).toContain("[REDACTED]");
    } finally {
      db.close();
    }
  });
});
