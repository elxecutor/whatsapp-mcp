/**
 * End-to-end MCP stdio smoke test against the real server process.
 * Run with: bun run smoke:mcp
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = resolve(import.meta.dir, "..");
const dataDir = await mkdtemp(join(tmpdir(), "whatsapp-mcp-smoke-"));
const env: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env)) {
  if (value !== undefined) {
    env[key] = value;
  }
}
env.WHATSAPP_MCP_DATA_DIR = dataDir;
env.WHATSAPP_MCP_LOG_LEVEL = "error";

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["run", join(root, "src/index.ts")],
  cwd: root,
  env,
  stderr: "pipe",
});
const client = new Client({ name: "whatsapp-mcp-smoke", version: "0.1.0" });

try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  const healthTool = tools.find((tool) => tool.name === "server_health");
  if (healthTool === undefined) {
    throw new Error("server_health tool was not advertised");
  }

  const result = await client.callTool({ name: "server_health", arguments: {} });
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
  const block = content?.[0];
  if (block === undefined || block.type !== "text" || block.text === undefined) {
    throw new Error("server_health returned no text content");
  }
  const payload = JSON.parse(block.text) as {
    ok: boolean;
    data?: { runtime?: { sqliteFts5?: boolean } };
  };
  if (!payload.ok || payload.data?.runtime?.sqliteFts5 !== true) {
    throw new Error(`server_health reported a failure: ${block.text}`);
  }
  const connectionResult = await client.callTool({ name: "connection_status", arguments: {} });
  const connectionContent = (
    connectionResult as { content?: Array<{ type: string; text?: string }> }
  ).content;
  const connectionBlock = connectionContent?.[0];
  if (
    connectionBlock?.type !== "text" ||
    connectionBlock.text === undefined ||
    !(JSON.parse(connectionBlock.text) as { ok?: boolean }).ok
  ) {
    throw new Error("connection_status tool failed");
  }

  console.log(
    JSON.stringify(
      {
        handshake: "ok",
        tools: tools.map((tool) => tool.name),
        connectionStatus: "ok",
        sqliteFts5: true,
      },
      null,
      2,
    ),
  );
} finally {
  await client.close();
  await rm(dataDir, { recursive: true, force: true });
}
