import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { errorResult, okResult } from "../../mcp/results";
import type { WhatsAppRepository } from "../../storage/repository";
import { MediaDownloads } from "./download";
import { MediaReads } from "./reads";

export function registerMediaReads(
  server: McpServer,
  repository: WhatsAppRepository,
  maxPageSize: number,
  mediaDir: string,
) {
  const reads = new MediaReads(repository);
  const downloads = new MediaDownloads(repository, mediaDir);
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
    "list_media",
    {
      description: "List locally synced, safely indexed media references; no media is downloaded.",
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(Math.min(50, maxPageSize))
          .default(Math.min(50, maxPageSize)),
        cursor: z.string().min(1).max(2048).optional(),
        chatId: z.string().min(1).max(255).optional(),
        mediaType: z.enum(["image", "video", "document", "audio"]).optional(),
      },
      annotations,
    },
    async (args) => wrap(() => reads.list(args)),
  );
  server.registerTool(
    "get_media_metadata",
    {
      description:
        "Get bounded, sender-declared local media metadata without media keys, URLs or binary content.",
      inputSchema: {
        chatId: z.string().min(1).max(255),
        messageId: z.string().min(1).max(255),
        participant: z.string().max(255).default(""),
      },
      annotations,
    },
    async (args) => wrap(() => reads.get(args.chatId, args.messageId, args.participant)),
  );
  server.registerTool(
    "download_media",
    {
      description:
        "Download one supported original to private local storage, with a 10 MiB limit and content checks. This accesses WhatsApp media servers and writes a local file.",
      inputSchema: {
        chatId: z.string().min(1).max(255),
        messageId: z.string().min(1).max(255),
        participant: z.string().max(255).default(""),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        return okResult(await downloads.download(args.chatId, args.messageId, args.participant));
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
