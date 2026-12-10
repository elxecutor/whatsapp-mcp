import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { initAuthCreds } from "@whiskeysockets/baileys";
import { isolatedEnv } from "../../scripts/isolated-test-env";
import { rebindRestoredAccount } from "../../src/storage/rebind-restored";
import { WhatsAppRepository } from "../../src/storage/repository";
import { restoreWithoutCredentials } from "../../src/storage/safe-restore";
import { openDatabase } from "../../src/storage/sqlite";
import { ConnectionLock } from "../../src/whatsapp/lock";

describe("restored identity binding", () => {
  test("failure after clearing the probe leaves the archive quarantined", async () => {
    const dir = await mkdtemp(join(tmpdir(), "whatsapp-rebind-failure-"));
    const source = join(dir, "source");
    const probe = join(dir, "probe");
    const archive = join(dir, "archive");
    await mkdir(source, { mode: 0o700 });
    await mkdir(probe, { mode: 0o700 });
    try {
      const oldDb = openDatabase({ path: join(source, "whatsapp.db") });
      try {
        new WhatsAppRepository(oldDb, "default").setConnectionState(
          "disconnected",
          "123@s.whatsapp.net",
          "777@lid",
        );
      } finally {
        oldDb.close();
      }
      await restoreWithoutCredentials(join(source, "whatsapp.db"), archive);
      const probeDb = openDatabase({ path: join(probe, "whatsapp.db") });
      try {
        const repo = new WhatsAppRepository(probeDb, "default");
        repo.setConnectionState("disconnected", "123@s.whatsapp.net", "777@lid");
        const creds = initAuthCreds();
        creds.me = { id: "123@s.whatsapp.net", lid: "777@lid" };
        repo.saveCreds(creds);
        repo.setKeys({ session: { fixture: new Uint8Array([1]) } });
      } finally {
        probeDb.close();
      }
      await expect(
        rebindRestoredAccount(archive, probe, "default", {
          afterProbeCleared: () => {
            throw new Error("synthetic interruption");
          },
        }),
      ).rejects.toThrow("synthetic interruption");
      const archiveDb = openDatabase({ path: join(archive, "whatsapp.db") });
      const clearedDb = openDatabase({ path: join(probe, "whatsapp.db") });
      try {
        const restored = new WhatsAppRepository(archiveDb, "default");
        const cleared = new WhatsAppRepository(clearedDb, "default");
        expect(restored.isRestoredAccountQuarantined()).toBe(true);
        expect(restored.loadCreds()).toBeUndefined();
        expect(cleared.loadCreds()).toBeUndefined();
        expect(cleared.getKeys("session", ["fixture"])).toEqual({});
      } finally {
        archiveDb.close();
        clearedDb.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rejects mismatches and locked probes, then moves matching credentials once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "whatsapp-rebind-"));
    const original = join(dir, "original");
    const probe = join(dir, "probe");
    const archive = join(dir, "archive");
    await mkdir(original, { mode: 0o700 });
    await mkdir(probe, { mode: 0o700 });
    try {
      const originalDb = openDatabase({ path: join(original, "whatsapp.db") });
      try {
        const repo = new WhatsAppRepository(originalDb, "default");
        repo.setConnectionState("disconnected", "123:1@s.whatsapp.net", "777:1@lid");
        repo.saveMessage(
          {
            key: { remoteJid: "friend@s.whatsapp.net", id: "history", fromMe: false },
            message: { conversation: "synthetic preserved history" },
          },
          "event",
        );
      } finally {
        originalDb.close();
      }
      await restoreWithoutCredentials(join(original, "whatsapp.db"), archive);
      const probeDb = openDatabase({ path: join(probe, "whatsapp.db") });
      try {
        const repo = new WhatsAppRepository(probeDb, "default");
        repo.setConnectionState("disconnected", "123:9@s.whatsapp.net", "888:9@lid");
        const creds = initAuthCreds();
        creds.me = { id: "123:9@s.whatsapp.net", lid: "888:9@lid" };
        repo.saveCreds(creds);
        repo.setKeys({ session: { fixture: new Uint8Array([1, 2, 3]) } });
      } finally {
        probeDb.close();
      }
      await expect(rebindRestoredAccount(archive, probe, "default")).rejects.toMatchObject({
        code: "CONFLICT",
      });
      const probeFix = openDatabase({ path: join(probe, "whatsapp.db") });
      try {
        const repo = new WhatsAppRepository(probeFix, "default");
        expect(repo.loadCreds()?.me?.lid).toBe("888:9@lid");
        expect(repo.getKeys("session", ["fixture"]).fixture).toBeDefined();
        const creds = repo.loadCreds();
        if (!creds) throw new Error("Expected synthetic credentials");
        creds.me = { id: "123:9@s.whatsapp.net" };
        repo.saveCreds(creds);
        repo.setConnectionState("disconnected", "123:9@s.whatsapp.net", "777:9@lid");
        await expect(rebindRestoredAccount(archive, probe, "default")).rejects.toMatchObject({
          code: "CONFLICT",
        });
        creds.me = { id: "123:9@s.whatsapp.net", lid: "777:9@lid" };
        repo.saveCreds(creds);
        repo.setConnectionState("disconnected", "123:9@s.whatsapp.net", "777:9@lid");
      } finally {
        probeFix.close();
      }
      const held = new ConnectionLock(join(probe, "connection.lock"), "default");
      await held.acquire();
      try {
        await expect(rebindRestoredAccount(archive, probe, "default")).rejects.toMatchObject({
          code: "CONFLICT",
        });
      } finally {
        await held.release();
      }
      const triggerDb = openDatabase({ path: join(probe, "whatsapp.db") });
      try {
        triggerDb.exec(`
          CREATE TRIGGER reinsert_creds AFTER DELETE ON auth_creds BEGIN
            INSERT INTO auth_creds(account_id,value_json,updated_at)
            VALUES(OLD.account_id,OLD.value_json,OLD.updated_at);
          END;
        `);
        await expect(rebindRestoredAccount(archive, probe, "default")).rejects.toMatchObject({
          code: "CONFLICT",
        });
        expect(new WhatsAppRepository(triggerDb, "default").loadCreds()).toBeDefined();
        triggerDb.exec("DROP TRIGGER reinsert_creds");
      } finally {
        triggerDb.close();
      }
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "run",
          resolve("src/cli/index.ts"),
          "bind-restored",
          probe,
          "--yes",
        ],
        { env: isolatedEnv(archive), stdout: "pipe", stderr: "pipe" },
      );
      const [exit, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      if (exit !== 0) throw new Error(`Binding CLI failed: ${stderr}`);
      expect(JSON.parse(stdout)).toEqual({
        recovered: true,
        sourceCredentialsRemoved: true,
      });
      const archiveDb = openDatabase({ path: join(archive, "whatsapp.db") });
      const emptiedProbe = openDatabase({ path: join(probe, "whatsapp.db") });
      try {
        const restored = new WhatsAppRepository(archiveDb, "default");
        const cleared = new WhatsAppRepository(emptiedProbe, "default");
        expect(restored.isRestoredAccountQuarantined()).toBe(false);
        expect(restored.loadCreds()?.me?.id).toBe("123:9@s.whatsapp.net");
        expect(restored.getKeys("session", ["fixture"]).fixture).toBeDefined();
        expect(archiveDb.query("SELECT message_id FROM messages").all()).toEqual([
          { message_id: "history" },
        ]);
        expect(cleared.loadCreds()).toBeUndefined();
        expect(cleared.getKeys("session", ["fixture"])).toEqual({});
      } finally {
        archiveDb.close();
        emptiedProbe.close();
      }
      await expect(rebindRestoredAccount(archive, probe, "default")).rejects.toMatchObject({
        code: "CONFLICT",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
