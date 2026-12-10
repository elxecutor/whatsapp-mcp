import { join } from "node:path";

const CONFIG_NAMES = new Set([
  "DATA_DIR",
  "ACCOUNT_ID",
  "LOG_LEVEL",
  "MAX_PAGE_SIZE",
  "DB_PATH",
  "MEDIA_DIR",
  "LIVE_TESTS",
  "WHISPER_ENDPOINT",
  "WHISPER_MODEL",
  "HEX_CLI_TRANSCRIBE",
  "EMBEDDING_ENDPOINT",
  "EMBEDDING_MODEL",
  "EMBEDDING_BACKEND_ID",
  "EMBEDDING_BACKEND_VERSION",
]);

/** Never let a test subprocess inherit a real account, path, or live backend. */
export function isolatedEnv(
  dataDir: string,
  parent: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parent)) {
    if (value !== undefined && !key.startsWith("WHATSAPP_") && !CONFIG_NAMES.has(key))
      env[key] = value;
  }
  return {
    ...env,
    WHATSAPP_MCP_DATA_DIR: dataDir,
    WHATSAPP_MCP_DB_PATH: join(dataDir, "whatsapp.db"),
    WHATSAPP_MCP_MEDIA_DIR: join(dataDir, "media"),
    WHATSAPP_MCP_ACCOUNT_ID: "default",
    WHATSAPP_MCP_LIVE_TESTS: "0",
    WHATSAPP_MCP_LOG_LEVEL: "error",
  };
}
