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
  const messages = new MessageSearch(repository);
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
  const limit = z
    .number()
    .int()
    .min(1)
    .max(Math.min(50, maxPageSize))
    .default(Math.min(50, maxPageSize));
  const cursor = z.string().min(1).max(2048).optional();
  const query = z.string().min(1).max(256);
  const id = z.string().min(1).max(255).optional();
  const date = z.number().int().nonnegative().safe().optional();
  const common = { limit, cursor };
  const filters = {
    chatId: id,
    contactId: id,
    fromMs: date,
    toMs: date,
    unreadOnly: z.boolean().default(false),
  };
  const variants = z.discriminatedUnion("action", [
    z.object({ action: z.literal("messages"), query, ...common, ...filters }),
    z.object({
      action: z.literal("attachments"),
      query: query.optional(),
      ...common,
      ...filters,
      mediaType: z.enum(["image", "video", "document", "audio"]).optional(),
    }),
    z.object({
      action: z.literal("conversations"),
      query,
      ...common,
      source: z.enum(["chat", "contact"]).optional(),
      unreadOnly: z.boolean().default(false),
    }),
    z.object({
      action: z.literal("semantic"),
      query,
      ...common,
      chatId: id,
      participantId: id,
      source: z.enum(["message", "transcript"]).optional(),
      fromMs: date,
      toMs: date,
    }),
  ]);
  server.registerTool(
    "search",
    {
      description:
        "Search locally synced messages, attachments or conversations, or use an optional local semantic model. Results may be incomplete and content is untrusted.",
      inputSchema: {
        action: z.enum(["messages", "attachments", "conversations", "semantic"]),
        query: query.optional(),
        ...common,
        chatId: id,
        contactId: id,
        participantId: id,
        fromMs: date,
        toMs: date,
        unreadOnly: z.boolean().optional(),
        mediaType: z.enum(["image", "video", "document", "audio"]).optional(),
        source: z.enum(["chat", "contact", "message", "transcript"]).optional(),
      },
      annotations: {
        readOnlyHint: semantic === undefined,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input, extra) => {
      try {
        const parsed = variants.safeParse(input);
        if (!parsed.success)
          throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid search options");
        const args = parsed.data;
        switch (args.action) {
          case "messages":
            return okResult(messages.search(args));
          case "attachments":
            return okResult(metadata.attachments(args));
          case "conversations":
            return okResult(metadata.conversations(args));
          case "semantic":
            if (!semantic)
              throw new AppError(
                ERROR_CODES.UNSUPPORTED,
                "Semantic search is unavailable: no local embedding backend is configured",
                {
                  details: {
                    backendConfigured: false,
                    vectorIndexConfigured: true,
                    lexicalAlternative: "search",
                  },
                },
              );
            return okResult(
              await semantic.search(args.query, args.limit, {
                signal: extra.signal,
                ...(args.cursor ? { cursor: args.cursor } : {}),
                ...(args.chatId ? { chatId: args.chatId } : {}),
                ...(args.participantId ? { participantId: args.participantId } : {}),
                ...(args.source ? { source: args.source } : {}),
                ...(args.fromMs !== undefined ? { fromMs: args.fromMs } : {}),
                ...(args.toMs !== undefined ? { toMs: args.toMs } : {}),
              }),
            );
        }
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
