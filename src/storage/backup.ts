import { Database } from "bun:sqlite";
import { chmod, link, mkdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";

/** Caller must hold the account owner lock; output contains sensitive credentials. */
export async function createPrivateSnapshot(
  sourcePath: string,
  destinationDir: string,
  hooks: { readonly onSnapshot?: () => Promise<void> } = {},
) {
  const destination = resolve(destinationDir);
  const staging = join(destination, ".snapshot-staging.db");
  const output = join(destination, "snapshot.db");
  // Refuse every pre-existing destination; never overwrite user data.
  await mkdir(destination, { mode: 0o700 });
  let failed = false;
  let failure: unknown;
  try {
    const db = new Database(resolve(sourcePath), { readonly: true, strict: true });
    try {
      db.query("VACUUM INTO ?").run(staging);
    } finally {
      db.close();
    }
    await chmod(staging, 0o600);
    await hooks.onSnapshot?.();
    await link(staging, output);
  } catch (error) {
    failed = true;
    failure = error;
  }
  try {
    await unlink(staging);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new AggregateError(
        failed ? [failure, error] : [error],
        "Unable to clean sensitive backup staging file",
      );
    }
  }
  if (failed) throw failure;
  return { snapshotPath: output, containsCredentials: true as const };
}
