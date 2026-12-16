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
    expect(display).toContain("Message:\n│ hello\n│ To: forged");
    expect(display).not.toContain("\nTo: forged");
    expect(display).toContain("Nested › Items 1:\n│ one");
    expect(display).toContain("Nested › Items 2:\n│ two");
    expect(display).toContain("Nested › Empty: (none)");
  } finally {
    db.close();
  }
});

test("approval review uses readable names and escapes deceptive control characters", () => {
  const db = new Database(":memory:");
  try {
    const repo = new WhatsAppRepository(db, "test");
    repo.setConnectionState("open", "123@s.whatsapp.net");
    repo.saveContact({ id: "456@s.whatsapp.net", name: "Alice 😀", notify: "Other name" });
    const gate = new ApprovalGate(repo);
    const pending = gate.prepare({
      action: "send_message",
      recipient: "456@s.whatsapp.net",
      payload: { text: "Hello 😀\nTo: impostor\u202e!\r" },
    });
    const display = formatApprovalReview(gate.review(pending.id), repo);
    expect(display).toContain("Send WhatsApp message");
    expect(display).toContain("To: Alice 😀");
    expect(display).not.toContain("saved contact");
    expect(display).not.toContain("456@s.whatsapp.net");
    expect(display).not.toContain("123@s.whatsapp.net");
    expect(display).toContain("Message:\n│ Hello 😀\n│ To: impostor\\u202e!\\u000d");
    expect(display).not.toContain("\u202e");
    expect(display).not.toContain("\nTo: impostor");
    expect(display).not.toContain('"Hello');
  } finally {
    db.close();
  }
});

test("approval review shows group names, profile names and unknown addresses honestly", () => {
  const db = new Database(":memory:");
  try {
    const repo = new WhatsAppRepository(db, "test");
    repo.setConnectionState("open", "123@s.whatsapp.net");
    repo.saveChat({ id: "123@g.us", name: "Project group" });
    repo.saveContact({ id: "456@lid", notify: "Profile tag" });
    const gate = new ApprovalGate(repo);
    const review = (recipient: string) =>
      formatApprovalReview(
        gate.review(
          gate.prepare({ action: "send_message", recipient, payload: { text: "Hi" } }).id,
        ),
        repo,
      );
    expect(review("123@g.us")).toContain("To: Project group (group)");
    expect(review("456@lid")).toContain("To: ~ Profile tag");
    expect(review("789@lid")).toContain("Unknown contact");
    expect(review("789@lid")).not.toContain("@lid");
  } finally {
    db.close();
  }
});

test("unknown recipients use only observed phone numbers and never guess ambiguous mappings", () => {
  const db = new Database(":memory:");
  try {
    const repo = new WhatsAppRepository(db, "test");
    repo.setConnectionState("open", "123@s.whatsapp.net");
    repo.saveContact({ id: "555@lid", phoneNumber: "2345551234567@s.whatsapp.net" });
    repo.saveContact({ id: "2341111111111@s.whatsapp.net", lid: "888@lid" });
    repo.saveContact({ id: "2342222222222@s.whatsapp.net", lid: "888@lid" });
    const gate = new ApprovalGate(repo);
    const review = (recipient: string) =>
      formatApprovalReview(
        gate.review(
          gate.prepare({ action: "send_message", recipient, payload: { text: "Hi" } }).id,
        ),
        repo,
      );
    expect(review("2349991234567@s.whatsapp.net")).toContain("To: +2349991234567");
    expect(review("555@lid")).toContain("To: +2345551234567");
    expect(review("888@lid")).toContain("Unknown contact");
    expect(review("888@lid")).not.toContain("2341111111111");
    expect(review("123@g.us")).toContain("Unknown group");
  } finally {
    db.close();
  }
});

