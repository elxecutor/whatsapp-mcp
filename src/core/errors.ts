/**
 * Structured, explicit error taxonomy. Every failure surfaced to an MCP client
 * must carry a stable machine-readable code; free-form strings are insufficient.
 */
export const ERROR_CODES = {
  CONFIG_INVALID: "CONFIG_INVALID",
  INVALID_INPUT: "INVALID_INPUT",
  NOT_FOUND: "NOT_FOUND",
  CONFLICT: "CONFLICT",
  PERMISSION_DENIED: "PERMISSION_DENIED",
  UNSUPPORTED: "UNSUPPORTED",
  APPROVAL_REQUIRED: "APPROVAL_REQUIRED",
  APPROVAL_EXPIRED: "APPROVAL_EXPIRED",
  APPROVAL_MISMATCH: "APPROVAL_MISMATCH",
  APPROVAL_REPLAYED: "APPROVAL_REPLAYED",
  RATE_LIMITED: "RATE_LIMITED",
  TIMEOUT: "TIMEOUT",
  CANCELLED: "CANCELLED",
  UNAVAILABLE: "UNAVAILABLE",
  AMBIGUOUS_SEND: "AMBIGUOUS_SEND",
  EDIT_WINDOW_EXPIRED: "EDIT_WINDOW_EXPIRED",
  DELETE_WINDOW_EXPIRED: "DELETE_WINDOW_EXPIRED",
  INTERNAL: "INTERNAL",
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

const ERROR_CODE_SET: ReadonlySet<string> = new Set(Object.values(ERROR_CODES));

export interface AppErrorDetails {
  readonly [key: string]: unknown;
}

export interface AppErrorOptions {
  readonly details?: AppErrorDetails;
  readonly cause?: unknown;
}

/**
 * Base error for all expected application failures. `message` must never
 * contain credentials or message bodies.
 */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly details?: AppErrorDetails;

  constructor(code: ErrorCode, message: string, options: AppErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "AppError";
    this.code = code;
    if (options.details !== undefined) {
      this.details = options.details;
    }
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}

/** Normalize any thrown value into an AppError without leaking internals. */
export function toAppError(value: unknown): AppError {
  if (isAppError(value)) {
    return value;
  }
  if (value instanceof Error) {
    return new AppError(ERROR_CODES.INTERNAL, "Unexpected internal error", { cause: value });
  }
  return new AppError(ERROR_CODES.INTERNAL, "Unexpected non-error value thrown");
}

export interface ErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly details?: AppErrorDetails;
}

/** Serializable error shape used in MCP tool responses. */
export function errorPayload(value: unknown): ErrorPayload {
  const error = toAppError(value);
  return {
    code: error.code,
    message: error.message,
    ...(error.details === undefined ? {} : { details: error.details }),
  };
}

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && ERROR_CODE_SET.has(value);
}
