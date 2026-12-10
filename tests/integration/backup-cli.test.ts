import { describe, expect, test } from "bun:test";
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { initAuthCreds } from "@whiskeysockets/baileys";
import { isolatedEnv } from "../../scripts/isolated-test-env";
import { createPrivateSnapshot } from "../../src/storage/backup";
import { WhatsAppRepository } from "../../src/storage/repository";
import { restoreWithoutCredentials } from "../../src/storage/safe-restore";
import { openDatabase } from "../../src/storage/sqlite";
import { ConnectionLock } from "../../src/whatsapp/lock";

describe("backup CLI", () => {
  test("failure and SIGKILL do not publish a partial snapshot or change the source", async () => {
    const dir = await mkdtemp(join(tmpdir(), "whatsapp-backup-failure-"));
    const source = join(dir, "source.db");
    const db = openDatabase({ path: source });
    try {
      const repo = new WhatsAppRepository(db, "fixture");
      const creds = initAuthCreds();
      creds.registered = true;
      repo.saveCreds(creds);
      const missingDest = join(dir, "missing");
      await expect(createPrivateSnapshot(join(dir, "absent.db"), missingDest)).rejects.toThrow();
      await expect(access(join(missingDest, "snapshot.db"))).rejects.toThrow();
      await expect(access(join(missingDest, ".snapshot-staging.db"))).rejects.toThrow();
      const corrupt = join(dir, "corrupt.db");
      await writeFile(corrupt, "not a SQLite database");
      const corruptDest = join(dir, "corrupt-output");
      await expect(createPrivateSnapshot(corrupt, corruptDest)).rejects.toThrow();
      await expect(access(join(corruptDest, "snapshot.db"))).rejects.toThrow();
      expect(await readFile(corrupt, "utf8")).toBe("not a SQLite database");
      const cliData = join(dir, "cli-data");
      const env = isolatedEnv(cliData);
      env.WHATSAPP_MCP_DB_PATH = corrupt;
      const childFailed = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "run",
          resolve("src/cli/index.ts"),
          "backup",
          join(dir, "cli-failed"),
        ],
        { env, stdout: "pipe", stderr: "pipe" },
      );
      expect(await childFailed.exited).toBe(1);
      await expect(access(join(cliData, "connection.lock"))).rejects.toThrow();

      const destination = join(dir, "interrupted");
      const script = `
        import {createPrivateSnapshot} from ${JSON.stringify(resolve("src/storage/backup.ts"))};
        await createPrivateSnapshot(${JSON.stringify(source)}, ${JSON.stringify(destination)}, {
          onSnapshot: async () => {
            console.error("snapshot-ready");
            await new Promise(() => {});
          },
        });
      `;
      const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
        stdout: "ignore",
        stderr: "pipe",
      });
      try {
        const chunk = await child.stderr.getReader().read();
        if (chunk.done || !new TextDecoder().decode(chunk.value).includes("snapshot-ready")) {
          throw new Error("Backup child did not reach snapshot stage");
        }
        child.kill("SIGKILL");
        await child.exited;
        await expect(access(join(destination, "snapshot.db"))).rejects.toThrow();
        // SIGKILL bypasses cleanup, so staging is private but still sensitive.
        expect((await stat(destination)).mode & 0o777).toBe(0o700);
        expect((await stat(join(destination, ".snapshot-staging.db"))).mode & 0o777).toBe(0o600);
      } finally {
        if (child.exitCode === null) {
          child.kill("SIGKILL");
          await child.exited;
        }
      }
      expect(repo.loadCreds()?.registered).toBe(true);
      expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("refuses an active owner and creates a private snapshot suitable for sanitized restore", async () => {
    const dir = await mkdtemp(join(tmpdir(), "whatsapp-backup-cli-"));
    const data = join(dir, "data");
    const destination = join(dir, "backup");
    await mkdir(data, { mode: 0o700 });
    const db = openDatabase({ path: join(data, "whatsapp.db") });
    try {
      const repo = new WhatsAppRepository(db, "default");
      const creds = initAuthCreds();
      creds.registered = true;
      repo.saveCreds(creds);
      repo.saveMessage(
        {
          key: { remoteJid: "fixture@s.whatsapp.net", id: "one", fromMe: false },
          message: { conversation: "synthetic backup text" },
        },
        "event",
      );
      repo.saveMessage(
        {
          key: { remoteJid: "fixture@s.whatsapp.net", id: "document", fromMe: false },
          message: {
            documentMessage: {
              mimetype: "application/pdf",
              fileLength: 16,
              fileSha256: Buffer.alloc(32, 1),
              mediaKey: Buffer.alloc(32, 2),
              directPath: "/fixture",
            },
          },
        },
        "event",
      );
    } finally {
      db.close();
    }
    const run = async () => {
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "run",
          resolve("src/cli/index.ts"),
          "backup",
          destination,
        ],
        { env: isolatedEnv(data), stdout: "pipe", stderr: "pipe" },
      );
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { code, stdout, stderr };
    };
    try {
      const lock = new ConnectionLock(join(data, "connection.lock"), "default");
      await lock.acquire();
      try {
        const blocked = await run();
        expect(blocked.code).toBe(1);
        expect(blocked.stderr).toContain("connection owner");
      } finally {
        await lock.release();
      }
      const result = await run();
      expect(result.code).toBe(0);
      const snapshot = join(destination, "snapshot.db");
      expect(JSON.parse(result.stdout)).toEqual({
        snapshotPath: snapshot,
        containsCredentials: true,
      });
      expect((await stat(destination)).mode & 0o777).toBe(0o700);
      expect((await stat(snapshot)).mode & 0o777).toBe(0o600);
      const backupDb = openDatabase({ path: snapshot });
      try {
        expect(new WhatsAppRepository(backupDb, "default").loadCreds()?.registered).toBe(true);
      } finally {
        backupDb.close();
      }
      expect((await run()).code).toBe(1);
      const restored = await restoreWithoutCredentials(snapshot, join(dir, "archive"));
      const restoredDb = openDatabase({ path: restored.dbPath });
      try {
        const repo = new WhatsAppRepository(restoredDb, "default");
        expect(repo.loadCreds()).toBeUndefined();
        expect(repo.isRestoredAccountQuarantined()).toBe(true);
        expect(
          restoredDb.query("SELECT message_id FROM messages ORDER BY message_id").all(),
        ).toEqual([{ message_id: "document" }, { message_id: "one" }]);
      } finally {
        restoredDb.close();
      }
      const client = new Client({ name: "archive-safety-fixture", version: "1" });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ["--no-env-file", "run", resolve("src/index.ts")],
        env: isolatedEnv(restored.dataDir),
        stderr: "pipe",
      });
      try {
        await client.connect(transport);
        const read = await client.callTool({
          name: "messages",
          arguments: { action: "get", jid: "fixture@s.whatsapp.net", messageId: "one" },
        });
        expect(read.isError).toBeFalsy();
        const readText = (read as { content: Array<{ text: string }> }).content[0]?.text ?? "";
        expect(readText).toContain("synthetic backup text");
        const download = await client.callTool({
          name: "media",
          arguments: {
            action: "download",
            input: { chatId: "fixture@s.whatsapp.net", messageId: "document" },
          },
        });
        expect(download.isError).toBe(true);
        const errorText = (download as { content: Array<{ text: string }> }).content[0]?.text ?? "";
        expect(JSON.parse(errorText)).toMatchObject({
          error: { code: "UNSUPPORTED" },
        });
        await expect(access(join(restored.dataDir, "media"))).rejects.toThrow();
        const send = await client.callTool({
          name: "prepare",
          arguments: {
            action: "message",
            input: { recipient: "456@s.whatsapp.net", text: "synthetic" },
          },
        });
        expect(send.isError).toBe(true);
        const archiveDb = openDatabase({ path: restored.dbPath });
        try {
          expect(archiveDb.query("SELECT COUNT(*) AS n FROM action_approvals").get()).toEqual({
            n: 0,
          });
        } finally {
          archiveDb.close();
        }
      } finally {
        await client.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
