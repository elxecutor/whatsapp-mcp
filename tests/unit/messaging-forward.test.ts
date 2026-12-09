import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { generateForwardMessageContent, type WAMessage } from "@whiskeysockets/baileys";
import { ApprovalGate } from "../../src/core/approvals";
import { MessagingMutations, type TextSender } from "../../src/modules/messaging/mutations";
import { WhatsAppRepository } from "../../src/storage/repository";

const sourceChat = "456@s.whatsapp.net";
const destination = "789@s.whatsapp.net";
const source = {
  key: { remoteJid: sourceChat, id: "source-id", fromMe: false },
  messageTimestamp: 1700000000,
  message: { conversation: "sensitive fixture" },
};

function setup(sender: TextSender, timeout = 50) {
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

describe("approved forwarding", () => {
  test("binds destination and exact source snapshot before a single native forward", async () => {
    const sent: Array<{ recipient: string; message: WAMessage }> = [];
    const f = setup({
      canSend: () => true,
      sendText: async () => {
        throw new Error("must not substitute a text send");
      },
      forwardMessage: async (recipient, message) => {
        sent.push({ recipient, message });
        return "forwarded-id";
      },
    });
    try {
      const p = f.service.prepareForward(destination, sourceChat, "source-id");
      expect(p.action.payload.sourceText).toBe("sensitive fixture");
      expect(p.action.payload.sourceType).toBe("conversation");
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_REQUIRED",
      });
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      await expect(
        f.service.execute(p.approval.id, { ...p.action, recipient: "777@s.whatsapp.net" }),
      ).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });
      await expect(
        f.service.execute(p.approval.id, {
          ...p.action,
          payload: { ...p.action.payload, sourceHash: "0".repeat(64) },
        }),
      ).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });
      f.repo.saveMessage(
        {
          key: { remoteJid: "888@s.whatsapp.net", id: "source-id", fromMe: false },
          message: { conversation: "other source" },
        },
        "event",
      );
      await expect(
        f.service.execute(p.approval.id, {
          ...p.action,
          payload: { ...p.action.payload, sourceChat: "888@s.whatsapp.net" },
        }),
      ).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });
      expect(await f.service.execute(p.approval.id, p.action)).toMatchObject({
        status: "submitted",
        messageId: "forwarded-id",
        delivery: "unknown",
      });
      expect(sent).toEqual([{ recipient: destination, message: source }]);
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_REPLAYED",
      });
      const audit = JSON.stringify(f.db.query("SELECT * FROM action_approval_audit").all());
      expect(audit).toContain("forward");
      expect(audit).not.toContain("sensitive fixture");
      expect(audit).not.toContain(destination);
    } finally {
      f.db.close();
    }
  });

  test("rejects modified or deleted source without consuming the approval", async () => {
    let calls = 0;
    const f = setup({
      canSend: () => true,
      sendText: async () => undefined,
      forwardMessage: async () => {
        calls++;
        return "id";
      },
    });
    try {
      const p = f.service.prepareForward(destination, sourceChat, "source-id");
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      f.repo.updateMessage(source.key, { message: { conversation: "edited fixture" } });
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_MISMATCH",
      });
      expect(f.gate.review(p.approval.id).state).toBe("approved");
      f.repo.tombstoneMessage(source.key, "everyone");
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect(calls).toBe(0);
    } finally {
      f.db.close();
    }
  });

  test("does not forward view-once, disappearing, media, or unknown content", () => {
    const f = setup({ canSend: () => true, sendText: async () => undefined });
    try {
      for (const [id, message, viewOnce] of [
        ["view-once", { conversation: "private" }, true],
        ["wrapped", { viewOnceMessage: { message: { conversation: "private" } } }, false],
        ["ephemeral", { ephemeralMessage: { message: { conversation: "private" } } }, false],
        [
          "expiring",
          { extendedTextMessage: { text: "private", contextInfo: { expiration: 60 } } },
          false,
        ],
        ["media", { imageMessage: { caption: "private" } }, false],
      ] as const) {
        f.repo.saveMessage(
          { key: { remoteJid: sourceChat, id, fromMe: false, isViewOnce: viewOnce }, message },
          "event",
        );
        expect(() => f.service.prepareForward(destination, sourceChat, id)).toThrow(
          expect.objectContaining({ code: "UNSUPPORTED" }),
        );
      }
    } finally {
      f.db.close();
    }
  });

  test("preserves explicit group participant; missing and oversized sources fail closed", () => {
    const f = setup({ canSend: () => true, sendText: async () => undefined });
    try {
      const group = {
        key: { remoteJid: "123@g.us", id: "group-id", fromMe: false, participant: "999@lid" },
        message: { conversation: "group fixture" },
      };
      f.repo.saveMessage(group, "event");
      expect(() => f.service.prepareForward(destination, "123@g.us", "group-id")).toThrow();
      expect(
        f.service.prepareForward(destination, "123@g.us", "group-id", "999@lid").action.payload
          .participant,
      ).toBe("999@lid");
      f.repo.saveMessage(
        {
          key: { remoteJid: sourceChat, id: "large", fromMe: false },
          message: { conversation: "x".repeat(25000) },
        },
        "event",
      );
      expect(() => f.service.prepareForward(destination, sourceChat, "large")).toThrow(
        expect.objectContaining({ code: "UNSUPPORTED" }),
      );
      expect(() => f.service.prepareForward(destination, sourceChat, "missing")).toThrow(
        expect.objectContaining({ code: "NOT_FOUND" }),
      );
    } finally {
      f.db.close();
    }
  });

  test("an ambiguous network error or timeout consumes approval and is not retried", async () => {
    for (const timeout of [false, true]) {
      let calls = 0;
      const f = setup(
        {
          canSend: () => true,
          sendText: async () => undefined,
          forwardMessage: async () => {
            calls++;
            if (timeout) return new Promise(() => {});
            throw new Error("network");
          },
        },
        5,
      );
      try {
        const p = f.service.prepareForward(destination, sourceChat, "source-id");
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

  test("pinned Baileys generates native forwarded text metadata", () => {
    const content = generateForwardMessageContent(source, false);
    expect(content.extendedTextMessage?.text).toBe("sensitive fixture");
    expect(content.extendedTextMessage?.contextInfo?.isForwarded).toBe(true);
    expect(source.message.conversation).toBe("sensitive fixture");
  });

  test("binds private metadata without exposing it and detects changes", async () => {
    const f = setup({
      canSend: () => true,
      sendText: async () => undefined,
      forwardMessage: async () => "id",
    });
    try {
      const secret = Buffer.from("private-forward-secret");
      const withSecret = {
        ...source,
        message: { conversation: "visible", messageContextInfo: { messageSecret: secret } },
      };
      f.repo.saveMessage(withSecret, "event");
      const prepared = f.service.prepareForward(destination, sourceChat, "source-id");
      expect(JSON.stringify(prepared)).not.toContain(secret.toString("base64"));
      expect(JSON.stringify(f.gate.review(prepared.approval.id))).not.toContain(
        secret.toString("base64"),
      );
      expect(generateForwardMessageContent(withSecret, false).extendedTextMessage?.text).toBe(
        "visible",
      );
      f.gate.decide(prepared.approval.id, prepared.approval.digest, "approve");
      f.repo.updateMessage(source.key, {
        message: {
          conversation: "visible",
          messageContextInfo: { messageSecret: Buffer.from("changed") },
        },
      });
      await expect(f.service.execute(prepared.approval.id, prepared.action)).rejects.toMatchObject({
        code: "APPROVAL_MISMATCH",
      });
      expect(f.gate.review(prepared.approval.id).state).toBe("approved");
    } finally {
      f.db.close();
    }
  });
});
