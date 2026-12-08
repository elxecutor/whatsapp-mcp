import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { type ChatModification, chatModificationToAppPatch } from "@whiskeysockets/baileys";
import { ApprovalGate } from "../../src/core/approvals";
import { type ChatArchiveMutator, ChatMutations } from "../../src/modules/chats/mutations";
import { WhatsAppRepository } from "../../src/storage/repository";

function setup(mutator: ChatArchiveMutator, timeout = 20) {
  const db = new Database(":memory:");
  const repo = new WhatsAppRepository(db, "fixture");
  repo.setConnectionState("open", "123@s.whatsapp.net");
  repo.saveChat({ id: "456@s.whatsapp.net" });
  repo.saveMessage(
    {
      key: { remoteJid: "456@s.whatsapp.net", id: "message", fromMe: true },
      messageTimestamp: 1700000000,
      message: {
        conversation: "private",
        messageContextInfo: { messageSecret: Buffer.from("secret-fixture") },
      },
    },
    "event",
  );
  return {
    db,
    repo,
    gate: new ApprovalGate(repo),
    service: new ChatMutations(repo, mutator, timeout),
  };
}

describe("approved chat archive", () => {
  for (const action of ["archive_chat", "unarchive_chat"] as const) {
    test(`${action} binds the exact message reference and dispatches once`, async () => {
      const calls: unknown[] = [];
      const f = setup({
        canArchiveChat: () => true,
        archiveChat: async (...args) => {
          calls.push(args);
        },
      });
      try {
        const p = f.service.prepare(action, "456@s.whatsapp.net", "message", "");
        expect(JSON.stringify(p)).not.toContain("secret-fixture");
        expect(JSON.stringify(p)).not.toContain(Buffer.from("secret-fixture").toString("base64"));
        expect(JSON.stringify(p)).not.toContain("private");
        await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
          code: "APPROVAL_REQUIRED",
        });
        f.gate.decide(p.approval.id, p.approval.digest, "approve");
        await expect(
          f.service.execute(p.approval.id, {
            ...p.action,
            action: action === "archive_chat" ? "unarchive_chat" : "archive_chat",
          }),
        ).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });
        const result = await f.service.execute(p.approval.id, p.action);
        expect(result.status).toBe("submitted");
        expect(calls).toEqual([
          [
            "456@s.whatsapp.net",
            action === "archive_chat",
            {
              key: { remoteJid: "456@s.whatsapp.net", id: "message", fromMe: true },
              messageTimestamp: 1700000000,
            },
          ],
        ]);
        await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
          code: "APPROVAL_REPLAYED",
        });
      } finally {
        f.db.close();
      }
    });
  }

  test("changed reference, missing timestamp and unknown chat fail closed", async () => {
    const f = setup({ canArchiveChat: () => true, archiveChat: async () => {} });
    try {
      expect(() => f.service.prepare("archive_chat", "999@s.whatsapp.net", "message", "")).toThrow(
        expect.objectContaining({ code: "NOT_FOUND" }),
      );
      const p = f.service.prepare("archive_chat", "456@s.whatsapp.net", "message", "");
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      f.repo.updateMessage(
        { remoteJid: "456@s.whatsapp.net", id: "message", fromMe: true },
        { message: { conversation: "changed" } },
      );
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_MISMATCH",
      });
      expect(f.gate.review(p.approval.id).state).toBe("approved");
      f.db.query("UPDATE messages SET timestamp_ms=NULL WHERE account_id=?").run("fixture");
      expect(() => f.service.prepare("archive_chat", "456@s.whatsapp.net", "message", "")).toThrow(
        expect.objectContaining({ code: "UNAVAILABLE" }),
      );
    } finally {
      f.db.close();
    }
  });

  test("timeout is ambiguous and does not retry", async () => {
    let calls = 0;
    const f = setup(
      {
        canArchiveChat: () => true,
        archiveChat: async () => {
          calls++;
          return new Promise(() => {});
        },
      },
      5,
    );
    try {
      const p = f.service.prepare("archive_chat", "456@s.whatsapp.net", "message", "");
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

  test("incoming group reference requires its observed participant", () => {
    const f = setup({ canArchiveChat: () => true, archiveChat: async () => {} });
    try {
      f.repo.saveChat({ id: "123@g.us" });
      f.repo.saveMessage(
        {
          key: { remoteJid: "123@g.us", id: "group", fromMe: false, participant: "9@lid" },
          messageTimestamp: 1700000000,
          message: { conversation: "fixture" },
        },
        "event",
      );
      expect(() => f.service.prepare("archive_chat", "123@g.us", "group", "")).toThrow(
        expect.objectContaining({ code: "NOT_FOUND" }),
      );
      const result = f.service.prepare("archive_chat", "123@g.us", "group", "9@lid");
      expect(result.action.payload.reference.participant).toBe("9@lid");
      const patch = chatModificationToAppPatch(
        {
          archive: true,
          lastMessages: [
            {
              key: { remoteJid: "123@g.us", id: "group", fromMe: false, participant: "9@lid" },
              messageTimestamp: 1700000000,
            },
          ],
        },
        "123@g.us",
      );
      expect(
        patch.syncAction.archiveChatAction?.messageRange?.messages?.[0]?.key?.participant,
      ).toBe("9@lid");
    } finally {
      f.db.close();
    }
  });

  test("pinned Baileys patch retains the bound action and message range", () => {
    for (const archive of [true, false]) {
      const mod: ChatModification = {
        archive,
        lastMessages: [
          {
            key: { remoteJid: "456@s.whatsapp.net", id: "message", fromMe: true },
            messageTimestamp: 1700000000,
          },
        ],
      };
      const patch = chatModificationToAppPatch(mod, "456@s.whatsapp.net");
      expect(patch.syncAction.archiveChatAction?.archived).toBe(archive);
      expect(patch.syncAction.archiveChatAction?.messageRange?.messages?.[0]?.key?.id).toBe(
        "message",
      );
    }
  });
});
