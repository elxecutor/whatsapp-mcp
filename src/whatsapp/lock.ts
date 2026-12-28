import { constants } from "node:fs";
import { open, readFile, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { AppError, ERROR_CODES } from "../core/errors";

interface LockRecord {
  readonly pid: number;
  readonly host: string;
  readonly accountId: string;
  readonly startedAt: string;
}

async function ownerHint(path: string): Promise<string> {
  const unknown =
    "Connection lock owner is unverified. Check all WhatsApp processes before manual recovery; leave the lock in place while ownership is uncertain.";
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 4096 || (process.getuid && info.uid !== process.getuid()))
        return unknown;
      const { host, pid } = JSON.parse(await file.readFile("utf8"));
      if (host !== hostname() || !Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647)
        return unknown;
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH")
          return `Connection lock may be stale (local PID ${pid} absent). Verify no owner is running before manually recovering connection.lock.`;
        return unknown;
      }
      return `Connection lock PID ${pid} is running. Disconnect shared clients, verify PID ${pid} runs this project's src/service/owner.ts, then use kill -TERM ${pid}; for exclusive mode stop the client. Never delete a live lock.`;
    } finally {
      await file.close();
    }
  } catch {
    return unknown;
  }
}

/** Exclusive, owner-only process lock. Existing locks always fail closed. */
export class ConnectionLock {
  readonly #path: string;
  readonly #accountId: string;
  #owned = false;

  constructor(path: string, accountId: string) {
    this.#path = path;
    this.#accountId = accountId;
  }

  async acquire(): Promise<void> {
    const record: LockRecord = {
      pid: process.pid,
      host: hostname(),
      accountId: this.#accountId,
      startedAt: new Date().toISOString(),
    };
    try {
      const handle = await open(
        this.#path,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
        0o600,
      );
      try {
        await handle.writeFile(JSON.stringify(record));
        await handle.sync();
      } finally {
        await handle.close();
      }
      this.#owned = true;
    } catch (error) {
      if (isAlreadyExists(error)) {
        throw new AppError(
          ERROR_CODES.CONFLICT,
          `WhatsApp connection owner conflict: ${await ownerHint(this.#path)}`,
          {
            details: { path: this.#path },
          },
        );
      }
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Unable to acquire connection lock", {
        details: { path: this.#path },
        cause: error,
      });
    }
  }

  async release(): Promise<void> {
    if (!this.#owned) return;
    this.#owned = false;
    try {
      const parsed = JSON.parse(await readFile(this.#path, "utf8")) as Partial<LockRecord>;
      if (parsed.pid === process.pid && parsed.accountId === this.#accountId) {
        await unlink(this.#path);
      }
    } catch (error) {
      if (isMissing(error)) return;
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Unable to release connection lock", {
        details: { path: this.#path },
        cause: error,
      });
    }
  }
}

function isAlreadyExists(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
