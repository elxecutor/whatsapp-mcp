import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { WhatsAppRepository } from "../../src/storage/repository";
import { EventIngestion } from "../../src/whatsapp/ingestion";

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

function repository(): WhatsAppRepository {
  const db = new Database(":memory:");
  databases.push(db);
  return new WhatsAppRepository(db, "ingest-test");
}

describe("EventIngestion", () => {
  test("buffered history preserves completion only for its own type and session", () => {
    const repo = repository();
    const ingestion = new EventIngestion(repo);
    ingestion.historyStatus({ syncType: 3, status: "complete", explicit: true });
    const completedAt = repo.listSyncCoverage()[0]?.completedAt;
    ingestion.history({ syncType: 3, progress: 100 });
    ingestion.history({ syncType: 5, progress: 100 });
    expect(repo.listSyncCoverage()[0]).toMatchObject({
      status: "complete",
      explicit: 1,
      progress: 100,
      completedAt,
      updatedAt: expect.any(String),
    });
    expect(repo.listSyncCoverage()[1]?.status).toBe("in_progress");
    ingestion.resetHistorySession();
    ingestion.history({ syncType: 3 });
    expect(repo.listSyncCoverage()[0]).toMatchObject({
      status: "in_progress",
      explicit: 0,
      completedAt: null,
      progress: null,
    });
  });

  test("ingests history batch with provenance and coverage", () => {
    const repo = repository();
    const ingestion = new EventIngestion(repo);
    ingestion.history({
      chats: [{ id: "123@s.whatsapp.net", unreadCount: 2 }],
      contacts: [{ id: "123@s.whatsapp.net", name: "Test Contact" }],
      messages: [
        {
          key: { remoteJid: "123@s.whatsapp.net", id: "history-1", fromMe: false },
          messageTimestamp: 1_700_000_000,
          message: { conversation: "fixture" },
        },
      ],
      syncType: "INITIAL",
      progress: 100,
      isLatest: true,
    });
    expect(repo.db.query("SELECT count(*) AS n FROM chats").get()).toEqual({ n: 1 });
    expect(repo.db.query("SELECT count(*) AS n FROM contacts").get()).toEqual({ n: 1 });
    expect(repo.db.query("SELECT provenance FROM messages").get()).toEqual({
      provenance: "history",
    });
    expect(repo.listSyncCoverage()[0]).toMatchObject({ status: "in_progress", explicit: 0 });
    ingestion.historyStatus({ syncType: "INITIAL", status: "complete", explicit: false });
    expect(repo.listSyncCoverage()[0]).toMatchObject({ status: "complete", explicit: 0 });
  });

  test("ingests events idempotently, updates and deletions as tombstones", () => {
    const repo = repository();
    const ingestion = new EventIngestion(repo);
    const key = { remoteJid: "chat@g.us", id: "event-1", participant: "user@s.whatsapp.net" };
    ingestion.messagesUpsert({
      type: "notify",
      messages: [{ key, messageTimestamp: 1_700_000_000, message: { conversation: "initial" } }],
    });
    ingestion.messagesUpdate([{ key, update: { status: 3 } }]);
    const row = repo.db
      .query("SELECT status,message_json FROM messages WHERE message_id='event-1'")
      .get() as { status: number; message_json: string };
    expect(row.status).toBe(3);
    expect(JSON.parse(row.message_json)).toMatchObject({ message: { conversation: "initial" } });

    ingestion.messagesDelete({ keys: [key] });
    const deleted = repo.db
      .query("SELECT tombstone_scope,message_json FROM messages WHERE message_id='event-1'")
      .get() as unknown as { tombstone_scope: string; message_json: string | null };
    expect(deleted.tombstone_scope).toBe("everyone");
    expect(deleted.message_json).toBeNull();
  });

  test("records chat deletion and receipt events", () => {
    const repo = repository();
    const ingestion = new EventIngestion(repo);
    ingestion.chatsUpsert([{ id: "chat@s.whatsapp.net" }]);
    ingestion.messagesUpsert({
      type: "notify",
      messages: [
        {
          key: { remoteJid: "chat@s.whatsapp.net", id: "m1", fromMe: true },
          message: { conversation: "x" },
        },
      ],
    });
    ingestion.receipts([
      {
        key: { remoteJid: "chat@s.whatsapp.net", id: "m1", fromMe: true },
        receipt: { userJid: "reader@s.whatsapp.net", readTimestamp: 1_700_000_000 },
      },
    ]);
    expect(repo.db.query("SELECT count(*) AS n FROM message_receipts").get()).toEqual({ n: 1 });
    ingestion.chatsDelete(["chat@s.whatsapp.net"]);
    expect(repo.db.query("SELECT count(*) AS n FROM chats").get()).toEqual({ n: 0 });
    expect(
      repo.db.query("SELECT tombstone_scope FROM messages WHERE message_id='m1'").get(),
    ).toEqual({
      tombstone_scope: "chat",
    });
  });
});
