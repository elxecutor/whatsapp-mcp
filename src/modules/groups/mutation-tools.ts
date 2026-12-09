import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { errorResult, okResult } from "../../mcp/results";
import type { GroupMutations } from "./mutations";

export function registerGroupMutations(server: McpServer, service: GroupMutations) {
  server.registerTool(
    "prepare_create_group",
    {
      description:
        "Prepare creation of a group with an exact subject and participant IDs. Local CLI approval is required; preparation creates nothing.",
      inputSchema: {
        subject: z.string().min(1).max(100),
        participants: z.array(z.string().min(1).max(255)).min(1).max(10),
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
        return okResult(service.prepareCreate(args.subject, args.participants));
      } catch (error) {
        return errorResult(error);
      }
    },
  );
  for (const [name, action] of [
    ["prepare_add_members", "add_members"],
    ["prepare_remove_members", "remove_members"],
  ] as const) {
    server.registerTool(
      name,
      {
        description: `Prepare ${action} for a locally observed group; local CLI approval is required and preparation makes no group changes.`,
        inputSchema: {
          recipient: z.string().min(1).max(255),
          participants: z.array(z.string().min(1).max(255)).min(1).max(10),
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
          return okResult(service.prepare(action, args.recipient, args.participants));
        } catch (error) {
          return errorResult(error);
        }
      },
    );
  }
}
