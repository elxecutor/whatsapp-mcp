import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { AppError } from "../../src/core/errors";
import { ConnectionLock } from "../../src/whatsapp/lock";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function lockPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "whatsapp-mcp-lock-"));
  dirs.push(dir);
  return join(dir, "connection.lock");
}

describe("ConnectionLock", () => {
  test("exclusively acquires and releases the local owner lock", async () => {
    const path = await lockPath();
    const first = new ConnectionLock(path, "acct");
    const second = new ConnectionLock(path, "acct");
    await first.acquire();
    await expect(second.acquire()).rejects.toBeInstanceOf(AppError);
    await expect(second.acquire()).rejects.toThrow(`PID ${process.pid} is running`);
    await first.release();
    await second.acquire();
    await second.release();
  });

  test("concurrent starters preserve a stale lock for manual recovery", async () => {
    const path = await lockPath();
    await writeFile(
      path,
      JSON.stringify({
        pid: 999_999_999,
        host: hostname(),
        accountId: "acct",
        startedAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    const before = await readFile(path, "utf8");
    await expect(new ConnectionLock(path, "acct").acquire()).rejects.toThrow("may be stale");
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => new ConnectionLock(path, "acct").acquire()),
    );
    expect(results.every((result) => result.status === "rejected")).toBe(true);
    expect(await readFile(path, "utf8")).toBe(before);
  });

  test("does not remove malformed locks", async () => {
    const path = await lockPath();
    await writeFile(path, "{broken", { mode: 0o600 });
    const lock = new ConnectionLock(path, "acct");
    await expect(lock.acquire()).rejects.toMatchObject({ code: "CONFLICT" });
  });
});
