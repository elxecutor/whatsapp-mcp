import { describe, expect, test } from "bun:test";
import { inspectRuntime } from "../../src/core/runtime";

describe("runtime probes", () => {
  test("reports the capabilities the project depends on", () => {
    const runtime = inspectRuntime();
    expect(runtime.bunVersion).toBe(Bun.version);
    expect(runtime.platform).toBe(process.platform);
    expect(runtime.arch).toBe(process.arch);
    expect(runtime.sqliteFts5).toBe(true);
    expect(runtime.webCrypto).toBe(true);
    expect(runtime.webSocket).toBe(true);
  });
});
