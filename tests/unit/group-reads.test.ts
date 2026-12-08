import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { GroupMetadata } from "@whiskeysockets/baileys";
import { AppError } from "../../src/core/errors";
import { GroupReads } from "../../src/modules/groups/reads";
import { WhatsAppRepository } from "../../src/storage/repository";

describe("group reads", () => {
  test("local lists are account-scoped, bounded, and paginated", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "a");
      const other = new WhatsAppRepository(db, "b");
      repo.saveChat({ id: "1@g.us", name: "one" });
      repo.saveChat({ id: "2@g.us", name: "x".repeat(600) });
      repo.saveChat({ id: "person@s.whatsapp.net", name: "person" });
      other.saveChat({ id: "3@g.us", name: "other" });
      const reads = new GroupReads(repo);
      const first = reads.list(1);
      expect(first.items.map((x) => x.id)).toEqual(["1@g.us"]);
      expect(first.nextCursor).toBe("1@g.us");
      expect(reads.list(1, first.nextCursor ?? undefined).items[0]).toMatchObject({
        id: "2@g.us",
        name: null,
        nameOmitted: true,
      });
      expect(first.partial).toBe(true);
    } finally {
      db.close();
    }
  });

  test("fresh metadata withholds invites, preserves observed identity and invalidates changed pages", async () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "a");
      repo.saveChat({ id: "1@g.us", name: "fixture" });
      const data: GroupMetadata = {
        id: "1@g.us",
        subject: "fixture",
        owner: undefined,
        inviteCode: "secret-invite",
        announce: true,
        participants: [
          { id: "2@lid", admin: "admin" },
          { id: "1@s.whatsapp.net", lid: "1@lid", admin: "superadmin" },
        ],
      };
      const reads = new GroupReads(repo, { getGroupMetadata: async () => data });
      const group = await reads.get("1@g.us");
      expect(group.item.announce).toBe(true);
      expect(JSON.stringify(group)).not.toContain("secret-invite");
      const first = await reads.members("1@g.us", 1);
      expect(first.items[0]).toMatchObject({
        id: "1@s.whatsapp.net",
        lid: "1@lid",
        admin: "superadmin",
        phoneNumber: null,
      });
      expect((await reads.members("1@g.us", 1, first.nextCursor ?? undefined)).items[0]?.id).toBe(
        "2@lid",
      );
      data.participants.push({ id: "3@lid", admin: null });
      await expect(reads.members("1@g.us", 1, first.nextCursor ?? undefined)).rejects.toMatchObject(
        { code: "CONFLICT" },
      );
      await expect(reads.get("2@g.us")).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(reads.get("1@s.whatsapp.net")).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await expect(reads.members("1@g.us", 1, "invalid")).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
    } finally {
      db.close();
    }
  });

  test("errors, malformed or oversized data, duplicates and timeouts fail closed", async () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "a");
      repo.saveChat({ id: "1@g.us" });
      const denied = new GroupReads(repo, {
        getGroupMetadata: async () => {
          throw new AppError("PERMISSION_DENIED", "denied");
        },
      });
      await expect(denied.get("1@g.us")).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
      const delayed = new GroupReads(
        repo,
        { getGroupMetadata: async () => new Promise(() => {}) },
        5,
      );
      await expect(delayed.get("1@g.us")).rejects.toMatchObject({ code: "TIMEOUT" });
      const invalid = new GroupReads(repo, {
        getGroupMetadata: async () => ({
          id: "2@g.us",
          subject: "",
          owner: undefined,
          participants: [],
        }),
      });
      await expect(invalid.get("1@g.us")).rejects.toMatchObject({ code: "UNAVAILABLE" });
      const duplicate = new GroupReads(repo, {
        getGroupMetadata: async () => ({
          id: "1@g.us",
          subject: "",
          owner: undefined,
          participants: [{ id: "1@lid" }, { id: "1@lid" }],
        }),
      });
      await expect(duplicate.members("1@g.us", 10)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    } finally {
      db.close();
    }
  });
});
