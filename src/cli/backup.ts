import type { Config } from "../config";
import { createPrivateSnapshot } from "../storage/backup";
import { backupMedia, restoreMedia } from "../storage/media-backup";
import { ConnectionLock } from "../whatsapp/lock";

/** Run one lock-protected backup operation, preserving the CLI's JSON output. */
export async function runBackupCommand(
  command: "backup" | "backup-media" | "restore-media",
  args: string[],
  config: Config,
  usage: () => never,
): Promise<void> {
  if (
    command === "restore-media"
      ? args.length !== 2 || !args[0] || !args[1]
      : args.length !== 1 || !args[0]
  )
    usage();
  const lock = new ConnectionLock(`${config.dataDir}/connection.lock`, config.accountId);
  await lock.acquire();
  try {
    if (command === "backup")
      console.log(JSON.stringify(await createPrivateSnapshot(config.dbPath, args[0] as string)));
    else if (command === "backup-media")
      console.log(JSON.stringify(await backupMedia(config.mediaDir, args[0] as string)));
    else console.log(JSON.stringify(await restoreMedia(args[0] as string, args[1] as string)));
  } finally {
    await lock.release();
  }
}
