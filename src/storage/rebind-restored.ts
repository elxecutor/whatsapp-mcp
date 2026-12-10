import { Database } from "bun:sqlite";
import { lstat, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { BufferJSON, jidNormalizedUser } from "@whiskeysockets/baileys";
import { AppError, ERROR_CODES } from "../core/errors";
import { ConnectionLock } from "../whatsapp/lock";

function normalizedIdentity(value: unknown, domain: "s.whatsapp.net" | "lid"): string | null {
  if (
    typeof value !== "string" ||
    !new RegExp(`^[0-9]+(?::[0-9]+)?@${domain.replaceAll(".", "\\.")}$`).test(value)
  )
    return null;
  return jidNormalizedUser(value);
}

function verifyIdentity(
  expected: { expected_jid: string | null; expected_lid: string | null },
  state: { me_jid: string | null; me_lid: string | null },
  credentials: { me?: { id?: unknown; lid?: unknown } },
): void {
  for (const [domain, original, observed, credentialIdentity] of [
    ["s.whatsapp.net", expected.expected_jid, state.me_jid, credentials.me?.id],
    ["lid", expected.expected_lid, state.me_lid, credentials.me?.lid],
  ] as const) {
    const known = normalizedIdentity(original, domain);
    if (
      !known ||
      known !== normalizedIdentity(observed, domain) ||
      known !== normalizedIdentity(credentialIdentity, domain)
    ) {
      throw new AppError(ERROR_CODES.CONFLICT, "Recovery identity is missing or does not match");
    }
  }
}

async function checkedDirectory(input: string): Promise<string> {
  const path = resolve(input);
  const stat = await lstat(path);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o077) !== 0 ||
    (typeof process.getuid === "function" && stat.uid !== process.getuid())
  ) {
    throw new AppError(
      ERROR_CODES.PERMISSION_DENIED,
      "Recovery directories must be private and owned by the user",
    );
  }
  return realpath(path);
}

