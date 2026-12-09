import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { initAuthCreds } from "@whiskeysockets/baileys";
import { WhatsAppRepository } from "../../src/storage/repository";
import { createAuthState } from "../../src/whatsapp/auth-state";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    try {
      db.close();
    } catch {
      // Already closed by a failing test.
    }
  }
});

function createRepository(): WhatsAppRepository {
  const db = new Database(":memory:");
  databases.push(db);
  return new WhatsAppRepository(db, "test-account");
}

describe("WhatsAppRepository", () => {
  test("indexes decimal-string message timestamps and rejects unsafe values", () => {
    const repository = createRepository();
    for (const [id, timestamp] of [
      ["valid", "1796754359"],
      ["invalid", "999999999999999999999999"],
    ] as const) {
      repository.saveMessage(
        {
          key: { remoteJid: "123@s.whatsapp.net", id, fromMe: true },
          messageTimestamp: timestamp,
          message: { conversation: "fixture" },
        },
        "event",
      );
    }
    expect(
      repository.db.query("SELECT timestamp_ms FROM messages WHERE message_id=?").get("valid"),
    ).toEqual({ timestamp_ms: 1796754359000 });
    expect(
      repository.db.query("SELECT timestamp_ms FROM messages WHERE message_id=?").get("invalid"),
    ).toEqual({ timestamp_ms: null });
  });
  test("migrations apply once and are forward-compatible", () => {
    const repository = createRepository();
    expect(repository.db.query("SELECT version FROM schema_migrations").all()).toEqual([
      { version: 1 },
      { version: 2 },
      { version: 3 },
      { version: 4 },
      { version: 5 },
      { version: 6 },
      { version: 7 },
      { version: 8 },
      { version: 9 },
    ]);
    new WhatsAppRepository(repository.db, "test-account");
    expect(repository.db.query("SELECT count(*) AS n FROM schema_migrations").get()).toEqual({
      n: 9,
    });
  });

  test("persists Baileys auth creds and Uint8Array key values", async () => {
    const repository = createRepository();
    repository.saveCreds(initAuthCreds());
    const auth = createAuthState(repository);
    await auth.state.keys.set({
      session: { "peer.1": new Uint8Array([1, 2, 255]) },
      "identity-key": { identity: new Uint8Array([4, 5, 6]) },
    });
    const read = await auth.state.keys.get("session", ["peer.1"]);
    expect(read["peer.1"]).toBeInstanceOf(Uint8Array);
    expect(Array.from(read["peer.1"] as Uint8Array)).toEqual([1, 2, 255]);
    const listIds = auth.state.keys.listIds;
    const list = auth.state.keys.list;
    expect(listIds).toBeDefined();
    expect(list).toBeDefined();
    if (!listIds || !list) throw new Error("key enumeration not implemented");
    expect(await Array.fromAsync(listIds("session"))).toEqual(["peer.1"]);
    const pairs = await Array.fromAsync(list("session"));
    expect(pairs[0]?.[0]).toBe("peer.1");
    expect(Array.from(pairs[0]?.[1] as Uint8Array)).toEqual([1, 2, 255]);
  });

  test("deletes auth key values transactionally", async () => {
    const repository = createRepository();
    repository.saveCreds(initAuthCreds());
    const auth = createAuthState(repository);
    await auth.state.keys.set({ session: { "peer.1": new Uint8Array([1]) } });
    await auth.state.keys.set({ session: { "peer.1": null } });
    expect(await auth.state.keys.get("session", ["peer.1"])).toEqual({});
  });

  test("deduplicates messages and preserves tombstones against replay", () => {
    const repository = createRepository();
    const message = {
      key: { remoteJid: "123@s.whatsapp.net", id: "m1", fromMe: false },
      messageTimestamp: 1_700_000_000,
      message: { conversation: "private body" },
    };
    expect(repository.saveMessage(message, "event")).toBe(true);
    expect(repository.saveMessage(message, "event")).toBe(false);
    repository.tombstoneMessage(message.key, "everyone");
    expect(repository.saveMessage(message, "history")).toBe(false);
    const row = repository.db
      .query("SELECT message_json,tombstone_scope,timestamp_ms FROM messages WHERE message_id='m1'")
      .get() as { message_json: string | null; tombstone_scope: string; timestamp_ms: number };
    expect(row.message_json).toBeNull();
    expect(row.tombstone_scope).toBe("everyone");
    expect(row.timestamp_ms).toBe(1_700_000_000_000);
  });

  test("records connection identity and sync coverage", () => {
    const repository = createRepository();
    repository.setConnectionState("open", "123@s.whatsapp.net", "abc@lid");
    expect(repository.getConnectionState()).toBe("open");
    expect(repository.getIdentity()).toEqual({
      meJid: "123@s.whatsapp.net",
      meLid: "abc@lid",
    });
    repository.setSyncCoverage({
      syncType: "INITIAL",
      status: "complete",
      explicit: true,
      progress: 100,
    });
    expect(repository.listSyncCoverage()[0]).toMatchObject({
      syncType: "INITIAL",
      status: "complete",
      explicit: 1,
      progress: 100,
    });
  });
});
