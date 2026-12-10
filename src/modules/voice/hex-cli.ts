import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppError, ERROR_CODES } from "../../core/errors";
import { convertAudioToWav } from "./ffmpeg";
import type { TranscriptionResult } from "./transcribe";

const MAX_INPUT_BYTES = 10 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;

function finalizeStreamingWav(input: Buffer): Buffer {
  const wav = Buffer.from(input);
  let offset = 12;
  while (offset + 8 <= wav.length) {
    const size = wav.readUInt32LE(offset + 4);
    if (wav.toString("ascii", offset, offset + 4) === "data" && size === 0xffff_ffff) {
      const dataLength = wav.length - offset - 8;
      if (dataLength % 2 !== 0) {
        throw new AppError(ERROR_CODES.UNAVAILABLE, "FFmpeg returned misaligned PCM audio");
      }
      wav.writeUInt32LE(dataLength, offset + 4);
      wav.writeUInt32LE(wav.length - 8, 4);
      return wav;
    }
    if (size === 0xffff_ffff || offset + 8 + size > wav.length) break;
    offset += 8 + size + (size % 2);
  }
  return wav;
}

/** Direct adapter for Hex's selected local model; never opens a network endpoint. */
export class HexCliTranscriber {
  readonly enabled = true;
  private readonly binary: string;
  private readonly timeoutMs: number;
  private readonly convert: (input: Uint8Array) => Promise<Buffer>;

  constructor(
    options: {
      readonly binary?: string;
      readonly timeoutMs?: number;
      readonly convert?: (input: Uint8Array) => Promise<Buffer>;
    } = {},
  ) {
    this.binary = options.binary ?? "hex";
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.convert = options.convert ?? convertAudioToWav;
    if (
      !this.binary ||
      this.binary.includes("\0") ||
      !Number.isSafeInteger(this.timeoutMs) ||
      this.timeoutMs < 1 ||
      this.timeoutMs > 300_000
    ) {
      throw new AppError(ERROR_CODES.CONFIG_INVALID, "Invalid Hex CLI transcription configuration");
    }
  }

  async transcribe(input: Uint8Array): Promise<TranscriptionResult> {
    if (
      !(input instanceof Uint8Array) ||
      input.byteLength < 1 ||
      input.byteLength > MAX_INPUT_BYTES
    ) {
      throw new AppError(
        ERROR_CODES.UNSUPPORTED,
        "Audio input is empty or exceeds the 10 MiB limit",
      );
    }
    const wav = finalizeStreamingWav(await this.convert(input));
    if (
      wav.length < 44 ||
      wav.length > 32 * 1024 * 1024 ||
      wav.subarray(0, 4).toString("ascii") !== "RIFF" ||
      wav.subarray(8, 12).toString("ascii") !== "WAVE"
    ) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "FFmpeg returned an invalid WAV stream");
    }
    const directory = await mkdtemp(join(tmpdir(), "whatsapp-mcp-hex-"));
    const path = join(directory, "voice-note.wav");
    try {
      await writeFile(path, wav, { mode: 0o600, flag: "wx" });
      const status = await this.run(["model", "status"]);
      const statusFields = status.split("\t");
      if (statusFields[0] !== "installed" || statusFields[1] !== "verified") {
        throw new AppError(
          ERROR_CODES.UNAVAILABLE,
          "Hex selected model is not installed and verified",
        );
      }
      const model = statusFields[2];
      if (!model || Buffer.byteLength(model, "utf8") > 128) {
        throw new AppError(ERROR_CODES.UNAVAILABLE, "Hex model identity is invalid");
      }
      const text = await this.run(["model", "transcribe", "--language", "en", path]);
      return {
        text,
        language: "en",
        model,
        backend: "hex-cli-local",
      };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async run(args: string[]): Promise<string> {
    return await new Promise<string>((resolve, reject) => {
      const child = spawn(this.binary, args, {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
      let settled = false;
      let stdout = "";
      let bytes = 0;
      const timer = setTimeout(() => {
        finishError(new AppError(ERROR_CODES.TIMEOUT, "Hex local transcription timed out"));
      }, this.timeoutMs);
      const finishError = (error: AppError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.kill("SIGKILL");
        reject(error);
      };
      child.stdout.on("data", (chunk: Buffer | Uint8Array) => {
        if (settled) return;
        bytes += chunk.byteLength;
        if (bytes > MAX_OUTPUT_BYTES) {
          finishError(
            new AppError(ERROR_CODES.UNAVAILABLE, "Hex transcript exceeds the 64 KiB limit"),
          );
          return;
        }
        stdout += Buffer.from(chunk).toString("utf8");
      });
      child.once("error", () => {
        finishError(new AppError(ERROR_CODES.UNSUPPORTED, "Hex CLI executable is unavailable"));
      });
      child.once("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code !== 0) {
          reject(new AppError(ERROR_CODES.UNAVAILABLE, "Hex local transcription failed"));
          return;
        }
        resolve(stdout.trim());
      });
    });
  }
}
