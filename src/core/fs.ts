import { chmod, mkdir, stat } from "node:fs/promises";
import { AppError, ERROR_CODES } from "./errors";

/**
 * Create a directory that only the current user can access. Existing directories
 * with group/other permissions are tightened; failures are reported, never ignored.
 */
export async function ensurePrivateDir(path: string): Promise<void> {
  try {
    await mkdir(path, { recursive: true, mode: 0o700 });
    const info = await stat(path);
    if (!info.isDirectory()) {
      throw new AppError(ERROR_CODES.CONFIG_INVALID, "Configured data path is not a directory", {
        details: { path },
      });
    }
    if ((info.mode & 0o077) !== 0) {
      await chmod(path, 0o700);
    }
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    throw new AppError(ERROR_CODES.UNAVAILABLE, "Unable to prepare private data directory", {
      details: { path },
      cause: error,
    });
  }
}

/** Test whether a directory is inaccessible to group/other users. */
export async function isPrivateDir(path: string): Promise<boolean> {
  const info = await stat(path);
  return info.isDirectory() && (info.mode & 0o077) === 0;
}
