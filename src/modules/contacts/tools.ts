import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { errorResult, okResult } from "../../mcp/results";
import type { WhatsAppRepository } from "../../storage/repository";
import { ContactReads } from "./reads";

export function registerContactReads(
  server: McpServer,
  repo: WhatsAppRepository,
  maxPageSize: number,
) {
  const reads = new ContactReads(repo);
  const limit = z
    .number()
    .int()
    .min(1)
    .max(Math.min(50, maxPageSize))
    .default(Math.min(50, maxPageSize));
  const cursor = z.string().min(1).max(255).optional();
  const annotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
  const wrap = (fn: () => unknown) => {
    try {
      return okResult(fn());
    } catch (error) {
      return errorResult(error);
    }
  };
  server.registerTool(
    "list_contacts",
    {
      description: "List locally synced contacts by exact observed ID; results may be incomplete.",
      inputSchema: { limit, cursor },
      annotations,
    },
    async (args) => wrap(() => reads.list(args.limit, args.cursor)),
  );
  server.registerTool(
    "search_contacts",
    {
      description:
        "Search locally synced contact names, usernames and IDs as literal text; no identities are inferred.",
      inputSchema: { query: z.string().min(1).max(256), limit, cursor },
      annotations,
    },
    async (args) => wrap(() => reads.list(args.limit, args.cursor, args.query)),
  );
  server.registerTool(
    "get_contact",
    {
      description: "Get one locally synced contact by exact observed ID; aliases are not resolved.",
      inputSchema: { id: z.string().min(1).max(255) },
      annotations,
    },
    async (args) => wrap(() => reads.get(args.id)),
  );
}
