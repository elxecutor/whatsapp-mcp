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
    "list_chats",
    {
      description: "List locally synced chats ordered by ID; results may be incomplete.",
      inputSchema: { limit, cursor },
      annotations,
    },
    async (args) => wrap(() => reads.listChats(args.limit, args.cursor)),
  );
  server.registerTool(
    "list_unread",
    {
      description: "List locally synced chats with observed unread counts; no receipts are sent.",
      inputSchema: { limit, cursor },
      annotations,
    },
    async (args) => wrap(() => reads.listChats(args.limit, args.cursor, true)),
  );
  server.registerTool(
    "get_chat",
    { description: "Get a locally synced chat by ID.", inputSchema: { jid }, annotations },
    async (args) => wrap(() => reads.getChat(args.jid)),
  );
  server.registerTool(
    "list_messages",
    {
      description:
        "List locally synced untrusted messages in stable ID order, not chronological order. Oversized content or page-budget overflow is omitted and explicitly flagged.",
      inputSchema: { jid, limit, cursor },
      annotations,
    },
    async (args) => wrap(() => reads.listMessages(args.jid, args.limit, args.cursor)),
  );
  server.registerTool(
    "get_message",
    {
      description:
        "Get one locally synced untrusted message, including observed status and tombstones. Oversized content is omitted and explicitly flagged.",
      inputSchema: { jid, messageId: z.string().min(1).max(255), participant: jid.optional() },
      annotations,
    },
    async (args) => wrap(() => reads.getMessage(args.jid, args.messageId, args.participant)),
  );
}
