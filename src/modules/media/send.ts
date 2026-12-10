import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, open } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { z } from "zod";
import { ApprovalGate } from "../../core/approvals";
import { AppError, ERROR_CODES } from "../../core/errors";
import type { WhatsAppRepository } from "../../storage/repository";

const MAX_BYTES = 10 * 1024 * 1024;
const recipientPattern = /^[a-zA-Z0-9_.:-]+@(s\.whatsapp\.net|g\.us|lid)$/;
const formats = [
  {
    mime: "image/jpeg",
    extension: ".jpg",
    signature: (b: Buffer) =>
      b.length >= 3 && b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])),
  },
  {
    mime: "image/png",
    extension: ".png",
    signature: (b: Buffer) =>
      b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
  },
  {
    mime: "video/mp4",
    extension: ".mp4",
    signature: (b: Buffer) => b.length >= 12 && b.subarray(4, 8).equals(Buffer.from("ftyp")),
  },
  {
    mime: "application/pdf",
    extension: ".pdf",
    signature: (b: Buffer) => b.subarray(0, 5).equals(Buffer.from("%PDF-")),
  },
  {
    mime: "audio/ogg",
    extension: ".ogg",
    signature: (b: Buffer) => b.subarray(0, 4).equals(Buffer.from("OggS")),
  },
] as const;
export const sendMediaActionSchema = z.strictObject({
  action: z.literal("send_media"),
  recipient: z.string().min(3).max(255).regex(recipientPattern),
  payload: z.strictObject({
    filePath: z.string().min(1).max(4096),
    fileName: z.string().min(1).max(255),
    mime: z.enum(["image/jpeg", "image/png", "video/mp4", "application/pdf", "audio/ogg"]),
    sizeBytes: z.number().int().positive().max(MAX_BYTES),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    caption: z.string().max(4096),
  }),
});
export const sendAudioActionSchema = z.strictObject({
  action: z.literal("send_audio"),
  recipient: z.string().min(3).max(255).regex(recipientPattern),
  payload: z.strictObject({
    filePath: z.string().min(1).max(4096),
    fileName: z.string().min(1).max(255),
    mime: z.literal("audio/ogg"),
    sizeBytes: z.number().int().positive().max(MAX_BYTES),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    ptt: z.literal(true),
  }),
});
export type SendMediaAction = z.infer<typeof sendMediaActionSchema>;
export type SendAudioAction = z.infer<typeof sendAudioActionSchema>;

export interface MediaSender {
  canSend(): boolean;
  sendMedia(
    recipient: string,
    content: {
      mime: string;
      bytes: Buffer;
      fileName: string;
      caption: string;
      ptt?: boolean;
    },
  ): Promise<string | undefined>;
}

export class MediaMutations {
  private readonly gate: ApprovalGate;
  private readonly directory: string;
  constructor(
    private readonly repo: WhatsAppRepository,
    private readonly sender: MediaSender,
    mediaDirectory: string,
    private readonly timeoutMs = 20_000,
    private readonly now: () => number = Date.now,
  ) {
    this.directory = resolve(mediaDirectory);
    this.gate = new ApprovalGate(repo, now);
  }

  private async readConfined(pathInput: string) {
    const path = resolve(pathInput);
    if (
      dirname(path) !== this.directory ||
      path === this.directory ||
      basename(path).startsWith(".")
    ) {
      throw new AppError(
        ERROR_CODES.PERMISSION_DENIED,
        "Media file must be a direct child of the configured media directory",
      );
    }
    const directoryStat = await lstat(this.directory);
    if (
      !directoryStat.isDirectory() ||
      directoryStat.isSymbolicLink() ||
      (directoryStat.mode & 0o077) !== 0 ||
      (typeof process.getuid === "function" && directoryStat.uid !== process.getuid())
    ) {
      throw new AppError(
        ERROR_CODES.PERMISSION_DENIED,
        "Media directory must be private and owned by the current user",
      );
    }
    let handle: FileHandle | undefined;
    try {
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = await handle.stat();
      if (
        !stat.isFile() ||
        (typeof process.getuid === "function" && stat.uid !== process.getuid()) ||
        (stat.mode & 0o077) !== 0
      ) {
        throw new AppError(
          ERROR_CODES.PERMISSION_DENIED,
          "Media file must be a private, owned regular file",
        );
      }
      if (stat.size < 1 || stat.size > MAX_BYTES) {
        throw new AppError(
          ERROR_CODES.UNSUPPORTED,
          "Media file is empty or exceeds the 10 MiB limit",
        );
      }
      const bytes = await handle.readFile();
      if (bytes.length !== stat.size || bytes.length > MAX_BYTES) {
        throw new AppError(ERROR_CODES.CONFLICT, "Media file changed while being inspected");
      }
      const format = formats.find((candidate) => candidate.signature(bytes));
      if (!format)
        throw new AppError(ERROR_CODES.UNSUPPORTED, "Media content signature is unsupported");
      const fileName = basename(path);
      if (!fileName || fileName.length > 255)
        throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid media filename");
      return {
        path,
        fileName,
        mime: format.mime,
        sizeBytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes,
      };
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Unable to safely read the selected media file");
    } finally {
      await handle?.close();
    }
  }

