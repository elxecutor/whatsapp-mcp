import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { access, chmod, mkdtemp, readdir, readFile, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { MediaDownloads, type MediaStreamFactory } from "../../src/modules/media/download";
import { VoiceNotes } from "../../src/modules/voice/voice-notes";
import { WhatsAppRepository } from "../../src/storage/repository";

const pdf = Buffer.from("%PDF-1.7\nfixture\n%%EOF");
const key = { remoteJid: "123@s.whatsapp.net", id: "media", fromMe: false };

async function fixture(
  run: (ctx: { repo: WhatsAppRepository; dir: string; mediaDir: string }) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "wa-media-test-"));
  const db = new Database(":memory:");
  try {
    const repo = new WhatsAppRepository(db, "fixture");
    repo.saveMessage(
      {
        key,
        message: {
          documentMessage: {
            mimetype: "application/pdf",
            fileLength: pdf.length,
            fileSha256: createHash("sha256").update(pdf).digest(),
            mediaKey: Buffer.alloc(32, 1),
            directPath: "/fixture",
            fileName: "../../unsafe.pdf",
          },
        },
      },
      "event",
    );
    await run({ repo, dir, mediaDir: join(dir, "media") });
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function fake(bytes: Buffer): MediaStreamFactory {
  return async () => Readable.from([bytes]);
}

describe("bounded media downloads", () => {
  test("opaque documents ignore unsafe filenames and allow missing or unknown MIME", async () => {
    await fixture(async ({ repo, mediaDir }) => {
      const bytes = Buffer.from("opaque document");
      for (const metadata of [
        {
          fileName: "../../unsafe.docx",
          mimetype: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        },
        { fileName: "unknown.xyz", mimetype: "application/x-fixture" },
        { fileName: "noextension" },
      ]) {
        repo.saveMessage(
          {
            key,
            message: {
              documentMessage: {
                ...metadata,
                fileLength: bytes.length,
                fileSha256: createHash("sha256").update(bytes).digest(),
                mediaKey: Buffer.alloc(32, 1),
                directPath: "/fixture",
              },
            },
          },
          "event",
        );
        const result = await new MediaDownloads(repo, mediaDir, fake(bytes)).download(
          key.remoteJid,
          key.id,
        );
        expect(result.path.slice(mediaDir.length)).toMatch(/^\/[a-f0-9-]+\.bin$/);
        expect(await readFile(result.path)).toEqual(bytes);
        expect((await stat(result.path)).mode & 0o777).toBe(0o600);
      }
    });
  });

  test("disappearing PTT explains privacy exclusion before fetching", async () => {
    await fixture(async ({ repo, mediaDir }) => {
      repo.saveMessage(
        {
          key,
          message: {
            audioMessage: { ptt: true, seconds: 123, contextInfo: { expiration: 7776000 } },
          },
        },
        "event",
      );
      const notes = new VoiceNotes(repo, mediaDir, fake(pdf));
      expect(notes.list({ limit: 10 }).items).toHaveLength(0);
      await expect(notes.download(key.remoteJid, key.id)).rejects.toThrow("Disappearing messages");
    });
  });
  test("quarantined restored accounts cannot start a media network download", async () => {
    await fixture(async ({ repo, mediaDir }) => {
      repo.db
        .query("INSERT INTO restored_account_quarantine(account_id) VALUES (?)")
        .run(repo.accountId);
      let calls = 0;
      const stream: MediaStreamFactory = async () => {
        calls += 1;
        return Readable.from([pdf]);
      };
      await expect(
        new MediaDownloads(repo, mediaDir, stream).download(key.remoteJid, key.id),
      ).rejects.toMatchObject({ code: "UNSUPPORTED" });
      expect(calls).toBe(0);
      await expect(access(mediaDir)).rejects.toThrow();
      repo.saveMessage(
        {
          key: { remoteJid: key.remoteJid, id: "voice", fromMe: false },
          message: {
            audioMessage: {
              ptt: true,
              mimetype: "audio/ogg; codecs=opus",
              fileLength: 5,
              fileSha256: Buffer.alloc(32, 2),
              mediaKey: Buffer.alloc(32, 1),
              directPath: "/fixture",
            },
          },
        },
        "event",
      );
      await expect(
        new VoiceNotes(repo, mediaDir, stream).download(key.remoteJid, "voice"),
      ).rejects.toMatchObject({ code: "UNSUPPORTED" });
      expect(calls).toBe(0);
    });
  });

  test("stores verified bytes privately using an opaque name, not sender filename", async () => {
    await fixture(async ({ repo, dir, mediaDir }) => {
      const result = await new MediaDownloads(repo, mediaDir, fake(pdf)).download(
        key.remoteJid,
        key.id,
      );
      expect(result.path.startsWith(`${mediaDir}/`)).toBe(true);
      expect(result.path).not.toContain("unsafe");
      expect(await readFile(result.path)).toEqual(pdf);
      expect((await stat(result.path)).mode & 0o777).toBe(0o600);
      expect((await stat(mediaDir)).mode & 0o777).toBe(0o700);
      expect(await readdir(mediaDir)).toHaveLength(1);
      expect((await readdir(dir)).sort()).toEqual(["media"]);
    });
  });

  test("cleans partial files on bad signature, bad digest, excess size and stream failure", async () => {
    await fixture(async ({ repo, mediaDir }) => {
      for (const stream of [
        fake(Buffer.alloc(pdf.length, 1)),
        fake(Buffer.concat([pdf, Buffer.from("extra")])),
        async () =>
          Readable.from(
            (async function* () {
              yield pdf.subarray(0, 4);
              throw new Error("network");
            })(),
          ),
      ] satisfies MediaStreamFactory[]) {
        await expect(
          new MediaDownloads(repo, mediaDir, stream).download(key.remoteJid, key.id),
        ).rejects.toMatchObject({ code: expect.any(String) });
        expect(await readdir(mediaDir)).toEqual([]);
      }
      // Correct digest but a PDF-declared payload with a non-PDF signature.
      const bad = Buffer.alloc(pdf.length, 2);
      repo.saveMessage(
        {
          key,
          message: {
            documentMessage: {
              mimetype: "application/pdf",
              fileLength: bad.length,
              fileSha256: createHash("sha256").update(bad).digest(),
              mediaKey: Buffer.alloc(32, 1),
              directPath: "/fixture",
            },
          },
        },
        "event",
      );
      await expect(
        new MediaDownloads(repo, mediaDir, fake(bad)).download(key.remoteJid, key.id),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(await readdir(mediaDir)).toEqual([]);
    });
  });

  test("times out and removes partial file, including delayed stream creation", async () => {
    await fixture(async ({ repo, mediaDir }) => {
      const stalled: MediaStreamFactory = async (_source, _kind, signal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }),
        );
      await expect(
        new MediaDownloads(repo, mediaDir, stalled, 20).download(key.remoteJid, key.id),
      ).rejects.toMatchObject({ code: "TIMEOUT" });
      expect(await readdir(mediaDir)).toEqual([]);
    });
  });

  test("rejects non-private and symlink media directories before fetching", async () => {
    await fixture(async ({ repo, dir, mediaDir }) => {
      await symlink(dir, mediaDir);
      let called = false;
      const stream: MediaStreamFactory = async () => {
        called = true;
        return Readable.from([pdf]);
      };
      await expect(
        new MediaDownloads(repo, mediaDir, stream).download(key.remoteJid, key.id),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
      await chmod(dir, 0o755);
      await expect(
        new MediaDownloads(repo, dir, stream).download(key.remoteJid, key.id),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
      expect(called).toBe(false);
    });
  });

  test("rejects changed source and removes temporary bytes", async () => {
    await fixture(async ({ repo, mediaDir }) => {
      const stream: MediaStreamFactory = async () =>
        Readable.from(
          (async function* () {
            yield pdf;
            repo.tombstoneMessage(key, "everyone");
          })(),
        );
      await expect(
        new MediaDownloads(repo, mediaDir, stream).download(key.remoteJid, key.id),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await readdir(mediaDir)).toEqual([]);
    });
  });

  test("rejects missing keys and excessive declared sizes before fetching", async () => {
    await fixture(async ({ repo, mediaDir }) => {
      let calls = 0;
      const stream: MediaStreamFactory = async () => {
        calls++;
        return Readable.from([pdf]);
      };
      for (const data of [
        { mimetype: "application/pdf", fileLength: pdf.length },
        { mimetype: "application/pdf", fileLength: 11 * 1024 * 1024 },
        { mimetype: "text/plain", fileLength: pdf.length },
      ]) {
        repo.saveMessage(
          {
            key,
            message: { documentMessage: { ...data, directPath: "/fixture" } },
          },
          "event",
        );
        await expect(
          new MediaDownloads(repo, mediaDir, stream).download(key.remoteJid, key.id),
        ).rejects.toBeDefined();
      }
      expect(calls).toBe(0);
    });
  });

  test("aborts and removes a partially received stalled stream", async () => {
    await fixture(async ({ repo, mediaDir }) => {
      const stalled: MediaStreamFactory = async () => {
        const stream = new Readable({ read() {} });
        stream.push(pdf.subarray(0, 4));
        return stream;
      };
      await expect(
        new MediaDownloads(repo, mediaDir, stalled, 20).download(key.remoteJid, key.id),
      ).rejects.toMatchObject({ code: "TIMEOUT" });
      expect(await readdir(mediaDir)).toEqual([]);
    });
  });

  test("pinned Baileys rejects an untrusted media URL without fetching it", async () => {
    await fixture(async ({ repo, mediaDir }) => {
      repo.saveMessage(
        {
          key,
          message: {
            documentMessage: {
              mimetype: "application/pdf",
              fileLength: pdf.length,
              fileSha256: createHash("sha256").update(pdf).digest(),
              mediaKey: Buffer.alloc(32, 1),
              url: "http://127.0.0.1:1/private",
            },
          },
        },
        "event",
      );
      await expect(
        new MediaDownloads(repo, mediaDir).download(key.remoteJid, key.id),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(await readdir(mediaDir)).toEqual([]);
    });
  });

  test("accepts canonical base64 media key and SHA-256 values from synced protobuf messages", async () => {
    await fixture(async ({ repo, mediaDir }) => {
      repo.db
        .query(
          "UPDATE messages SET message_json=? WHERE account_id=? AND chat_jid=? AND message_id=?",
        )
        .run(
          JSON.stringify({
            key,
            message: {
              documentMessage: {
                mimetype: "application/pdf",
                fileLength: pdf.length,
                fileSha256: createHash("sha256").update(pdf).digest("base64"),
                mediaKey: Buffer.alloc(32, 1).toString("base64"),
                directPath: "/fixture",
                fileName: "fixture.pdf",
              },
            },
          }),
          "fixture",
          key.remoteJid,
          key.id,
        );
      const result = await new MediaDownloads(repo, mediaDir, fake(pdf)).download(
        key.remoteJid,
        key.id,
      );
      expect(result.sizeBytes).toBe(pdf.length);
      expect(await readFile(result.path)).toEqual(pdf);
    });
  });

  test("accepts Baileys' canonical Opus MIME for Ogg audio downloads", async () => {
    await fixture(async ({ repo, mediaDir }) => {
      const ogg = Buffer.from("OggSfixture");
      repo.saveMessage(
        {
          key,
          message: {
            audioMessage: {
              mimetype: "audio/ogg; codecs=opus",
              fileLength: ogg.length,
              fileSha256: createHash("sha256").update(ogg).digest(),
              mediaKey: Buffer.alloc(32, 1),
              directPath: "/fixture",
            },
          },
        },
        "event",
      );
      const result = await new MediaDownloads(repo, mediaDir, fake(ogg)).download(
        key.remoteJid,
        key.id,
      );
      expect(result.mime).toBe("audio/ogg");
      expect(result.sizeBytes).toBe(ogg.length);
      expect(await readFile(result.path)).toEqual(ogg);
    });
  });
});
