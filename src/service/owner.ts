import type { Socket } from "node:net";
import { loadConfig } from "../config";
import { ensurePrivateDir } from "../core/fs";
import { createLogger } from "../core/logger";
import { inspectRuntime } from "../core/runtime";
import { createServer, type ServerDependencies } from "../mcp/server";
import { openRepository } from "../storage/runtime";
import { SERVER_VERSION } from "../version";
import { WhatsAppLifecycle } from "../whatsapp/lifecycle";
import { closeLocal, listenLocal } from "./local-socket";
import { ownerSocketPath } from "./paths";

// Leave the owner alive briefly after the last client disconnects so that
// changing sessions does not repeatedly reconnect the WhatsApp account.
const IDLE_TIMEOUT_MS = 60_000;

async function main(): Promise<void> {
  const startedAtMs = Date.now();
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, name: "whatsapp-mcp-owner" });
  await ensurePrivateDir(config.dataDir);
  const path = ownerSocketPath(config);
  const clients = new Set<Socket>();
  const ready = Promise.withResolvers<ServerDependencies>();
  const startupFinished = Promise.withResolvers<void>();
  // A failed initialization may happen before the first frontend connects.
  void ready.promise.catch(() => undefined);
  let closing = false;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let shutdown: (() => Promise<void>) | undefined;

  const scheduleIdle = () => {
    if (!closing && clients.size === 0 && !idle) {
      idle = setTimeout(() => {
        void shutdown?.().catch((error) => logger.error("shutdown failed", { error }));
      }, IDLE_TIMEOUT_MS);
    }
  };

  // Claim the socket before starting WhatsApp. Concurrent owners cannot both
  // become the elected owner; an existing socket is never automatically removed.
  const listener = await listenLocal(config.dataDir, path, async (transport, socket) => {
    if (closing) {
      socket.destroy();
      return;
    }
    if (idle) clearTimeout(idle);
    idle = undefined;
    clients.add(socket);
    socket.once("close", () => {
      clients.delete(socket);
      scheduleIdle();
    });
    const dependencies = await ready.promise;
    if (socket.destroyed || closing) return;
    // Each client needs its own MCP server: capabilities, request IDs and
    // elicitation responses are scoped to that connection, not the owner.
    await createServer(dependencies).connect(transport);
  });

  let closeRepository: (() => void) | undefined;
  let lifecycle: WhatsAppLifecycle | undefined;
  let stopPromise: Promise<void> | undefined;
  shutdown = () => {
    stopPromise ??= (async () => {
      closing = true;
      if (idle) clearTimeout(idle);
      for (const socket of clients) socket.destroy();
      try {
        await closeLocal(listener, path);
      } finally {
        // A termination signal can arrive during database or lifecycle startup.
        await startupFinished.promise;
        try {
          await lifecycle?.stop();
        } finally {
          closeRepository?.();
        }
      }
    })();
    return stopPromise;
  };
  process.once(
    "SIGINT",
    () => void shutdown?.().catch((error) => logger.error("shutdown failed", { error })),
  );
  process.once(
    "SIGTERM",
    () => void shutdown?.().catch((error) => logger.error("shutdown failed", { error })),
  );

  try {
    const runtime = inspectRuntime();
    if (!runtime.sqliteFts5) throw new Error("SQLite FTS5 unavailable");
    const storage = await openRepository({
      dbPath: config.dbPath,
      accountId: config.accountId,
      logger,
    });
    closeRepository = storage.close;
    if (closing) throw new Error("Owner stopped during startup");
    lifecycle = new WhatsAppLifecycle({
      accountId: config.accountId,
      lockPath: `${config.dataDir}/connection.lock`,
      repository: storage.repository,
      logger,
    });
    if (storage.repository.loadCreds()) await lifecycle.start(false);
    if (closing) throw new Error("Owner stopped during startup");
    ready.resolve({
      config,
      logger,
      runtime,
      startedAtMs,
      repository: storage.repository,
      lifecycle,
    });
    logger.info("shared owner ready", { pid: process.pid, version: SERVER_VERSION });
    startupFinished.resolve();
    scheduleIdle();
  } catch (error) {
    ready.reject(error);
    startupFinished.resolve();
    await shutdown();
    throw error;
  }
}

main().catch((error: unknown) => {
  createLogger({ level: "error", name: "whatsapp-mcp-owner" }).error("fatal startup error", {
    error,
  });
  process.exitCode = 1;
});