  /** Reuses the same private-directory, signature and digest checks for other approved actions. */
  inspectLocalFile(pathInput: string) {
    return this.readConfined(pathInput);
  }

  async prepare(recipient: string, filePath: string, caption = "") {
    if (
      !recipientPattern.test(recipient) ||
      Buffer.byteLength(filePath, "utf8") > 4096 ||
      Buffer.byteLength(caption, "utf8") > 4096
    ) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid media recipient, path or caption");
    }
    const file = await this.readConfined(filePath);
    const action = sendMediaActionSchema.parse({
      action: "send_media",
      recipient,
      payload: {
        filePath: file.path,
        fileName: file.fileName,
        mime: file.mime,
        sizeBytes: file.sizeBytes,
        sha256: file.sha256,
        caption,
      },
    });
    const approval = this.gate.prepare(action);
    return {
      approval,
      action,
      instruction:
        "Use execute to review recipient, local filename, format, size and caption in-app, or approve in the trusted CLI. Approval is single-use; preparation does not send.",
    };
  }

  async prepareAudio(recipient: string, filePath: string) {
    if (!recipientPattern.test(recipient) || Buffer.byteLength(filePath, "utf8") > 4096) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid audio recipient or file path");
    }
    const file = await this.readConfined(filePath);
    if (file.mime !== "audio/ogg" || !file.fileName.toLowerCase().endsWith(".ogg")) {
      throw new AppError(
        ERROR_CODES.UNSUPPORTED,
        "Voice-note sends require an Ogg audio file with an .ogg filename",
      );
    }
    const action = sendAudioActionSchema.parse({
      action: "send_audio",
      recipient,
      payload: {
        filePath: file.path,
        fileName: file.fileName,
        mime: file.mime,
        sizeBytes: file.sizeBytes,
        sha256: file.sha256,
        ptt: true,
      },
    });
    const approval = this.gate.prepare(action);
    return {
      approval,
      action,
      instruction:
        "Use execute to review recipient, Ogg file, size and voice-note/PTT mode in-app, or approve in the trusted CLI. Approval is single-use; preparation does not send.",
    };
  }

  private audit(id: string, action: string, event: string) {
    this.repo.db
      .query(
        "INSERT INTO action_approval_audit(approval_id,account_id,action,event,occurred_at_ms) VALUES(?,?,?,?,?)",
      )
      .run(id, this.repo.accountId, action, event, this.now());
  }

  async execute(id: string, input: unknown) {
    const actionKind =
      input !== null && typeof input === "object" && "action" in input
        ? (input as { action?: unknown }).action
        : undefined;
    const parsed =
      actionKind === "send_audio"
        ? sendAudioActionSchema.safeParse(input)
        : sendMediaActionSchema.safeParse(input);
    if (!parsed.success) throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid media send action");
    if (!this.sender.canSend())
      throw new AppError(ERROR_CODES.UNAVAILABLE, "WhatsApp connection is not open");
    const before = await this.readConfined(parsed.data.payload.filePath);
    if (
      before.fileName !== parsed.data.payload.fileName ||
      before.mime !== parsed.data.payload.mime ||
      before.sizeBytes !== parsed.data.payload.sizeBytes ||
      before.sha256 !== parsed.data.payload.sha256
    ) {
      throw new AppError(
        ERROR_CODES.APPROVAL_MISMATCH,
        "Media file changed since approval preparation",
      );
    }
    const action =
      parsed.data.action === "send_audio"
        ? sendAudioActionSchema.parse(this.gate.consume(id, parsed.data))
        : sendMediaActionSchema.parse(this.gate.consume(id, parsed.data));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const dispatch = this.sender.sendMedia(action.recipient, {
        mime: before.mime,
        bytes: before.bytes,
        fileName: action.payload.fileName,
        caption: "caption" in action.payload ? action.payload.caption : "",
        ...(action.action === "send_audio" ? { ptt: true } : {}),
      });
      const messageId = await Promise.race([
        dispatch,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("timeout")), this.timeoutMs);
        }),
      ]);
      if (!messageId) throw new Error("missing message ID");
      this.audit(id, action.action, "submitted");
      return {
        status: "submitted",
        messageId,
        delivery: "unknown",
        warning: "Submission does not establish delivery or read status.",
      };
    } catch {
      try {
        this.audit(id, action.action, "ambiguous");
      } catch {
        /* consumed approval remains durable */
      }
      throw new AppError(
        ERROR_CODES.AMBIGUOUS_SEND,
        "Media send outcome is unknown. Do not retry automatically; inspect WhatsApp first.",
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
