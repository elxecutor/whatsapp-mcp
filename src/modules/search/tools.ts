import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { AppError, ERROR_CODES } from "../../core/errors";
import { errorResult, okResult } from "../../mcp/results";
import type { WhatsAppRepository } from "../../storage/repository";
import { MessageSearch } from "./messages";
import { MetadataSearch } from "./metadata";

export function registerMessageSearch(
  server: McpServer,
  repository: WhatsAppRepository,
  maxPageSize: number,
) {
  const search = new MessageSearch(repository);
  const metadata = new MetadataSearch(repository);
  server.registerTool(
    "semantic_search",
    {
      description:
        "Search locally indexed messages by meaning using an optional local embedding backend. Currently unavailable because no embedding backend or vector index is configured; use search_messages for lexical search.",
      inputSchema: {
        query: z.string().min(1).max(256),
        limit: z
          .number()
          .int()
          .min(1)
          .max(Math.min(50, maxPageSize))
          .default(Math.min(50, maxPageSize)),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () =>
      errorResult(
        new AppError(
          ERROR_CODES.UNSUPPORTED,
          "Semantic search is unavailable: no local embedding backend is configured",
          {
            details: {
              backendConfigured: false,
              vectorIndexConfigured: false,
              lexicalAlternative: "search_messages",
            },
          },
        ),
      ),
  );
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
  const limit = z
    .number()
    .int()
    .min(1)
    .max(Math.min(50, maxPageSize))
    .default(Math.min(50, maxPageSize));
  const cursor = z.string().min(1).max(2048).optional();
  const annotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
  server.registerTool(
    "search_attachments",
    {
      description:
        "Search locally indexed attachment filenames and captions or filter by media type. No files are downloaded.",
      inputSchema: {
        query: z.string().min(1).max(256).optional(),
        limit,
        cursor,
        chatId: z.string().min(1).max(255).optional(),
        contactId: z.string().min(1).max(255).optional(),
        fromMs: z.number().int().nonnegative().safe().optional(),
        toMs: z.number().int().nonnegative().safe().optional(),
        unreadOnly: z.boolean().default(false),
        mediaType: z.enum(["image", "video", "document", "audio"]).optional(),
      },
      annotations,
    },
    async (args) => {
      try {
        return okResult(metadata.attachments(args));
      } catch (error) {
        return errorResult(error);
      }
    },
  );
  server.registerTool(
    "search_conversations",
    {
      description:
        "Search locally indexed chat and contact names and IDs; records are not merged or inferred.",
      inputSchema: {
        query: z.string().min(1).max(256),
        limit,
        cursor,
        source: z.enum(["chat", "contact"]).optional(),
        unreadOnly: z.boolean().default(false),
      },
      annotations,
    },
    async (args) => {
      try {
        return okResult(metadata.conversations(args));
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
