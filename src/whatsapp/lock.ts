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
          "Another WhatsApp connection owner is active or its lock needs manual recovery",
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
