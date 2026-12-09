import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { generateWAMessageContent, proto, type WAMessageKey } from "@whiskeysockets/baileys";
import { ApprovalGate } from "../../src/core/approvals";
import { MessagingMutations, type TextSender } from "../../src/modules/messaging/mutations";
import { WhatsAppRepository } from "../../src/storage/repository";

const NOW = 1_700_000_000_000;
const chat = "456@s.whatsapp.net";
const original = {
  key: { remoteJid: chat, id: "original", fromMe: true },
  messageTimestamp: (NOW - 60_000) / 1000,
  message: { conversation: "original private fixture" },
};

function setup(sender: TextSender, timeout = 20) {
  const db = new Database(":memory:");
  const repo = new WhatsAppRepository(db, "test");
  repo.setConnectionState("open", "123@s.whatsapp.net");
  repo.saveMessage(original, "event");
  let now = NOW;
  const clock = () => now;
  return {
    db,
    repo,
    gate: new ApprovalGate(repo, clock),
    service: new MessagingMutations(repo, sender, timeout, clock),
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("approved edits", () => {
  test("binds the exact original and replacement, requires approval, and dispatches once", async () => {
    const sent: Array<{ recipient: string; key: WAMessageKey; text: string }> = [];
    const f = setup({
      canSend: () => true,
      sendText: async () => {
        throw new Error("must not substitute text send");
      },
      editText: async (recipient, key, text) => {
        sent.push({ recipient, key, text });
        return "edit-id";
      },
    });
    try {
      const p = f.service.prepareEdit(chat, "original", "", "replacement");
      expect(p.action.payload.originalText).toBe(original.message.conversation);
      expect(p.action.payload.originalType).toBe("conversation");
      expect(p.action.payload.originalTimestampMs).toBe(NOW - 60_000);
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_REQUIRED",
      });
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      await expect(
        f.service.execute(p.approval.id, {
          ...p.action,
          payload: { ...p.action.payload, text: "modified" },
        }),
      ).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });
      await expect(
        f.service.execute(p.approval.id, {
          ...p.action,
          payload: { ...p.action.payload, originalHash: "0".repeat(64) },
        }),
      ).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });
      await expect(
        f.service.execute(p.approval.id, {
          ...p.action,
          recipient: "789@s.whatsapp.net",
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await f.service.execute(p.approval.id, p.action)).toMatchObject({
        status: "submitted",
        messageId: "edit-id",
        delivery: "unknown",
      });
      expect(sent).toEqual([{ recipient: chat, key: original.key, text: "replacement" }]);
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_REPLAYED",
      });
      const audit = JSON.stringify(f.db.query("SELECT * FROM action_approval_audit").all());
      expect(audit).toContain("edit");
      expect(audit).not.toContain("replacement");
      expect(audit).not.toContain("original private fixture");
    } finally {
      f.db.close();
    }
  });

  test("checks the 15-minute boundary at preparation and again immediately before dispatch", async () => {
    let calls = 0;
    const f = setup({
      canSend: () => true,
      sendText: async () => undefined,
      editText: async () => {
        calls++;
        return "id";
      },
    });
    try {
      f.advance(14 * 60_000 - 1);
      const p = f.service.prepareEdit(chat, "original", "", "replacement");
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      f.advance(1);
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "EDIT_WINDOW_EXPIRED",
      });
      expect(f.gate.review(p.approval.id).state).toBe("approved");
      expect(() => f.service.prepareEdit(chat, "original", "", "replacement")).toThrow(
        expect.objectContaining({ code: "EDIT_WINDOW_EXPIRED" }),
      );
      expect(calls).toBe(0);
    } finally {
      f.db.close();
    }
  });

  test("refuses changed and deleted originals before spending approval", async () => {
    let calls = 0;
    const f = setup({
      canSend: () => true,
      sendText: async () => undefined,
      editText: async () => {
        calls++;
        return "id";
      },
    });
    try {
      const p = f.service.prepareEdit(chat, "original", "", "replacement");
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      f.repo.updateMessage(original.key, { message: { conversation: "changed in background" } });
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_MISMATCH",
      });
      f.repo.tombstoneMessage(original.key, "everyone");
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect(f.gate.review(p.approval.id).state).toBe("approved");
      expect(calls).toBe(0);
    } finally {
      f.db.close();
    }
  });

  test("hides private metadata while binding it to the approval", async () => {
    const f = setup({
      canSend: () => true,
      sendText: async () => undefined,
      editText: async () => "id",
    });
    try {
      const secret = Buffer.from("private-edit-secret");
      f.repo.saveMessage(
        {
          ...original,
          message: { conversation: "visible", messageContextInfo: { messageSecret: secret } },
        },
        "event",
      );
      const p = f.service.prepareEdit(chat, "original", "", "replacement");
      expect(JSON.stringify(p)).not.toContain(secret.toString("base64"));
      expect(JSON.stringify(f.gate.review(p.approval.id))).not.toContain(secret.toString("base64"));
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      f.repo.updateMessage(original.key, {
        message: {
          conversation: "visible",
          messageContextInfo: { messageSecret: Buffer.from("changed") },
        },
      });
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_MISMATCH",
      });
      expect(f.gate.review(p.approval.id).state).toBe("approved");
    } finally {
      f.db.close();
    }
  });

  test("fails closed for incoming, non-text, missing, future, or inconsistent timestamps", () => {
    const f = setup({ canSend: () => true, sendText: async () => undefined });
    try {
      const add = (id: string, message: object, timestamp: number | undefined, fromMe = true) =>
        f.repo.saveMessage(
          {
            key: { remoteJid: chat, id, fromMe },
            message,
            ...(timestamp === undefined ? {} : { messageTimestamp: timestamp }),
          },
          "event",
        );
      add("incoming", { conversation: "fixture" }, NOW / 1000, false);
      expect(() => f.service.prepareEdit(chat, "incoming", "", "new")).toThrow(
        expect.objectContaining({ code: "PERMISSION_DENIED" }),
      );
      add("media", { imageMessage: { caption: "fixture" } }, NOW / 1000);
      expect(() => f.service.prepareEdit(chat, "media", "", "new")).toThrow(
        expect.objectContaining({ code: "UNSUPPORTED" }),
      );
      add("ephemeral", { ephemeralMessage: { message: { conversation: "fixture" } } }, NOW / 1000);
      expect(() => f.service.prepareEdit(chat, "ephemeral", "", "new")).toThrow(
        expect.objectContaining({ code: "UNSUPPORTED" }),
      );
      add(
        "mention",
        {
          extendedTextMessage: {
            text: "fixture",
            contextInfo: { mentionedJid: ["1@s.whatsapp.net"] },
          },
        },
        NOW / 1000,
      );
      expect(() => f.service.prepareEdit(chat, "mention", "", "new")).toThrow(
        expect.objectContaining({ code: "UNSUPPORTED" }),
      );
      add("plain-extended", { extendedTextMessage: { text: "fixture" } }, NOW / 1000);
      expect(f.service.prepareEdit(chat, "plain-extended", "", "new").action.action).toBe("edit");
      add("missing-time", { conversation: "fixture" }, undefined);
      expect(() => f.service.prepareEdit(chat, "missing-time", "", "new")).toThrow(
        expect.objectContaining({ code: "UNAVAILABLE" }),
      );
      add("future", { conversation: "fixture" }, NOW / 1000 + 1);
      expect(() => f.service.prepareEdit(chat, "future", "", "new")).toThrow(
        expect.objectContaining({ code: "UNAVAILABLE" }),
      );
      f.db
        .query(
          "UPDATE messages SET timestamp_ms=? WHERE account_id=? AND chat_jid=? AND message_id=?",
        )
        .run(NOW, "test", chat, "original");
      expect(() => f.service.prepareEdit(chat, "original", "", "new")).toThrow(
        expect.objectContaining({ code: "UNAVAILABLE" }),
      );
    } finally {
      f.db.close();
    }
  });

  test("does not dispatch rejected or unavailable edits", async () => {
    let calls = 0;
    const f = setup({
      canSend: () => true,
      sendText: async () => undefined,
      editText: async () => {
        calls++;
        return "id";
      },
    });
    try {
      const p = f.service.prepareEdit(chat, "original", "", "replacement");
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
      const p = unavailable.service.prepareEdit(chat, "original", "", "replacement");
      unavailable.gate.decide(p.approval.id, p.approval.digest, "approve");
      await expect(unavailable.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
      expect(unavailable.gate.review(p.approval.id).state).toBe("approved");
    } finally {
      unavailable.db.close();
    }
  });

  test("network errors and timeouts are ambiguous and cannot reuse approval", async () => {
    for (const timeout of [false, true]) {
      let calls = 0;
      const f = setup(
        {
          canSend: () => true,
          sendText: async () => undefined,
          editText: async () => {
            calls++;
            if (timeout) return new Promise(() => {});
            throw new Error("network");
          },
        },
        5,
      );
      try {
        const p = f.service.prepareEdit(chat, "original", "", "replacement");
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

  test("pinned Baileys generates the edit without fetching a URL or uploading media", async () => {
    const result = await generateWAMessageContent(
      { text: "https://example.test", edit: original.key, linkPreview: null },
      {
        upload: async () => {
          throw new Error("unexpected upload");
        },
        getUrlInfo: async () => {
          throw new Error("unexpected URL fetch");
        },
      },
    );
    const wire = proto.Message.ProtocolMessage.encode(result.protocolMessage ?? {}).finish();
    const decoded = proto.Message.ProtocolMessage.decode(wire);
    expect(decoded.key).toMatchObject(original.key);
    expect(decoded.editedMessage?.extendedTextMessage?.text).toBe("https://example.test");
    expect(decoded.type).toBe(proto.Message.ProtocolMessage.Type.MESSAGE_EDIT);
  });
});
