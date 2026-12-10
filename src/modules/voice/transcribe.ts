import { AppError, ERROR_CODES } from "../../core/errors";
import { convertAudioToWav } from "./ffmpeg";

const MAX_INPUT_BYTES = 10 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]"]);
type FetchLike = (input: URL, init: RequestInit) => Promise<Response>;

export interface TranscriptionResult {
  readonly text: string;
  readonly language: string | null;
  readonly model: string;
  readonly backend: "local-whisper-compatible" | "hex-cli-local";
}

function assertLocalEndpoint(value: string | undefined): URL | undefined {
  if (value === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AppError(ERROR_CODES.CONFIG_INVALID, "Invalid local Whisper endpoint");
  }
  if (
    url.protocol !== "http:" ||
    !LOOPBACK_HOSTS.has(url.hostname) ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new AppError(
      ERROR_CODES.CONFIG_INVALID,
      "Whisper endpoint must use plain HTTP on numeric loopback without credentials or query parameters",
    );
  }
  return url;
}

async function boundedText(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new AppError(
          ERROR_CODES.UNAVAILABLE,
          "Transcription response exceeds the 64 KiB limit",
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(
    chunks.map((chunk) => Buffer.from(chunk)),
    size,
  ).toString("utf8");
}

function parseTranscription(data: unknown, defaultModel: string): TranscriptionResult {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new AppError(ERROR_CODES.UNAVAILABLE, "Local transcription response is invalid");
  }
  const payload = data as Record<string, unknown>;
  if (
    typeof payload.text !== "string" ||
    Buffer.byteLength(payload.text, "utf8") > MAX_RESPONSE_BYTES ||
    (payload.language !== undefined &&
      payload.language !== null &&
      (typeof payload.language !== "string" || Buffer.byteLength(payload.language, "utf8") > 64)) ||
    (payload.model !== undefined &&
      (typeof payload.model !== "string" || Buffer.byteLength(payload.model, "utf8") > 128))
  ) {
    throw new AppError(ERROR_CODES.UNAVAILABLE, "Local transcription response is invalid");
  }
  return {
    text: payload.text,
    language: typeof payload.language === "string" ? payload.language : null,
    model: typeof payload.model === "string" ? payload.model : defaultModel,
    backend: "local-whisper-compatible",
  };
}

/**
 * OpenAI-compatible `/v1/audio/transcriptions` client restricted to a numeric
 * loopback endpoint. There is no remote fallback and redirects are rejected.
 */
export class LocalWhisperTranscriber {
  private readonly endpoint: URL | undefined;
  private readonly model: string;
  private readonly timeoutMs: number;

  constructor(
    options: {
      readonly endpoint?: string | undefined;
      readonly model?: string | undefined;
      readonly timeoutMs?: number;
      readonly convert?: ((input: Uint8Array) => Promise<Buffer>) | undefined;
      readonly fetcher?: FetchLike | undefined;
    } = {},
  ) {
    this.endpoint = assertLocalEndpoint(options.endpoint);
    this.model = options.model ?? "whisper-1";
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.convert = options.convert ?? convertAudioToWav;
    this.fetcher = options.fetcher ?? ((input, init) => fetch(input, init));
    if (
      !this.model ||
      Buffer.byteLength(this.model, "utf8") > 128 ||
      !Number.isSafeInteger(this.timeoutMs) ||
      this.timeoutMs < 1 ||
      this.timeoutMs > 120_000
    ) {
      throw new AppError(ERROR_CODES.CONFIG_INVALID, "Invalid local transcription configuration");
    }
  }

  private readonly convert: (input: Uint8Array) => Promise<Buffer>;
  private readonly fetcher: FetchLike;

  get enabled(): boolean {
    return this.endpoint !== undefined;
  }

  async transcribe(input: Uint8Array): Promise<TranscriptionResult> {
    if (!this.endpoint) {
      throw new AppError(
        ERROR_CODES.UNSUPPORTED,
        "Local transcription is disabled; configure a loopback Whisper-compatible endpoint",
      );
    }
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
    const wav = await this.convert(input);
    const form = new FormData();
    form.append("model", this.model);
    form.append("file", new Blob([Uint8Array.from(wav)], { type: "audio/wav" }), "voice-note.wav");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetcher(this.endpoint, {
        method: "POST",
        body: form,
        signal: controller.signal,
        redirect: "error",
      });
      if (!response.ok) {
        throw new AppError(
          ERROR_CODES.UNAVAILABLE,
          "Local transcription backend returned an error",
        );
      }
      let data: unknown;
      try {
        data = JSON.parse(await boundedText(response));
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError(ERROR_CODES.UNAVAILABLE, "Local transcription response is invalid");
      }
      return parseTranscription(data, this.model);
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (controller.signal.aborted) {
        throw new AppError(ERROR_CODES.TIMEOUT, "Local transcription timed out");
      }
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Local transcription backend is unavailable");
    } finally {
      clearTimeout(timer);
    }
  }
}
