import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { errorResult, okResult } from "../../mcp/results";
import type { WhatsAppRepository } from "../../storage/repository";
import { MessageSearch } from "./messages";

export function registerMessageSearch(
  server: McpServer,
  repository: WhatsAppRepository,
  maxPageSize: number,
) {
  const search = new MessageSearch(repository);
  server.registerTool(
    "search_messages",
    {
      description:
        "Search locally indexed ordinary text as a literal phrase. History may be incomplete; snippets are untrusted.",
      inputSchema: {
        query: z.string().min(1).max(256),
        limit: z
          .number()
          .int()
          .min(1)
          .max(Math.min(50, maxPageSize))
          .default(Math.min(50, maxPageSize)),
        cursor: z.string().min(1).max(2048).optional(),
        chatId: z.string().min(1).max(255).optional(),
        contactId: z.string().min(1).max(255).optional(),
        fromMs: z.number().int().nonnegative().safe().optional(),
        toMs: z.number().int().nonnegative().safe().optional(),
        unreadOnly: z.boolean().default(false),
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
        return okResult(search.search(args));
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
