import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { ApprovalGate } from "../../src/core/approvals";
import { StatusMutations } from "../../src/modules/status/mutations";
import { WhatsAppRepository } from "../../src/storage/repository";

describe("approval-bound text status publishing", () => {
  test("binds explicit unique audience and exact text; consumes once and audits", async () => {
    const db = new Database(":memory:");
    try {
      const now = 1_700_000_000_000;
      const repository = new WhatsAppRepository(db, "status-publish", {
        now: () => new Date(now),
      });
      repository.setConnectionState("disconnected", "me@s.whatsapp.net");
      const calls: Array<{ text: string; audience: string[] }> = [];
      const service = new StatusMutations(
        repository,
        {
          canPublishStatus: () => true,
          publishTextStatus: async (text, audience) => {
            calls.push({ text, audience });
            return "published-status-id";
          },
        },
        1000,
        () => now,
      );
      const audienceJids = ["123@s.whatsapp.net", "456@lid"];
      const prepared = service.preparePublish("Hello from a test status", audienceJids);
      expect(prepared.action).toMatchObject({
        action: "publish_status",
        recipient: "status@broadcast",
        payload: { type: "text", text: "Hello from a test status", audienceJids },
      });
      new ApprovalGate(repository, () => now).decide(
        prepared.approval.id,
        prepared.approval.digest,
        "approve",
      );
      const result = await service.executePublish(prepared.approval.id, prepared.action);
      expect(result).toMatchObject({
        status: "submitted",
        messageId: "published-status-id",
        audienceCount: 2,
        delivery: "unknown",
      });
      expect(calls).toEqual([{ text: "Hello from a test status", audience: audienceJids }]);
      expect(
        db
          .query(
            "SELECT action,event FROM action_approval_audit WHERE approval_id=? ORDER BY occurred_at_ms,rowid",
          )
          .all(prepared.approval.id),
      ).toEqual([
        { action: "publish_status", event: "prepared" },
        { action: "publish_status", event: "approved" },
        { action: "publish_status", event: "consumed" },
        { action: "publish_status", event: "submitted" },
      ]);
      await expect(
        service.executePublish(prepared.approval.id, prepared.action),
      ).rejects.toMatchObject({
        code: "APPROVAL_REPLAYED",
      });
      expect(calls).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test("rejects implicit, duplicate, group audiences and blank text", () => {
    const db = new Database(":memory:");
    try {
      const repository = new WhatsAppRepository(db, "status-publish");
      repository.setConnectionState("disconnected", "me@s.whatsapp.net");
      const service = new StatusMutations(repository, {
        canPublishStatus: () => false,
        publishTextStatus: async () => undefined,
      });
      expect(() => service.preparePublish("test", [])).toThrow(
        expect.objectContaining({ code: "INVALID_INPUT" }),
      );
      expect(() =>
        service.preparePublish("test", ["123@s.whatsapp.net", "123@s.whatsapp.net"]),
      ).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
      expect(() => service.preparePublish("test", ["123@g.us"])).toThrow(
        expect.objectContaining({ code: "INVALID_INPUT" }),
      );
      expect(() => service.preparePublish("  ", ["123@s.whatsapp.net"])).toThrow(
        expect.objectContaining({ code: "INVALID_INPUT" }),
      );
      expect(() => service.preparePublish("😀".repeat(1025), ["123@s.whatsapp.net"])).toThrow(
        expect.objectContaining({ code: "INVALID_INPUT" }),
      );
    } finally {
      db.close();
    }
  });

  test("does not retry ambiguous status publication", async () => {
    const db = new Database(":memory:");
    try {
      const repository = new WhatsAppRepository(db, "status-publish");
      repository.setConnectionState("disconnected", "me@s.whatsapp.net");
      let calls = 0;
      const service = new StatusMutations(repository, {
        canPublishStatus: () => true,
        publishTextStatus: async () => {
          calls += 1;
          throw new Error("fixture disconnect after possible submit");
        },
      });
      const prepared = service.preparePublish("test", ["123@s.whatsapp.net"]);
      new ApprovalGate(repository).decide(
        prepared.approval.id,
        prepared.approval.digest,
        "approve",
      );
      await expect(
        service.executePublish(prepared.approval.id, prepared.action),
      ).rejects.toMatchObject({
        code: "AMBIGUOUS_SEND",
      });
      expect(calls).toBe(1);
      expect(
        db
          .query(
            "SELECT action,event FROM action_approval_audit WHERE approval_id=? ORDER BY occurred_at_ms,rowid",
          )
          .all(prepared.approval.id),
      ).toEqual([
        { action: "publish_status", event: "prepared" },
        { action: "publish_status", event: "approved" },
        { action: "publish_status", event: "consumed" },
        { action: "publish_status", event: "ambiguous" },
      ]);
    } finally {
      db.close();
    }
  });
});
