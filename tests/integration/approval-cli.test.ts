import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

describe("approval CLI", () => {
  test("refuses non-interactive approval, including --yes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "approval-cli-"));
    try {
      const child = Bun.spawn(
        [process.execPath, "run", resolve("src/cli/index.ts"), "approve", "fixture", "--yes"],
        {
          env: { ...process.env, WHATSAPP_MCP_DATA_DIR: join(dir, "data") },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(code).toBe(1);
      expect(stderr).toContain("interactive terminal");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
