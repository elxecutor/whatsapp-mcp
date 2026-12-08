/**
 * Opt-in live restart test. Starts the stdio server with the existing local
 * credentials, waits for an online connection, and sends no WhatsApp messages.
 *
 * Run explicitly:
 *   WHATSAPP_MCP_LIVE_TESTS=1 bun run scripts/live-connection-test.ts
 */
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

if (process.env.WHATSAPP_MCP_LIVE_TESTS !== "1") {
  console.error("Set WHATSAPP_MCP_LIVE_TESTS=1 to opt in to this online connection test.");
  process.exit(2);
}

const root = resolve(import.meta.dir, "..");
const dataDir = resolve(process.env.WHATSAPP_MCP_DATA_DIR ?? "./data");
const env: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env)) {
  if (value !== undefined) env[key] = value;
}
env.WHATSAPP_MCP_DATA_DIR = dataDir;
env.WHATSAPP_MCP_LIVE_TESTS = "1";
env.WHATSAPP_MCP_LOG_LEVEL = "error";

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["run", resolve(root, "src/index.ts")],
  cwd: root,
  env,
  stderr: "pipe",
});
const client = new Client({ name: "whatsapp-mcp-live-connection-test", version: "0.1.0" });

function getConnectionState(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null || !("content" in result)) return;
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
  const first = content?.[0];
  if (first?.type !== "text" || first.text === undefined) return;
  const parsed = JSON.parse(first.text) as {
    ok?: boolean;
    data?: { connection?: { state?: string }; credentialsPresent?: boolean };
  };
  if (parsed.ok !== true || parsed.data?.credentialsPresent !== true) {
    throw new Error("Connection status did not confirm persisted credentials.");
  }
  return parsed.data.connection?.state;
}

try {
  await client.connect(transport);
  const deadline = Date.now() + 90_000;
  let state: string | undefined;
  while (Date.now() < deadline) {
    const result = await client.callTool({ name: "connection_status", arguments: {} });
    state = getConnectionState(result);
    if (state === "open") {
      console.log("LIVE_CONNECTION_TEST=PASS");
      console.log("persisted_credentials=true");
      console.log("connection_after_restart=open");
      console.log("messages_sent=0");
      break;
    }
    if (state === "logged_out" || state === "error") {
      throw new Error(`Connection reached terminal state: ${state}`);
    }
    await Bun.sleep(1_000);
  }
  if (state !== "open") {
    throw new Error("Timed out waiting for the existing account to reconnect.");
  }
} finally {
  await client.close();
}
