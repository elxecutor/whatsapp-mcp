import { join } from "node:path";

/** Never let a test subprocess inherit a real account, path, or live backend. */
export function isolatedEnv(
  dataDir: string,
  parent: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parent)) {
    if (value !== undefined && !key.startsWith("WHATSAPP_MCP_")) env[key] = value;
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
