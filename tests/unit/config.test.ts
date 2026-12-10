import { describe, expect, test } from "bun:test";
import { loadConfig } from "../../src/config";
import { AppError } from "../../src/core/errors";

describe("loadConfig", () => {
  test("supports shorter environment names and rejects conflicting aliases", () => {
    const config = loadConfig({
      cwd: "/tmp/example-project",
      env: { DATA_DIR: "private", LOG_LEVEL: "debug" },
    });
    expect(config.dataDir).toBe("/tmp/example-project/private");
    expect(config.logLevel).toBe("debug");
    expect(() =>
      loadConfig({ env: { WHATSAPP_DATA_DIR: "a", WHATSAPP_MCP_DATA_DIR: "b" } }),
    ).toThrow(AppError);
    expect(() => loadConfig({ env: { DATA_DIR: "a", WHATSAPP_DATA_DIR: "b" } })).toThrow(AppError);
  });
  test("applies documented defaults relative to cwd", () => {
    const config = loadConfig({ env: {}, cwd: "/tmp/example-project" });
    expect(config.dataDir).toBe("/tmp/example-project/data");
    expect(config.dbPath).toBe("/tmp/example-project/data/whatsapp.db");
    expect(config.mediaDir).toBe("/tmp/example-project/data/media");
    expect(config.accountId).toBe("default");
    expect(config.logLevel).toBe("info");
    expect(config.maxPageSize).toBe(50);
    expect(config.liveTests).toBe(false);
    expect(config.whisperEndpoint).toBeUndefined();
    expect(config.whisperModel).toBe("whisper-1");
    expect(config.embeddingEndpoint).toBeUndefined();
    expect(config.embeddingModel).toBe("local");
    expect(config.embeddingBackendId).toBe("openai-compatible-local");
    expect(config.embeddingBackendVersion).toBe("unspecified");
    expect(config.hexCliTranscribe).toBe(false);
  });

  test("honours explicit paths and account settings", () => {
    const config = loadConfig({
      cwd: "/tmp/example-project",
      env: {
        WHATSAPP_MCP_DATA_DIR: "/var/lib/whatsapp-mcp",
        WHATSAPP_MCP_ACCOUNT_ID: "personal",
        WHATSAPP_MCP_LOG_LEVEL: "debug",
        WHATSAPP_MCP_MAX_PAGE_SIZE: "25",
        WHATSAPP_MCP_MEDIA_DIR: "/srv/media",
        WHATSAPP_MCP_LIVE_TESTS: "1",
        WHATSAPP_MCP_HEX_CLI_TRANSCRIBE: "true",
      },
    });
    expect(config.dataDir).toBe("/var/lib/whatsapp-mcp");
    expect(config.dbPath).toBe("/var/lib/whatsapp-mcp/whatsapp.db");
    expect(config.mediaDir).toBe("/srv/media");
    expect(config.accountId).toBe("personal");
    expect(config.logLevel).toBe("debug");
    expect(config.maxPageSize).toBe(25);
    expect(config.liveTests).toBe(true);
    expect(config.hexCliTranscribe).toBe(true);
  });

  test("treats sqlite paths as relative to the data directory", () => {
    const config = loadConfig({
      cwd: "/tmp/example-project",
      env: { WHATSAPP_MCP_DATA_DIR: "private-state", WHATSAPP_MCP_DB_PATH: "db/main.db" },
    });
    expect(config.dataDir).toBe("/tmp/example-project/private-state");
    expect(config.dbPath).toBe("/tmp/example-project/private-state/db/main.db");
  });

  test("rejects an out-of-range page size", () => {
    expect(() =>
      loadConfig({ env: { WHATSAPP_MCP_MAX_PAGE_SIZE: "500" }, cwd: "/tmp/example-project" }),
    ).toThrow(AppError);
    try {
      loadConfig({ env: { WHATSAPP_MCP_MAX_PAGE_SIZE: "500" }, cwd: "/tmp/example-project" });
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).code).toBe("CONFIG_INVALID");
    }
  });

  test("rejects an unknown log level", () => {
    expect(() =>
      loadConfig({ env: { WHATSAPP_MCP_LOG_LEVEL: "trace" }, cwd: "/tmp/example-project" }),
    ).toThrow(AppError);
  });

  test("accepts a numeric loopback Whisper endpoint and rejects remote endpoints", () => {
    const config = loadConfig({
      env: {
        WHATSAPP_MCP_WHISPER_ENDPOINT: "http://127.0.0.1:8080/v1/audio/transcriptions",
        WHATSAPP_MCP_WHISPER_MODEL: "local-whisper-medium",
      },
      cwd: "/tmp/example-project",
    });
    expect(config.whisperEndpoint).toBe("http://127.0.0.1:8080/v1/audio/transcriptions");
    expect(config.whisperModel).toBe("local-whisper-medium");
    for (const endpoint of [
      "https://127.0.0.1/transcribe",
      "http://localhost:8080/transcribe",
      "http://192.168.1.20:8080/transcribe",
      "http://user:pass@127.0.0.1/transcribe",
      "http://127.0.0.1/transcribe?token=secret",
    ]) {
      expect(() =>
        loadConfig({
          env: { WHATSAPP_MCP_WHISPER_ENDPOINT: endpoint },
          cwd: "/tmp/example-project",
        }),
      ).toThrow(expect.objectContaining({ code: "CONFIG_INVALID" }));
    }
  });

  test("accepts only a numeric loopback embedding endpoint", () => {
    const config = loadConfig({
      env: {
        WHATSAPP_MCP_EMBEDDING_ENDPOINT: "http://127.0.0.1:11434",
        WHATSAPP_MCP_EMBEDDING_MODEL: "nomic-embed-text",
        WHATSAPP_MCP_EMBEDDING_BACKEND_ID: "ollama-local",
        WHATSAPP_MCP_EMBEDDING_BACKEND_VERSION: "0.13.0",
      },
      cwd: "/tmp/example-project",
    });
    expect(config.embeddingEndpoint).toBe("http://127.0.0.1:11434");
    expect(config.embeddingModel).toBe("nomic-embed-text");
    expect(config.embeddingBackendId).toBe("ollama-local");
    expect(config.embeddingBackendVersion).toBe("0.13.0");
    for (const endpoint of [
      "https://127.0.0.1:11434",
      "http://localhost:11434",
      "http://192.168.1.2:11434",
      "http://127.0.0.1:11434?token=secret",
    ]) {
      expect(() =>
        loadConfig({
          env: { WHATSAPP_MCP_EMBEDDING_ENDPOINT: endpoint },
          cwd: "/tmp/example-project",
        }),
      ).toThrow(expect.objectContaining({ code: "CONFIG_INVALID" }));
    }
  });

  test("resolves an explicit absolute database path", () => {
    const config = loadConfig({
      env: { WHATSAPP_MCP_DB_PATH: "/tmp/state/custom.db" },
      cwd: "/tmp/example-project",
    });
    expect(config.dbPath).toBe("/tmp/state/custom.db");
  });
});
