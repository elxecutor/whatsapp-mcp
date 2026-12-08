import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { Logger } from "../core/logger";
import { WhatsAppRepository } from "./repository";
import { openDatabase } from "./sqlite";

export async function openRepository(options: {
  readonly dbPath: string;
  readonly accountId: string;
  readonly logger?: Logger;
}): Promise<{ repository: WhatsAppRepository; close: () => void }> {
  await mkdir(dirname(options.dbPath), { recursive: true, mode: 0o700 });
  const db = openDatabase({
    path: options.dbPath,
    ...(options.logger ? { logger: options.logger } : {}),
  });
  try {
    return {
      repository: new WhatsAppRepository(
        db,
        options.accountId,
        options.logger ? { logger: options.logger } : {},
      ),
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
