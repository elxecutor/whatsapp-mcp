import { describe, expect, test } from "bun:test";
import { silentBaileysLogger } from "../../src/whatsapp/baileys-logger";

describe("Baileys logger", () => {
  test("suppresses raw protocol log entries, including child loggers", () => {
    expect(silentBaileysLogger.level).toBe("silent");
    expect(silentBaileysLogger.child({ class: "test" })).toBe(silentBaileysLogger);
    expect(() => {
      silentBaileysLogger.trace({ qr: "sensitive" });
      silentBaileysLogger.debug({ body: "private" });
      silentBaileysLogger.info({ session: "sensitive" });
      silentBaileysLogger.warn({ token: "sensitive" });
      silentBaileysLogger.error({ credentials: "sensitive" });
    }).not.toThrow();
  });
});
