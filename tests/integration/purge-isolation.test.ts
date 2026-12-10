import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { initAuthCreds } from "@whiskeysockets/baileys";
import { ApprovalGate } from "../../src/core/approvals";
import { SqliteVectorIndex } from "../../src/modules/search/semantic";
import { WhatsAppRepository } from "../../src/storage/repository";

describe("account purge isolation", () => {
  test("removes account data and search indexes without touching another account", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys=ON");
    try {
      const first = new WhatsAppRepository(db, "purged");
      const second = new WhatsAppRepository(db, "retained");
      for (const repo of [first, second]) {
        const creds = initAuthCreds();
        creds.me = { id: "123@s.whatsapp.net" };
        repo.saveCreds(creds);
        repo.setKeys({ session: { fixture: new Uint8Array([1, 2]) } });
        repo.setConnectionState("open", "123@s.whatsapp.net");
        repo.saveMessage(
          {
            key: { remoteJid: "fixture@s.whatsapp.net", id: "message", fromMe: false },
            message: { conversation: "synthetic message searchable" },
          },
          "event",
        );
        repo.saveMessage(
          {
            key: { remoteJid: "fixture@s.whatsapp.net", id: "voice", fromMe: false },
            message: { audioMessage: { ptt: true } },
          },
          "event",
        );
        repo.saveVoiceTranscript({
          chatId: "fixture@s.whatsapp.net",
          messageId: "voice",
          text: "synthetic transcript searchable",
          language: "en",
          model: "fixture",
        });
        new ApprovalGate(repo).prepare({
          action: "send_message",
          recipient: "456@s.whatsapp.net",
          payload: { text: "fixture" },
        });
        new SqliteVectorIndex(db, repo.accountId).upsert("fixture-model", [
          {
            chatId: "fixture@s.whatsapp.net",
            messageId: "voice",
            participantId: "",
            source: "transcript",
            textHash: "a".repeat(64),
            vector: [1, 0],
          },
        ]);
      }
      const tables = [
        "accounts",
        "auth_creds",
        "signal_keys",
        "messages",
        "voice_transcripts",
        "action_approvals",
        "semantic_vectors",
        "message_fts",
        "voice_transcript_fts",
      ] as const;
      for (const table of tables) {
        expect(
          (
            db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE account_id=?`).get("purged") as {
              n: number;
            }
          ).n,
        ).toBeGreaterThan(0);
      }
      first.purgeAccount();
      for (const table of tables) {
        expect(
          db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE account_id=?`).get("purged"),
        ).toEqual({ n: 0 });
        expect(
          (
            db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE account_id=?`).get("retained") as {
              n: number;
            }
          ).n,
        ).toBeGreaterThan(0);
      }
      expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  });
});
