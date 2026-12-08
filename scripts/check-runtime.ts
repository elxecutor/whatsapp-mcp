/**
 * Runtime feasibility probe. Run with: bun run scripts/check-runtime.ts
 * This is a developer script, not the MCP server, so stdout output is allowed.
 */
const baileys = await import("@whiskeysockets/baileys");

const requiredBaileysExports = [
  "makeWASocket",
  "useMultiFileAuthState",
  "makeCacheableSignalKeyStore",
  "fetchLatestBaileysVersion",
  "DisconnectReason",
  "proto",
  "Browsers",
] as const;

const missing = requiredBaileysExports.filter(
  (name) => (baileys as Record<string, unknown>)[name] === undefined,
);

const report = {
  bun: Bun.version,
  platform: process.platform,
  arch: process.arch,
  webCrypto: typeof globalThis.crypto?.subtle?.digest === "function",
  webSocket: typeof WebSocket === "function",
  baileys: {
    version: (await import("@whiskeysockets/baileys/package.json")).default.version,
    loaded: true,
    missingExports: missing,
  },
};

console.log(JSON.stringify(report, null, 2));
if (missing.length > 0) {
  console.error(`Missing Baileys exports: ${missing.join(", ")}`);
  process.exit(1);
}

export {};
