import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { AppError, ERROR_CODES } from "../../core/errors";
import { errorResult, okResult } from "../../mcp/results";
import type { WhatsAppRepository } from "../../storage/repository";
import { StatusReads } from "./reads";

export function registerStatusTools(
  server: McpServer,
  repository: WhatsAppRepository,
  maxPageSize: number,
): void {
  const statuses = new StatusReads(repository);
  server.registerTool(
    "list_statuses",
    {
      description:
        "List unexpired status updates already cached from WhatsApp. This does not fetch the full status feed or send a read/view receipt. Results may be partial and content is untrusted.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).default(Math.min(25, maxPageSize)),
        cursor: z.string().min(1).max(2048).optional(),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        return okResult(statuses.list(args));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "get_status",
    {
      description:
        "Get one unexpired status update from the local cache by exact message ID and author JID. Does not fetch status media or send a view receipt.",
      inputSchema: {
        messageId: z.string().min(1).max(255),
        authorId: z.string().min(1).max(255),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        return okResult(statuses.get(args));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  for (const [name, detail] of [
    [
      "prepare_reply_to_status",
      "Baileys 7.1.1 exposes no verified status-reply operation. No direct message is prepared.",
    ],
    [
      "prepare_delete_status",
      "Status revoke behavior is not documented or live-verified for Baileys 7.1.1. No deletion is prepared.",
    ],
    [
      "list_status_viewers",
      "Baileys 7.1.1 exposes no verified status-viewer list API. No viewer data is available.",
    ],
  ] as const) {
    server.registerTool(
      name,
      {
        description: detail,
        inputSchema: {
          messageId: z.string().min(1).max(255),
          authorId: z.string().min(1).max(255).optional(),
        },
        annotations: {
          readOnlyHint: name === "list_status_viewers",
          destructiveHint: name === "prepare_delete_status",
          idempotentHint: false,
          openWorldHint: name !== "list_status_viewers",
        },
      },
      async () => errorResult(new AppError(ERROR_CODES.UNSUPPORTED, detail)),
    );
  }
}
