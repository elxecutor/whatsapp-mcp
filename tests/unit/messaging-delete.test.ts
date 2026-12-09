import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  chatModificationToAppPatch,
  generateWAMessageContent,
  proto,
  type WAMessageKey,
} from "@whiskeysockets/baileys";
import { ApprovalGate } from "../../src/core/approvals";
import { MessagingMutations, type TextSender } from "../../src/modules/messaging/mutations";
import { WhatsAppRepository } from "../../src/storage/repository";

const NOW = 1_700_000_000_000;
const chat = "456@s.whatsapp.net";
const original = {
  key: { remoteJid: chat, id: "original", fromMe: true },
  messageTimestamp: (NOW - 60_000) / 1000,
  message: { conversation: "private original fixture" },
};
function setup(sender: TextSender, timeout = 30) {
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

describe("approved deletions", () => {
  test("local deletion is bound, explicitly distinct, and tombstones only after the patch succeeds", async () => {
    const calls: Array<{ recipient: string; key: WAMessageKey; timestamp: number }> = [];
    const f = setup({
      canSend: () => true,
      sendText: async () => {
        throw new Error("no substitution");
      },
      canDeleteForMe: () => true,
      deleteForMe: async (recipient, key, timestamp) => {
        calls.push({ recipient, key, timestamp });
      },
      deleteForEveryone: async () => {
        throw new Error("wrong scope");
      },
    });
    try {
      const p = f.service.prepareDelete(chat, "original", "", "local");
      expect(p.action.payload.scope).toBe("local");
      expect(p.action.payload).toMatchObject({
        deleteMedia: false,
        originalTimestampMs: NOW - 60_000,
      });
      expect(p.action.payload.originalText).toBe(original.message.conversation);
      expect(p.action.payload.originalType).toBe("conversation");
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_REQUIRED",
      });
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      await expect(
        f.service.execute(p.approval.id, {
          ...p.action,
          payload: { ...p.action.payload, deleteMedia: true },
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
      const other = f.service.prepareDelete(chat, "original", "", "everyone");
      await expect(f.service.execute(p.approval.id, other.action)).rejects.toMatchObject({
        code: "APPROVAL_MISMATCH",
      });
      const result = await f.service.execute(p.approval.id, p.action);
      expect(result).toMatchObject({ status: "submitted", deletionScope: "local" });
      expect(result).not.toHaveProperty("messageId");
      expect(calls).toEqual([
        { recipient: chat, key: original.key, timestamp: (NOW - 60_000) / 1000 },
      ]);
      expect(
        f.db
          .query("SELECT tombstone_scope, message_json FROM messages WHERE message_id='original'")
          .get(),
      ).toEqual({ tombstone_scope: "local", message_json: null });
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toThrow();
      expect(calls).toHaveLength(1);
      const audit = JSON.stringify(f.db.query("SELECT * FROM action_approval_audit").all());
      expect(audit).toContain("submitted_local");
      expect(audit).not.toContain("private original fixture");
    } finally {
      f.db.close();
    }
  });

  test("revoke-for-everyone uses only the own-message key and does not claim a tombstone", async () => {
    const calls: Array<{ recipient: string; key: WAMessageKey }> = [];
    const f = setup({
      canSend: () => true,
      sendText: async () => undefined,
      deleteForEveryone: async (recipient, key) => {
        calls.push({ recipient, key });
        return "revoke-id";
      },
    });
    try {
      const p = f.service.prepareDelete(chat, "original", "", "everyone");
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      const result = await f.service.execute(p.approval.id, p.action);
      expect(result).toMatchObject({
        status: "submitted",
        deletionScope: "everyone",
        messageId: "revoke-id",
        delivery: "unknown",
      });
      expect(result.warning).toContain("not confirmed");
      expect(calls).toEqual([{ recipient: chat, key: original.key }]);
      expect(
        f.db.query("SELECT tombstone_scope FROM messages WHERE message_id='original'").get(),
      ).toEqual({ tombstone_scope: null });
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_REPLAYED",
      });
      expect(calls).toHaveLength(1);
    } finally {
      f.db.close();
    }
  });

  test("restricts scope, target identity, and the one-hour revoke cutoff", async () => {
    let calls = 0;
    const f = setup({
      canSend: () => true,
      sendText: async () => undefined,
      deleteForEveryone: async () => {
        calls++;
        return "id";
      },
    });
    try {
      const received = {
        key: { remoteJid: chat, id: "received", fromMe: false },
        messageTimestamp: (NOW - 120_000) / 1000,
        message: { conversation: "fixture" },
      };
      f.repo.saveMessage(received, "event");
      expect(() => f.service.prepareDelete(chat, "received", "", "everyone")).toThrow(
        expect.objectContaining({ code: "PERMISSION_DENIED" }),
      );
      expect(f.service.prepareDelete(chat, "received", "", "local").action.payload.scope).toBe(
        "local",
      );
      expect(() => f.service.prepareDelete("123@g.us", "group-id", "", "local")).toThrow(
        expect.objectContaining({ code: "UNSUPPORTED" }),
      );
      f.advance(59 * 60_000 - 1);
      const p = f.service.prepareDelete(chat, "original", "", "everyone");
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      f.advance(1);
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "DELETE_WINDOW_EXPIRED",
      });
      expect(f.gate.review(p.approval.id).state).toBe("approved");
      expect(() => f.service.prepareDelete(chat, "original", "", "everyone")).toThrow(
        expect.objectContaining({ code: "DELETE_WINDOW_EXPIRED" }),
      );
      expect(f.service.prepareDelete(chat, "original", "", "local").action.payload.scope).toBe(
        "local",
      );
      expect(calls).toBe(0);
    } finally {
      f.db.close();
    }
  });

  test("changed, deleted, future or inconsistent source data fails closed", async () => {
    const f = setup({
      canSend: () => true,
      sendText: async () => undefined,
      deleteForEveryone: async () => "id",
    });
    try {
      const p = f.service.prepareDelete(chat, "original", "", "everyone");
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      f.repo.updateMessage(original.key, { message: { conversation: "edited source" } });
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_MISMATCH",
      });
      f.repo.tombstoneMessage(original.key, "local");
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      f.repo.saveMessage(
        {
          key: { remoteJid: chat, id: "future", fromMe: true },
          messageTimestamp: NOW / 1000 + 1,
          message: { conversation: "fixture" },
        },
        "event",
      );
      expect(() => f.service.prepareDelete(chat, "future", "", "everyone")).toThrow(
        expect.objectContaining({ code: "UNAVAILABLE" }),
      );
      f.repo.saveMessage(
        {
          key: { remoteJid: chat, id: "no-time", fromMe: true },
          message: { conversation: "fixture" },
        },
        "event",
      );
      expect(() => f.service.prepareDelete(chat, "no-time", "", "local")).toThrow(
        expect.objectContaining({ code: "UNAVAILABLE" }),
      );
    } finally {
      f.db.close();
    }
  });

  test("binds hidden protocol metadata without exposing it", async () => {
    const f = setup({
      canSend: () => true,
      sendText: async () => undefined,
      deleteForEveryone: async () => "id",
    });
    try {
      const secret = Buffer.from("private-delete-secret");
      f.repo.saveMessage(
        {
          ...original,
          message: { conversation: "visible", messageContextInfo: { messageSecret: secret } },
        },
        "event",
      );
      const p = f.service.prepareDelete(chat, "original", "", "everyone");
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

  test("errors and timeouts are ambiguous for both scopes and never automatically retry", async () => {
    for (const scope of ["local", "everyone"] as const) {
      for (const timeout of [false, true]) {
        let calls = 0;
        const fail = async (): Promise<never> => {
          calls++;
          if (timeout) return new Promise(() => {});
          throw new Error("network");
        };
        const f = setup(
          {
            canSend: () => true,
            sendText: async () => undefined,
            canDeleteForMe: () => true,
            deleteForMe: fail,
            deleteForEveryone: fail,
          },
          5,
        );
        try {
          const p = f.service.prepareDelete(chat, "original", "", scope);
          f.gate.decide(p.approval.id, p.approval.digest, "approve");
          await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
            code: "AMBIGUOUS_SEND",
          });
          await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
            code: "APPROVAL_REPLAYED",
          });
          expect(calls).toBe(1);
          expect(
            f.db.query("SELECT tombstone_scope FROM messages WHERE message_id='original'").get(),
          ).toEqual({ tombstone_scope: null });
          expect(JSON.stringify(f.db.query("SELECT * FROM action_approval_audit").all())).toContain(
            `ambiguous_${scope}`,
          );
        } finally {
          f.db.close();
        }
      }
    }
  });

  test("a missing delete adapter and a rejected request do not delete anything", async () => {
    const unavailable = setup({ canSend: () => true, sendText: async () => undefined });
    try {
      const p = unavailable.service.prepareDelete(chat, "original", "", "local");
      unavailable.gate.decide(p.approval.id, p.approval.digest, "approve");
      await expect(unavailable.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
      expect(unavailable.gate.review(p.approval.id).state).toBe("approved");
    } finally {
      unavailable.db.close();
    }
    let calls = 0;
    const rejected = setup({
      canSend: () => true,
      sendText: async () => undefined,
      deleteForEveryone: async () => {
        calls++;
        return "id";
      },
    });
    try {
      const p = rejected.service.prepareDelete(chat, "original", "", "everyone");
      rejected.gate.decide(p.approval.id, p.approval.digest, "reject");
      await expect(rejected.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
      });
      expect(calls).toBe(0);
    } finally {
      rejected.db.close();
    }
  });

  test("pinned Baileys generates a native revoke protocol message", async () => {
    const content = await generateWAMessageContent(
      { delete: original.key },
      {
        upload: async () => {
          throw new Error("unexpected upload");
        },
        getUrlInfo: async () => {
          throw new Error("unexpected fetch");
        },
      },
    );
    expect(content.protocolMessage?.key).toMatchObject(original.key);
    expect(content.protocolMessage?.type).toBe(proto.Message.ProtocolMessage.Type.REVOKE);
  });

  test("pinned Baileys builds the account-scoped deletion patch without deleting media", () => {
    const patch = chatModificationToAppPatch(
      {
        deleteForMe: {
          key: original.key,
          timestamp: (NOW - 60_000) / 1000,
          deleteMedia: false,
        },
      },
      chat,
    );
    expect(patch.index).toEqual(["deleteMessageForMe", chat, "original", "1", "0"]);
    expect(patch.syncAction.deleteMessageForMeAction).toMatchObject({
      deleteMedia: false,
      messageTimestamp: (NOW - 60_000) / 1000,
    });
  });
});
