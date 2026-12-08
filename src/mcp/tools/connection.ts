import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { WhatsAppRepository } from "../../storage/repository";
import type { WhatsAppLifecycle } from "../../whatsapp/lifecycle";
import { okResult } from "../results";

export function registerConnectionStatusTool(
  server: McpServer,
  repository: WhatsAppRepository,
  lifecycle?: WhatsAppLifecycle,
): void {
  server.registerTool(
    "connection_status",
    {
      title: "WhatsApp connection status",
      description:
        "Read-only local connection and history-sync status. Does not connect, link, mark messages read, or expose credentials.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () =>
      okResult({
        accountId: repository.accountId,
        connection: lifecycle?.snapshot() ?? {
          state: repository.getConnectionState(),
          reconnectAttempt: 0,
          syncCoverage: repository.listSyncCoverage(),
        },
        identity: repository.getIdentity(),
        credentialsPresent: repository.loadCreds() !== undefined,
      }),
  );
}
