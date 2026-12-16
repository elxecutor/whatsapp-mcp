import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { ApprovalGate } from "../../src/core/approvals";
import { formatApprovalReview } from "../../src/mcp/approval-display";
import { promptApproval } from "../../src/mcp/approval-prompt";
import { WhatsAppRepository } from "../../src/storage/repository";

test("approval display preserves nested values without letting content forge labels", () => {
  const db = new Database(":memory:");
  try {
    db.exec("PRAGMA foreign_keys=ON");
    const repo = new WhatsAppRepository(db, "test");
    repo.setConnectionState("open", "123@s.whatsapp.net");
    const gate = new ApprovalGate(repo);
    const pending = gate.prepare({
      action: "send_message",
      recipient: "456@s.whatsapp.net",
      payload: { text: "hello\nTo: forged", nested: { items: ["one", "two"], empty: [] } },
    });
    const display = formatApprovalReview(gate.review(pending.id));
    expect(display).not.toContain("Expires:");
    expect(display).toContain('Text: "hello\\nTo: forged"');
    expect(display).not.toContain("\nTo: forged");
    expect(display).toContain('Nested › Items 1: "one"');
    expect(display).toContain('Nested › Items 2: "two"');
    expect(display).toContain("Nested › Empty: (none)");
  } finally {
    db.close();
  }
});

test("user prompt binds the reviewed action and fails closed on cancellation", async () => {
  const db = new Database(":memory:");
  try {
    db.exec("PRAGMA foreign_keys=ON");
    const repo = new WhatsAppRepository(db, "test");
    repo.setConnectionState("open", "123@s.whatsapp.net");
    const gate = new ApprovalGate(repo);
    const action = {
      action: "send_message" as const,
      recipient: "456@s.whatsapp.net",
      payload: { text: "fixture" },
    };
    const pending = gate.prepare(action);
    await promptApproval(repo, pending.id, async (message) => {
      expect(message).toContain("456@s.whatsapp.net");
      expect(message).toContain("fixture");
      return { action: "cancel" };
    });
    expect(gate.review(pending.id).state).toBe("pending");
    await promptApproval(repo, pending.id, async () => ({
      action: "accept",
      content: { decision: "approve" },
    }));
    expect(gate.review(pending.id).state).toBe("approved");
    expect(gate.consume(pending.id, action)).toEqual(action);
    expect(() => gate.consume(pending.id, action)).toThrow();
  } finally {
    db.close();
  }
});

test("decline and prompt failures cannot approve an action", async () => {
  const db = new Database(":memory:");
  try {
    db.exec("PRAGMA foreign_keys=ON");
    const repo = new WhatsAppRepository(db, "test");
    repo.setConnectionState("open", "123@s.whatsapp.net");
    const gate = new ApprovalGate(repo);
    const action = {
      action: "send_message" as const,
      recipient: "456@s.whatsapp.net",
      payload: { text: "fixture" },
    };
    const rejected = gate.prepare(action);
    await promptApproval(repo, rejected.id, async () => ({ action: "decline" }));
    expect(gate.review(rejected.id).state).toBe("rejected");
    expect(() => gate.consume(rejected.id, action)).toThrow();
    const failed = gate.prepare(action);
    await expect(
      promptApproval(repo, failed.id, async () => {
        throw new Error("client unavailable");
      }),
    ).rejects.toThrow();
    expect(gate.review(failed.id).state).toBe("pending");
    await promptApproval(repo, failed.id, async () => ({
      action: "accept",
      content: {},
    }));
    expect(gate.review(failed.id).state).toBe("pending");
  } finally {
    db.close();
  }
});
