import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { chatModificationToAppPatch } from "@whiskeysockets/baileys";
import { ApprovalGate } from "../../src/core/approvals";
import { type ChatArchiveMutator, ChatMutations } from "../../src/modules/chats/mutations";
import { WhatsAppRepository } from "../../src/storage/repository";

const NOW = 1_800_000_000_000;
const chat = "456@s.whatsapp.net";
function setup(overrides: Partial<ChatArchiveMutator> = {}, timeoutMs = 20) {
  const db = new Database(":memory:");
  const repo = new WhatsAppRepository(db, "test");
  repo.setConnectionState("open", "123@s.whatsapp.net");
  repo.saveChat({ id: chat });
  let now = NOW;
  const clock = () => now;
  const calls: Array<[string, number | null]> = [];
  const adapter: ChatArchiveMutator = {
    canArchiveChat: () => true,
    archiveChat: async () => {},
    canMuteChat: () => true,
    muteChat: async (jid, until) => {
      calls.push([jid, until]);
    },
    ...overrides,
  };
  return {
    db,
    repo,
    gate: new ApprovalGate(repo, clock),
    service: new ChatMutations(repo, adapter, timeoutMs, clock),
    calls,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("approved chat mute", () => {
  for (const until of [NOW + 3_600_000, null]) {
    test(`binds ${until === null ? "unmute" : "timed mute"} and dispatches once`, async () => {
      const f = setup();
      try {
        const p = f.service.prepareMute(chat, until);
        if (until !== null) expect(p.instruction).toContain(new Date(until).toISOString());
        else expect(p.instruction).toContain("unmuting");
        await expect(f.service.executeMute(p.approval.id, p.action)).rejects.toMatchObject({
          code: "APPROVAL_REQUIRED",
        });
        f.gate.decide(p.approval.id, p.approval.digest, "approve");
        await expect(
          f.service.executeMute(p.approval.id, {
            ...p.action,
            payload: { muteUntilMs: until === null ? NOW + 60_000 : null },
          }),
        ).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });
        expect((await f.service.executeMute(p.approval.id, p.action)).status).toBe("submitted");
        expect(f.calls).toEqual([[chat, until]]);
        await expect(f.service.executeMute(p.approval.id, p.action)).rejects.toMatchObject({
          code: "APPROVAL_REPLAYED",
        });
      } finally {
        f.db.close();
      }
    });
  }

  test("rejects invalid, expired and overly distant end times before spending approval", async () => {
    const f = setup();
    try {
      for (const value of [0, NOW, NOW - 1, NOW + 367 * 86_400_000, Number.MAX_SAFE_INTEGER]) {
        expect(() => f.service.prepareMute(chat, value)).toThrow(
          expect.objectContaining({ code: "INVALID_INPUT" }),
        );
      }
      expect(() => f.service.prepareMute("999@s.whatsapp.net", null)).toThrow(
        expect.objectContaining({ code: "NOT_FOUND" }),
      );
      const p = f.service.prepareMute(chat, NOW + 1000);
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      f.advance(1000);
      await expect(f.service.executeMute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
      expect(f.gate.review(p.approval.id).state).toBe("approved");
      expect(f.calls).toHaveLength(0);
    } finally {
      f.db.close();
    }
  });

  test("rejected, unavailable, timeout and replay outcomes fail closed", async () => {
    const f = setup();
    try {
      const p = f.service.prepareMute(chat, null);
      f.gate.decide(p.approval.id, p.approval.digest, "reject");
      await expect(f.service.executeMute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
      });
      expect(f.calls).toHaveLength(0);
    } finally {
      f.db.close();
    }
    const unavailable = setup({ canMuteChat: () => false });
    try {
      const p = unavailable.service.prepareMute(chat, null);
      unavailable.gate.decide(p.approval.id, p.approval.digest, "approve");
      await expect(unavailable.service.executeMute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
      expect(unavailable.gate.review(p.approval.id).state).toBe("approved");
    } finally {
      unavailable.db.close();
    }
    let calls = 0;
    const timed = setup(
      {
        muteChat: async () => {
          calls++;
          return new Promise(() => {});
        },
      },
      5,
    );
    try {
      const p = timed.service.prepareMute(chat, null);
      timed.gate.decide(p.approval.id, p.approval.digest, "approve");
      await expect(timed.service.executeMute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "AMBIGUOUS_SEND",
      });
      await expect(timed.service.executeMute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_REPLAYED",
      });
      expect(calls).toBe(1);
    } finally {
      timed.db.close();
    }
  });

  test("pinned Baileys puts the exact requested value into the mute patch", () => {
    const muted = chatModificationToAppPatch({ mute: NOW + 60_000 }, chat);
    expect(muted.syncAction.muteAction?.muted).toBe(true);
    expect(Number(muted.syncAction.muteAction?.muteEndTimestamp)).toBe(NOW + 60_000);
    const unmuted = chatModificationToAppPatch({ mute: null }, chat);
    expect(unmuted.syncAction.muteAction?.muted).toBe(false);
    expect(unmuted.syncAction.muteAction?.muteEndTimestamp).toBeUndefined();
  });
});
