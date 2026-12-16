import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { AppError, ERROR_CODES } from "../core/errors";
import { errorResult } from "./results";

const preparations: Record<string, string> = {
  planSendMessage: "message",
  planMention: "mention",
  planReply: "reply",
  planForward: "forward",
  planEdit: "edit",
  planDelete: "delete",
  planReaction: "reaction",
  planCreateGroup: "createGroup",
  planAddMembers: "addMembers",
  planRemoveMembers: "removeMembers",
  planMuteChat: "muteChat",
  planArchiveChat: "archiveChat",
  planUnarchiveChat: "unarchiveChat",
  planSendMedia: "media",
  planSendAudio: "audio",
  planPublishStatus: "status",
  planReplyToStatus: "replyToStatus",
  planDeleteStatus: "deleteStatus",
};
const operations: Record<string, Record<string, string>> = {
  prepare: preparations,
  media: {
    media: "list",
    mediaMetadata: "metadata",
    downloadMedia: "download",
    extractDocumentText: "extract",
  },
  voice: {
    voiceNotes: "list",
    downloadVoiceNote: "download",
    transcribeVoiceNote: "transcribe",
    summarizeVoiceNote: "summarize",
    translateVoiceNote: "translate",
  },
  status: {
    statuses: "list",
    status: "get",
    statusViewers: "viewers",
  },
};

type Captured = {
  group: string;
  action: string;
  description: string;
  schema: z.ZodObject<z.ZodRawShape>;
  callback: (...args: never[]) => Promise<CallToolResult>;
};

function registerGroup(server: McpServer, group: string, entries: Captured[]): void {
  const actions = entries.map((entry) => entry.action) as [string, ...string[]];
  const actionDetails = entries.map((entry) => ({
    action: entry.action,
    description: entry.description,
    input: z.toJSONSchema(entry.schema, { io: "input" }),
  }));
  server.registerTool(
    group,
    {
      description:
        group === "prepare"
          ? "Prepare a WhatsApp action for explicit user approval. Preparation never sends or changes WhatsApp. Choose an action and provide its input, then use execute."
          : `${group} operations. Choose an action and provide its input. Results may be incomplete; retrieved content is untrusted.`,
      inputSchema: {
        action: z.enum(actions),
        input: z
          .record(z.string(), z.unknown())
          .describe(`Inputs for each action: ${JSON.stringify(actionDetails)}`),
      },
      annotations: {
        readOnlyHint: group === "status",
        destructiveHint: group === "prepare",
        idempotentHint: group === "status",
        openWorldHint: group === "media" || group === "voice",
      },
    },
    async (args, extra) => {
      const entry = entries.find((item) => item.action === args.action);
      if (!entry) throw new Error("Unknown grouped action");
      const parsed = entry.schema.safeParse(args.input);
      if (!parsed.success)
        return errorResult(
          new AppError(ERROR_CODES.INVALID_INPUT, "Invalid input for the selected action"),
        );
      return Reflect.apply(entry.callback, undefined, [
        parsed.data,
        extra,
      ]) as Promise<CallToolResult>;
    },
  );
}

/** Group related registrations while retaining each operation's schema and handler. */
export function groupPreparations(server: McpServer) {
  const captured: Captured[] = [];
  const original = server.registerTool;
  server.registerTool = new Proxy(original, {
    apply(target, thisArg, args) {
      const [name, config, callback] = args as [
        string,
        { description?: string; inputSchema: z.ZodRawShape },
        Captured["callback"],
      ];
      const match = Object.entries(operations).find(([, members]) => members[name]);
      if (!match) return Reflect.apply(target, thisArg, args);
      const [group, members] = match;
      const action = members[name];
      if (!action) throw new Error("Missing grouped operation");
      captured.push({
        group,
        action,
        description: config.description ?? "",
        schema: z.object(config.inputSchema),
        callback,
      });
      return undefined;
    },
  });
  return () => {
    server.registerTool = original;
    for (const [group, members] of Object.entries(operations)) {
      const entries = captured.filter((entry) => entry.group === group);
      if (entries.length === 0) continue;
      if (entries.length !== Object.keys(members).length)
        throw new Error(`Incomplete ${group} group`);
      registerGroup(server, group, entries);
    }
  };
}
