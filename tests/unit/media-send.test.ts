import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalGate } from "../../src/core/approvals";
import { MediaMutations } from "../../src/modules/media/send";
import { WhatsAppRepository } from "../../src/storage/repository";

const recipient = "123@s.whatsapp.net";
const pdf = Buffer.from("%PDF-1.7\nfixture\n%%EOF");
const ogg = Buffer.from("OggSfixture audio");

async function fixture(
  run: (f: {
    repo: WhatsAppRepository;
    db: Database;
    dir: string;
    mediaDir: string;
    service: MediaMutations;
    gate: ApprovalGate;
    calls: unknown[];
  }) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "wa-send-media-"));
  const mediaDir = join(dir, "media");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(mediaDir, { mode: 0o700 }));
  const db = new Database(":memory:");
  try {
    const repo = new WhatsAppRepository(db, "test");
    repo.setConnectionState("open", "me@s.whatsapp.net");
    const calls: unknown[] = [];
    const service = new MediaMutations(
      repo,
      {
        canSend: () => true,
        sendMedia: async (jid, media) => {
          calls.push({ jid, ...media });
          return "message-id";
        },
      },
      mediaDir,
    );
    await run({ repo, db, dir, mediaDir, service, gate: new ApprovalGate(repo), calls });
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
}

describe("approval-bound media sending", () => {
  test("confines and validates files before creating approval; binds exact action and sends once", async () => {
    await fixture(async ({ service, gate, mediaDir, calls }) => {
      const path = join(mediaDir, "document.pdf");
      await writeFile(path, pdf, { mode: 0o600 });
      const prepared = await service.prepare(recipient, path, "fixture caption");
      expect(prepared.action.action).toBe("send_media");
      expect(prepared.action.payload).toMatchObject({
        fileName: "document.pdf",
        mime: "application/pdf",
        sizeBytes: pdf.length,
      });
      await expect(service.execute(prepared.approval.id, prepared.action)).rejects.toMatchObject({
        code: "APPROVAL_REQUIRED",
      });
      gate.decide(prepared.approval.id, prepared.approval.digest, "approve");
      await expect(
        service.execute(prepared.approval.id, {
          ...prepared.action,
          recipient: "987@s.whatsapp.net",
        }),
      ).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });
      const result = await service.execute(prepared.approval.id, prepared.action);
      expect(result).toMatchObject({
        status: "submitted",
        messageId: "message-id",
        delivery: "unknown",
      });
      expect(calls).toEqual([
        {
          jid: recipient,
          mime: "application/pdf",
          bytes: pdf,
          fileName: "document.pdf",
          caption: "fixture caption",
        },
      ]);
      await expect(service.execute(prepared.approval.id, prepared.action)).rejects.toMatchObject({
        code: "APPROVAL_REPLAYED",
      });
    });
  });

  test("prepares and executes a separately bound PTT audio action through CLI approval", async () => {
    await fixture(async ({ service, gate, mediaDir, calls, repo }) => {
      const path = join(mediaDir, "voice.ogg");
      await writeFile(path, ogg, { mode: 0o600 });
      const prepared = await service.prepareAudio(recipient, path);
      expect(prepared.action).toMatchObject({
        action: "send_audio",
        recipient,
        payload: {
          fileName: "voice.ogg",
          mime: "audio/ogg",
          sizeBytes: ogg.length,
          ptt: true,
        },
      });
      expect(JSON.stringify(prepared.action)).not.toContain(ogg.toString("base64"));
      gate.decide(prepared.approval.id, prepared.approval.digest, "approve");
      const result = await service.execute(prepared.approval.id, prepared.action);
      expect(result).toMatchObject({ status: "submitted", messageId: "message-id" });
      expect(calls).toEqual([
        {
          jid: recipient,
          mime: "audio/ogg",
          bytes: ogg,
          fileName: "voice.ogg",
          caption: "",
          ptt: true,
        },
      ]);
      expect(
        repo.db
          .query(
            "SELECT action,event FROM action_approval_audit WHERE approval_id=? ORDER BY occurred_at_ms",
          )
          .all(prepared.approval.id),
      ).toEqual([
        { action: "send_audio", event: "prepared" },
        { action: "send_audio", event: "approved" },
        { action: "send_audio", event: "consumed" },
        { action: "send_audio", event: "submitted" },
      ]);
      await expect(service.execute(prepared.approval.id, prepared.action)).rejects.toMatchObject({
        code: "APPROVAL_REPLAYED",
      });
    });
  });

  test("rejects audio approval for non-Ogg and non-.ogg payload names", async () => {
    await fixture(async ({ service, mediaDir }) => {
      const pdfPath = join(mediaDir, "voice.ogg");
      await writeFile(pdfPath, pdf, { mode: 0o600 });
      await expect(service.prepareAudio(recipient, pdfPath)).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
      const oggPath = join(mediaDir, "voice.bin");
      await writeFile(oggPath, ogg, { mode: 0o600 });
      await expect(service.prepareAudio(recipient, oggPath)).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
    });
  });

  test("rejects traversal, symlinks, non-private files, oversize files and MIME mismatch", async () => {
    await fixture(async ({ service, mediaDir, dir }) => {
      await expect(service.prepare(recipient, join(dir, "outside.pdf"))).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
      });
      const outside = join(dir, "outside.pdf");
      await writeFile(outside, pdf, { mode: 0o600 });
      const link = join(mediaDir, "link.pdf");
      await symlink(outside, link);
      await expect(service.prepare(recipient, link)).rejects.toBeDefined();
      const file = join(mediaDir, "bad.pdf");
      await writeFile(file, "not a pdf", { mode: 0o600 });
      await expect(service.prepare(recipient, file)).rejects.toMatchObject({ code: "UNSUPPORTED" });
      await writeFile(file, Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(10 * 1024 * 1024)]), {
        mode: 0o600,
      });
      await expect(service.prepare(recipient, file)).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
      await writeFile(file, pdf, { mode: 0o644 });
      await chmod(file, 0o644);
      await expect(service.prepare(recipient, file)).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
      });
    });
  });

  test("file changes after approval fail closed without consuming or sending", async () => {
    await fixture(async ({ service, gate, mediaDir, calls }) => {
      const path = join(mediaDir, "document.pdf");
      await writeFile(path, pdf, { mode: 0o600 });
      const prepared = await service.prepare(recipient, path);
      gate.decide(prepared.approval.id, prepared.approval.digest, "approve");
      await writeFile(path, Buffer.from("%PDF-1.7\nchanged\n"), { mode: 0o600 });
      await expect(service.execute(prepared.approval.id, prepared.action)).rejects.toMatchObject({
        code: "APPROVAL_MISMATCH",
      });
      expect(calls).toHaveLength(0);
      expect(gate.review(prepared.approval.id).state).toBe("approved");
    });
  });

  test("ambiguous send consumes the approval and never retries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wa-send-media-"));
    const mediaDir = join(dir, "media");
    await import("node:fs/promises").then(({ mkdir }) => mkdir(mediaDir, { mode: 0o700 }));
    const path = join(mediaDir, "document.pdf");
    await writeFile(path, pdf, { mode: 0o600 });
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "test");
      repo.setConnectionState("open", "me@s.whatsapp.net");
      const gate = new ApprovalGate(repo);
      let calls = 0;
      const service = new MediaMutations(
        repo,
        {
          canSend: () => true,
          sendMedia: async () => {
            calls++;
            throw new Error("ambiguous network failure");
          },
        },
        mediaDir,
      );
      const prepared = await service.prepare(recipient, path);
      gate.decide(prepared.approval.id, prepared.approval.digest, "approve");
      await expect(service.execute(prepared.approval.id, prepared.action)).rejects.toMatchObject({
        code: "AMBIGUOUS_SEND",
      });
      await expect(service.execute(prepared.approval.id, prepared.action)).rejects.toMatchObject({
        code: "APPROVAL_REPLAYED",
      });
      expect(calls).toBe(1);
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
