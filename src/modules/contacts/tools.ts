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
    "contacts",
    {
      description:
        "List, search or get locally synced contacts. Results may be incomplete; IDs are not inferred.",
      inputSchema: {
        action: z.enum(["list", "search", "get"]).default("list"),
        id: z.string().min(1).max(255).optional(),
        query: z.string().min(1).max(256).optional(),
        limit,
        cursor,
      },
      annotations,
    },
    async (args) =>
      wrap(() => {
        if (args.action === "get") return reads.get(z.string().min(1).max(255).parse(args.id));
        if (args.action === "search")
          return reads.list(args.limit, args.cursor, z.string().min(1).max(256).parse(args.query));
        return reads.list(args.limit, args.cursor);
      }),
  );
}
