import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../../config";
import type { Logger } from "../../core/logger";
import type { RuntimeInfo } from "../../core/runtime";
import { SERVER_NAME } from "../../version";
import { okResult } from "../results";

export interface HealthDependencies {
  readonly config: Config;
  readonly runtime: RuntimeInfo;
  readonly startedAtMs: number;
  readonly version: string;
  readonly logger: Logger;
}

/**
 * Registration entrypoint for the Milestone 0 smoke tool. Later milestones add
 * feature modules here rather than growing a monolithic server file.
 */
export function registerHealthTool(server: McpServer, deps: HealthDependencies): void {
  server.registerTool(
    "health",
    {
      title: "Server health and runtime information",
      description:
        "Read-only diagnostic. Reports server version, uptime, runtime capability probes (SQLite FTS5, WebCrypto, WebSocket) and safety defaults. Contains no credentials or message content.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      deps.logger.debug("health check requested");
      return okResult({
        name: SERVER_NAME,
        version: deps.version,
        transport: "stdio",
        accountId: deps.config.accountId,
        uptimeSeconds: Math.floor((Date.now() - deps.startedAtMs) / 1000),
        runtime: deps.runtime,
        safety: {
          readOnlyByDefault: true,
          mutationsRequireLocalApproval: true,
          liveTestsEnabled: deps.config.liveTests,
        },
      });
    },
  );
}
