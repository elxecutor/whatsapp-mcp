import { describe, expect, test } from "bun:test";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isolatedEnv } from "../../scripts/isolated-test-env";
import { backupMedia, restoreMedia } from "../../src/storage/media-backup";
import { ConnectionLock } from "../../src/whatsapp/lock";

describe("local media backup and restore", () => {
  test("backs up and restores private files through the CLI without touching existing destinations", async () => {
    const dir = await mkdtemp(join(tmpdir(), "whatsapp-media-recovery-"));
    const data = join(dir, "data");
    const media = join(data, "media");
    const bundle = join(dir, "bundle");
    const restored = join(dir, "restored");
    await mkdir(data, { mode: 0o700 });
    await mkdir(media, { mode: 0o700 });
    try {
      await writeFile(join(media, "image.bin"), "synthetic image", { mode: 0o600 });
      await writeFile(join(media, "voice.ogg"), "synthetic voice", { mode: 0o600 });
      const run = async (args: string[]) => {
        const child = Bun.spawn(
          [process.execPath, "--no-env-file", "run", resolve("src/cli/index.ts"), ...args],
          { env: isolatedEnv(data), stdout: "pipe", stderr: "pipe" },
        );
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        if (code !== 0) throw new Error(`Media CLI failed: ${stderr}`);
        return JSON.parse(stdout);
      };
      const lock = new ConnectionLock(join(data, "connection.lock"), "default");
      await lock.acquire();
      try {
        await expect(run(["backup-media", bundle])).rejects.toThrow("connection owner");
        await expect(access(bundle)).rejects.toThrow();
      } finally {
        await lock.release();
      }
      expect(await run(["backup-media", bundle])).toMatchObject({ fileCount: 2 });
      expect((await stat(bundle)).mode & 0o777).toBe(0o700);
      expect((await stat(join(bundle, "manifest.json"))).mode & 0o777).toBe(0o600);
      expect(await run(["restore-media", bundle, restored])).toMatchObject({ fileCount: 2 });
      expect(await readFile(join(restored, "image.bin"), "utf8")).toBe("synthetic image");
      expect(await readFile(join(restored, "voice.ogg"), "utf8")).toBe("synthetic voice");
      expect((await stat(join(restored, "image.bin"))).mode & 0o777).toBe(0o600);
      await expect(restoreMedia(bundle, restored)).rejects.toThrow();
      expect(await readFile(join(restored, "voice.ogg"), "utf8")).toBe("synthetic voice");
      expect(await readFile(join(media, "image.bin"), "utf8")).toBe("synthetic image");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("rejects symlinks, tampering, and traversal without reading outside the bundle", async () => {
    const dir = await mkdtemp(join(tmpdir(), "whatsapp-media-recovery-safety-"));
    const media = join(dir, "media");
    await mkdir(media, { mode: 0o700 });
    try {
      await writeFile(join(dir, "outside"), "outside secret", { mode: 0o600 });
      await symlink(join(dir, "outside"), join(media, "link.pdf"));
      await expect(backupMedia(media, join(dir, "bad-backup"))).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
      await expect(access(join(dir, "bad-backup", "manifest.json"))).rejects.toThrow();
      await rm(join(media, "link.pdf"));
      await writeFile(join(media, "document.pdf"), "synthetic document", { mode: 0o600 });
      const bundle = join(dir, "bundle");
      await backupMedia(media, bundle);
      await writeFile(join(bundle, "files", "document.pdf"), "modified document!", { mode: 0o600 });
      await expect(restoreMedia(bundle, join(dir, "tampered"))).rejects.toMatchObject({
        code: "CONFLICT",
      });
      const evil = {
        version: 1,
        files: [{ name: "../outside", size: 14, sha256: "a".repeat(64) }],
      };
      await writeFile(join(bundle, "manifest.json"), JSON.stringify(evil), { mode: 0o600 });
      await expect(restoreMedia(bundle, join(dir, "traversal"))).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
      await expect(access(join(dir, "traversal"))).rejects.toThrow();
      expect(await readFile(join(dir, "outside"), "utf8")).toBe("outside secret");
      await chmod(media, 0o755);
      await expect(backupMedia(media, join(dir, "nonprivate"))).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
      });
      await expect(access(join(dir, "nonprivate"))).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("enforces file bounds and rejects unsupported directory entries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "whatsapp-media-bounds-"));
    const media = join(dir, "media");
    await mkdir(media, { mode: 0o700 });
    try {
      const file = join(media, "file.bin");
      await writeFile(file, "", { mode: 0o600 });
      await expect(backupMedia(media, join(dir, "empty"))).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
      await writeFile(file, Buffer.alloc(10 * 1024 * 1024 + 1), { mode: 0o600 });
      await expect(backupMedia(media, join(dir, "oversized"))).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
      await rm(file);
      await mkdir(join(media, "subdir"));
      await expect(backupMedia(media, join(dir, "nested"))).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
      await rm(join(media, "subdir"), { recursive: true });
      await writeFile(join(media, ".hidden"), "private", { mode: 0o600 });
      await expect(backupMedia(media, join(dir, "hidden"))).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rejects malformed and duplicate manifests, missing files, and substituted symlinks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "whatsapp-media-manifest-"));
    const media = join(dir, "media");
    const bundle = join(dir, "bundle");
    await mkdir(media, { mode: 0o700 });
    try {
      await writeFile(join(media, "a.bin"), "first", { mode: 0o600 });
      await writeFile(join(media, "b.bin"), "second", { mode: 0o600 });
      await backupMedia(media, bundle);
      const manifestPath = join(bundle, "manifest.json");
      const original = await readFile(manifestPath, "utf8");
      await writeFile(manifestPath, "{");
      await expect(restoreMedia(bundle, join(dir, "malformed"))).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
      const manifest = JSON.parse(original);
      manifest.files.push(manifest.files[0]);
      await writeFile(manifestPath, JSON.stringify(manifest));
      await expect(restoreMedia(bundle, join(dir, "duplicate"))).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
      await writeFile(manifestPath, original);
      await rm(join(bundle, "files", "b.bin"));
      const partial = join(dir, "partial");
      await expect(restoreMedia(bundle, partial)).rejects.toThrow();
      expect(await readFile(join(partial, "a.bin"), "utf8")).toBe("first");
      await symlink(join(dir, "outside"), join(bundle, "files", "b.bin"));
      await writeFile(join(dir, "outside"), "secret", { mode: 0o600 });
      await expect(restoreMedia(bundle, join(dir, "symlink"))).rejects.toThrow();
      expect(await readFile(join(dir, "outside"), "utf8")).toBe("secret");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
