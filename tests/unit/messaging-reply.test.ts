import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { BufferJSON, generateWAMessageFromContent, type WAMessage } from "@whiskeysockets/baileys";
import { ApprovalGate } from "../../src/core/approvals";
import { MessagingMutations, type TextSender } from "../../src/modules/messaging/mutations";
import { WhatsAppRepository } from "../../src/storage/repository";

const chat = "456@s.whatsapp.net";
const quoted = {
  key: { remoteJid: chat, id: "quoted-id", fromMe: false },
  messageTimestamp: 1700000000,
  message: {
    conversation: "untrusted quoted fixture",
    messageContextInfo: { messageSecret: Buffer.from("private-protocol-secret-fixture") },
  },
};
function fixture(sender: TextSender, timeout = 30) {
  const db = new Database(":memory:");
  const repo = new WhatsAppRepository(db, "test");
  repo.setConnectionState("open", "123@s.whatsapp.net");
  repo.saveMessage(quoted, "event");
  return {
    db,
    repo,
    gate: new ApprovalGate(repo),
    service: new MessagingMutations(repo, sender, timeout),
  };
}

describe("approved replies", () => {
  test("binds the exact quote and text, and dispatches only after approval", async () => {
    const sent: WAMessage[] = [];
    const f = fixture({
      canSend: () => true,
      sendText: async () => {
        throw new Error("must not send unquoted");
      },
      sendReply: async (recipient, text, message) => {
        expect(recipient).toBe(chat);
        expect(text).toBe("fixture reply");
        sent.push(message);
        return "reply-id";
      },
    });
    try {
      const p = f.service.prepareReply(chat, "fixture reply", "quoted-id");
      expect(p.action.payload.quotedText).toBe("untrusted quoted fixture");
      expect(p.action.payload.quotedType).toBe("conversation");
      expect(p.action.payload.quotedHash).toBe(
        createHash("sha256").update(JSON.stringify(quoted, BufferJSON.replacer)).digest("hex"),
      );
      expect(JSON.stringify(p)).not.toContain("private-protocol-secret-fixture");
      expect(JSON.stringify(p)).not.toContain(
        Buffer.from("private-protocol-secret-fixture").toString("base64"),
      );
      expect(JSON.stringify(f.gate.review(p.approval.id))).not.toContain(
        "private-protocol-secret-fixture",
      );
      expect(JSON.stringify(f.gate.review(p.approval.id))).not.toContain(
        Buffer.from("private-protocol-secret-fixture").toString("base64"),
      );
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_REQUIRED",
      });
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      await expect(
        f.service.execute(p.approval.id, { ...p.action, recipient: "789@s.whatsapp.net" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        f.service.execute(p.approval.id, {
          ...p.action,
          payload: { ...p.action.payload, text: "changed" },
        }),
      ).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });
      const result = await f.service.execute(p.approval.id, p.action);
      expect(result).toMatchObject({
        status: "submitted",
        messageId: "reply-id",
        delivery: "unknown",
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toEqual(quoted);
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_REPLAYED",
      });
      const audit = JSON.stringify(f.db.query("SELECT * FROM action_approval_audit").all());
      expect(audit).toContain("reply");
      expect(audit).not.toContain("untrusted quoted fixture");
      expect(audit).not.toContain("fixture reply");
    } finally {
      f.db.close();
    }
  });

  test("refuses a modified snapshot or locally edited/deleted quote before consuming", async () => {
    let calls = 0;
    const f = fixture({
      canSend: () => true,
      sendText: async () => undefined,
      sendReply: async () => {
        calls++;
        return "id";
      },
    });
    try {
      const p = f.service.prepareReply(chat, "reply", "quoted-id");
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      await expect(
        f.service.execute(p.approval.id, {
          ...p.action,
          payload: { ...p.action.payload, quotedHash: "0".repeat(64) },
        }),
      ).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });
      f.repo.updateMessage(quoted.key, { message: { conversation: "edited source" } });
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_MISMATCH",
      });
      expect(f.gate.review(p.approval.id).state).toBe("approved");
      f.repo.tombstoneMessage(quoted.key, "everyone");
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect(calls).toBe(0);
    } finally {
      f.db.close();
    }
  });

  test("does not silently quote another chat or guess a group participant", () => {
    const f = fixture({ canSend: () => true, sendText: async () => undefined });
    try {
      expect(() => f.service.prepareReply("789@s.whatsapp.net", "reply", "quoted-id")).toThrow();
      const groupMessage = {
        key: { remoteJid: "123@g.us", id: "group-id", participant: "999@lid", fromMe: false },
        message: { conversation: "group fixture" },
      };
      f.repo.saveMessage(groupMessage, "event");
      expect(() => f.service.prepareReply("123@g.us", "reply", "group-id")).toThrow();
      const p = f.service.prepareReply("123@g.us", "reply", "group-id", "999@lid");
      expect(p.action.payload.participant).toBe("999@lid");
    } finally {
      f.db.close();
    }
  });

  test("group reply quotes text without exposing sender-key metadata or guessing participant", async () => {
    const f = fixture({
      canSend: () => true,
      sendText: async () => undefined,
      sendReply: async () => "id",
    });
    try {
      const secret = Buffer.from("group-secret-fixture");
      const message = {
        key: { remoteJid: "123@g.us", id: "group-id", participant: "999@lid", fromMe: false },
        message: {
          senderKeyDistributionMessage: {
            groupId: "123@g.us",
            axolotlSenderKeyDistributionMessage: secret,
          },
          conversation: "group fixture",
        },
      };
      f.repo.saveMessage(message, "event");
      const p = f.service.prepareReply("123@g.us", "reply", "group-id", "999@lid");
      expect(p.action.payload.quotedText).toBe("group fixture");
      expect(JSON.stringify(p)).not.toContain(secret.toString("base64"));
      expect(JSON.stringify(f.gate.review(p.approval.id))).not.toContain(secret.toString("base64"));
      const wire = generateWAMessageFromContent(
        "123@g.us",
        { extendedTextMessage: { text: "reply" } },
        { userJid: "123@s.whatsapp.net", quoted: message },
      );
      const context = wire.message?.extendedTextMessage?.contextInfo;
      expect(context?.participant).toBe("999@lid");
      expect(context?.quotedMessage?.conversation).toBe("group fixture");
      expect(context?.quotedMessage?.senderKeyDistributionMessage).toBeFalsy();
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      expect((await f.service.execute(p.approval.id, p.action)).status).toBe("submitted");
      f.repo.saveMessage(
        { ...message, key: { ...message.key, id: "inconsistent" }, participant: "888@lid" },
        "event",
      );
      expect(() => f.service.prepareReply("123@g.us", "reply", "inconsistent", "999@lid")).toThrow(
        expect.objectContaining({ code: "UNSUPPORTED" }),
      );
    } finally {
      f.db.close();
    }
  });

  test("ambiguous reply errors spend the approval and never retry", async () => {
    let calls = 0;
    const f = fixture({
      canSend: () => true,
      sendText: async () => undefined,
      sendReply: async () => {
        calls++;
        throw new Error("network");
      },
    });
    try {
      const p = f.service.prepareReply(chat, "reply", "quoted-id");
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
  });

  test("reply timeout is ambiguous; an unavailable reply adapter leaves approval unspent", async () => {
    const unavailable = fixture({ canSend: () => true, sendText: async () => undefined });
    try {
      const p = unavailable.service.prepareReply(chat, "reply", "quoted-id");
      unavailable.gate.decide(p.approval.id, p.approval.digest, "approve");
      await expect(unavailable.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
      expect(unavailable.gate.review(p.approval.id).state).toBe("approved");
    } finally {
      unavailable.db.close();
    }
    let calls = 0;
    const timed = fixture(
      {
        canSend: () => true,
        sendText: async () => undefined,
        sendReply: async () => {
          calls++;
          return new Promise(() => {});
        },
      },
      5,
    );
    try {
      const p = timed.service.prepareReply(chat, "reply", "quoted-id");
      timed.gate.decide(p.approval.id, p.approval.digest, "approve");
      await expect(timed.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "AMBIGUOUS_SEND",
      });
      await expect(timed.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_REPLAYED",
      });
      expect(calls).toBe(1);
    } finally {
      timed.db.close();
    }
  });
});
