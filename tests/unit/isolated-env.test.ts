import { describe, expect, test } from "bun:test";
import { isolatedEnv } from "../../scripts/isolated-test-env";

describe("integration subprocess environment", () => {
  test("replaces inherited account, paths and network backend configuration", () => {
    const env = isolatedEnv("/tmp/fixture", {
      PATH: "/fixture/bin",
      DATA_DIR: "/real/short-data",
      LIVE_TESTS: "1",
      WHATSAPP_DATA_DIR: "/real/alias-data",
      WHATSAPP_MCP_DATA_DIR: "/real/data",
      WHATSAPP_MCP_DB_PATH: "/real/db",
      WHATSAPP_MCP_MEDIA_DIR: "/real/media",
      WHATSAPP_MCP_ACCOUNT_ID: "real-account",
      WHATSAPP_MCP_LIVE_TESTS: "1",
      WHATSAPP_MCP_EMBEDDING_ENDPOINT: "http://127.0.0.1:9999",
      WHATSAPP_MCP_WHISPER_ENDPOINT: "http://127.0.0.1:9998",
    });
    expect(env).toMatchObject({
      PATH: "/fixture/bin",
      WHATSAPP_MCP_DATA_DIR: "/tmp/fixture",
      WHATSAPP_MCP_DB_PATH: "/tmp/fixture/whatsapp.db",
      WHATSAPP_MCP_MEDIA_DIR: "/tmp/fixture/media",
      WHATSAPP_MCP_ACCOUNT_ID: "default",
      WHATSAPP_MCP_LIVE_TESTS: "0",
    });
    expect(env.WHATSAPP_MCP_EMBEDDING_ENDPOINT).toBeUndefined();
    expect(env.WHATSAPP_MCP_WHISPER_ENDPOINT).toBeUndefined();
    expect(env.DATA_DIR).toBeUndefined();
    expect(env.LIVE_TESTS).toBeUndefined();
    expect(env.WHATSAPP_DATA_DIR).toBeUndefined();
  });
});
