import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { VoiceTranscriptionService } from "../../src/modules/voice/service";
import { LocalWhisperTranscriber } from "../../src/modules/voice/transcribe";
import { VoiceNotes } from "../../src/modules/voice/voice-notes";
import { WhatsAppRepository } from "../../src/storage/repository";

const ogg = Buffer.from("OggSvoice-note-for-transcript");

describe("voice transcript persistence and indexing", () => {
  test("stores local transcript provenance, indexes it, updates it, and removes it on tombstone", async () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys=ON");
    const mediaDirectory = await mkdtemp(join(tmpdir(), "wa-voice-transcript-"));
    try {
      const repo = new WhatsAppRepository(db, "account-a");
      repo.saveMessage(
        {
          key: { remoteJid: "123@s.whatsapp.net", id: "voice", fromMe: false },
          messageTimestamp: 1_700_000_000,
          message: {
            audioMessage: {
              ptt: true,
              mimetype: "audio/ogg; codecs=opus",
              fileLength: ogg.length,
              fileSha256: createHash("sha256").update(ogg).digest(),
              mediaKey: Buffer.alloc(32, 8),
              directPath: "/voice",
            },
          },
        },
        "event",
      );
      const notes = new VoiceNotes(repo, mediaDirectory, async () => Readable.from([ogg]));
      const transcriber = new LocalWhisperTranscriber({
        endpoint: "http://127.0.0.1:8091/v1/audio/transcriptions",
        model: "offline-fixture-model",
        convert: async () => Buffer.from("RIFF"),
        fetcher: async () =>
          Response.json({
            text: "north wind and sun",
            language: "en",
            model: "offline-fixture-model-v2",
          }),
      });
      const service = new VoiceTranscriptionService(repo, notes, transcriber, mediaDirectory);
      const first = await service.transcribe("123@s.whatsapp.net", "voice");
      expect(first).toMatchObject({
        transcript: "north wind and sun",
        language: "en",
        model: "offline-fixture-model-v2",
        backend: "local-whisper-compatible",
      });
      expect(repo.getVoiceTranscript("123@s.whatsapp.net", "voice")).toMatchObject({
        text: "north wind and sun",
        language: "en",
        model: "offline-fixture-model-v2",
      });
      expect(
        db
          .query(
            "SELECT count(*) AS count FROM voice_transcript_fts WHERE voice_transcript_fts MATCH ?",
          )
          .get('"north wind"'),
      ).toEqual({ count: 1 });
      expect(await readdir(mediaDirectory)).toEqual([]);

      repo.saveVoiceTranscript({
        chatId: "123@s.whatsapp.net",
        messageId: "voice",
        text: "blue ocean",
        language: null,
        model: "offline-fixture-model-v3",
      });
      expect(
        db
          .query(
            "SELECT count(*) AS count FROM voice_transcript_fts WHERE voice_transcript_fts MATCH ?",
          )
          .get('"north wind"'),
      ).toEqual({ count: 0 });
      expect(
        db
          .query(
            "SELECT count(*) AS count FROM voice_transcript_fts WHERE voice_transcript_fts MATCH ?",
          )
          .get("ocean"),
      ).toEqual({ count: 1 });

      repo.tombstoneMessage(
        { remoteJid: "123@s.whatsapp.net", id: "voice", fromMe: false },
        "everyone",
      );
      expect(repo.getVoiceTranscript("123@s.whatsapp.net", "voice")).toBeUndefined();
      expect(
        db
          .query(
            "SELECT count(*) AS count FROM voice_transcript_fts WHERE voice_transcript_fts MATCH ?",
          )
          .get("ocean"),
      ).toEqual({ count: 0 });
    } finally {
      db.close();
      await rm(mediaDirectory, { recursive: true, force: true });
    }
  });
});
