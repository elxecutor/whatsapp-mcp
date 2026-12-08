import { describe, expect, test } from "bun:test";

describe("Baileys on Bun", () => {
  test("loads the pinned Baileys package with required exports", async () => {
    const baileys = await import("@whiskeysockets/baileys");
    expect(typeof baileys.makeWASocket).toBe("function");
    expect(typeof baileys.useMultiFileAuthState).toBe("function");
    expect(typeof baileys.makeCacheableSignalKeyStore).toBe("function");
    expect(typeof baileys.fetchLatestBaileysVersion).toBe("function");
    expect(baileys.DisconnectReason).toBeDefined();
    expect(baileys.proto).toBeDefined();
    expect(baileys.Browsers).toBeDefined();
  }, 30_000);

  test("has WebCrypto and WebSocket primitives", () => {
    expect(typeof globalThis.crypto?.subtle?.digest).toBe("function");
    expect(typeof WebSocket).toBe("function");
  });
});
