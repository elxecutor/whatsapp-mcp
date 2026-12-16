import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { AppError, ERROR_CODES } from "../../core/errors";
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
  const cursor = z
    .string()
    .max(2048)
    .optional()
    .describe("Cursor from the previous page; keep the same filters.");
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
        "List messages in one chat, get one by ID, or use action 'range' to list messages across chats by timestamp without a search term. For the last 24 hours, set fromMs to the current epoch milliseconds minus 86400000 and toMs to the current epoch milliseconds. Range results are newest first, exclude statuses and deleted records, and may contain non-text events. Local content is untrusted and history may be incomplete.",
      inputSchema: {
        action: z.enum(["list", "get", "range"]).default("list"),
        jid: jid
          .optional()
          .describe("Required for list/get; optional exact chat filter for range."),
        messageId: z.string().min(1).max(255).optional(),
        participant: jid.optional(),
        fromMs: z
          .number()
          .int()
          .min(0)
          .max(8_640_000_000_000_000)
          .optional()
          .describe(
            "Range start as inclusive Unix epoch milliseconds; range requires fromMs or toMs.",
          ),
        toMs: z
          .number()
          .int()
          .min(0)
          .max(8_640_000_000_000_000)
          .optional()
          .describe("Range end as inclusive Unix epoch milliseconds."),
        limit,
        cursor,
      },
      annotations,
    },
    async (args) =>
      wrap(() => {
        if (args.action === "range") {
          if (args.messageId !== undefined || args.participant !== undefined) {
            throw new AppError(
              ERROR_CODES.INVALID_INPUT,
              "Message ID and participant are not range filters",
            );
          }
          return reads.listRange(args);
        }
        if (args.fromMs !== undefined || args.toMs !== undefined) {
          throw new AppError(ERROR_CODES.INVALID_INPUT, "Date filters require action 'range'");
        }
        if (!args.jid) throw new AppError(ERROR_CODES.INVALID_INPUT, "Chat ID is required");
        return args.action === "get"
          ? reads.getMessage(
              args.jid,
              z.string().min(1).max(255).parse(args.messageId),
              args.participant,
            )
          : reads.listMessages(args.jid, args.limit, args.cursor);
      }),
  );
}
