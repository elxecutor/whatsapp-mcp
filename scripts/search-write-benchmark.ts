import { Database } from "bun:sqlite";
import { applyMigrations, MIGRATIONS } from "../src/storage/migrations";

// In-memory synthetic replay benchmark; never reads a real account database.
const db = new Database(":memory:");
try {
  db.exec(
    "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT NOT NULL,applied_at TEXT NOT NULL)",
  );
  for (const m of MIGRATIONS.slice(0, 5)) {
    db.exec(m.sql);
    db.query("INSERT INTO schema_migrations VALUES(?,?,?)").run(m.version, m.name, "2026");
  }
  db.query(
    "INSERT INTO accounts(account_id,connection_updated_at,created_at,updated_at) VALUES(?,?,?,?)",
  ).run("bench", "2026", "2026", "2026");
  const insert =
    db.query(`INSERT INTO messages(account_id,chat_jid,message_id,participant_jid,from_me,message_json,provenance,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?)`);
  db.transaction(() => {
    for (let i = 0; i < 5000; i++) {
      insert.run(
        "bench",
        "123@s.whatsapp.net",
        String(i),
        "",
        0,
        JSON.stringify({ message: { conversation: `fixture message ${i}` } }),
        "history",
        "2026",
        "2026",
      );
    }
  })();
  const update = db.query(
    "UPDATE messages SET message_json=? WHERE account_id=? AND chat_jid=? AND message_id=? AND participant_jid=?",
  );
  function replay(label: string) {
    const start = performance.now();
    db.transaction(() => {
      for (let i = 0; i < 500; i++) {
        update.run(
          JSON.stringify({ message: { conversation: `fixture message ${i}` }, status: label }),
          "bench",
          "123@s.whatsapp.net",
          String(i),
          "",
        );
      }
    })();
    return Number((performance.now() - start).toFixed(3));
  }
  const version5Ms = replay("before");
  applyMigrations(db);
  const version6Ms = replay("after");
  console.log(
    JSON.stringify(
      {
        fixture: "in-memory synthetic",
        records: 5000,
        metadataOnlyUpdates: 500,
        version5Ms,
        version6Ms,
        speedup: Number((version5Ms / version6Ms).toFixed(2)),
      },
      null,
      2,
    ),
  );
} finally {
  db.close();
}
