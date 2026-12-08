/**
 * Opt-in, read-only observer for an incoming live message.
 *
 * Start it, then manually send a harmless test message from another account
 * you control to the linked test account. The script reports only event
 * metadata/counts and never prints message content or sends anything.
 *
 * Run explicitly:
 *   WHATSAPP_MCP_LIVE_TESTS=1 bun run scripts/live-receive-test.ts
 */
import { Database } from "bun:sqlite";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { loadConfig } from "../src/config";

if (process.env.WHATSAPP_MCP_LIVE_TESTS !== "1") {
  console.error("Set WHATSAPP_MCP_LIVE_TESTS=1 to opt in to this online test.");
  process.exit(2);
}

const config = loadConfig();
const root = resolve(import.meta.dir, "..");
const env: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env)) {
  if (value !== undefined) env[key] = value;
}
env.WHATSAPP_MCP_LIVE_TESTS = "1";
env.WHATSAPP_MCP_LOG_LEVEL = "error";

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["run", resolve(root, "src/index.ts")],
  cwd: root,
  env,
  stderr: "pipe",
});
const client = new Client({ name: "whatsapp-mcp-live-receive-test", version: "0.1.0" });
const db = new Database(config.dbPath, { readonly: true, strict: true });

function parseStatus(result: unknown): {
  state: string | undefined;
  credentialsPresent: boolean | undefined;
} {
  if (typeof result !== "object" || result === null || !("content" in result)) {
    return { state: undefined, credentialsPresent: undefined };
  }
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
  const first = content?.[0];
  if (first?.type !== "text" || first.text === undefined) {
    return { state: undefined, credentialsPresent: undefined };
  }
  const parsed = JSON.parse(first.text) as {
    ok?: boolean;
    data?: { connection?: { state?: string }; credentialsPresent?: boolean };
  };
  return {
    state: parsed.data?.connection?.state,
    credentialsPresent: parsed.data?.credentialsPresent,
  };
}

function incomingEventCount(since: string): number {
  const row = db
    .query(
      `SELECT count(*) AS count FROM messages
       WHERE account_id=? AND from_me=0 AND provenance='event' AND created_at>=?`,
    )
    .get(config.accountId, since) as { count: number } | null;
  return row?.count ?? 0;
}

try {
  await client.connect(transport);
  const onlineDeadline = Date.now() + 90_000;
  let online = false;
  while (Date.now() < onlineDeadline) {
    const status = parseStatus(await client.callTool({ name: "connection_status", arguments: {} }));
    if (status.credentialsPresent !== true) {
      throw new Error("No persisted linked account is available for the live receive test.");
    }
    if (status.state === "open") {
      online = true;
      break;
    }
    if (status.state === "logged_out" || status.state === "error") {
      throw new Error(`Connection reached terminal state: ${status.state}`);
    }
    await Bun.sleep(1_000);
  }
  if (!online) throw new Error("Timed out waiting for the account to connect.");

  // Let any initial sync events settle, then count only new incremental events.
  await Bun.sleep(5_000);
  const since = new Date().toISOString();
  const baseline = incomingEventCount(since);
  console.log("READY_FOR_INBOUND_TEST");
  console.log("Send one harmless message manually from an account you control.");
  console.log("The observer will not display its content or send messages.");

  const messageDeadline = Date.now() + 180_000;
  while (Date.now() < messageDeadline) {
    if (incomingEventCount(since) > baseline) {
      console.log("LIVE_RECEIVE_TEST=PASS");
      console.log("incoming_message_event=observed");
      console.log("message_content=not_displayed_or_printed");
      console.log("messages_sent_by_app=0");
      break;
    }
    await Bun.sleep(1_000);
  }
  if (incomingEventCount(since) <= baseline) {
    throw new Error("Timed out waiting for an incoming message event.");
  }
} finally {
  db.close();
  await client.close();
}
