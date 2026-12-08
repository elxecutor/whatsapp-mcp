import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { errorResult, okResult } from "../../mcp/results";
import type { WhatsAppRepository } from "../../storage/repository";
import { type GroupMetadataSource, GroupReads } from "./reads";

export function registerGroupReads(
  server: McpServer,
  repo: WhatsAppRepository,
  maxPageSize: number,
  source?: GroupMetadataSource,
) {
  const reads = new GroupReads(repo, source);
  const limit = z
    .number()
    .int()
    .min(1)
    .max(Math.min(50, maxPageSize))
    .default(Math.min(50, maxPageSize));
  const jid = z.string().min(1).max(255);
  const annotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
  const wrap = async (fn: () => unknown) => {
    try {
      return okResult(await fn());
    } catch (error) {
      return errorResult(error);
    }
  };
  server.registerTool(
    "list_groups",
    {
      description: "List locally synced group chats, not a complete or current membership list.",
      inputSchema: { limit, cursor: jid.optional() },
      annotations,
    },
    async (args) => wrap(() => reads.list(args.limit, args.cursor)),
  );
  server.registerTool(
    "get_group",
    {
      description:
        "Fetch current group metadata for a group observed in this account's local data.",
      inputSchema: { jid },
      annotations: { ...annotations, openWorldHint: true },
    },
    async (args) => wrap(() => reads.get(args.jid)),
  );
  server.registerTool(
    "list_group_members",
    {
      description:
        "Fetch and paginate observed group members and roles; a changed snapshot invalidates the cursor.",
      inputSchema: { jid, limit, cursor: z.string().min(1).max(2048).optional() },
      annotations: { ...annotations, openWorldHint: true },
    },
    async (args) => wrap(() => reads.members(args.jid, args.limit, args.cursor)),
  );
}
