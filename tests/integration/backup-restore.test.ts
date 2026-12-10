import { describe, expect, test } from "bun:test";
import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { initAuthCreds } from "@whiskeysockets/baileys";
import { ApprovalGate } from "../../src/core/approvals";
import { createNullLogger } from "../../src/core/logger";
import { WhatsAppRepository } from "../../src/storage/repository";
import { restoreWithoutCredentials } from "../../src/storage/safe-restore";
import { openDatabase } from "../../src/storage/sqlite";
import { WhatsAppLifecycle } from "../../src/whatsapp/lifecycle";
import { ConnectionLock } from "../../src/whatsapp/lock";

describe("SQLite backup and restore", () => {
  test("refuses publication when source triggers reinsert credentials during sanitization", async () => {
    const dir = await mkdtemp(join(tmpdir(), "whatsapp-restore-trigger-"));
    const source = join(dir, "source.db");
    const destination = join(dir, "restored");
    const db = openDatabase({ path: source });
    try {
      const repo = new WhatsAppRepository(db, "fixture");
      const creds = initAuthCreds();
      creds.registered = true;
      repo.saveCreds(creds);
      db.exec(`
        CREATE TRIGGER restore_reinsert AFTER DELETE ON auth_creds BEGIN
          INSERT INTO auth_creds(account_id,value_json,updated_at)
          VALUES(OLD.account_id,OLD.value_json,OLD.updated_at);
        END;
      `);
      await expect(restoreWithoutCredentials(source, destination)).rejects.toThrow(
        "failed sanitization checks",
      );
      await expect(access(join(destination, "whatsapp.db"))).rejects.toThrow();
      await expect(access(join(destination, ".restore-staging.db"))).rejects.toThrow();
      expect(repo.loadCreds()?.registered).toBe(true);
      expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an online SQLite snapshot includes WAL data and restores searchable messages", async () => {
    const dir = await mkdtemp(join(tmpdir(), "whatsapp-mcp-backup-test-"));
    const original = join(dir, "original.db");
    const backup = join(dir, "backup.db");
    const restored = join(dir, "restored.db");
    try {
      const db = openDatabase({ path: original });
      try {
        const repo = new WhatsAppRepository(db, "backup-fixture");
        repo.saveMessage(
          {
            key: { remoteJid: "fixture@s.whatsapp.net", id: "msg-1", fromMe: false },
            message: { conversation: "synthetic backup searchable fixture" },
          },
          "event",
        );
        // VACUUM INTO takes a consistent SQLite snapshot, including WAL contents.
        db.query("VACUUM INTO ?").run(backup);
        repo.saveMessage(
          {
            key: { remoteJid: "fixture@s.whatsapp.net", id: "msg-2", fromMe: false },
            message: { conversation: "written after snapshot" },
          },
          "event",
        );
      } finally {
        db.close();
      }
      await copyFile(backup, restored);
      const dbRestored = openDatabase({ path: restored });
      try {
        new WhatsAppRepository(dbRestored, "backup-fixture");
        expect(dbRestored.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
        expect(dbRestored.query("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(
          dbRestored
            .query("SELECT message_id FROM messages WHERE account_id=? ORDER BY message_id")
            .all("backup-fixture"),
        ).toEqual([{ message_id: "msg-1" }]);
        expect(
          dbRestored
            .query("SELECT message_id FROM message_fts WHERE message_fts MATCH ?")
            .all("searchable"),
        ).toEqual([{ message_id: "msg-1" }]);
      } finally {
        dbRestored.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("snapshot restores credentials and can revive approvals across independent owners", async () => {
    const dir = await mkdtemp(join(tmpdir(), "whatsapp-mcp-restore-risk-"));
    const originalDir = join(dir, "original");
    const restoredDir = join(dir, "restored");
    await mkdir(originalDir);
    await mkdir(restoredDir);
    const db = openDatabase({ path: join(originalDir, "original.db") });
    const originalLock = new ConnectionLock(join(originalDir, "connection.lock"), "fixture");
    const samePathLock = new ConnectionLock(join(originalDir, "connection.lock"), "fixture");
    const restoredLock = new ConnectionLock(join(restoredDir, "connection.lock"), "fixture");
    try {
      const repo = new WhatsAppRepository(db, "fixture");
      const creds = initAuthCreds();
      creds.me = { id: "123@s.whatsapp.net" };
      creds.registered = true;
      repo.saveCreds(creds);
      repo.setKeys({ session: { "fixture-key": new Uint8Array([1, 2, 3]) } });
      repo.setConnectionState("open", "123@s.whatsapp.net");
      repo.saveMessage(
        {
          key: { remoteJid: "fixture@s.whatsapp.net", id: "retained", fromMe: false },
          message: { conversation: "retained synthetic message" },
        },
        "event",
      );
      const secondRepo = new WhatsAppRepository(db, "other-fixture");
      secondRepo.saveCreds(creds);
      secondRepo.setKeys({ session: { "fixture-key": new Uint8Array([4, 5, 6]) } });
      secondRepo.setConnectionState("open", "123@s.whatsapp.net");
      const now = () => 1_700_000_000_000;
      const gate = new ApprovalGate(repo, now);
      const action = {
        action: "send_message" as const,
        recipient: "456@s.whatsapp.net",
        payload: { text: "synthetic only" },
      };
      const pending = gate.prepare(action);
      gate.decide(pending.id, pending.digest, "approve");
      const backup = join(dir, "snapshot.db");
      db.query("VACUUM INTO ?").run(backup);
      const sanitizedDir = join(dir, "sanitized");
      const sanitized = await restoreWithoutCredentials(backup, sanitizedDir);
      expect(sanitized.archiveOnly).toBe(true);
      expect((await stat(sanitizedDir)).mode & 0o777).toBe(0o700);
      expect((await stat(sanitized.dbPath)).mode & 0o777).toBe(0o600);
      const safeDb = openDatabase({ path: sanitized.dbPath });
      try {
        const safeRepo = new WhatsAppRepository(safeDb, "fixture");
        expect(safeRepo.loadCreds()).toBeUndefined();
        expect(safeRepo.getIdentity()).toEqual({ meJid: null, meLid: null });
        expect(safeRepo.getConnectionState()).toBe("disconnected");
        expect(safeDb.query("SELECT message_id FROM messages").all()).toEqual([
          { message_id: "retained" },
        ]);
        expect(safeDb.query("SELECT COUNT(*) AS n FROM action_approvals").get()).toEqual({ n: 0 });
        expect(safeDb.query("SELECT COUNT(*) AS n FROM auth_creds").get()).toEqual({ n: 0 });
        expect(safeDb.query("SELECT COUNT(*) AS n FROM signal_keys").get()).toEqual({ n: 0 });
        expect(
          safeDb
            .query(
              "SELECT COUNT(*) AS n FROM accounts WHERE me_jid IS NOT NULL OR connection_state <> 'disconnected'",
            )
            .get(),
        ).toEqual({ n: 0 });
        expect(() => new ApprovalGate(safeRepo, now).consume(pending.id, action)).toThrow();
        let socketCalls = 0;
        const lifecycle = new WhatsAppLifecycle({
          accountId: "fixture",
          lockPath: join(sanitizedDir, "connection.lock"),
          repository: safeRepo,
          logger: createNullLogger(),
          socketFactory: () => {
            socketCalls += 1;
            throw new Error("quarantine must prevent socket creation");
          },
        });
        try {
          expect(safeRepo.isRestoredAccountQuarantined()).toBe(true);
          expect(
            new WhatsAppRepository(safeDb, "other-fixture").isRestoredAccountQuarantined(),
          ).toBe(true);
          await expect(lifecycle.start(true)).rejects.toMatchObject({ code: "CONFLICT" });
          await expect(lifecycle.start(false)).rejects.toMatchObject({ code: "CONFLICT" });
          expect(socketCalls).toBe(0);
          expect(safeRepo.loadCreds()).toBeUndefined();
          expect(safeRepo.getConnectionState()).toBe("disconnected");
          expect(
            safeDb.query("SELECT message_id FROM messages WHERE account_id='fixture'").all(),
          ).toEqual([{ message_id: "retained" }]);
        } finally {
          await lifecycle.stop();
        }
        // The SQLite-only restore never copies a separate media directory.
        await expect(access(join(sanitizedDir, "media"))).rejects.toThrow();
      } finally {
        safeDb.close();
      }
      const reopened = openDatabase({ path: sanitized.dbPath });
      try {
        expect(new WhatsAppRepository(reopened, "fixture").isRestoredAccountQuarantined()).toBe(
          true,
        );
      } finally {
        reopened.close();
      }
      await expect(restoreWithoutCredentials(backup, sanitizedDir)).rejects.toThrow();
      const cliDir = join(dir, "cli-restored");
      const child = Bun.spawn(
        [process.execPath, "run", "src/cli/index.ts", "restore-sanitized", backup, cliDir],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await child.exited).toBe(0);
      expect(JSON.parse(await new Response(child.stdout).text())).toMatchObject({
        dataDir: cliDir,
        archiveOnly: true,
      });
      expect(gate.consume(pending.id, action)).toEqual(action);

      await copyFile(backup, join(restoredDir, "restored.db"));
      const restoredDb = openDatabase({ path: join(restoredDir, "restored.db") });
      try {
        const restoredRepo = new WhatsAppRepository(restoredDb, "fixture");
        expect(restoredRepo.loadCreds()?.registered).toBe(true);
        expect(restoredRepo.loadCreds()?.me?.id).toBe("123@s.whatsapp.net");
        // This demonstrates a restore hazard, not an approved or executed send.
        expect(new ApprovalGate(restoredRepo, now).consume(pending.id, action)).toEqual(action);
        await originalLock.acquire();
        await expect(samePathLock.acquire()).rejects.toMatchObject({ code: "CONFLICT" });
        await restoredLock.acquire();
      } finally {
        await restoredLock.release();
        await originalLock.release();
        restoredDb.close();
      }
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("failed and interrupted restores do not publish credentials or alter the source", async () => {
    const dir = await mkdtemp(join(tmpdir(), "whatsapp-mcp-restore-failure-"));
    const source = join(dir, "source.db");
    const db = openDatabase({ path: source });
    try {
      const repo = new WhatsAppRepository(db, "fixture");
      const creds = initAuthCreds();
      creds.me = { id: "123@s.whatsapp.net" };
      creds.registered = true;
      repo.saveCreds(creds);
      const missingDest = join(dir, "missing-source");
      await expect(
        restoreWithoutCredentials(join(dir, "absent.db"), missingDest),
      ).rejects.toThrow();
      await expect(access(join(missingDest, "whatsapp.db"))).rejects.toThrow();
      const corrupt = join(dir, "corrupt.db");
      await writeFile(corrupt, "not a SQLite database");
      const corruptDest = join(dir, "corrupt-destination");
      await expect(restoreWithoutCredentials(corrupt, corruptDest)).rejects.toThrow();
      await expect(access(join(corruptDest, "whatsapp.db"))).rejects.toThrow();
      expect(await readFile(corrupt, "utf8")).toBe("not a SQLite database");

      for (const stage of ["snapshot", "publish"] as const) {
        const dest = join(dir, `simulated-enospc-${stage}`);
        const full = Object.assign(new Error("simulated disk full"), { code: "ENOSPC" });
        await expect(
          restoreWithoutCredentials(source, dest, {
            ...(stage === "snapshot"
              ? {
                  onSnapshot: async () => {
                    throw full;
                  },
                }
              : {
                  onBeforePublish: async () => {
                    throw full;
                  },
                }),
          }),
        ).rejects.toMatchObject({ code: "ENOSPC" });
        for (const name of ["whatsapp.db", ".restore-staging.db", ".restore-sanitized.db"]) {
          await expect(access(join(dest, name))).rejects.toThrow();
        }
      }
      const cleanupDest = join(dir, "cleanup-failure");
      await expect(
        restoreWithoutCredentials(source, cleanupDest, {
          removeFile: async (path) => {
            if (String(path).endsWith(".restore-staging.db")) {
              throw Object.assign(new Error("simulated cleanup failure"), { code: "EIO" });
            }
            await unlink(path);
          },
        }),
      ).rejects.toThrow("Unable to clean restore staging files");
      await expect(access(join(cleanupDest, "whatsapp.db"))).rejects.toThrow();
      await access(join(cleanupDest, ".restore-staging.db"));
      await expect(access(join(cleanupDest, ".restore-sanitized.db"))).rejects.toThrow();

      const racedDest = join(dir, "raced");
      await expect(
        restoreWithoutCredentials(source, racedDest, {
          onSnapshot: async () => writeFile(join(racedDest, "whatsapp.db"), "existing data"),
        }),
      ).rejects.toThrow();
      expect(await readFile(join(racedDest, "whatsapp.db"), "utf8")).toBe("existing data");
      await expect(access(join(racedDest, ".restore-staging.db"))).rejects.toThrow();
      await expect(access(join(racedDest, ".restore-sanitized.db"))).rejects.toThrow();

      const interruptedDest = join(dir, "interrupted");
      const modulePath = resolve("src/storage/safe-restore.ts");
      const script = `
        import {restoreWithoutCredentials} from ${JSON.stringify(modulePath)};
        await restoreWithoutCredentials(${JSON.stringify(source)}, ${JSON.stringify(interruptedDest)}, {
          onSnapshot: async () => {
            console.error("snapshot-ready");
            await new Promise(() => {});
          },
        });
      `;
      const child = Bun.spawn([process.execPath, "-e", script], {
        stdout: "ignore",
        stderr: "pipe",
      });
      try {
        const reader = child.stderr.getReader();
        const first = await reader.read();
        if (first.done || !new TextDecoder().decode(first.value).includes("snapshot-ready")) {
          throw new Error("Restore child did not reach the snapshot stage");
        }
        child.kill("SIGKILL");
        await child.exited;
        await expect(access(join(interruptedDest, "whatsapp.db"))).rejects.toThrow();
        // SIGKILL bypasses cleanup: the private staging file is still sensitive.
        await access(join(interruptedDest, ".restore-staging.db"));
        expect((await stat(interruptedDest)).mode & 0o777).toBe(0o700);
      } finally {
        if (child.exitCode === null) {
          child.kill("SIGKILL");
          await child.exited;
        }
      }
      expect(repo.loadCreds()?.registered).toBe(true);
      expect(repo.loadCreds()?.me?.id).toBe("123@s.whatsapp.net");
      expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
