import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config";
import { ensurePrivateDir } from "./core/fs";
import { createLogger, type Logger } from "./core/logger";
import { inspectRuntime } from "./core/runtime";
import { createServer } from "./mcp/server";
import { openRepository } from "./storage/runtime";
import { SERVER_VERSION } from "./version";
import { WhatsAppLifecycle } from "./whatsapp/lifecycle";

async function main(): Promise<void> {
  const startedAtMs = Date.now();
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, name: "whatsapp-mcp" });

  await ensurePrivateDir(config.dataDir);
  const runtime = inspectRuntime();

  if (!runtime.sqliteFts5) {
    logger.error("SQLite FTS5 is unavailable; search features cannot work on this runtime");
    throw new Error("SQLite FTS5 unavailable");
  }

  const { repository, close: closeRepository } = await openRepository({
    dbPath: config.dbPath,
    accountId: config.accountId,
    logger,
  });
  const lifecycle = new WhatsAppLifecycle({
    accountId: config.accountId,
    lockPath: `${config.dataDir}/connection.lock`,
    repository,
    logger,
  });
  if (repository.loadCreds()) {
    try {
      await lifecycle.start(false);
    } catch (error) {
      closeRepository();
      throw error;
    }
  }
  const server = createServer({
    config,
    logger,
    runtime,
    startedAtMs,
    repository,
    lifecycle,
  });
  const transport = new StdioServerTransport();

  const shutdown = (signal: string): void => {
    logger.info("shutting down", { signal });
    void server
      .close()
      .catch((error: unknown) => logger.error("error during shutdown", { error }))
      .finally(async () => {
        try {
          await lifecycle.stop();
        } catch (error) {
          logger.error("error stopping WhatsApp lifecycle", { error });
        } finally {
          closeRepository();
          process.exit(0);
        }
      });
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  await server.connect(transport);
  logger.info("server ready", { transport: "stdio", version: SERVER_VERSION });
}

function fatal(error: unknown): void {
  const fallback: Logger = createLogger({ level: "error", name: "whatsapp-mcp" });
  fallback.error("fatal startup error", { error });
  process.exitCode = 1;
}

main().catch(fatal);
