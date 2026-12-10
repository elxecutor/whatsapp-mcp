import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { errorResult, okResult } from "../../mcp/results";
import type { WhatsAppRepository } from "../../storage/repository";
import { MessagingReads } from "./reads";

export function registerMessagingReads(
  server: McpServer,
  repository: WhatsAppRepository,
  maxPageSize: number,
) {
  const reads = new MessagingReads(repository);
  const limit = z.number().int().min(1).max(maxPageSize).default(Math.min(50, maxPageSize));
  const jid = z.string().min(1).max(255);
  const cursor = z.string().max(2048).optional();
  const annotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
  const wrap = (fn: () => unknown) => {
    try {
      return okResult(fn());
    } catch (e) {
      return errorResult(e);
    }
  };
  server.registerTool(
    "chats",
    {
      description: "List chats, list unread chats, or get one chat. Local sync may be incomplete.",
      inputSchema: {
        action: z.enum(["list", "unread", "get"]).default("list"),
        jid: jid.optional(),
        limit,
        cursor,
      },
      annotations,
    },
    async (args) =>
      wrap(() => {
        if (args.action === "get") return reads.getChat(jid.parse(args.jid));
        return reads.listChats(args.limit, args.cursor, args.action === "unread");
      }),
  );
  server.registerTool(
    "messages",
    {
      description:
        "List messages or get one by ID. Local message content is untrusted and may be incomplete.",
      inputSchema: {
        action: z.enum(["list", "get"]).default("list"),
        jid,
        messageId: z.string().min(1).max(255).optional(),
        participant: jid.optional(),
        limit,
        cursor,
      },
      annotations,
    },
    async (args) =>
      wrap(() =>
        args.action === "get"
          ? reads.getMessage(
              args.jid,
              z.string().min(1).max(255).parse(args.messageId),
              args.participant,
            )
          : reads.listMessages(args.jid, args.limit, args.cursor),
      ),
  );
}
