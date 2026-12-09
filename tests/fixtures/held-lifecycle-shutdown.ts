import { join } from "node:path";
import { initAuthCreds } from "@whiskeysockets/baileys";
import { createNullLogger } from "../../src/core/logger";
import { createShutdownHandler } from "../../src/core/shutdown";
import { openRepository } from "../../src/storage/runtime";
import type { SocketAdapter } from "../../src/whatsapp/adapter";
import { WhatsAppLifecycle } from "../../src/whatsapp/lifecycle";

const dataDir = process.env.WHATSAPP_MCP_TEST_DATA_DIR;
if (!dataDir) throw new Error("Missing isolated test data directory");
const logger = createNullLogger();
const { repository, close } = await openRepository({
  dbPath: join(dataDir, "whatsapp.db"),
  accountId: "shutdown-test",
  logger,
});
const creds = initAuthCreds();
creds.registered = true;
creds.me = { id: "123@s.whatsapp.net" };
repository.saveCreds(creds);

const lifecycle = new WhatsAppLifecycle({
  accountId: "shutdown-test",
  lockPath: join(dataDir, "connection.lock"),
  repository,
  logger,
  socketFactory: () =>
    ({
      ev: { on: () => undefined },
      end: async () => undefined,
    }) as unknown as SocketAdapter,
});
await lifecycle.start(false);

const shutdown = createShutdownHandler({
  closeServer: async () => undefined,
  stopLifecycle: async () => {
    await lifecycle.stop();
    process.stderr.write("lifecycle-stopped\n");
  },
  closeStorage: () => {
    close();
    process.stderr.write("storage-closed\n");
  },
  logger,
  exit: (code) => {
    process.stderr.write(`shutdown-exit-${code}\n`);
    process.exit(code);
  },
});
process.once("SIGTERM", () => void shutdown("SIGTERM"));
process.once("SIGINT", () => void shutdown("SIGINT"));
process.stderr.write("lifecycle-started-lock-held\n");
setInterval(() => undefined, 60_000);
