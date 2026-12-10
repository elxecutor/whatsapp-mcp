import { AppError } from "./errors";
import { safeStringify } from "./serialize";

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

/**
 * Keys whose values must never reach stderr by default: credentials, session
 * material, and message/document content (including transcripts).
 */
const SENSITIVE_KEY_PATTERN =
  /^(?:password|passphrase|secret|token|access[_-]?token|refresh[_-]?token|auth|authorization|cookie|credential|credentials|session|session[_-]?key|private[_-]?key|api[_-]?key|qr|body|caption|text|transcript|content|message|messages|media[_-]?data|buffer)$/i;

const REDACTED = "[REDACTED]";
const MAX_DEPTH = 6;
const MAX_ARRAY_ITEMS = 50;
const MAX_STRING_LENGTH = 2_000;

export interface LoggerBindings {
  readonly [key: string]: unknown;
}

export interface Logger {
  debug(message: string, data?: LoggerBindings): void;
  info(message: string, data?: LoggerBindings): void;
  warn(message: string, data?: LoggerBindings): void;
  error(message: string, data?: LoggerBindings): void;
  child(bindings: LoggerBindings): Logger;
}

export interface LoggerOptions {
  readonly level: LogLevel;
  readonly name?: string;
  readonly bindings?: LoggerBindings;
  /** Defaults to process.stderr. MCP stdout is reserved for protocol frames. */
  readonly write?: (line: string) => void;
}

interface LogRecord {
  readonly ts: string;
  readonly level: LogLevel;
  readonly logger?: string;
  readonly msg: string;
  readonly [key: string]: unknown;
}

function truncateString(value: string): string {
  if (value.length <= MAX_STRING_LENGTH) {
    return value;
  }
  return `${value.slice(0, MAX_STRING_LENGTH)}…[truncated ${value.length - MAX_STRING_LENGTH} chars]`;
}

/**
 * Deep redaction for log payloads. Unknown objects are handled defensively and
 * cycles/oversized structures are bounded so logging cannot explode or hang.
 */
export function redact(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    return truncateString(value);
  }
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return value;
  }
  if (typeof value === "function") {
    return "[Function]";
  }
  if (value instanceof Error) {
    return {
      // Third-party error names and messages can contain credentials or content.
      name: value instanceof AppError ? "AppError" : "Error",
      message: REDACTED,
      ...(value instanceof AppError
        ? {
            code: value.code,
            ...(value.details === undefined
              ? {}
              : { details: redact(value.details, depth + 1, seen) }),
          }
        : {}),
    };
  }
  if (value instanceof Uint8Array) {
    return `[binary ${value.byteLength} bytes]`;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (depth >= MAX_DEPTH) {
    return "[MaxDepth]";
  }
  if (typeof value === "object") {
    if (seen.has(value)) {
      return "[Circular]";
    }
    seen.add(value);
    if (Array.isArray(value)) {
      const items = value.slice(0, MAX_ARRAY_ITEMS).map((item) => redact(item, depth + 1, seen));
      if (value.length > MAX_ARRAY_ITEMS) {
        items.push(`[+${value.length - MAX_ARRAY_ITEMS} more]`);
      }
      return items;
    }
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      result[key] =
        SENSITIVE_KEY_PATTERN.test(key) ||
        (key.toLowerCase() === "error" && typeof entry === "string")
          ? REDACTED
          : redact(entry, depth + 1, seen);
    }
    return result;
  }
  return String(value);
}

function normalizeBindings(bindings: LoggerBindings | undefined): Record<string, unknown> {
  if (bindings === undefined) {
    return {};
  }
  const redacted = redact(bindings);
  return typeof redacted === "object" && redacted !== null && !Array.isArray(redacted)
    ? (redacted as Record<string, unknown>)
    : { value: redacted };
}

export function createLogger(options: LoggerOptions): Logger {
  const threshold = LEVEL_WEIGHT[options.level];
  const write =
    options.write ??
    ((line: string) => {
      process.stderr.write(`${line}\n`);
    });
  const bindings = options.bindings ?? {};

  const log = (level: LogLevel, message: string, data?: LoggerBindings): void => {
    if (LEVEL_WEIGHT[level] < threshold) {
      return;
    }
    const record: LogRecord = {
      ts: new Date().toISOString(),
      level,
      ...(options.name === undefined ? {} : { logger: options.name }),
      msg: truncateString(message),
      ...normalizeBindings(bindings),
      ...normalizeBindings(data),
    };
    write(safeStringify(record));
  };

  return {
    debug: (message, data) => log("debug", message, data),
    info: (message, data) => log("info", message, data),
    warn: (message, data) => log("warn", message, data),
    error: (message, data) => log("error", message, data),
    child: (extra) =>
      createLogger({
        level: options.level,
        ...(options.name === undefined ? {} : { name: options.name }),
        bindings: { ...bindings, ...extra },
        write,
      }),
  };
}

/** Logger that discards everything; useful in tests. */
export function createNullLogger(): Logger {
  const noop = (): void => {};
  return {
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    child: createNullLogger,
  };
}
