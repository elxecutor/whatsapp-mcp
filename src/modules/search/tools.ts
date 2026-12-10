import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { AppError, ERROR_CODES } from "../../core/errors";
import { errorResult, okResult } from "../../mcp/results";
import type { WhatsAppRepository } from "../../storage/repository";
import { MessageSearch } from "./messages";
import { MetadataSearch } from "./metadata";
import { LocalHttpEmbeddingBackend, SemanticSearch, SqliteVectorIndex } from "./semantic";

export function registerMessageSearch(
  server: McpServer,
  repository: WhatsAppRepository,
  maxPageSize: number,
  embedding?: {
    readonly endpoint: string;
    readonly model: string;
    readonly backendId?: string;
    readonly backendVersion?: string;
  },
) {
  const search = new MessageSearch(repository);
  const metadata = new MetadataSearch(repository);
  const semantic = embedding
    ? new SemanticSearch(
        repository.db,
        repository.accountId,
        new LocalHttpEmbeddingBackend(
          embedding.model,
          embedding.endpoint,
          fetch,
          15_000,
          embedding.backendId,
          embedding.backendVersion,
        ),
        new SqliteVectorIndex(repository.db, repository.accountId),
      )
    : undefined;
  server.registerTool(
    "semantic_search",
    {
      description: semantic
        ? "Search locally synced ordinary message text and stored voice transcripts by meaning using the configured loopback embedding backend. Supports exact chat/participant, source and UTC timestamp filters with stable query-bound pagination; use search_messages for lexical search."
        : "Search locally indexed messages by meaning using an optional local embedding backend. Currently unavailable because no local embedding backend is configured; use search_messages for lexical search.",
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
        participantId: z.string().min(1).max(255).optional(),
        source: z.enum(["message", "transcript"]).optional(),
        fromMs: z.number().int().nonnegative().safe().optional(),
        toMs: z.number().int().nonnegative().safe().optional(),
      },
      annotations: {
        readOnlyHint: semantic === undefined,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, limit, cursor, chatId, participantId, source, fromMs, toMs }, extra) => {
      if (!semantic) {
        return errorResult(
          new AppError(
            ERROR_CODES.UNSUPPORTED,
            "Semantic search is unavailable: no local embedding backend is configured",
            {
              details: {
                backendConfigured: false,
                vectorIndexConfigured: true,
                lexicalAlternative: "search_messages",
              },
            },
          ),
        );
      }
      try {
        return okResult(
          await semantic.search(query, limit, {
            signal: extra.signal,
            ...(cursor ? { cursor } : {}),
            ...(chatId ? { chatId } : {}),
            ...(participantId ? { participantId } : {}),
            ...(source ? { source } : {}),
            ...(fromMs !== undefined ? { fromMs } : {}),
            ...(toMs !== undefined ? { toMs } : {}),
          }),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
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