/** Offline credential move. Failure after source deletion requires a fresh link. */
export async function rebindRestoredAccount(
  archivePath: string,
  probePath: string,
  accountId: string,
  hooks: { readonly afterProbeCleared?: () => void } = {},
) {
  const archive = await checkedDirectory(archivePath);
  const probe = await checkedDirectory(probePath);
  if (archive === probe)
    throw new AppError(ERROR_CODES.INVALID_INPUT, "Recovery directories must differ");
  const archiveDbPath = join(archive, "whatsapp.db");
  const probeDbPath = join(probe, "whatsapp.db");
  const [archiveStat, probeStat] = await Promise.all([lstat(archiveDbPath), lstat(probeDbPath)]);
  if (
    !archiveStat.isFile() ||
    archiveStat.isSymbolicLink() ||
    !probeStat.isFile() ||
    probeStat.isSymbolicLink() ||
    (archiveStat.dev === probeStat.dev && archiveStat.ino === probeStat.ino)
  ) {
    throw new AppError(
      ERROR_CODES.INVALID_INPUT,
      "Recovery databases must be distinct regular files",
    );
  }
  const paths = [archive, probe].sort();
  const locks: ConnectionLock[] = [];
  let failure: unknown;
  let failed = false;
  try {
    for (const path of paths) {
      const lock = new ConnectionLock(join(path, "connection.lock"), accountId);
      await lock.acquire();
      locks.push(lock);
    }
    const destination = new Database(archiveDbPath, { strict: true });
    let source: Database;
    try {
      source = new Database(probeDbPath, { strict: true });
    } catch (error) {
      destination.close();
      throw error;
    }
    try {
      destination.exec(
        "PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;",
      );
      source.exec(
        "PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;",
      );
      const expected = destination
        .query(
          "SELECT expected_jid,expected_lid FROM restored_account_quarantine WHERE account_id=?",
        )
        .get(accountId) as { expected_jid: string | null; expected_lid: string | null } | null;
      const state = source
        .query("SELECT me_jid,me_lid,connection_state FROM accounts WHERE account_id=?")
        .get(accountId) as {
        me_jid: string | null;
        me_lid: string | null;
        connection_state: string;
      } | null;
      const credential = source
        .query("SELECT value_json,updated_at FROM auth_creds WHERE account_id=?")
        .get(accountId) as { value_json: string; updated_at: string } | null;
      const archiveState = destination
        .query("SELECT connection_state FROM accounts WHERE account_id=?")
        .get(accountId) as { connection_state: string } | null;
      if (
        !expected ||
        !state ||
        !credential ||
        !archiveState ||
        state.connection_state !== "disconnected" ||
        archiveState.connection_state !== "disconnected"
      ) {
        throw new AppError(
          ERROR_CODES.CONFLICT,
          "Recovery requires disconnected quarantined and probe accounts",
        );
      }
      let credentials: { me?: { id?: unknown; lid?: unknown } };
      try {
        credentials = JSON.parse(credential.value_json, BufferJSON.reviver);
      } catch {
        throw new AppError(ERROR_CODES.UNAVAILABLE, "Probe credentials are malformed");
      }
      verifyIdentity(expected, state, credentials);
      const occupied = destination
        .query(`
        SELECT (SELECT COUNT(*) FROM auth_creds WHERE account_id=?) +
               (SELECT COUNT(*) FROM signal_keys WHERE account_id=?) +
               (SELECT COUNT(*) FROM action_approvals WHERE account_id=?) AS n
      `)
        .get(accountId, accountId, accountId) as { n: number };
      if (occupied.n !== 0)
        throw new AppError(ERROR_CODES.CONFLICT, "Restored account is not clean");
      const size = source
        .query(`
        SELECT COUNT(*) AS n, COALESCE(SUM(length(CAST(value_json AS BLOB))),0) AS bytes
        FROM signal_keys WHERE account_id=?
      `)
        .get(accountId) as { n: number; bytes: number };
      if (
        size.n < 1 ||
        size.n > 50_000 ||
        size.bytes > 32 * 1024 * 1024 ||
        Buffer.byteLength(credential.value_json) > 1024 * 1024
      ) {
        throw new AppError(
          ERROR_CODES.UNSUPPORTED,
          "Probe authentication state is missing or too large",
        );
      }
      const keys = source
        .query("SELECT type,id,value_json FROM signal_keys WHERE account_id=?")
        .all(accountId) as Array<{ type: string; id: string; value_json: string }>;

      // Delete source first: a crash cannot leave both databases usable. A crash
      // between commits loses the local session and requires a new QR link.
      source.transaction(() => {
        source.query("DELETE FROM action_approvals WHERE account_id=?").run(accountId);
        source.query("DELETE FROM signal_keys WHERE account_id=?").run(accountId);
        source.query("DELETE FROM auth_creds WHERE account_id=?").run(accountId);
        source
          .query(
            "UPDATE accounts SET me_jid=NULL,me_lid=NULL,connection_state='disconnected' WHERE account_id=?",
          )
          .run(accountId);
        const remaining = source
          .query(
            `SELECT (SELECT COUNT(*) FROM auth_creds WHERE account_id=?) +
                    (SELECT COUNT(*) FROM signal_keys WHERE account_id=?) +
                    (SELECT COUNT(*) FROM action_approvals WHERE account_id=?) +
                    (SELECT COUNT(*) FROM accounts WHERE account_id=? AND
                      (me_jid IS NOT NULL OR me_lid IS NOT NULL OR connection_state <> 'disconnected')) AS n`,
          )
          .get(accountId, accountId, accountId, accountId) as { n: number };
        if (remaining.n !== 0) {
          throw new AppError(ERROR_CODES.CONFLICT, "Probe credentials could not be cleared");
        }
      })();
      hooks.afterProbeCleared?.();
      destination.transaction(() => {
        destination
          .query("INSERT INTO auth_creds(account_id,value_json,updated_at) VALUES(?,?,?)")
          .run(accountId, credential.value_json, credential.updated_at);
        const insert = destination.query(
          "INSERT INTO signal_keys(account_id,type,id,value_json) VALUES(?,?,?,?)",
        );
        for (const key of keys) insert.run(accountId, key.type, key.id, key.value_json);
        destination
          .query(
            "UPDATE accounts SET me_jid=?,me_lid=?,connection_state='disconnected' WHERE account_id=?",
          )
          .run(state.me_jid, state.me_lid, accountId);
        destination
          .query("DELETE FROM restored_account_quarantine WHERE account_id=?")
          .run(accountId);
        const remaining = destination
          .query(
            `SELECT (SELECT COUNT(*) FROM restored_account_quarantine WHERE account_id=?) +
                    (SELECT COUNT(*) FROM action_approvals WHERE account_id=?) AS n`,
          )
          .get(accountId, accountId) as { n: number };
        if (remaining.n !== 0) {
          throw new AppError(ERROR_CODES.CONFLICT, "Recovered account failed safety checks");
        }
        const restoredCounts = destination
          .query(
            `SELECT (SELECT COUNT(*) FROM auth_creds WHERE account_id=?) AS credentials,
                    (SELECT COUNT(*) FROM signal_keys WHERE account_id=?) AS keys`,
          )
          .get(accountId, accountId) as { credentials: number; keys: number };
        if (restoredCounts.credentials !== 1 || restoredCounts.keys !== keys.length) {
          throw new AppError(ERROR_CODES.CONFLICT, "Recovered authentication state is incomplete");
        }
      })();
    } finally {
      source.close();
      destination.close();
    }
  } catch (error) {
    failed = true;
    failure = error;
  }
  const released = await Promise.allSettled(locks.reverse().map((lock) => lock.release()));
  const errors = released.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (errors.length)
    throw new AggregateError(
      failed ? [failure, ...errors] : errors,
      "Unable to release recovery locks",
    );
  if (failed) throw failure;
  return { recovered: true as const, sourceCredentialsRemoved: true as const };
}
