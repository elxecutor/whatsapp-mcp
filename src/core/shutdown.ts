import type { Logger } from "./logger";

export interface ShutdownDependencies {
  readonly closeServer: () => Promise<void>;
  readonly stopLifecycle: () => Promise<void>;
  readonly closeStorage: () => void;
  readonly logger: Pick<Logger, "info" | "error">;
  readonly exit: (code: number) => void;
}

/** Idempotent ordered shutdown shared by SIGINT/SIGTERM. */
export function createShutdownHandler(
  deps: ShutdownDependencies,
): (signal: string) => Promise<void> {
  let shutdown: Promise<void> | undefined;
  return (signal) => {
    shutdown ??= (async () => {
      deps.logger.info("shutting down", { signal });
      try {
        await deps.closeServer();
      } catch (error) {
        deps.logger.error("error during MCP server shutdown", { error });
      }
      try {
        await deps.stopLifecycle();
      } catch (error) {
        deps.logger.error("error stopping WhatsApp lifecycle", { error });
      }
      try {
        deps.closeStorage();
      } catch (error) {
        deps.logger.error("error closing local storage", { error });
      }
      deps.exit(0);
    })();
    return shutdown;
  };
}
