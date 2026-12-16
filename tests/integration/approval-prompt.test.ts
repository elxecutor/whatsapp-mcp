import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { isolatedEnv } from "../../scripts/isolated-test-env";
import { ApprovalGate } from "../../src/core/approvals";
import { WhatsAppRepository } from "../../src/storage/repository";

test("MCP client receives an in-app approval request for the exact action", async () => {
  const dir = await mkdtemp(join(tmpdir(), "whatsapp-elicitation-"));
  const db = new Database(join(dir, "whatsapp.db"));
  db.exec("PRAGMA foreign_keys=ON");
  const repo = new WhatsAppRepository(db, "default");
  repo.setConnectionState("disconnected", "123@s.whatsapp.net");
  const gate = new ApprovalGate(repo);
  const action = {
    action: "send_message" as const,
    recipient: "456@s.whatsapp.net",
    payload: { text: "fixture" },
  };
  const prepared = gate.prepare(action);
  const client = new Client(
    { name: "elicitation-test", version: "1" },
    { capabilities: { elicitation: {} } },
  );
  let prompted = false;
  let choice: "accept" | "decline" | "cancel" | "unchecked" = "decline";
  client.setRequestHandler(ElicitRequestSchema, async (request) => {
    prompted = true;
    expect(request.params.message).toContain("To: +456");
    expect(request.params.message).not.toContain("456@s.whatsapp.net");
    expect(request.params.message).toContain("fixture");
    expect(request.params.message).not.toContain("Expires:");
    if (choice === "unchecked") return { action: "accept", content: { decision: "decline" } };
    if (choice === "accept") return { action: "accept", content: { decision: "approve" } };
    return { action: choice };
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--no-env-file", "run", resolve("src/index.ts")],
    cwd: resolve("."),
    env: isolatedEnv(dir),
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    const mismatched = gate.prepare(action);
    const mismatchResult = await client.callTool({
      name: "execute",
      arguments: {
        approvalId: mismatched.id,
        action: { ...action, payload: { text: "changed" } },
      },
    });
    expect(mismatchResult.isError).toBe(true);
    expect(JSON.stringify(mismatchResult)).toContain("APPROVAL_MISMATCH");
    expect(prompted).toBe(false);
    expect(gate.review(mismatched.id).state).toBe("pending");
    for (const [selection, expected] of [
      ["decline", "rejected"],
      ["cancel", "cancelled"],
      ["unchecked", "rejected"],
    ] as const) {
      choice = selection;
      const request = gate.prepare(action);
      const response = await client.callTool({
        name: "execute",
        arguments: { approvalId: request.id, action },
      });
      expect(response.isError).toBeFalsy();
      const text = (response as { content: Array<{ text: string }> }).content[0]?.text ?? "";
      expect(JSON.parse(text)).toMatchObject({
        ok: true,
        data: { status: expected, message: expect.stringContaining("Nothing was sent or changed") },
      });
      expect(gate.review(request.id).state).toBe(selection === "cancel" ? "pending" : "rejected");
      expect(() => gate.consume(request.id, action)).toThrow();
    }
    choice = "accept";
    const result = await client.callTool({
      name: "execute",
      arguments: { approvalId: prepared.id, action },
    });
    expect(prompted).toBe(true);
    expect(result.isError).toBe(true); // no WhatsApp socket or send
    expect(gate.review(prepared.id).state).toBe("approved");
  } finally {
    await client.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
