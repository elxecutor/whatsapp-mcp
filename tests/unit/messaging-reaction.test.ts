import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { proto, type WAMessageKey } from "@whiskeysockets/baileys";
import { ApprovalGate } from "../../src/core/approvals";
import { MessagingMutations, type TextSender } from "../../src/modules/messaging/mutations";
import { WhatsAppRepository } from "../../src/storage/repository";

const chat = "456@s.whatsapp.net";
const source = {
  key: { remoteJid: chat, id: "target-id", fromMe: false },
  message: { conversation: "private source fixture" },
};

function setup(sender: TextSender, timeout = 30) {
  const db = new Database(":memory:");
  const repo = new WhatsAppRepository(db, "test");
  repo.setConnectionState("open", "123@s.whatsapp.net");
  repo.saveMessage(source, "event");
  return {
    db,
    repo,
    gate: new ApprovalGate(repo),
    service: new MessagingMutations(repo, sender, timeout),
  };
}

describe("approved reactions", () => {
  test("binds exact message key and emoji, requires approval, and dispatches once", async () => {
    const sent: Array<{ jid: string; key: WAMessageKey; text: string }> = [];
    const f = setup({
      canSend: () => true,
      sendText: async () => {
        throw new Error("must not substitute text");
      },
      sendReaction: async (jid, key, text) => {
        sent.push({ jid, key, text });
        return "reaction-id";
      },
    });
    try {
      const p = f.service.prepareReaction(chat, "target-id", "", "👍🏽");
      expect(p.action.payload).toEqual({
        key: { remoteJid: chat, id: "target-id", fromMe: false, participant: null },
        text: "👍🏽",
      });
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_REQUIRED",
      });
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      await expect(
        f.service.execute(p.approval.id, {
          ...p.action,
          payload: { ...p.action.payload, text: "❤️" },
        }),
      ).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });
      await expect(
        f.service.execute(p.approval.id, {
          ...p.action,
          payload: { ...p.action.payload, key: { ...p.action.payload.key, fromMe: true } },
        }),
      ).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });
      await expect(
        f.service.execute(p.approval.id, {
          ...p.action,
          recipient: "789@s.whatsapp.net",
        }),
      ).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });
      expect(await f.service.execute(p.approval.id, p.action)).toMatchObject({
        status: "submitted",
        messageId: "reaction-id",
        delivery: "unknown",
      });
      expect(sent).toEqual([{ jid: chat, key: source.key, text: "👍🏽" }]);
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_REPLAYED",
      });
      const audit = JSON.stringify(f.db.query("SELECT * FROM action_approval_audit").all());
      expect(audit).toContain("reaction");
      expect(audit).not.toContain("private source fixture");
      expect(audit).not.toContain("👍");
    } finally {
      f.db.close();
    }
  });

  test("removal is explicit, bound, and passed to the adapter as an empty string", async () => {
    const texts: string[] = [];
    const f = setup({
      canSend: () => true,
      sendText: async () => undefined,
      sendReaction: async (_jid, _key, text) => {
        texts.push(text);
        return "remove-id";
      },
    });
    try {
      const p = f.service.prepareReaction(chat, "target-id", "", "");
      expect(p.instruction).toContain("removal");
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      await f.service.execute(p.approval.id, p.action);
      expect(texts).toEqual([""]);
    } finally {
      f.db.close();
    }
  });

  test("requires explicit group participant and rejects deleted or inconsistent targets", async () => {
    const f = setup({
      canSend: () => true,
      sendText: async () => undefined,
      sendReaction: async () => "id",
    });
    try {
      const groupKey = {
        remoteJid: "123@g.us",
        id: "group-id",
        fromMe: false,
        participant: "999@lid",
      };
      f.repo.saveMessage({ key: groupKey, message: { conversation: "group" } }, "event");
      expect(() => f.service.prepareReaction("123@g.us", "group-id", "", "👍")).toThrow();
      const group = f.service.prepareReaction("123@g.us", "group-id", "999@lid", "👍");
      expect(group.action.payload.key.participant).toBe("999@lid");
      f.gate.decide(group.approval.id, group.approval.digest, "approve");
      f.repo.tombstoneMessage(groupKey, "everyone");
      await expect(f.service.execute(group.approval.id, group.action)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect(f.gate.review(group.approval.id).state).toBe("approved");
      const malformed = JSON.stringify({
        key: { ...source.key, fromMe: true },
        message: source.message,
      });
      f.db
        .query(
          "UPDATE messages SET message_json=? WHERE account_id=? AND chat_jid=? AND message_id=?",
        )
        .run(malformed, "test", chat, "target-id");
      expect(() => f.service.prepareReaction(chat, "target-id", "", "👍")).toThrow(
        expect.objectContaining({ code: "UNSUPPORTED" }),
      );
    } finally {
      f.db.close();
    }
  });

  test("validates emoji and bounds, without inventing recipient identities", () => {
    const f = setup({ canSend: () => true, sendText: async () => undefined });
    try {
      for (const value of ["a", "👍👍", "x".repeat(65)]) {
        expect(() => f.service.prepareReaction(chat, "target-id", "", value)).toThrow(
          expect.objectContaining({ code: "INVALID_INPUT" }),
        );
      }
      expect(f.service.prepareReaction(chat, "target-id", "", "🇳🇬").action.payload.text).toBe("🇳🇬");
      expect(f.service.prepareReaction(chat, "target-id", "", "1️⃣").action.payload.text).toBe("1️⃣");
      expect(() => f.service.prepareReaction("456", "target-id", "", "👍")).toThrow();
    } finally {
      f.db.close();
    }
  });

  test("errors and timeout are ambiguous and cannot retry", async () => {
    for (const timeout of [false, true]) {
      let calls = 0;
      const f = setup(
        {
          canSend: () => true,
          sendText: async () => undefined,
          sendReaction: async () => {
            calls++;
            if (timeout) return new Promise(() => {});
            throw new Error("network");
          },
        },
        5,
      );
      try {
        const p = f.service.prepareReaction(chat, "target-id", "", "👍");
        f.gate.decide(p.approval.id, p.approval.digest, "approve");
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
    }
  });

  test("rejected or unavailable reactions never reach the sender", async () => {
    let calls = 0;
    const f = setup({
      canSend: () => true,
      sendText: async () => undefined,
      sendReaction: async () => {
        calls++;
        return "id";
      },
    });
    try {
      const p = f.service.prepareReaction(chat, "target-id", "", "👍");
      f.gate.decide(p.approval.id, p.approval.digest, "reject");
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
      });
      expect(calls).toBe(0);
    } finally {
      f.db.close();
    }
    const unavailable = setup({ canSend: () => true, sendText: async () => undefined });
    try {
      const p = unavailable.service.prepareReaction(chat, "target-id", "", "👍");
      unavailable.gate.decide(p.approval.id, p.approval.digest, "approve");
      await expect(unavailable.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
      expect(unavailable.gate.review(p.approval.id).state).toBe("approved");
    } finally {
      unavailable.db.close();
    }
  });

  test("pinned protocol encodes both a reaction and its explicit removal", () => {
    for (const text of ["👍", ""]) {
      const encoded = proto.Message.ReactionMessage.encode({ key: source.key, text }).finish();
      const decoded = proto.Message.ReactionMessage.decode(encoded);
      expect(decoded.key).toMatchObject(source.key);
      expect(decoded.text).toBe(text);
    }
  });
});
