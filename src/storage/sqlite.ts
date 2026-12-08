import { Database } from "bun:sqlite";
import { AppError, ERROR_CODES } from "../core/errors";
import type { Logger } from "../core/logger";

export interface DatabaseOptions {
  readonly path: string;
  readonly logger?: Logger;
}

/**
 * Open the local SQLite database with conservative defaults. WAL improves
 * concurrency for the single-owner process; foreign keys must never be optional.
 */
export function openDatabase(options: DatabaseOptions): Database {
  try {
    const db = new Database(options.path, { create: true, strict: true });
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA synchronous = NORMAL;");
    return db;
  } catch (error) {
    throw new AppError(ERROR_CODES.UNAVAILABLE, "Unable to open local database", {
      details: { path: options.path },
      cause: error,
    });
  }
}

/** Probe FTS5 support without touching persistent storage. */
export function sqliteFts5Available(): boolean {
  try {
    const db = new Database(":memory:");
    try {
      db.exec("CREATE VIRTUAL TABLE fts_probe USING fts5(content)");
      db.exec("INSERT INTO fts_probe(content) VALUES ('probe')");
      const row = db
        .query("SELECT count(*) AS count FROM fts_probe WHERE fts_probe MATCH 'probe'")
        .get() as { count: number } | null;
      return row?.count === 1;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}
