import { access } from "node:fs/promises";
import { join } from "node:path";
import { createPrivateSnapshot } from "../../src/storage/backup";
import { restoreWithoutCredentials } from "../../src/storage/safe-restore";

const [source, destination, mode] = process.argv.slice(2);
if (!source || !destination) throw new Error("Missing test paths");
let reachedSnapshot = false;
try {
  if (mode === "backup") {
    await createPrivateSnapshot(source, destination);
  } else {
    await restoreWithoutCredentials(source, destination, {
      onSnapshot: async () => {
        reachedSnapshot = true;
      },
    });
  }
  throw new Error("Expected SQLite disk-full failure");
} catch (error) {
  const sqlite = error as { code?: string; message?: string };
  const exists = async (name: string) =>
    access(join(destination, name)).then(
      () => true,
      () => false,
    );
  console.log(
    JSON.stringify({
      code: sqlite.code,
      message: sqlite.message,
      reachedSnapshot,
      output: await exists(mode === "backup" ? "snapshot.db" : "whatsapp.db"),
      staging: await exists(mode === "backup" ? ".snapshot-staging.db" : ".restore-staging.db"),
      sanitized: await exists(".restore-sanitized.db"),
    }),
  );
}
