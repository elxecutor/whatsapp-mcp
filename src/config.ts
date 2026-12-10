import { resolve } from "node:path";
import { z } from "zod";
import { AppError, ERROR_CODES } from "./core/errors";

const envSchema = z.object({
  WHATSAPP_MCP_DATA_DIR: z.string().min(1).optional(),
  WHATSAPP_MCP_ACCOUNT_ID: z.string().min(1).max(128).optional(),
  WHATSAPP_MCP_LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).optional(),
  WHATSAPP_MCP_MAX_PAGE_SIZE: z.coerce.number().int().min(1).max(200).optional(),
  WHATSAPP_MCP_DB_PATH: z.string().min(1).optional(),
  WHATSAPP_MCP_MEDIA_DIR: z.string().min(1).optional(),
  WHATSAPP_MCP_LIVE_TESTS: z
    .enum(["0", "1", "true", "false"])
    .optional()
    .transform((value) => value === "1" || value === "true"),
  WHATSAPP_MCP_WHISPER_ENDPOINT: z.string().url().optional(),
  WHATSAPP_MCP_WHISPER_MODEL: z.string().min(1).max(128).optional(),
  WHATSAPP_MCP_HEX_CLI_TRANSCRIBE: z
    .enum(["0", "1", "true", "false"])
    .optional()
    .transform((value) => value === "1" || value === "true"),
  WHATSAPP_MCP_EMBEDDING_ENDPOINT: z.string().url().optional(),
  WHATSAPP_MCP_EMBEDDING_MODEL: z.string().min(1).max(128).optional(),
  WHATSAPP_MCP_EMBEDDING_BACKEND_ID: z.string().min(1).max(128).optional(),
  WHATSAPP_MCP_EMBEDDING_BACKEND_VERSION: z.string().min(1).max(128).optional(),
});

export interface Config {
  readonly dataDir: string;
  readonly accountId: string;
  readonly logLevel: "debug" | "info" | "warn" | "error";
  readonly maxPageSize: number;
  readonly dbPath: string;
  readonly mediaDir: string;
  readonly liveTests: boolean;
  readonly whisperEndpoint: string | undefined;
  readonly whisperModel: string;
  readonly hexCliTranscribe: boolean;
  readonly embeddingEndpoint: string | undefined;
  readonly embeddingModel: string;
  readonly embeddingBackendId: string;
  readonly embeddingBackendVersion: string;
}

export interface LoadConfigOptions {
  readonly env?: Record<string, string | undefined>;
  readonly cwd?: string;
}

function expandHome(value: string): string {
  if (value === "~") {
    return process.env.HOME ?? value;
  }
  if (value.startsWith("~/")) {
    return `${process.env.HOME ?? "~"}${value.slice(1)}`;
  }
  return value;
}

function absolutePath(value: string, cwd: string): string {
  return resolve(cwd, expandHome(value));
}

/**
 * Parse and validate configuration. Invalid values fail fast with a stable
 * CONFIG_INVALID error rather than falling back silently.
 */
export function loadConfig(options: LoadConfigOptions = {}): Config {
  const originalEnv = options.env ?? process.env;
  const env = { ...originalEnv };
  // Refuse disagreement rather than silently selecting a different account or path.
  for (const name of Object.keys(envSchema.shape)) {
    const suffix = name.replace(/^WHATSAPP_MCP_/, "");
    const aliases = [suffix, `WHATSAPP_${suffix}`, name];
    const provided = aliases.filter((alias) => originalEnv[alias] !== undefined);
    if (new Set(provided.map((alias) => originalEnv[alias])).size > 1) {
      throw new AppError(
        ERROR_CODES.CONFIG_INVALID,
        `Conflicting configuration: ${provided.join(", ")}`,
      );
    }
    if (provided[0]) env[name] = originalEnv[provided[0]];
  }
  const cwd = options.cwd ?? process.cwd();

  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
    }));
    throw new AppError(ERROR_CODES.CONFIG_INVALID, "Invalid environment configuration", {
      details: { issues },
    });
  }

  const values = parsed.data;
  const whisperEndpoint = values.WHATSAPP_MCP_WHISPER_ENDPOINT;
  if (whisperEndpoint !== undefined) {
    const endpoint = new URL(whisperEndpoint);
    if (
      endpoint.protocol !== "http:" ||
      !["127.0.0.1", "[::1]"].includes(endpoint.hostname) ||
      endpoint.username !== "" ||
      endpoint.password !== "" ||
      endpoint.search !== "" ||
      endpoint.hash !== ""
    ) {
      throw new AppError(
        ERROR_CODES.CONFIG_INVALID,
        "Whisper endpoint must be a plain HTTP URL on a numeric loopback address without credentials or query parameters",
      );
    }
  }
  const embeddingEndpoint = values.WHATSAPP_MCP_EMBEDDING_ENDPOINT;
  if (embeddingEndpoint !== undefined) {
    const endpoint = new URL(embeddingEndpoint);
    if (
      endpoint.protocol !== "http:" ||
      !["127.0.0.1", "[::1]"].includes(endpoint.hostname) ||
      endpoint.username !== "" ||
      endpoint.password !== "" ||
      endpoint.search !== "" ||
      endpoint.hash !== ""
    ) {
      throw new AppError(
        ERROR_CODES.CONFIG_INVALID,
        "Embedding endpoint must be a plain HTTP URL on a numeric loopback address without credentials or query parameters",
      );
    }
  }
  const dataDir = absolutePath(values.WHATSAPP_MCP_DATA_DIR ?? "./data", cwd);
  const dbPath = absolutePath(values.WHATSAPP_MCP_DB_PATH ?? "whatsapp.db", dataDir);
  const mediaDir = absolutePath(values.WHATSAPP_MCP_MEDIA_DIR ?? "media", dataDir);

  return Object.freeze({
    dataDir,
    accountId: values.WHATSAPP_MCP_ACCOUNT_ID ?? "default",
    logLevel: values.WHATSAPP_MCP_LOG_LEVEL ?? "info",
    maxPageSize: values.WHATSAPP_MCP_MAX_PAGE_SIZE ?? 50,
    dbPath,
    mediaDir,
    liveTests: values.WHATSAPP_MCP_LIVE_TESTS ?? false,
    whisperEndpoint,
    whisperModel: values.WHATSAPP_MCP_WHISPER_MODEL ?? "whisper-1",
    hexCliTranscribe: values.WHATSAPP_MCP_HEX_CLI_TRANSCRIBE ?? false,
    embeddingEndpoint,
    embeddingModel: values.WHATSAPP_MCP_EMBEDDING_MODEL ?? "local",
    embeddingBackendId: values.WHATSAPP_MCP_EMBEDDING_BACKEND_ID ?? "openai-compatible-local",
    embeddingBackendVersion: values.WHATSAPP_MCP_EMBEDDING_BACKEND_VERSION ?? "unspecified",
  });
}
