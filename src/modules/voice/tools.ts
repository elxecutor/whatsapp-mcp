import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { errorResult, okResult } from "../../mcp/results";
import type { WhatsAppRepository } from "../../storage/repository";
import { VoiceTranscriptionService } from "./service";
import { LocalWhisperTranscriber } from "./transcribe";
import { VoiceNotes } from "./voice-notes";

export function registerVoiceNoteTools(
  server: McpServer,
  repository: WhatsAppRepository,
  maxPageSize: number,
  mediaDirectory: string,
  whisperEndpoint?: string | undefined,
  whisperModel?: string | undefined,
): void {
  const voiceNotes = new VoiceNotes(repository, mediaDirectory);
  const transcriber = new LocalWhisperTranscriber({
    endpoint: whisperEndpoint,
    model: whisperModel,
  });
  const transcription = new VoiceTranscriptionService(
    repository,
    voiceNotes,
    transcriber,
    mediaDirectory,
  );
  server.registerTool(
    "list_voice_notes",
    {
      description:
        "List bounded metadata for locally synced WhatsApp push-to-talk voice notes only; does not download audio.",
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(Math.min(50, maxPageSize))
          .default(Math.min(50, maxPageSize)),
        cursor: z.string().min(1).max(2048).optional(),
        chatId: z.string().min(1).max(255).optional(),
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
        return okResult(voiceNotes.list(args));
      } catch (error) {
        return errorResult(error);
      }
    },
  );
  server.registerTool(
    "download_voice_note",
    {
      description:
        "Download one indexed WhatsApp voice note (audioMessage.ptt=true) to private local storage. Accesses WhatsApp media servers; bounded to 10 MiB and 30 seconds.",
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
        return okResult(await voiceNotes.download(args.chatId, args.messageId, args.participant));
      } catch (error) {
        return errorResult(error);
      }
    },
  );
  server.registerTool(
    "transcribe_voice_note",
    {
      description:
        "Transcribe one indexed voice note using the explicitly configured loopback-only Whisper-compatible backend. Downloads temporarily, converts locally with FFmpeg, stores transcript metadata locally, and removes the temporary audio copy. No cloud fallback.",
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
        return okResult(
          await transcription.transcribe(args.chatId, args.messageId, args.participant),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
