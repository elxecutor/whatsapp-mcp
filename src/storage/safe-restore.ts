import { Database } from "bun:sqlite";
import { chmod, link, mkdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { applyMigrations } from "./migrations";

/**
 * Create a new, disconnected data directory from a SQLite snapshot.
 * The source is never changed. Authentication and approvals for every account
 * are stripped; restored accounts are quarantined and cannot be connected.
 */
export async function restoreWithoutCredentials(
  sourcePath: string,
  destinationDir: string,
  hooks: {
    readonly onSnapshot?: () => Promise<void>;
    readonly onBeforePublish?: () => Promise<void>;
    readonly removeFile?: typeof unlink;
  } = {},
) {
  const source = resolve(sourcePath);
  const destination = resolve(destinationDir);
  const staging = join(destination, ".restore-staging.db");
  const sanitized = join(destination, ".restore-sanitized.db");
  const output = join(destination, "whatsapp.db");
  const removeFile = hooks.removeFile ?? unlink;
  const removeIfPresent = async (path: string) => {
    await removeFile(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  };
  // Never overwrite an existing directory, even when it is empty.
  await mkdir(destination, { mode: 0o700 });
  let failure: unknown;
  let failed = false;
  try {
    const input = new Database(source, { readonly: true, strict: true });
    try {
      input.query("VACUUM INTO ?").run(staging);
    } finally {
      input.close();
    }
    await chmod(staging, 0o600);
    await hooks.onSnapshot?.();
    const db = new Database(staging, { strict: true });
    try {
      db.exec("PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;");
      applyMigrations(db);
      db.transaction(() => {
        db.exec(`
          DELETE FROM action_approvals;
          DELETE FROM auth_creds;
          DELETE FROM signal_keys;
          INSERT INTO restored_account_quarantine(account_id,expected_jid,expected_lid)
            SELECT account_id,me_jid,me_lid FROM accounts WHERE 1
            ON CONFLICT(account_id) DO NOTHING;
          UPDATE accounts SET me_jid=NULL, me_lid=NULL, connection_state='disconnected';
        `);
      })();
      const remaining = db
        .query(
          `SELECT
             (SELECT COUNT(*) FROM auth_creds) AS credentials,
             (SELECT COUNT(*) FROM signal_keys) AS signal_keys,
             (SELECT COUNT(*) FROM action_approvals) AS approvals,
             (SELECT COUNT(*) FROM accounts
               WHERE me_jid IS NOT NULL OR me_lid IS NOT NULL
                  OR connection_state <> 'disconnected') AS connected_accounts,
             (SELECT COUNT(*) FROM accounts a
               WHERE NOT EXISTS (SELECT 1 FROM restored_account_quarantine q
                 WHERE q.account_id=a.account_id)) AS unquarantined_accounts`,
        )
        .get() as {
        credentials: number;
        signal_keys: number;
        approvals: number;
        connected_accounts: number;
        unquarantined_accounts: number;
      };
      if (Object.values(remaining).some((count) => count !== 0)) {
        throw new Error("Restored snapshot failed sanitization checks");
      }
      const integrity = db.query("PRAGMA integrity_check").get() as { integrity_check: string };
      if (integrity.integrity_check !== "ok" || db.query("PRAGMA foreign_key_check").all().length) {
        throw new Error("Restored SQLite snapshot failed integrity checks");
      }
      // Publish only sanitized data; VACUUM also removes free pages from output.
      db.query("VACUUM INTO ?").run(sanitized);
    } finally {
      db.close();
    }
    await chmod(sanitized, 0o600);
    await hooks.onBeforePublish?.();
    // Do not publish if removal of the sensitive raw snapshot fails.
    await removeIfPresent(staging);
    // Hard-link publication is atomic and fails if the output already exists.
    await link(sanitized, output);
  } catch (error) {
    failed = true;
    failure = error;
  }
  const cleanup = await Promise.allSettled([removeIfPresent(staging), removeIfPresent(sanitized)]);
  const errors = cleanup.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  if (errors.length)
    throw new AggregateError(
      failed ? [failure, ...errors] : errors,
      "Unable to clean restore staging files",
    );
  if (failed) throw failure;
  return { dataDir: destination, dbPath: output, archiveOnly: true as const };
}