test("unsaved contacts show both an observed phone number and profile name", () => {
  const db = new Database(":memory:");
  try {
    const repo = new WhatsAppRepository(db, "test");
    repo.setConnectionState("open", "123@s.whatsapp.net");
    repo.saveContact({ id: "2348000000000@s.whatsapp.net", notify: "Profile*" });
    repo.saveContact({
      id: "111@lid",
      notify: "Profile*",
      phoneNumber: "2348000000000@s.whatsapp.net",
    });
    repo.saveContact({ id: "222@lid", notify: "No number" });
    repo.saveContact({
      id: "333@lid",
      notify: "Conflicting mapping",
      phoneNumber: "2348000000000@s.whatsapp.net",
    });
    repo.saveContact({ id: "2348000000001@s.whatsapp.net", lid: "333@lid" });
    repo.saveContact({
      id: "2348000000002@s.whatsapp.net",
      name: "Saved Person",
      notify: "Profile*",
    });
    const gate = new ApprovalGate(repo);
    const review = (recipient: string) =>
      formatApprovalReview(
        gate.review(
          gate.prepare({ action: "send_message", recipient, payload: { text: "Hi" } }).id,
        ),
        repo,
      );
    expect(review("2348000000000@s.whatsapp.net")).toContain("To: +2348000000000 (~ Profile*)");
    expect(review("111@lid")).toContain("To: +2348000000000 (~ Profile*)");
    expect(review("222@lid")).toContain("To: ~ No number (phone number unavailable)");
    expect(review("333@lid")).toContain("To: ~ Conflicting mapping (phone number unavailable)");
    expect(review("333@lid")).not.toContain("+2348000000000");
    expect(review("333@lid")).not.toContain("+2348000000001");
    expect(review("2348000000002@s.whatsapp.net")).toContain("To: Saved Person");
    expect(review("2348000000002@s.whatsapp.net")).not.toContain("+2348000000002");
    expect(review("111@lid")).not.toContain("@lid");
    expect(review("111@lid")).not.toContain("@s.whatsapp.net");
  } finally {
    db.close();
  }
});

test("structured audience and participant IDs use names without changing message text", () => {
  const db = new Database(":memory:");
  try {
    const repo = new WhatsAppRepository(db, "test");
    repo.setConnectionState("open", "123@s.whatsapp.net");
    repo.saveContact({ id: "456@lid", name: "Alice" });
    repo.saveContact({ id: "789@lid", notify: "Bob" });
    const gate = new ApprovalGate(repo);
    const action = {
      action: "publish_status" as const,
      recipient: "status@broadcast",
      payload: { text: "Mention demo@lid literally", audienceJids: ["456@lid", "789@lid"] },
    };
    const pending = gate.prepare(action);
    const display = formatApprovalReview(gate.review(pending.id), repo);
    expect(display).toContain("To: WhatsApp status");
    expect(display).toContain("Mention demo@lid literally");
    expect(display).toContain("Audience 1: Alice");
    expect(display).toContain("Audience 2: ~ Bob");
    expect(display).not.toContain("456@lid");
    expect(display).not.toContain("789@lid");
    gate.decide(pending.id, pending.digest, "approve");
    expect(() =>
      gate.consume(pending.id, {
        ...action,
        payload: { ...action.payload, audienceJids: ["789@lid", "456@lid"] },
      }),
    ).toThrow(expect.objectContaining({ code: "APPROVAL_MISMATCH" }));
    expect(gate.consume(pending.id, action)).toEqual(action);
  } finally {
    db.close();
  }
});

test("nested message references display names rather than internal addresses", () => {
  const db = new Database(":memory:");
  try {
    const repo = new WhatsAppRepository(db, "test");
    repo.setConnectionState("open", "123@s.whatsapp.net");
    repo.saveChat({ id: "123@g.us", name: "Project group" });
    repo.saveContact({ id: "456@lid", name: "Alice" });
    const gate = new ApprovalGate(repo);
    const pending = gate.prepare({
      action: "reaction",
      recipient: "123@g.us",
      payload: {
        key: { remoteJid: "123@g.us", id: "message-1", fromMe: false, participant: "456@lid" },
        text: "❤️",
      },
    });
    const display = formatApprovalReview(gate.review(pending.id), repo);
    expect(display).toContain("Key › Chat: Project group (group)");
    expect(display).toContain("Key › Participant: Alice");
    expect(display).toContain("Key › Id:\n│ message-1");
    expect(display).not.toContain("@g.us");
    expect(display).not.toContain("@lid");
    expect(display).not.toContain("@s.whatsapp.net");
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
      expect(message).toContain("To: +456");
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
