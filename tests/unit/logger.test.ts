import { describe, expect, test } from "bun:test";
import { AppError, ERROR_CODES } from "../../src/core/errors";
import { createLogger, redact } from "../../src/core/logger";

function capture(): { lines: string[]; write: (line: string) => void } {
  const lines: string[] = [];
  return { lines, write: (line) => lines.push(line) };
}

describe("logger", () => {
  test("redacts secrets and message bodies recursively", () => {
    const sink = capture();
    const logger = createLogger({ level: "debug", name: "test", write: sink.write });
    const payload = {
      token: "super-secret",
      body: "private message",
      nested: { caption: "document caption", transcript: "audio words", count: 2 },
      message: "also private",
    };

    logger.info("incoming", payload);

    expect(sink.lines).toHaveLength(1);
    const record = JSON.parse(sink.lines[0] as string) as Record<string, unknown>;
    expect(record.msg).toBe("incoming");
    expect(record.token).toBe("[REDACTED]");
    expect(record.body).toBe("[REDACTED]");
    expect(record.message).toBe("[REDACTED]");
    const nested = record.nested as Record<string, unknown>;
    expect(nested.caption).toBe("[REDACTED]");
    expect(nested.transcript).toBe("[REDACTED]");
    expect(nested.count).toBe(2);

    // Input must not be mutated.
    expect(payload.token).toBe("super-secret");
    expect(payload.body).toBe("private message");
  });

  test("honours level thresholds", () => {
    const sink = capture();
    const logger = createLogger({ level: "warn", write: sink.write });
    logger.debug("hidden");
    logger.info("hidden");
    logger.warn("shown");
    logger.error("shown");
    expect(sink.lines).toHaveLength(2);
  });

  test("serializes AppError code without stack leakage", () => {
    const sink = capture();
    const logger = createLogger({ level: "error", write: sink.write });
    logger.error("failed", {
      error: new AppError(ERROR_CODES.UNSUPPORTED, "not supported", {
        details: { feature: "x", token: "secret" },
      }),
    });
    const record = JSON.parse(sink.lines[0] as string) as Record<string, unknown>;
    const error = record.error as Record<string, unknown>;
    expect(error.code).toBe("UNSUPPORTED");
    expect(error.message).toBe("[REDACTED]");
    expect(error.details).toEqual({ feature: "x", token: "[REDACTED]" });
    expect(error.stack).toBeUndefined();
  });

  test("does not log exception messages or names containing private data", () => {
    const sink = capture();
    const logger = createLogger({ level: "error", write: sink.write });
    const error = new Error("token=secret-token; private message: do not publish");
    error.name = "private-credential";
    logger.error("operation failed", { error, nested: [error] });
    expect(sink.lines).toHaveLength(1);
    expect(sink.lines[0]).not.toContain("secret-token");
    expect(sink.lines[0]).not.toContain("do not publish");
    expect(sink.lines[0]).not.toContain("private-credential");
    expect(JSON.parse(sink.lines[0] as string).error).toEqual({
      name: "Error",
      message: "[REDACTED]",
    });
  });

  test("redacts a thrown string logged in an error field", () => {
    const sink = capture();
    const logger = createLogger({ level: "warn", write: sink.write });
    logger.warn("reconnect failed", {
      error: "synthetic private message and token",
      nested: { error: "nested private token" },
    });
    expect(sink.lines[0]).not.toContain("synthetic private message");
    expect(sink.lines[0]).not.toContain("nested private token");
    const record = JSON.parse(sink.lines[0] as string);
    expect(record.error).toBe("[REDACTED]");
    expect(record.nested.error).toBe("[REDACTED]");
  });

  test("bounds cycles and binary payloads", () => {
    const cyclic: Record<string, unknown> = { name: "loop" };
    cyclic.self = cyclic;
    const result = redact({ cyclic, bytes: new Uint8Array(8) }) as Record<string, unknown>;
    expect((result.cyclic as Record<string, unknown>).self).toBe("[Circular]");
    expect(result.bytes).toBe("[binary 8 bytes]");
  });

  test("child bindings are inherited and redacted", () => {
    const sink = capture();
    const logger = createLogger({ level: "info", name: "test", write: sink.write }).child({
      account: "default",
      secret: "nope",
    });
    logger.info("child log");
    const record = JSON.parse(sink.lines[0] as string) as Record<string, unknown>;
    expect(record.account).toBe("default");
    expect(record.secret).toBe("[REDACTED]");
  });
});
