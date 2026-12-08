import type makeWASocket from "@whiskeysockets/baileys";

export type BaileysLogger = NonNullable<Parameters<typeof makeWASocket>[0]["logger"]>;

/** Suppress Baileys' raw Pino output, which can contain QR/session material. */
export const silentBaileysLogger: BaileysLogger = {
  level: "silent",
  child: () => silentBaileysLogger,
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};
