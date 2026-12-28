import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { BufferJSON, downloadContentFromMessage } from "@whiskeysockets/baileys";
import { AppError, ERROR_CODES, isAppError } from "../../core/errors";
import type { WhatsAppRepository } from "../../storage/repository";
import { MediaReads } from "./reads";

const MAX_BYTES = 10 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
type Kind = "image" | "video" | "document" | "audio";
type DownloadSource = { mediaKey: Uint8Array; directPath?: string; url?: string };
export type MediaStreamFactory = (
  source: DownloadSource,
  kind: Kind,
  signal: AbortSignal,
) => Promise<Readable>;

const defaultStream: MediaStreamFactory = (source, kind, signal) =>
  downloadContentFromMessage(source, kind, { options: { signal } });

const fields: Record<Kind, string> = {
  image: "imageMessage",
  video: "videoMessage",
  document: "documentMessage",
  audio: "audioMessage",
};

function fixedBytes(value: unknown, length: number): Buffer | undefined {
  if (value instanceof Uint8Array) {
    return value.length === length ? Buffer.from(value) : undefined;
  }
  if (
    typeof value !== "string" ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
  ) {
    return undefined;
  }
  const bytes = Buffer.from(value, "base64");
  return bytes.length === length && bytes.toString("base64") === value ? bytes : undefined;
}

// Signatures are deliberately narrow. These identify containers, not safety.
function matchesSignature(mime: string, data: Buffer): boolean {
  switch (mime) {
    case "image/jpeg":
      return data.length >= 3 && data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
    case "image/png":
      return (
        data.length >= 8 &&
        data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      );
    case "application/pdf":
      return data.subarray(0, 5).equals(Buffer.from("%PDF-"));
    case "video/mp4":
      return data.length >= 12 && data.subarray(4, 8).equals(Buffer.from("ftyp"));
    case "audio/ogg":
      return data.subarray(0, 4).equals(Buffer.from("OggS"));
    default:
      return false;
  }
}
const allowed: Record<Exclude<Kind, "document">, string[]> = {
  image: ["image/jpeg", "image/png"],
  video: ["video/mp4"],
  audio: ["audio/ogg"],
};

function downloadFormat(kind: Kind, declared: string | null) {
  if (kind === "document") {
    // Unknown formats stay opaque; the sender never controls the local path.
    return {
      mime: declared || "application/octet-stream",
      checkSignature: declared === "application/pdf",
    };
  }
  const mime = kind === "audio" && declared === "audio/ogg; codecs=opus" ? "audio/ogg" : declared;
  if (!mime || !allowed[kind].includes(mime)) {
    throw new AppError(ERROR_CODES.UNSUPPORTED, "Media format is not supported for safe download");
  }
  return { mime, checkSignature: true };
}

/** One bounded, full original download. No reupload request or automatic retry. */
export class MediaDownloads {
  private readonly reads: MediaReads;
  constructor(
    private readonly repo: WhatsAppRepository,
    private readonly directory: string,
    private readonly streamFactory: MediaStreamFactory = defaultStream,
    private readonly timeoutMs = TIMEOUT_MS,
  ) {
    this.reads = new MediaReads(repo);
  }

  async download(chatId: string, messageId: string, participant = "") {
    if (this.repo.isRestoredAccountQuarantined()) {
      throw new AppError(
        ERROR_CODES.UNSUPPORTED,
        "Media downloads are disabled for quarantined restored accounts",
      );
    }
    const metadata = this.reads.get(chatId, messageId, participant).item;
    const kind = metadata.mediaType;
    const { mime, checkSignature } = downloadFormat(kind, metadata.declaredMime);
    const expectedSize = metadata.declaredSizeBytes;
    if (expectedSize === null || expectedSize < 1 || expectedSize > MAX_BYTES) {
      throw new AppError(
        ERROR_CODES.UNSUPPORTED,
        "Media size is missing or exceeds the download limit",
      );
    }
    const query = this.repo.db.query(`SELECT message_json FROM messages
      WHERE account_id=? AND chat_jid=? AND message_id=? AND participant_jid=? AND tombstone_scope IS NULL`);
    const row = query.get(this.repo.accountId, chatId, messageId, participant) as {
      message_json: string;
    } | null;
    if (!row) throw new AppError(ERROR_CODES.NOT_FOUND, "Media message not found in local data");
    const message = JSON.parse(row.message_json, BufferJSON.reviver);
    const media = message?.message?.[fields[kind]];
    const key = fixedBytes(media?.mediaKey, 32);
    const digest = fixedBytes(media?.fileSha256, 32);
    if (
      !key ||
      !digest ||
      (typeof media.directPath !== "string" && typeof media.url !== "string")
    ) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Media download information is incomplete");
    }
    const source: DownloadSource = {
      mediaKey: key,
      ...(typeof media.directPath === "string" ? { directPath: media.directPath } : {}),
      ...(typeof media.url === "string" ? { url: media.url } : {}),
    };

