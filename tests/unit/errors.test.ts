import { describe, expect, test } from "bun:test";
import {
  AppError,
  ERROR_CODES,
  errorPayload,
  isErrorCode,
  toAppError,
} from "../../src/core/errors";

describe("errors", () => {
  test("preserves explicit codes and details", () => {
    const error = new AppError(ERROR_CODES.UNSUPPORTED, "unsupported", {
      details: { operation: "x" },
    });
    expect(errorPayload(error)).toEqual({
      code: "UNSUPPORTED",
      message: "unsupported",
      details: { operation: "x" },
    });
  });

  test("normalizes unknown errors without leaking the original message", () => {
    const payload = errorPayload(new Error("contains private text"));
    expect(payload.code).toBe("INTERNAL");
    expect(payload.message).toBe("Unexpected internal error");
    expect(payload.message).not.toContain("private");
  });

  test("normalizes non-error throws", () => {
    const normalized = toAppError("boom");
    expect(normalized.code).toBe("INTERNAL");
    expect(isErrorCode(normalized.code)).toBe(true);
    expect(isErrorCode("NOT_A_CODE")).toBe(false);
  });
});
