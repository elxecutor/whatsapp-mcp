import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensurePrivateDir, isPrivateDir } from "../../src/core/fs";

const created: string[] = [];

afterEach(async () => {
  await Promise.all(created.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("private directories", () => {
  test("creates nested directories with owner-only permissions", async () => {
    const base = await mkdtemp(join(tmpdir(), "whatsapp-mcp-fs-"));
    created.push(base);
    const target = join(base, "nested", "data");
    await ensurePrivateDir(target);
    expect(await isPrivateDir(target)).toBe(true);
    const mode = (await stat(target)).mode;
    expect(mode & 0o077).toBe(0);
  });

  test("tightens permissions on an existing permissive directory", async () => {
    const base = await mkdtemp(join(tmpdir(), "whatsapp-mcp-fs-"));
    created.push(base);
    const target = join(base, "permissive");
    await ensurePrivateDir(target);
    await chmod(target, 0o755);
    expect(await isPrivateDir(target)).toBe(false);
    await ensurePrivateDir(target);
    expect(await isPrivateDir(target)).toBe(true);
  });
});
