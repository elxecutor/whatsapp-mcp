import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { ContactReads } from "../../src/modules/contacts/reads";
import { WhatsAppRepository } from "../../src/storage/repository";

describe("local contact reads", () => {
  test("paginates account-scoped contacts and only returns observed identity fields", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "a");
      const other = new WhatsAppRepository(db, "b");
      repo.saveContact({
        id: "1@lid",
        name: "Alice",
        notify: "Different profile",
        phoneNumber: "123@s.whatsapp.net",
      });
      repo.saveContact({ id: "2@lid", notify: "Bob", lid: "2@lid" });
      other.saveContact({ id: "3@lid", name: "Other account" });
      const reads = new ContactReads(repo);
      const first = reads.list(1);
      expect(first.items.map((item) => item.id)).toEqual(["1@lid"]);
      expect(first.items[0]?.phoneNumber).toBe("123@s.whatsapp.net");
      expect(first.items[0]).toMatchObject({ displayName: "Alice", displayNameSource: "saved" });
      expect(first.items[0]?.lid).toBeNull();
      expect(first.nextCursor).toBe("1@lid");
      expect(reads.list(1, first.nextCursor ?? undefined).items.map((item) => item.id)).toEqual([
        "2@lid",
      ]);
      expect(reads.get("2@lid").item.phoneNumber).toBeNull();
      expect(reads.get("2@lid").item).toMatchObject({
        displayName: "~ Bob",
        displayNameSource: "profile",
      });
      expect(() => reads.get("123@s.whatsapp.net")).toThrow(
        expect.objectContaining({ code: "NOT_FOUND" }),
      );
      expect(() => reads.get("3@lid")).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
      expect(first.partial).toBe(true);
    } finally {
      db.close();
    }
  });

  test("search treats input literally and bounds contact fields", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "a");
      repo.saveContact({ id: "1@lid", name: "100%_Alice" });
      repo.saveContact({ id: "2@lid", name: "Another", notify: "x".repeat(600) });
      repo.saveContact({ id: `${"x".repeat(256)}@lid`, name: "oversized" });
      const reads = new ContactReads(repo);
      expect(reads.list(50, undefined, "%_").items.map((item) => item.id)).toEqual(["1@lid"]);
      expect(reads.list(50, undefined, "' OR 1=1 --").items).toEqual([]);
      expect(reads.get("2@lid").item.notify).toBeNull();
      expect(reads.get("2@lid").item.fieldsOmitted).toBe(true);
      expect(reads.list(50).items).toHaveLength(2);
      expect(() => reads.list(0)).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    } finally {
      db.close();
    }
  });
});