    const directory = resolve(this.directory);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = await lstat(directory);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      (stat.mode & 0o077) !== 0 ||
      (typeof process.getuid === "function" && stat.uid !== process.getuid())
    ) {
      throw new AppError(
        ERROR_CODES.PERMISSION_DENIED,
        "Media directory must be private and owned by the current user",
      );
    }
    const id = randomUUID();
    const temporary = join(directory, `.${id}.part`);
    const destination = join(directory, `${id}.bin`);
    const controller = new AbortController();
    let stream: Readable | undefined;
    let created = false;
    const timer = setTimeout(() => {
      controller.abort();
      stream?.destroy();
    }, this.timeoutMs);
    try {
      const file = await open(
        temporary,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o600,
      );
      created = true;
      try {
        const pending = this.streamFactory(source, kind, controller.signal);
        // A late factory result after abort must not leave an open network stream.
        void pending.then(
          (s) => {
            if (controller.signal.aborted) s.destroy();
          },
          () => {},
        );
        stream = await Promise.race([
          pending,
          new Promise<never>((_, reject) => {
            if (controller.signal.aborted) reject(new Error("aborted"));
            else
              controller.signal.addEventListener("abort", () => reject(new Error("aborted")), {
                once: true,
              });
          }),
        ]);
        const hash = createHash("sha256");
        let count = 0;
        let header = Buffer.alloc(0);
        for await (const value of stream) {
          if (controller.signal.aborted) throw new Error("aborted");
          if (!(value instanceof Uint8Array)) throw new Error("invalid stream");
          const chunk = Buffer.from(value);
          count += chunk.length;
          if (count > MAX_BYTES || count > expectedSize)
            throw new AppError(
              ERROR_CODES.UNSUPPORTED,
              "Media exceeds its declared size or download limit",
            );
          if (header.length < 16)
            header = Buffer.concat([header, chunk.subarray(0, 16 - header.length)]);
          hash.update(chunk);
          let offset = 0;
          while (offset < chunk.length) {
            const result = await file.write(chunk, offset, chunk.length - offset);
            if (!result.bytesWritten) throw new Error("short write");
            offset += result.bytesWritten;
          }
        }
        if (controller.signal.aborted) throw new Error("aborted");
        if (
          count !== expectedSize ||
          !timingSafeEqual(hash.digest(), digest) ||
          (checkSignature && !matchesSignature(mime, header))
        ) {
          throw new AppError(
            ERROR_CODES.UNAVAILABLE,
            "Media size, digest or content signature did not match",
          );
        }
        const current = query.get(this.repo.accountId, chatId, messageId, participant) as {
          message_json: string;
        } | null;
        if (!current || current.message_json !== row.message_json) {
          throw new AppError(ERROR_CODES.CONFLICT, "Media message changed during download");
        }
      } finally {
        await file.close();
      }
      await rename(temporary, destination);
      created = false;
      return {
        path: destination,
        mime,
        sizeBytes: expectedSize,
        variant: "original",
        warning:
          "Private local file. MIME is sender-declared; digest verification does not establish safety. Do not execute untrusted files.",
      };
    } catch (error) {
      stream?.destroy();
      if (controller.signal.aborted)
        throw new AppError(ERROR_CODES.TIMEOUT, "Media download timed out");
      if (isAppError(error)) throw error;
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Media download failed or is unavailable");
    } finally {
      clearTimeout(timer);
      controller.abort();
      if (created) await unlink(temporary);
    }
  }
}
