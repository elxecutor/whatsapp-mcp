import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ApprovalGate } from "../../src/core/approvals";
import { WhatsAppRepository } from "../../src/storage/repository";

function setup() {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  const repo = new WhatsAppRepository(db, "test-account");
  repo.setConnectionState("open", "123@s.whatsapp.net");
  let clock = 1_700_000_000_000;
  const gate = new ApprovalGate(repo, () => clock);
  return {
    db,
    repo,
    gate,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const action = {
  action: "send_message" as const,
  recipient: "456@s.whatsapp.net",
  payload: { text: "private fixture", nested: { b: 2, a: 1 } },
};

describe("local approval gate", () => {
  test("only one process can consume a shared approval", async () => {
    const dir = await mkdtemp(join(tmpdir(), "approval-race-"));
    const path = join(dir, "state.db");
    const db = new Database(path);
    try {
      db.exec("PRAGMA foreign_keys=ON");
      const repo = new WhatsAppRepository(db, "test-account");
      repo.setConnectionState("open", "123@s.whatsapp.net");
      const gate = new ApprovalGate(repo);
      const pending = gate.prepare(action);
      gate.decide(pending.id, pending.digest, "approve");
      const script = `
        import {Database} from "bun:sqlite";
        import {WhatsAppRepository} from ${JSON.stringify(resolve("src/storage/repository.ts"))};
        import {ApprovalGate} from ${JSON.stringify(resolve("src/core/approvals.ts"))};
        const db = new Database(${JSON.stringify(path)});
        db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
        const gate = new ApprovalGate(new WhatsAppRepository(db, "test-account"));
        try {
          gate.consume(${JSON.stringify(pending.id)}, ${JSON.stringify(action)});
          console.log("consumed");
        } catch (error) {
          console.log(error.code ?? "unexpected");
        } finally { db.close(); }
      `;
      const children = [1, 2].map(() =>
        Bun.spawn([process.execPath, "-e", script], {
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      const results = await Promise.all(
        children.map(async (child) => ({
          code: await child.exited,
          output: (await new Response(child.stdout).text()).trim(),
          error: await new Response(child.stderr).text(),
        })),
      );
      expect(results.map((item) => item.code)).toEqual([0, 0]);
      expect(results.map((item) => item.output).sort()).toEqual(["APPROVAL_REPLAYED", "consumed"]);
      expect(results.map((item) => item.error)).toEqual(["", ""]);
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("requires approval, binds the complete action and permits exactly one consume", () => {
    const { db, gate } = setup();
    try {
      const pending = gate.prepare(action);
      expect(() => gate.consume(pending.id, action)).toThrow(
        expect.objectContaining({ code: "APPROVAL_REQUIRED" }),
      );
      gate.decide(pending.id, gate.review(pending.id).digest, "approve");
      expect(() =>
        gate.consume(pending.id, { ...action, recipient: "999@s.whatsapp.net" }),
      ).toThrow(expect.objectContaining({ code: "APPROVAL_MISMATCH" }));
      expect(() => gate.consume(pending.id, { ...action, action: "reply" })).toThrow(
        expect.objectContaining({ code: "APPROVAL_MISMATCH" }),
      );
      expect(() => gate.consume(pending.id, { ...action, payload: { text: "changed" } })).toThrow(
        expect.objectContaining({ code: "APPROVAL_MISMATCH" }),
      );
      expect(
        gate.consume(pending.id, {
          ...action,
          payload: { nested: { a: 1, b: 2 }, text: "private fixture" },
        }),
      ).toEqual(action);
      expect(() => gate.consume(pending.id, action)).toThrow(
        expect.objectContaining({ code: "APPROVAL_REPLAYED" }),
      );
      const audit = JSON.stringify(db.query("SELECT * FROM action_approval_audit").all());
      expect(audit).not.toContain("private fixture");
      expect(audit).not.toContain("456@s.whatsapp.net");
    } finally {
      db.close();
    }
  });

  test("rejects expiration and rejection without spending an unapproved request", () => {
    const { db, gate, advance } = setup();
    try {
      const rejected = gate.prepare(action);
      gate.decide(rejected.id, rejected.digest, "reject");
      expect(() => gate.consume(rejected.id, action)).toThrow(
        expect.objectContaining({ code: "PERMISSION_DENIED" }),
      );
      const expiring = gate.prepare(action, 1000);
      gate.decide(expiring.id, expiring.digest, "approve");
      advance(1000);
      expect(() => gate.consume(expiring.id, action)).toThrow(
        expect.objectContaining({ code: "APPROVAL_EXPIRED" }),
      );
      expect(() => gate.prepare(action, 300001)).toThrow();
    } finally {
      db.close();
    }
  });

  test("prevents cross-account use, changed linked identity, and database payload tampering", () => {
    const { db, gate, repo } = setup();
    try {
      const pending = gate.prepare(action);
      const other = new WhatsAppRepository(db, "other");
      other.setConnectionState("open", "123@s.whatsapp.net");
      expect(() => new ApprovalGate(other).review(pending.id)).toThrow(
        expect.objectContaining({ code: "NOT_FOUND" }),
      );
      repo.setConnectionState("open", "777@s.whatsapp.net");
      expect(() => gate.review(pending.id)).toThrow(
        expect.objectContaining({ code: "APPROVAL_MISMATCH" }),
      );
      repo.setConnectionState("open", "123@s.whatsapp.net");
      db.query("UPDATE action_approvals SET payload_json=? WHERE id=?").run(
        '{"text":"tampered"}',
        pending.id,
      );
      expect(() => gate.decide(pending.id, pending.digest, "approve")).toThrow(
        expect.objectContaining({ code: "APPROVAL_MISMATCH" }),
      );
    } finally {
      db.close();
    }
  });

  test("fails closed on malformed recipients, payloads, and unreviewed digests", () => {
    const { db, gate } = setup();
    try {
      expect(() => gate.prepare({ ...action, recipient: "456" })).toThrow();
      expect(() => gate.prepare({ ...action, payload: { text: "x".repeat(32769) } })).toThrow();
      const pending = gate.prepare(action);
      expect(() => gate.decide(pending.id, "wrong", "approve")).toThrow(
        expect.objectContaining({ code: "APPROVAL_MISMATCH" }),
      );
      expect(gate.review(pending.id).state).toBe("pending");
    } finally {
      db.close();
    }
  });

  test("detects expiry tampering and refuses a second decision", () => {
    const { db, gate } = setup();
    try {
      const pending = gate.prepare(action);
      db.query("UPDATE action_approvals SET expires_at_ms=expires_at_ms+1000 WHERE id=?").run(
        pending.id,
      );
      expect(() => gate.review(pending.id)).toThrow(
        expect.objectContaining({ code: "APPROVAL_MISMATCH" }),
      );
      const other = gate.prepare(action);
      gate.decide(other.id, other.digest, "approve");
      expect(() => gate.decide(other.id, other.digest, "approve")).toThrow(
        expect.objectContaining({ code: "CONFLICT" }),
      );
    } finally {
      db.close();
    }
  });
});
