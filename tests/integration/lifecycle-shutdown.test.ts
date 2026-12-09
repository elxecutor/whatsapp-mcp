import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const dataDirs: string[] = [];

afterEach(async () => {
  await Promise.all(dataDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("SIGTERM with an active WhatsApp lifecycle owner", () => {
  test("stops the socket adapter, releases its lock, and closes SQLite", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "whatsapp-mcp-held-owner-"));
    dataDirs.push(dataDir);
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) env[key] = value;
    }
    env.WHATSAPP_MCP_TEST_DATA_DIR = dataDir;
    const child = Bun.spawn(
      [process.execPath, "run", join(root, "tests/fixtures/held-lifecycle-shutdown.ts")],
      { cwd: root, env, stdout: "pipe", stderr: "pipe" },
    );
    try {
      const reader = child.stderr.getReader();
      let stderr = "";
      while (!stderr.includes("lifecycle-started-lock-held")) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error(`fixture exited before lock was held: ${stderr}`);
        stderr += new TextDecoder().decode(chunk.value);
      }
      const lockPath = join(dataDir, "connection.lock");
      await access(lockPath);
      child.kill("SIGTERM");
      expect(await child.exited).toBe(0);
      await expect(access(lockPath)).rejects.toThrow();

      const database = new Database(join(dataDir, "whatsapp.db"));
      try {
        expect(database.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
        expect(
          database
            .query("SELECT connection_state FROM accounts WHERE account_id='shutdown-test'")
            .get(),
        ).toEqual({ connection_state: "disconnected" });
      } finally {
        database.close();
      }
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
        await child.exited;
      }
    }
  }, 30_000);
});
