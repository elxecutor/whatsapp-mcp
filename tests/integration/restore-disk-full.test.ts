import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { WhatsAppRepository } from "../../src/storage/repository";
import { openDatabase } from "../../src/storage/sqlite";

// Opt in only on Linux hosts that permit unprivileged user/mount namespaces.
describe.skipIf(process.env.WHATSAPP_MCP_DISK_FULL_TEST !== "1")("real SQLite disk full", () => {
  test("isolated tmpfs exhaustion does not publish output or alter the source", async () => {
    const dir = await mkdtemp(join("/tmp/opencode", "restore-enospc-"));
    const source = join(dir, "source.db");
    const mountpoint = join(dir, "mount");
    await mkdir(mountpoint);
    const db = openDatabase({ path: source });
    try {
      const repo = new WhatsAppRepository(db, "fixture");
      repo.saveMessage(
        {
          key: { remoteJid: "fixture@s.whatsapp.net", id: "one", fromMe: false },
          message: { conversation: "synthetic source remains intact" },
        },
        "event",
      );
      db.exec("CREATE TABLE disk_full_fixture(payload BLOB)");
      db.exec("INSERT INTO disk_full_fixture VALUES(randomblob(5242880))");

      for (const [mode, size, reachedSnapshot] of [
        ["restore", "1M", false],
        ["restore", "8M", true],
        ["backup", "1M", false],
      ] as const) {
        const child = Bun.spawn(
          [
            "unshare",
            "--user",
            "--map-root-user",
            "--mount",
            "sh",
            "-c",
            'mount -t tmpfs -o "size=$1" tmpfs "$2" && exec "$3" run "$4" "$5" "$2/restored" "$6"',
            "restore-test",
            size,
            mountpoint,
            process.execPath,
            resolve("tests/fixtures/restore-disk-full.ts"),
            source,
            mode,
          ],
          { stdout: "pipe", stderr: "pipe" },
        );
        const output = await new Response(child.stdout).text();
        const errors = await new Response(child.stderr).text();
        const exit = await child.exited;
        if (exit !== 0) throw new Error(`isolated mount test failed: ${errors}`);
        console.log(`isolated ${mode} tmpfs ${size}: ${output.trim()}`);
        expect(JSON.parse(output)).toMatchObject({
          code: "SQLITE_FULL",
          reachedSnapshot,
          output: false,
          staging: false,
          sanitized: false,
        });
      }
      expect(repo.getConnectionState()).toBe("disconnected");
      expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      expect(db.query("SELECT message_id FROM messages").all()).toEqual([{ message_id: "one" }]);
      expect(db.query("SELECT length(payload) AS n FROM disk_full_fixture").get()).toEqual({
        n: 5_242_880,
      });
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
