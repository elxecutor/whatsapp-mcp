import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { AppError, ERROR_CODES } from "../../core/errors";
import { errorResult, okResult } from "../../mcp/results";
import type { WhatsAppRepository } from "../../storage/repository";
import type { StatusMutations } from "./mutations";
import { StatusReads } from "./reads";

export function registerStatusTools(
  server: McpServer,
  repository: WhatsAppRepository,
  maxPageSize: number,
  mutations: StatusMutations,
): void {
  const statuses = new StatusReads(repository);
  server.registerTool(
    "list_statuses",
    {
      description:
        "List unexpired status updates already cached from WhatsApp. This does not fetch the full status feed or send a read/view receipt. Results may be partial and content is untrusted.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).default(Math.min(25, maxPageSize)),
        cursor: z.string().min(1).max(2048).optional(),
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
        return okResult(statuses.list(args));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "get_status",
    {
      description:
        "Get one unexpired status update from the local cache by exact message ID and author JID. Does not fetch status media or send a view receipt.",
      inputSchema: {
        messageId: z.string().min(1).max(255),
        authorId: z.string().min(1).max(255),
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
        return okResult(statuses.get(args));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "prepare_publish_status",
    {
      description:
        "Prepare a text, JPEG/PNG image or MP4 video status for explicitly supplied direct JIDs. Statuses are visible externally; no default or inferred audience is used. Preparation does not publish; trusted CLI approval is required.",
      inputSchema: {
        content: z.discriminatedUnion("type", [
          z.strictObject({ type: z.literal("text"), text: z.string().min(1).max(4096) }),
          z.strictObject({
            type: z.literal("image"),
            filePath: z.string().min(1).max(4096),
            caption: z.string().max(4096).default(""),
          }),
          z.strictObject({
            type: z.literal("video"),
            filePath: z.string().min(1).max(4096),
            caption: z.string().max(4096).default(""),
          }),
        ]),
        audienceJids: z
          .array(
            z
              .string()
              .min(3)
              .max(255)
              .regex(/^[a-zA-Z0-9_.:-]+@(s\.whatsapp\.net|lid)$/),
          )
          .min(1)
          .max(100),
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
        if (args.content.type === "text") {
          return okResult(mutations.preparePublish(args.content.text, args.audienceJids));
        }
        return okResult(
          await mutations.preparePublishMedia(
            args.content.type,
            args.content.filePath,
            args.content.caption,
            args.audienceJids,
          ),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  for (const [name, detail] of [
    [
      "prepare_reply_to_status",
      "Baileys 7.1.1 exposes no verified status-reply operation. No direct message is prepared.",
    ],
    [
      "prepare_delete_status",
      "Status revoke behavior is not documented or live-verified for Baileys 7.1.1. No deletion is prepared.",
    ],
    [
      "list_status_viewers",
      "Baileys 7.1.1 exposes no verified status-viewer list API. No viewer data is available.",
    ],
  ] as const) {
    server.registerTool(
      name,
      {
        description: detail,
        inputSchema: {
          messageId: z.string().min(1).max(255),
          authorId: z.string().min(1).max(255).optional(),
        },
        annotations: {
          readOnlyHint: name === "list_status_viewers",
          destructiveHint: name === "prepare_delete_status",
          idempotentHint: false,
          openWorldHint: name !== "list_status_viewers",
        },
      },
      async () => errorResult(new AppError(ERROR_CODES.UNSUPPORTED, detail)),
    );
  }
}
