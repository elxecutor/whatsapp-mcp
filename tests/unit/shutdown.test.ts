import { describe, expect, test } from "bun:test";
import { createShutdownHandler } from "../../src/core/shutdown";

describe("ordered clean shutdown", () => {
  test("closes MCP, lifecycle and storage once before exiting", async () => {
    const events: string[] = [];
    const handler = createShutdownHandler({
      closeServer: async () => {
        events.push("server");
      },
      stopLifecycle: async () => {
        events.push("lifecycle");
      },
      closeStorage: () => {
        events.push("storage");
      },
      logger: {
        info: () => events.push("log"),
        error: () => events.push("error"),
      },
      exit: (code) => events.push(`exit:${code}`),
    });
    await Promise.all([handler("SIGTERM"), handler("SIGINT")]);
    expect(events).toEqual(["log", "server", "lifecycle", "storage", "exit:0"]);
  });

  test("continues cleanup when an earlier close operation fails", async () => {
    const events: string[] = [];
    const handler = createShutdownHandler({
      closeServer: async () => {
        events.push("server");
        throw new Error("close failed");
      },
      stopLifecycle: async () => {
        events.push("lifecycle");
      },
      closeStorage: () => {
        events.push("storage");
      },
      logger: {
        info: () => undefined,
        error: () => events.push("logged-error"),
      },
      exit: (code) => events.push(`exit:${code}`),
    });
    await handler("SIGTERM");
    expect(events).toEqual(["server", "logged-error", "lifecycle", "storage", "exit:0"]);
  });
});
