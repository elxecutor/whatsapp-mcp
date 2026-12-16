import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Config } from "../config";

/**
 * Clients with different effective settings must never silently share an owner.
 * The path is under the existing private data directory and contains no secrets.
 */
export function ownerSocketPath(config: Config): string {
  const id = createHash("sha256").update(JSON.stringify(config)).digest("hex").slice(0, 20);
  return join(config.dataDir, `owner-${id}.sock`);
}
