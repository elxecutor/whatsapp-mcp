import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { VoiceNotes } from "../../src/modules/voice/voice-notes";
import { WhatsAppRepository } from "../../src/storage/repository";

const ogg = Buffer.from("OggSvoice-note-fixture");

describe("voice note reads and downloads", () => {
  test("lists only indexed PTT voice notes with account-bound stable pagination", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "account-a");
      const other = new WhatsAppRepository(db, "account-b");
      const add = (target: WhatsAppRepository, id: string, ptt: boolean, timestamp: number) =>
        target.saveMessage(
          {
            key: {
              remoteJid: "123@g.us",
              id,
              participant: "9@lid",
              fromMe: false,
            },
            messageTimestamp: timestamp,
            message: {
              audioMessage: {
                ptt,
                mimetype: "audio/ogg; codecs=opus",
                fileLength: ogg.length,
              },
            },
          },
          "event",
        );
      add(repo, "voice-1", true, 1_700_000_001);
      add(repo, "voice-2", true, 1_700_000_002);
      add(repo, "music", false, 1_700_000_003);
      add(other, "other-account", true, 1_700_000_004);

      const voice = new VoiceNotes(repo, "/tmp/unused");
      const first = voice.list({ limit: 1, chatId: "123@g.us" });
      expect(first.items).toHaveLength(1);
      expect(first.items[0]).toMatchObject({
        messageId: "voice-2",
        participantId: "9@lid",
        fromMe: false,
        declaredMime: "audio/ogg; codecs=opus",
        declaredSizeBytes: ogg.length,
      });
      expect(first.nextCursor).toBeTruthy();
      expect(
        voice.list({
          limit: 1,
          chatId: "123@g.us",
          cursor: first.nextCursor ?? undefined,
        }).items[0]?.messageId,
      ).toBe("voice-1");
      expect(voice.list({ limit: 10 }).items.map((item) => item.messageId)).toEqual([
        "voice-2",
        "voice-1",
      ]);
      expect(() =>
        voice.list({
          limit: 1,
          chatId: "different@s.whatsapp.net",
          cursor: first.nextCursor ?? undefined,
        }),
      ).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    } finally {
      db.close();
    }
  });

  test("downloads a PTT original through the bounded media downloader only", async () => {
    const db = new Database(":memory:");
    const dir = await mkdtemp(join(tmpdir(), "wa-voice-test-"));
    try {
      const repo = new WhatsAppRepository(db, "fixture");
      const addAudio = (id: string, ptt: boolean) =>
        repo.saveMessage(
          {
            key: { remoteJid: "123@s.whatsapp.net", id, fromMe: false },
            messageTimestamp: 1_700_000_000,
            message: {
              audioMessage: {
                ptt,
                mimetype: "audio/ogg; codecs=opus",
                fileLength: ogg.length,
                fileSha256: createHash("sha256").update(ogg).digest(),
                mediaKey: Buffer.alloc(32, 4),
                directPath: "/voice-fixture",
              },
            },
          },
          "event",
        );
      addAudio("voice", true);
      addAudio("ordinary-audio", false);
      const voice = new VoiceNotes(repo, dir, async () => Readable.from([ogg]));
      const downloaded = await voice.download("123@s.whatsapp.net", "voice");
      expect(downloaded).toMatchObject({
        mime: "audio/ogg",
        sizeBytes: ogg.length,
        variant: "original",
      });
      expect(await readFile(downloaded.path)).toEqual(ogg);
      await rm(downloaded.path);
      await expect(voice.download("123@s.whatsapp.net", "ordinary-audio")).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
