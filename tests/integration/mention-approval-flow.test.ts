import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { WAMessageAddressingMode } from "@whiskeysockets/baileys";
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

test("MCP mention preparation, trusted approval and dispatch bind the selected member", async () => {
  const db = new Database(":memory:");
  const repo = new WhatsAppRepository(db, "default");
  repo.setConnectionState("open", "123@s.whatsapp.net");
  repo.saveChat({ id: "123@g.us", name: "Fixture group" });
  repo.saveContact({ id: "222@lid", name: "あにき" });
  repo.saveContact({ id: "333@lid", name: "あにき" });
  const sends: Array<[string, string, string]> = [];
  const lifecycle = {
    canSend: () => true,
    sendText: async () => {
      throw new Error("plain text is not a mention");
    },
    sendMention: async (recipient: string, wireText: string, participant: string) => {
      sends.push([recipient, wireText, participant]);
      return "fixture-message-id";
    },
    getGroupMetadata: async () => ({
      id: "123@g.us",
      subject: "Fixture group",
      addressingMode: WAMessageAddressingMode.LID,
      participants: [
        { id: "222@lid", phoneNumber: "2348000000002@s.whatsapp.net" },
        { id: "333@lid", phoneNumber: "2348000000003@s.whatsapp.net" },
      ],
    }),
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
    { name: "mention-fixture", version: "1" },
    { capabilities: { elicitation: {} } },
  );
  const prompts: string[] = [];
  let decision: "approve" | "decline" = "approve";
  client.setRequestHandler(ElicitRequestSchema, async (request) => {
    prompts.push(request.params.message);
    return { action: "accept", content: { decision } };
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const prepare = async () =>
      payload(
        await client.callTool({
          name: "prepare",
          arguments: {
            action: "mention",
            input: { recipient: "123@g.us", participant: "222@lid", text: "Tag test" },
          },
        }),
      ).data;
    const prepared = await prepare();
    expect(sends).toEqual([]);
    const tampered = await client.callTool({
      name: "execute",
      arguments: {
        approvalId: prepared.approval.id,
        action: {
          ...prepared.action,
          payload: { ...prepared.action.payload, participant: "333@lid" },
        },
      },
    });
    expect(payload(tampered).error.code).toBe("APPROVAL_MISMATCH");
    expect(prompts).toHaveLength(0);
    const args = { approvalId: prepared.approval.id, action: prepared.action };
    const sent = await client.callTool({ name: "execute", arguments: args });
    expect(payload(sent).data).toMatchObject({
      status: "submitted",
      messageId: "fixture-message-id",
      delivery: "unknown",
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("To: Fixture group (group)");
    expect(prompts[0]).toContain("Tag: あにき (number ending 0002)");
    expect(prompts[0]).toContain("Message:\n│ @あにき Tag test");
    expect(prompts[0]).not.toContain("@lid");
    expect(prompts[0]).not.toContain("@s.whatsapp.net");
    expect(sends).toEqual([["123@g.us", "@222 Tag test", "222@lid"]]);
    expect(payload(await client.callTool({ name: "execute", arguments: args })).error.code).toBe(
      "APPROVAL_REPLAYED",
    );
    decision = "decline";
    const declined = await prepare();
    const result = await client.callTool({
      name: "execute",
      arguments: { approvalId: declined.approval.id, action: declined.action },
    });
    expect(payload(result).data.status).toBe("rejected");
    expect(sends).toHaveLength(1);
  } finally {
    await client.close();
    await server.close();
    db.close();
  }
});
