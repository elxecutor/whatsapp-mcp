import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { ApprovalGate } from "../../src/core/approvals";
import { publishStatusActionSchema, StatusMutations } from "../../src/modules/status/mutations";
import { WhatsAppRepository } from "../../src/storage/repository";

describe("approval-bound text status publishing", () => {
  test("rejects media action MIME types that do not match the content type", () => {
    expect(
      publishStatusActionSchema.safeParse({
        action: "publish_status",
        recipient: "status@broadcast",
        payload: {
          type: "image",
          filePath: "/private/media/status.png",
          fileName: "status.png",
          mime: "video/mp4",
          sizeBytes: 3,
          sha256: "a".repeat(64),
          caption: "",
          audienceJids: ["123@s.whatsapp.net"],
        },
      }).success,
    ).toBe(false);
  });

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
          publishMediaStatus: async () => "published-status-id",
        },
        { timeoutMs: 1000, now: () => now },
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
        publishMediaStatus: async () => undefined,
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
        publishMediaStatus: async () => undefined,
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

  test("approves and publishes image bytes only if file metadata still matches", async () => {
    const db = new Database(":memory:");
    try {
      const repository = new WhatsAppRepository(db, "status-media-publish");
      repository.setConnectionState("disconnected", "me@s.whatsapp.net");
      const bytes = Buffer.from("validated-image-bytes");
      const file = {
        path: "/private/media/status.png",
        fileName: "status.png",
        mime: "image/png",
        sizeBytes: bytes.length,
        sha256: "a".repeat(64),
        bytes,
      };
      let published: unknown;
      const service = new StatusMutations(
        repository,
        {
          canPublishStatus: () => true,
          publishTextStatus: async () => undefined,
          publishMediaStatus: async (...args) => {
            published = args;
            return "image-status-id";
          },
        },
        { mediaInspector: { inspectLocalFile: async () => file } },
      );
      const prepared = await service.preparePublishMedia("image", file.path, "caption", [
        "123@s.whatsapp.net",
      ]);
      new ApprovalGate(repository).decide(
        prepared.approval.id,
        prepared.approval.digest,
        "approve",
      );
      const result = await service.executePublish(prepared.approval.id, prepared.action);
      expect(result).toMatchObject({ status: "submitted", statusType: "image" });
      expect(published).toEqual(["image", bytes, "image/png", "caption", ["123@s.whatsapp.net"]]);
    } finally {
      db.close();
    }
  });

  test("rejects media changes after approval without dispatch", async () => {
    const db = new Database(":memory:");
    try {
      const repository = new WhatsAppRepository(db, "status-media-publish");
      repository.setConnectionState("disconnected", "me@s.whatsapp.net");
      let inspections = 0;
      let calls = 0;
      const inspector = {
        inspectLocalFile: async () => {
          inspections += 1;
          return {
            path: "/private/media/status.png",
            fileName: "status.png",
            mime: "image/png",
            sizeBytes: 3,
            sha256: inspections === 1 ? "a".repeat(64) : "b".repeat(64),
            bytes: Buffer.from("png"),
          };
        },
      };
      const service = new StatusMutations(
        repository,
        {
          canPublishStatus: () => true,
          publishTextStatus: async () => undefined,
          publishMediaStatus: async () => {
            calls += 1;
            return "unexpected";
          },
        },
        { mediaInspector: inspector },
      );
      const prepared = await service.preparePublishMedia("image", "/private/media/status.png", "", [
        "123@s.whatsapp.net",
      ]);
      new ApprovalGate(repository).decide(
        prepared.approval.id,
        prepared.approval.digest,
        "approve",
      );
      await expect(
        service.executePublish(prepared.approval.id, prepared.action),
      ).rejects.toMatchObject({
        code: "APPROVAL_MISMATCH",
      });
      expect(calls).toBe(0);
    } finally {
      db.close();
    }
  });
});
