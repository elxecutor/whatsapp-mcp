import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { loadConfig } from "../../src/config";
import { createNullLogger } from "../../src/core/logger";
import { inspectRuntime } from "../../src/core/runtime";
import { createServer } from "../../src/mcp/server";
import { WhatsAppRepository } from "../../src/storage/repository";
import type { WhatsAppLifecycle } from "../../src/whatsapp/lifecycle";

function payload(result: unknown) {
  const text = (result as { content: Array<{ text?: string }> }).content[0]?.text;
  if (!text) throw new Error("Missing MCP response");
  return JSON.parse(text);
}

test("prepared sends show the saved name and dispatch exactly once after approval", async () => {
  const db = new Database(":memory:");
  const repo = new WhatsAppRepository(db, "default");
  repo.setConnectionState("open", "123@s.whatsapp.net");
  repo.saveContact({ id: "456@lid", name: "Saved Alice", notify: "Profile Alice" });
  let online = false;
  const sends: Array<[string, string]> = [];
  const lifecycle = {
    canSend: () => online,
    sendText: async (recipient: string, text: string) => {
      sends.push([recipient, text]);
      return "fake-outgoing-id";
    },
  } as unknown as WhatsAppLifecycle;
  const server = createServer({
    config: loadConfig({ env: {}, cwd: "/tmp/opencode" }),
    logger: createNullLogger(),
    runtime: inspectRuntime(),
    startedAtMs: Date.now(),
    repository: repo,
    lifecycle,
  });
  const client = new Client(
    { name: "send-fixture", version: "1" },
    { capabilities: { elicitation: {} } },
  );
  const prompts: string[] = [];
  client.setRequestHandler(ElicitRequestSchema, async (request) => {
    prompts.push(request.params.message);
    return { action: "accept", content: { decision: "approve" } };
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const prepared = payload(
      await client.callTool({
        name: "prepare",
        arguments: { action: "message", input: { recipient: "456@lid", text: "Hello 😀" } },
      }),
    ).data;
    const args = { approvalId: prepared.approval.id, action: prepared.action };
    const disconnected = await client.callTool({ name: "execute", arguments: args });
    expect(payload(disconnected).error).toMatchObject({
      code: "UNAVAILABLE",
      message: expect.stringContaining("nothing was sent"),
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("To: Saved Alice");
    expect(prompts[0]).not.toContain("saved contact");
    expect(prompts[0]).toContain("Message:\n│ Hello 😀");
    expect(prompts[0]).not.toContain("@lid");
    expect(prompts[0]).not.toContain("@s.whatsapp.net");
    expect(sends).toEqual([]);

    online = true;
    const sent = await client.callTool({ name: "execute", arguments: args });
    expect(payload(sent).data).toMatchObject({
      status: "submitted",
      messageId: "fake-outgoing-id",
      delivery: "unknown",
    });
    expect(sends).toEqual([["456@lid", "Hello 😀"]]);
    expect(prompts).toHaveLength(1);
    const replay = await client.callTool({ name: "execute", arguments: args });
    expect(payload(replay).error.code).toBe("APPROVAL_REPLAYED");
    expect(sends).toHaveLength(1);
  } finally {
    await client.close();
    await server.close();
    db.close();
  }
});
