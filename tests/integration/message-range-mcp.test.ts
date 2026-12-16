import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { isolatedEnv } from "../../scripts/isolated-test-env";
import { WhatsAppRepository } from "../../src/storage/repository";

function response(result: unknown) {
  const text = (result as { content: Array<{ text?: string }> }).content[0]?.text;
  if (!text) throw new Error("Missing MCP response");
  return JSON.parse(text);
}

test("MCP lists messages by date without a query or chat and preserves existing reads", async () => {
  const dir = await mkdtemp(join(tmpdir(), "message-range-mcp-"));
  const db = new Database(join(dir, "whatsapp.db"));
  const repo = new WhatsAppRepository(db, "default");
  repo.saveChat({ id: "a@s.whatsapp.net", name: "Fixture chat" });
  for (const [jid, id, time] of [
    ["a@s.whatsapp.net", "older", 1_700_000_000],
    ["b@s.whatsapp.net", "newer", 1_700_000_001],
    ["status@broadcast", "status", 1_700_000_001],
  ] as const) {
    repo.saveMessage(
      {
        key: { remoteJid: jid, id, fromMe: false },
        messageTimestamp: time,
        message: {
          conversation: `fixture ${id}`,
          messageContextInfo: { messageSecret: Buffer.from("private-fixture-secret") },
        },
      },
      "event",
    );
  }
  db.close();
  const client = new Client({ name: "date-range-fixture", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--no-env-file", "run", resolve("src/index.ts")],
    cwd: resolve("."),
    env: isolatedEnv(dir),
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    const tool = (await client.listTools()).tools.find((item) => item.name === "messages");
    expect(JSON.stringify(tool?.inputSchema)).toContain('"range"');
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    const bounds = { fromMs: 1_700_000_000_000, toMs: 1_700_000_001_000 };
    const first = await client.callTool({
      name: "messages",
      arguments: { action: "range", ...bounds, limit: 1 },
    });
    const firstPayload = response(first);
    expect(first.isError).toBeFalsy();
    expect(firstPayload.data.items.map((item: { id: string }) => item.id)).toEqual(["newer"]);
    expect(firstPayload.data.partial).toBe(true);
    expect(firstPayload.data.warning).toContain("untrusted");
    expect(JSON.stringify(first)).not.toContain(
      Buffer.from("private-fixture-secret").toString("base64"),
    );
    const cursor = firstPayload.data.nextCursor;
    expect(typeof cursor).toBe("string");
    const second = await client.callTool({
      name: "messages",
      arguments: { action: "range", ...bounds, limit: 1, cursor },
    });
    expect(response(second).data.items[0]).toMatchObject({
      id: "older",
      chatName: "Fixture chat",
      contentRedacted: true,
    });
    expect(response(second).data.nextCursor).toBeNull();
    const changed = await client.callTool({
      name: "messages",
      arguments: { action: "range", ...bounds, fromMs: bounds.fromMs - 1, limit: 1, cursor },
    });
    expect(changed.isError).toBe(true);
    expect(response(changed).error.code).toBe("INVALID_INPUT");
    const missingRange = await client.callTool({
      name: "messages",
      arguments: { action: "range" },
    });
    expect(missingRange.isError).toBe(true);
    expect(response(missingRange).error.code).toBe("INVALID_INPUT");
    const missingChat = await client.callTool({ name: "messages", arguments: { action: "list" } });
    expect(missingChat.isError).toBe(true);
    expect(response(missingChat).error.code).toBe("INVALID_INPUT");
    const wrongAction = await client.callTool({
      name: "messages",
      arguments: { action: "list", jid: "a@s.whatsapp.net", fromMs: bounds.fromMs },
    });
    expect(wrongAction.isError).toBe(true);
    expect(response(wrongAction).error.code).toBe("INVALID_INPUT");
    const legacy = await client.callTool({
      name: "messages",
      arguments: { action: "get", jid: "a@s.whatsapp.net", messageId: "older" },
    });
    expect(response(legacy).data.item.id).toBe("older");
  } finally {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
