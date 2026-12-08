import { sqliteFts5Available } from "../storage/sqlite";

export interface RuntimeInfo {
  readonly bunVersion: string;
  readonly platform: string;
  readonly arch: string;
  readonly sqliteFts5: boolean;
  readonly webCrypto: boolean;
  readonly webSocket: boolean;
}

/**
 * Feature-detect the runtime capabilities Baileys and local search depend on.
 * This must be checked on the actual OS/Bun combination, not assumed.
 */
export function inspectRuntime(): RuntimeInfo {
  return Object.freeze({
    bunVersion: Bun.version,
    platform: process.platform,
    arch: process.arch,
    sqliteFts5: sqliteFts5Available(),
    webCrypto: typeof globalThis.crypto?.subtle?.digest === "function",
    webSocket: typeof WebSocket === "function",
  });
}
