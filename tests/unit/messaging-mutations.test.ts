import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { ApprovalGate } from "../../src/core/approvals";
import { MessagingMutations, type TextSender } from "../../src/modules/messaging/mutations";
import { WhatsAppRepository } from "../../src/storage/repository";

function fixture(sender: TextSender, timeout = 50) {
  const db = new Database(":memory:");
  const repo = new WhatsAppRepository(db, "test");
  repo.setConnectionState("open", "123@s.whatsapp.net");
  return {
    db,
    repo,
    gate: new ApprovalGate(repo),
    service: new MessagingMutations(repo, sender, timeout),
  };
}

describe("approved text dispatch", () => {
  test("requires local approval, exact action, and consumes before one dispatch", async () => {
    const calls: string[][] = [];
    const f = fixture({
      canSend: () => true,
      sendText: async (jid, text) => {
        calls.push([jid, text]);
        return "outgoing-id";
      },
    });
    try {
      const prepared = f.service.prepareSend("456@s.whatsapp.net", "fixture text");
      await expect(f.service.execute(prepared.approval.id, prepared.action)).rejects.toMatchObject({
        code: "APPROVAL_REQUIRED",
      });
      f.gate.decide(prepared.approval.id, prepared.approval.digest, "approve");
      await expect(
        f.service.execute(prepared.approval.id, {
          ...prepared.action,
          recipient: "789@s.whatsapp.net",
        }),
      ).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });
      const result = await f.service.execute(prepared.approval.id, prepared.action);
      expect(result).toMatchObject({
        status: "submitted",
        messageId: "outgoing-id",
        delivery: "unknown",
      });
      await expect(f.service.execute(prepared.approval.id, prepared.action)).rejects.toMatchObject({
        code: "APPROVAL_REPLAYED",
      });
      expect(calls).toEqual([["456@s.whatsapp.net", "fixture text"]]);
      const audit = JSON.stringify(f.db.query("SELECT * FROM action_approval_audit").all());
      expect(audit).toContain("submitted");
      expect(audit).not.toContain("fixture text");
    } finally {
      f.db.close();
    }
  });

  test("an ambiguous network error consumes approval and is never retried", async () => {
    let calls = 0;
    const f = fixture({
      canSend: () => true,
      sendText: async () => {
        calls++;
        throw new Error("sensitive upstream detail");
      },
    });
    try {
      const p = f.service.prepareSend("456@s.whatsapp.net", "private text");
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "AMBIGUOUS_SEND",
      });
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_REPLAYED",
      });
      expect(calls).toBe(1);
      expect(JSON.stringify(f.db.query("SELECT * FROM action_approval_audit").all())).toContain(
        "ambiguous",
      );
    } finally {
      f.db.close();
    }
  });

  test("a missing upstream message ID is ambiguous", async () => {
    const f = fixture({ canSend: () => true, sendText: async () => undefined });
    try {
      const p = f.service.prepareSend("456@s.whatsapp.net", "fixture");
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "AMBIGUOUS_SEND",
      });
      expect(f.gate.review(p.approval.id).state).toBe("consumed");
    } finally {
      f.db.close();
    }
  });

  test("timeout is ambiguous and cannot retry, while unavailable connection does not consume", async () => {
    let online = false;
    let calls = 0;
    const f = fixture(
      {
        canSend: () => online,
        sendText: async () => {
          calls++;
          return new Promise(() => {});
        },
      },
      5,
    );
    try {
      const p = f.service.prepareSend("456@s.whatsapp.net", "hello");
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
      expect(f.gate.review(p.approval.id).state).toBe("approved");
      online = true;
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "AMBIGUOUS_SEND",
      });
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_REPLAYED",
      });
      expect(calls).toBe(1);
    } finally {
      f.db.close();
    }
  });
});
