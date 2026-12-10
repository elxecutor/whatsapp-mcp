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
    "groups",
    {
      description:
        "List locally synced groups, or fetch a group's metadata or members. Membership results may be incomplete.",
      inputSchema: {
        action: z.enum(["list", "get", "members"]).default("list"),
        jid: jid.optional(),
        limit,
        cursor: z.string().min(1).max(2048).optional(),
      },
      annotations: { ...annotations, openWorldHint: true },
    },
    async (args) =>
      wrap(() => {
        if (args.action === "get") return reads.get(jid.parse(args.jid));
        if (args.action === "members")
          return reads.members(jid.parse(args.jid), args.limit, args.cursor);
        return reads.list(args.limit, args.cursor);
      }),
  );
}
