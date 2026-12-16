import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ApprovalGate } from "../../core/approvals";
import { promptApproval } from "../../mcp/approval-prompt";
import { errorResult, okResult } from "../../mcp/results";
import type { WhatsAppRepository } from "../../storage/repository";
import type { WhatsAppLifecycle } from "../../whatsapp/lifecycle";
import {
  type ChatMutations,
  chatArchiveActionSchema,
  chatMuteActionSchema,
} from "../chats/mutations";
import {
  type GroupMutations,
  groupCreateActionSchema,
  groupMutationActionSchema,
} from "../groups/mutations";
import { type MediaMutations, sendAudioActionSchema, sendMediaActionSchema } from "../media/send";
import { publishStatusActionSchema, type StatusMutations } from "../status/mutations";
import { MessagingMutations, mutationActionSchema } from "./mutations";

export function registerMessagingMutations(
  server: McpServer,
  repository: WhatsAppRepository,
  lifecycle?: WhatsAppLifecycle,
  groupMutations?: GroupMutations,
  chatMutations?: ChatMutations,
  mediaMutations?: MediaMutations,
  statusMutations?: StatusMutations,
) {
  const service = new MessagingMutations(
    repository,
    lifecycle ?? {
      canSend: () => false,
      sendText: async () => {
        throw new Error("No connection owner");
      },
    },
  );
  server.registerTool(
    "planDelete",
    {
      description:
        "Prepare deletion with explicit local or everyone scope. Local group deletion and revoking others' messages are unsupported. No deletion occurs until locally approved.",
      inputSchema: {
        recipient: z.string().min(1).max(255),
        messageId: z.string().min(1).max(255),
        participant: z.string().max(255).default(""),
        scope: z.enum(["local", "everyone"]),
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
        return okResult(
          service.prepareDelete(args.recipient, args.messageId, args.participant, args.scope),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );
  server.registerTool(
    "planEdit",
    {
      description:
        "Prepare an edit of an own, locally observed ordinary text message within the conservative 15-minute window. No edit is sent until locally approved.",
      inputSchema: {
        recipient: z.string().min(1).max(255),
        messageId: z.string().min(1).max(255),
        participant: z.string().max(255).default(""),
        text: z.string().min(1).max(4096),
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
        return okResult(
          service.prepareEdit(args.recipient, args.messageId, args.participant, args.text),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );
  server.registerTool(
    "planReaction",
    {
      description:
        "Prepare a reaction to an exact locally synced message key. Use an empty text string to remove your reaction. No reaction is sent until locally approved.",
      inputSchema: {
        recipient: z.string().min(1).max(255),
        messageId: z.string().min(1).max(255),
        participant: z.string().max(255).default(""),
        text: z.string().max(64),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        return okResult(
          service.prepareReaction(args.recipient, args.messageId, args.participant, args.text),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );
  server.registerTool(
    "planForward",
    {
      description:
        "Prepare a plain text forward with a source preview and snapshot hash; internal protocol secrets are not returned. No message is sent.",
      inputSchema: {
        recipient: z.string().min(1).max(255),
        sourceChat: z.string().min(1).max(255),
        messageId: z.string().min(1).max(255),
        participant: z.string().max(255).default(""),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        return okResult(
          service.prepareForward(args.recipient, args.sourceChat, args.messageId, args.participant),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );
  server.registerTool(
    "planReply",
    {
      description:
        "Prepare a reply to locally synced plain text; review its text and snapshot hash locally. Internal protocol secrets are not returned.",
      inputSchema: {
        recipient: z.string().min(1).max(255),
        text: z.string().min(1).max(4096),
        messageId: z.string().min(1).max(255),
        participant: z.string().max(255).default(""),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        return okResult(
          service.prepareReply(args.recipient, args.text, args.messageId, args.participant),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );
  server.registerTool(
    "planMention",
    {
      description:
        "Prepare a group text message tagging exactly one observed group member. Use the exact member ID returned by groups.members. A trusted user must review the group, person and message before any send.",
      inputSchema: {
        recipient: z.string().min(1).max(255),
        participant: z.string().min(1).max(255),
        text: z.string().min(1).max(4096),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        return okResult(await service.prepareMention(args.recipient, args.participant, args.text));
      } catch (error) {
        return errorResult(error);
      }
    },
  );
  server.registerTool(
    "planSendMessage",
    {
      description:
        "Prepare, but do not send, a text message. Execute the prepared action to request user approval in a supported client, or approve through the local CLI.",
      inputSchema: { recipient: z.string().max(255), text: z.string().max(4096) },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        return okResult(service.prepareSend(args.recipient, args.text));
      } catch (error) {
        return errorResult(error);
      }
    },
  );
  server.registerTool(
    "execute",
    {
      description:
        "Request user approval in a supported client and execute the exact prepared action once. The local CLI is available as a fallback.",
      inputSchema: {
        approvalId: z.string().uuid(),
        action: z.union([
          mutationActionSchema,
          groupMutationActionSchema,
          groupCreateActionSchema,
          chatArchiveActionSchema,
          chatMuteActionSchema,
          sendMediaActionSchema,
          sendAudioActionSchema,
          publishStatusActionSchema,
        ]),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        // Never ask the user to approve one action while execution proposes another.
        new ApprovalGate(repository).assertMatches(args.approvalId, args.action);
        if (server.server.getClientCapabilities()?.elicitation) {
          const decision = await promptApproval(repository, args.approvalId, (message) =>
            server.server.elicitInput({
              mode: "form",
              message,
              requestedSchema: {
                type: "object",
                properties: {
                  decision: {
                    type: "string",
                    title: "Your decision",
                    oneOf: [
                      { const: "approve", title: "Approve" },
                      { const: "decline", title: "Decline" },
                    ],
                  },
                },
                required: ["decision"],
              },
            }),
          );
          if (decision === "rejected" || decision === "cancelled") {
            return okResult({
              status: decision,
              message:
                decision === "rejected"
                  ? "You declined the action. Nothing was sent or changed."
                  : "Approval was cancelled. Nothing was sent or changed.",
            });
          }
        }
        if (args.action.action === "mute_chat") {
          if (!chatMutations) throw new Error("Chat mutations unavailable");
          return okResult(await chatMutations.executeMute(args.approvalId, args.action));
        }
        if (args.action.action === "archive_chat" || args.action.action === "unarchive_chat") {
          if (!chatMutations) throw new Error("Chat mutations unavailable");
          return okResult(await chatMutations.execute(args.approvalId, args.action));
        }
        if (args.action.action === "create_group") {
          if (!groupMutations) throw new Error("Group mutations unavailable");
          return okResult(await groupMutations.executeCreate(args.approvalId, args.action));
        }
        if (args.action.action === "add_members" || args.action.action === "remove_members") {
          if (!groupMutations) throw new Error("Group mutations unavailable");
          return okResult(await groupMutations.execute(args.approvalId, args.action));
        }
        if (args.action.action === "send_media" || args.action.action === "send_audio") {
          if (!mediaMutations) throw new Error("Media mutations unavailable");
          return okResult(await mediaMutations.execute(args.approvalId, args.action));
        }
        if (args.action.action === "publish_status") {
          if (!statusMutations) throw new Error("Status publishing unavailable");
          return okResult(await statusMutations.executePublish(args.approvalId, args.action));
        }
        return okResult(await service.execute(args.approvalId, args.action));
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
