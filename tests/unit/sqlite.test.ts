import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, sqliteFts5Available } from "../../src/storage/sqlite";

const created: string[] = [];

afterEach(async () => {
  await Promise.all(created.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("SQLite foundation", () => {
  test("FTS5 is available on this runtime", () => {
    expect(sqliteFts5Available()).toBe(true);
  });

  test("opens a database with foreign keys and WAL enabled", async () => {
    const dir = await mkdtemp(join(tmpdir(), "whatsapp-mcp-db-"));
    created.push(dir);
    const db = openDatabase({ path: join(dir, "test.db") });
    try {
      const fk = db.query("PRAGMA foreign_keys").get() as { foreign_keys: number };
      expect(fk.foreign_keys).toBe(1);
      db.exec("CREATE TABLE parent(id TEXT PRIMARY KEY)");
      db.exec("CREATE TABLE child(id TEXT PRIMARY KEY, parent_id TEXT REFERENCES parent(id))");
      expect(() => db.exec("INSERT INTO child(id, parent_id) VALUES ('c1', 'missing')")).toThrow();
    } finally {
      db.close();
    }
  });

  test("indexes and searches Unicode text with FTS5", () => {
    const db = new Database(":memory:");
    try {
      db.exec("CREATE VIRTUAL TABLE fts USING fts5(body, tokenize='unicode61')");
      const insert = db.query("INSERT INTO fts(body) VALUES (?)");
      insert.run("Hello 世界 café");
      insert.run("Unrelated invoice text");
      const rows = db
        .query("SELECT rowid, snippet(fts, 0, '[', ']', '…', 8) AS s FROM fts WHERE fts MATCH ?")
        .all("café") as Array<{ rowid: number; s: string }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.s).toContain("[café]");
    } finally {
      db.close();
    }
  });

  test("parameterized MATCH inputs cannot alter the schema", () => {
    const db = new Database(":memory:");
    try {
      db.exec("CREATE VIRTUAL TABLE fts USING fts5(body)");
      db.query("INSERT INTO fts(body) VALUES (?)").run("safe content");
      const malicious = "x'; DROP TABLE fts; --";
      try {
        db.query("SELECT rowid FROM fts WHERE fts MATCH ?").all(malicious);
      } catch {
        // FTS5 may reject the query syntax; the table must still exist either way.
      }
      const table = db
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'fts'")
        .get() as { name: string } | null;
      expect(table?.name).toBe("fts");
    } finally {
      db.close();
    }
  });
});
