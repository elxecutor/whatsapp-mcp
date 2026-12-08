import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { errorResult, okResult } from "../../mcp/results";
import type { ChatMutations } from "./mutations";

export function registerChatMutations(server: McpServer, service: ChatMutations) {
  server.registerTool(
    "prepare_mute_chat",
    {
      description:
        "Prepare mute until an explicit Unix epoch millisecond timestamp, or unmute with null. Requires local approval; no change is made by preparation.",
      inputSchema: {
        recipient: z.string().min(1).max(255),
        muteUntilMs: z.number().int().positive().safe().nullable(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        return okResult(service.prepareMute(args.recipient, args.muteUntilMs));
      } catch (error) {
        return errorResult(error);
      }
    },
  );
  for (const [name, action] of [
    ["prepare_archive_chat", "archive_chat"],
    ["prepare_unarchive_chat", "unarchive_chat"],
  ] as const) {
    server.registerTool(
      name,
      {
        description:
          "Prepare a chat archive patch using an explicitly selected locally observed message reference; synced history may be incomplete. No change occurs until locally approved.",
        inputSchema: {
          recipient: z.string().min(1).max(255),
          messageId: z.string().min(1).max(255),
          participant: z.string().max(255).default(""),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async (args) => {
        try {
          return okResult(
            service.prepare(action, args.recipient, args.messageId, args.participant),
          );
        } catch (error) {
          return errorResult(error);
        }
      },
    );
  }
}
