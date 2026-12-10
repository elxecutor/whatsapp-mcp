import { spawn } from "node:child_process";
import { AppError, ERROR_CODES } from "../../core/errors";

const MAX_INPUT_BYTES = 10 * 1024 * 1024;
const MAX_WAV_BYTES = 32 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Convert a bounded input audio container to mono 16 kHz PCM WAV using
 * FFmpeg via stdin/stdout. No shell is used, and media metadata is not logged.
 */
export async function convertAudioToWav(
  input: Uint8Array,
  options: { readonly timeoutMs?: number; readonly ffmpegPath?: string } = {},
): Promise<Buffer> {
  if (
    !(input instanceof Uint8Array) ||
    input.byteLength < 1 ||
    input.byteLength > MAX_INPUT_BYTES
  ) {
    throw new AppError(ERROR_CODES.UNSUPPORTED, "Audio input is empty or exceeds the 10 MiB limit");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid FFmpeg timeout");
  }
  const binary = options.ffmpegPath ?? "ffmpeg";
  return await new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    let bytes = 0;
    const chunks: Buffer[] = [];
    const child = spawn(
      binary,
      [
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "pipe",
        "-i",
        "pipe:0",
        "-map",
        "0:a:0",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-f",
        "wav",
        "pipe:1",
      ],
      { stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
    );
    const timer = setTimeout(() => {
      finishError(new AppError(ERROR_CODES.TIMEOUT, "FFmpeg audio conversion timed out"));
    }, timeoutMs);
    const finishError = (error: AppError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      reject(error);
    };
    child.stdout.on("data", (value: Buffer | Uint8Array) => {
      if (settled) return;
      const chunk = Buffer.from(value);
      bytes += chunk.length;
      if (bytes > MAX_WAV_BYTES) {
        finishError(
          new AppError(ERROR_CODES.UNSUPPORTED, "Converted audio exceeds the 32 MiB limit"),
        );
        return;
      }
      chunks.push(chunk);
    });
    child.once("error", () => {
      finishError(new AppError(ERROR_CODES.UNSUPPORTED, "FFmpeg executable is unavailable"));
    });
    child.stdin.on("error", () => {
      // A decoder failure commonly closes stdin early; the close event reports it.
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new AppError(ERROR_CODES.UNAVAILABLE, "FFmpeg could not decode this audio"));
        return;
      }
      const wav = Buffer.concat(chunks, bytes);
      if (
        wav.length < 44 ||
        wav.subarray(0, 4).toString("ascii") !== "RIFF" ||
        wav.subarray(8, 12).toString("ascii") !== "WAVE"
      ) {
        reject(new AppError(ERROR_CODES.UNAVAILABLE, "FFmpeg returned an invalid WAV stream"));
        return;
      }
      resolve(wav);
    });
    child.stdin.end(Buffer.from(input));
  });
}
