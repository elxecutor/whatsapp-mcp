import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ApprovalGate } from "../../src/core/approvals";
import { MIGRATIONS } from "../../src/storage/migrations";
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

  test("pending and approved requests remain usable, while rejected requests stay rejected", () => {
    const { db, gate, advance } = setup();
    try {
      const rejected = gate.prepare(action);
      gate.decide(rejected.id, rejected.digest, "reject");
      expect(() => gate.consume(rejected.id, action)).toThrow(
        expect.objectContaining({ code: "PERMISSION_DENIED" }),
      );
      const pending = gate.prepare(action);
      expect(pending).not.toHaveProperty("expiresAt");
      advance(600_000);
      expect(gate.review(pending.id)).not.toHaveProperty("expiresAt");
      gate.decide(pending.id, pending.digest, "approve");
      advance(600_000);
      expect(gate.consume(pending.id, action)).toEqual(action);
      expect(() => gate.consume(pending.id, action)).toThrow(
        expect.objectContaining({ code: "APPROVAL_REPLAYED" }),
      );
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

  test("detects binding tampering and refuses a second decision", () => {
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

  test("upgrade preserves legacy bindings without reviving previously expired approvals", () => {
    const db = new Database(":memory:");
    try {
      db.exec("PRAGMA foreign_keys=ON");
      db.exec(
        "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT NOT NULL,applied_at TEXT NOT NULL)",
      );
      for (const migration of MIGRATIONS.filter((item) => item.version <= 13)) {
        db.exec(migration.sql);
        db.query("INSERT INTO schema_migrations VALUES(?,?,?)").run(
          migration.version,
          migration.name,
          new Date().toISOString(),
        );
      }
      const now = Date.now();
      db.query(
        "INSERT INTO accounts(account_id,me_jid,connection_state,connection_updated_at,created_at,updated_at) VALUES(?,?,'open',?,?,?)",
      ).run("test-account", "123@s.whatsapp.net", "now", "now", "now");
      const canonical = (value: unknown): string => {
        if (value === null || typeof value !== "object") return JSON.stringify(value);
        if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
        const obj = value as Record<string, unknown>;
        return `{${Object.keys(obj)
          .sort()
          .map((key) => `${JSON.stringify(key)}:${canonical(obj[key])}`)
          .join(",")}}`;
      };
      const insert = (id: string, state: string, expires: number) => {
        const created = now - 300_000;
        const digest = createHash("sha256")
          .update(
            canonical({
              version: 1,
              id,
              created,
              expires,
              accountId: "test-account",
              identity: "123@s.whatsapp.net",
              action: action.action,
              recipient: action.recipient,
              payload: action.payload,
            }),
          )
          .digest("hex");
        db.query(`INSERT INTO action_approvals
          (id,account_id,account_identity,action,recipient,payload_json,digest,state,created_at_ms,expires_at_ms)
          VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
          id,
          "test-account",
          "123@s.whatsapp.net",
          action.action,
          action.recipient,
          JSON.stringify(action.payload),
          digest,
          state,
          created,
          expires,
        );
        return digest;
      };
      insert("expired-pending", "pending", now - 10_000);
      insert("expired-approved", "approved", now - 10_000);
      const pendingDigest = insert("valid-pending", "pending", now + 60_000);
      insert("valid-approved", "approved", now + 60_000);
      insert("rejected", "rejected", now + 60_000);
      insert("consumed", "consumed", now + 60_000);
      const repo = new WhatsAppRepository(db, "test-account");
      const gate = new ApprovalGate(repo, () => now + 120_000);
      for (const id of ["expired-pending", "expired-approved", "rejected"]) {
        expect(gate.review(id).state).toBe("rejected");
        expect(() => gate.consume(id, action)).toThrow(
          expect.objectContaining({ code: "PERMISSION_DENIED" }),
        );
        expect(() => gate.decide(id, gate.review(id).digest, "approve")).toThrow(
          expect.objectContaining({ code: "CONFLICT" }),
        );
      }
      expect(() => gate.consume("consumed", action)).toThrow(
        expect.objectContaining({ code: "APPROVAL_REPLAYED" }),
      );
      gate.decide("valid-pending", pendingDigest, "approve");
      expect(gate.consume("valid-pending", action)).toEqual(action);
      expect(gate.consume("valid-approved", action)).toEqual(action);
      expect(
        db
          .query(
            "SELECT COUNT(*) AS count FROM action_approval_audit WHERE event='expired_on_upgrade'",
          )
          .get(),
      ).toEqual({ count: 2 });
    } finally {
      db.close();
    }
  });
});
