import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("CLI QR safety", () => {
  test("refuses to start QR linking when stdout/stdin are not a terminal", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "whatsapp-mcp-cli-safety-"));
    dirs.push(dataDir);
    const child = Bun.spawn(
      [
        process.execPath,
        "run",
        resolve(root, "src/cli/index.ts"),
        "link",
        "--timeout-seconds",
        "1",
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          WHATSAPP_MCP_DATA_DIR: dataDir,
          WHATSAPP_MCP_LOG_LEVEL: "error",
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("requires an interactive terminal");

    const db = new Database(join(dataDir, "whatsapp.db"), { readonly: true });
    try {
      const row = db.query("SELECT count(*) AS count FROM auth_creds").get() as { count: number };
      expect(row.count).toBe(0);
    } finally {
      db.close();
    }
  });
});
