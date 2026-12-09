import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { ApprovalGate } from "../../src/core/approvals";
import { GroupMutations, type GroupParticipantMutator } from "../../src/modules/groups/mutations";
import { WhatsAppRepository } from "../../src/storage/repository";

function setup(mutator: GroupParticipantMutator, timeout = 20) {
  const db = new Database(":memory:");
  const repo = new WhatsAppRepository(db, "fixture");
  repo.setConnectionState("open", "123@s.whatsapp.net");
  repo.saveChat({ id: "123@g.us" });
  return {
    db,
    repo,
    gate: new ApprovalGate(repo),
    service: new GroupMutations(repo, mutator, timeout),
  };
}

describe("approved group participant mutations", () => {
  test("creation binds subject, account and participants, withholding returned private metadata", async () => {
    let calls = 0;
    const f = setup({
      canUpdateGroupParticipants: () => true,
      updateGroupParticipants: async () => [],
      canCreateGroup: () => true,
      createGroup: async (subject, members) => {
        calls++;
        expect(subject).toBe("fixture group");
        expect(members).toEqual(["1@lid"]);
        return {
          id: "456@g.us",
          owner: undefined,
          subject,
          participants: [],
          inviteCode: "private-invite",
        };
      },
    });
    try {
      const p = f.service.prepareCreate("fixture group", ["1@lid"]);
      expect(p.action.recipient).toBe("123@s.whatsapp.net");
      await expect(f.service.executeCreate(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_REQUIRED",
      });
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      await expect(
        f.service.executeCreate(p.approval.id, {
          ...p.action,
          payload: { ...p.action.payload, subject: "changed" },
        }),
      ).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });
      const result = await f.service.executeCreate(p.approval.id, p.action);
      expect(result).toMatchObject({ status: "submitted", groupId: "456@g.us" });
      expect(JSON.stringify(result)).not.toContain("private-invite");
      await expect(f.service.executeCreate(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_REPLAYED",
      });
      expect(calls).toBe(1);
      expect(JSON.stringify(f.db.query("SELECT * FROM action_approval_audit").all())).not.toContain(
        "fixture group",
      );
    } finally {
      f.db.close();
    }
  });

  test("creation fails closed for invalid input, changed account, timeout and replay", async () => {
    const f = setup(
      {
        canUpdateGroupParticipants: () => true,
        updateGroupParticipants: async () => [],
        canCreateGroup: () => true,
        createGroup: async () => new Promise(() => {}),
      },
      5,
    );
    try {
      expect(() => f.service.prepareCreate(" ", ["1@lid"])).toThrow(
        expect.objectContaining({ code: "INVALID_INPUT" }),
      );
      expect(() => f.service.prepareCreate("x".repeat(101), ["1@lid"])).toThrow(
        expect.objectContaining({ code: "INVALID_INPUT" }),
      );
      expect(() => f.service.prepareCreate("ok", ["1@lid", "1@lid"])).toThrow(
        expect.objectContaining({ code: "INVALID_INPUT" }),
      );
      const p = f.service.prepareCreate("ok", ["1@lid"]);
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      f.repo.setConnectionState("open", "999@s.whatsapp.net");
      await expect(f.service.executeCreate(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_MISMATCH",
      });
      f.repo.setConnectionState("open", "123@s.whatsapp.net");
      await expect(f.service.executeCreate(p.approval.id, p.action)).rejects.toMatchObject({
        code: "AMBIGUOUS_SEND",
      });
      await expect(f.service.executeCreate(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_REPLAYED",
      });
    } finally {
      f.db.close();
    }
  });
  for (const action of ["add_members", "remove_members"] as const) {
    test(`${action} binds group and exact participants, then consumes once`, async () => {
      const calls: unknown[] = [];
      const f = setup({
        canUpdateGroupParticipants: () => true,
        updateGroupParticipants: async (...args) => {
          calls.push(args);
          return [
            { jid: "9@lid", status: "403" },
            { jid: "8@lid", status: "200" },
          ];
        },
      });
      try {
        const p = f.service.prepare(action, "123@g.us", ["8@lid", "9@lid"]);
        await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
          code: "APPROVAL_REQUIRED",
        });
        f.gate.decide(p.approval.id, p.approval.digest, "approve");
        await expect(
          f.service.execute(p.approval.id, {
            ...p.action,
            payload: { participants: ["8@lid", "7@lid"] },
          }),
        ).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });
        const result = await f.service.execute(p.approval.id, p.action);
        expect(result.results).toEqual([
          { jid: "8@lid", status: "200" },
          { jid: "9@lid", status: "403" },
        ]);
        expect(calls).toEqual([
          ["123@g.us", ["8@lid", "9@lid"], action === "add_members" ? "add" : "remove"],
        ]);
        await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
          code: "APPROVAL_REPLAYED",
        });
        expect(
          JSON.stringify(f.db.query("SELECT * FROM action_approval_audit").all()),
        ).not.toContain("8@lid");
      } finally {
        f.db.close();
      }
    });
  }

  test("unknown groups, malformed IDs, duplicates, rejection and unavailability fail closed", async () => {
    const f = setup({
      canUpdateGroupParticipants: () => false,
      updateGroupParticipants: async () => [],
    });
    try {
      expect(() => f.service.prepare("add_members", "999@g.us", ["1@lid"])).toThrow(
        expect.objectContaining({ code: "NOT_FOUND" }),
      );
      expect(() => f.service.prepare("add_members", "123@g.us", ["1@lid", "1@lid"])).toThrow(
        expect.objectContaining({ code: "INVALID_INPUT" }),
      );
      expect(() => f.service.prepare("add_members", "123@g.us", ["123"])).toThrow(
        expect.objectContaining({ code: "INVALID_INPUT" }),
      );
      const p = f.service.prepare("add_members", "123@g.us", ["1@lid"]);
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
      expect(f.gate.review(p.approval.id).state).toBe("approved");
    } finally {
      f.db.close();
    }
  });

  test("network failure and timeout are ambiguous and never retried", async () => {
    for (const timeout of [false, true]) {
      let calls = 0;
      const f = setup(
        {
          canUpdateGroupParticipants: () => true,
          updateGroupParticipants: async () => {
            calls++;
            if (timeout) return new Promise(() => {});
            throw new Error("private upstream details");
          },
        },
        5,
      );
      try {
        const p = f.service.prepare("remove_members", "123@g.us", ["1@lid"]);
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

  test("rejects local denial and does not guess missing or duplicate participant statuses", async () => {
    let calls = 0;
    const f = setup({
      canUpdateGroupParticipants: () => true,
      updateGroupParticipants: async () => {
        calls++;
        return [
          { jid: "1@lid", status: "200" },
          { jid: "1@lid", status: "403" },
          { jid: undefined, status: "200" },
        ];
      },
    });
    try {
      const denied = f.service.prepare("add_members", "123@g.us", ["1@lid"]);
      f.gate.decide(denied.approval.id, denied.approval.digest, "reject");
      await expect(f.service.execute(denied.approval.id, denied.action)).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
      });
      expect(calls).toBe(0);
      const p = f.service.prepare("add_members", "123@g.us", ["1@lid", "2@lid"]);
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      expect((await f.service.execute(p.approval.id, p.action)).results).toEqual([
        { jid: "1@lid", status: null },
        { jid: "2@lid", status: null },
      ]);
    } finally {
      f.db.close();
    }
  });

  test("preserves unmatched server statuses without inferring aliases or leaking raw content", async () => {
    const f = setup({
      canUpdateGroupParticipants: () => true,
      updateGroupParticipants: async () => [
        { jid: "999@lid", status: "200", content: { secret: "private-node" } },
      ],
    });
    try {
      const p = f.service.prepare("add_members", "123@g.us", ["123@s.whatsapp.net"]);
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      const result = await f.service.execute(p.approval.id, p.action);
      expect(result.results).toEqual([{ jid: "123@s.whatsapp.net", status: null }]);
      expect(result.unmatchedResults).toEqual([{ jid: "999@lid", status: "200" }]);
      expect(result.unmatchedTruncated).toBe(false);
      expect(JSON.stringify(result)).not.toContain("private-node");
    } finally {
      f.db.close();
    }
  });

  test("surfaces bounded upstream permission status while keeping outcome ambiguous and approval spent", async () => {
    let calls = 0;
    const f = setup({
      canUpdateGroupParticipants: () => true,
      updateGroupParticipants: async () => {
        calls++;
        throw { output: { statusCode: 403, payload: { secret: "private-upstream-data" } } };
      },
    });
    try {
      const p = f.service.prepare("remove_members", "123@g.us", ["1@lid"]);
      f.gate.decide(p.approval.id, p.approval.digest, "approve");
      let observed: unknown;
      try {
        await f.service.execute(p.approval.id, p.action);
      } catch (error) {
        observed = error;
      }
      expect(observed).toMatchObject({
        code: "AMBIGUOUS_SEND",
        details: { reportedStatusCode: 403 },
      });
      expect(JSON.stringify(observed)).not.toContain("private-upstream-data");
      await expect(f.service.execute(p.approval.id, p.action)).rejects.toMatchObject({
        code: "APPROVAL_REPLAYED",
      });
      expect(calls).toBe(1);
    } finally {
      f.db.close();
    }
  });
});
