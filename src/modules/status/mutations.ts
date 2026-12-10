import { z } from "zod";
import { ApprovalGate } from "../../core/approvals";
import { AppError, ERROR_CODES } from "../../core/errors";
import type { WhatsAppRepository } from "../../storage/repository";

const directJid = z
  .string()
  .min(3)
  .max(255)
  .regex(/^[a-zA-Z0-9_.:-]+@(s\.whatsapp\.net|lid)$/);
const audienceSchema = z
  .array(directJid)
  .min(1)
  .max(100)
  .refine((jids) => new Set(jids).size === jids.length, "Audience JIDs must be unique");
const textStatusActionSchema = z.strictObject({
  action: z.literal("publish_status"),
  recipient: z.literal("status@broadcast"),
  payload: z.strictObject({
    type: z.literal("text"),
    text: z.string().min(1).max(4096),
    audienceJids: audienceSchema,
  }),
});
const mediaStatusActionSchema = z
  .strictObject({
    action: z.literal("publish_status"),
    recipient: z.literal("status@broadcast"),
    payload: z.strictObject({
      type: z.enum(["image", "video"]),
      filePath: z.string().min(1).max(4096),
      fileName: z.string().min(1).max(255),
      mime: z.enum(["image/jpeg", "image/png", "video/mp4"]),
      sizeBytes: z
        .number()
        .int()
        .positive()
        .max(10 * 1024 * 1024),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      caption: z.string().max(4096),
      audienceJids: audienceSchema,
    }),
  })
  .refine(
    ({ payload }) =>
      payload.type === "image"
        ? payload.mime === "image/jpeg" || payload.mime === "image/png"
        : payload.mime === "video/mp4",
    "Media MIME type must match the status content type",
  );
export const publishStatusActionSchema = z.union([textStatusActionSchema, mediaStatusActionSchema]);
export type PublishStatusAction = z.infer<typeof publishStatusActionSchema>;

export interface StatusPublisher {
  canPublishStatus(): boolean;
  publishTextStatus(text: string, audienceJids: string[]): Promise<string | undefined>;
  publishMediaStatus(
    type: "image" | "video",
    bytes: Buffer,
    mime: string,
    caption: string,
    audienceJids: string[],
  ): Promise<string | undefined>;
}

export interface StatusMediaInspector {
  inspectLocalFile(path: string): Promise<{
    path: string;
    fileName: string;
    mime: string;
    sizeBytes: number;
    sha256: string;
    bytes: Buffer;
  }>;
}

type StatusMutationOptions = {
  readonly mediaInspector?: StatusMediaInspector;
  readonly timeoutMs?: number;
  readonly now?: () => number;
};

export class StatusMutations {
  private readonly gate: ApprovalGate;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  constructor(
    private readonly repo: WhatsAppRepository,
    private readonly publisher: StatusPublisher,
    private readonly options: StatusMutationOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.now = options.now ?? Date.now;
    this.gate = new ApprovalGate(repo, this.now);
  }

  preparePublish(text: string, audienceJids: string[]) {
    if (!text.trim() || Buffer.byteLength(text, "utf8") > 4096) {
      throw new AppError(
        ERROR_CODES.INVALID_INPUT,
        "Status text cannot be blank or exceed 4 KiB of UTF-8",
      );
    }
    const parsed = textStatusActionSchema.safeParse({
      action: "publish_status",
      recipient: "status@broadcast",
      payload: { type: "text", text, audienceJids },
    });
    if (!parsed.success) {
      throw new AppError(
        ERROR_CODES.INVALID_INPUT,
        "Invalid text status or audience; provide 1–100 unique direct JIDs",
      );
    }
    return {
      approval: this.gate.prepare(parsed.data),
      action: parsed.data,
      instruction:
        "This publishes a WhatsApp status to the exact listed audience. Use execute to review the text and every JID in-app, or approve in the trusted local CLI; preparation does not publish.",
    };
  }

  async preparePublishMedia(
    type: "image" | "video",
    filePath: string,
    caption: string,
    audienceJids: string[],
  ) {
    if (Buffer.byteLength(filePath, "utf8") > 4096 || Buffer.byteLength(caption, "utf8") > 4096) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Status media path or caption exceeds limits");
    }
    if (!this.options.mediaInspector) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Status media validation is unavailable");
    }
    const file = await this.options.mediaInspector.inspectLocalFile(filePath);
    const expectedMime = type === "video" ? "video/mp4" : file.mime;
    if (
      (type === "image" && !["image/jpeg", "image/png"].includes(file.mime)) ||
      (type === "video" && file.mime !== "video/mp4")
    ) {
      throw new AppError(
        ERROR_CODES.UNSUPPORTED,
        "Status media must be JPEG/PNG image or MP4 video",
      );
    }
    const parsed = mediaStatusActionSchema.safeParse({
      action: "publish_status",
      recipient: "status@broadcast",
      payload: {
        type,
        filePath: file.path,
        fileName: file.fileName,
        mime: expectedMime,
        sizeBytes: file.sizeBytes,
        sha256: file.sha256,
        caption,
        audienceJids,
      },
    });
    if (!parsed.success) {
      throw new AppError(
        ERROR_CODES.INVALID_INPUT,
        "Invalid status media or audience; provide 1–100 unique direct JIDs",
      );
    }
    return {
      approval: this.gate.prepare(parsed.data),
      action: parsed.data,
      instruction:
        "This publishes the exact image/video status to the listed audience. Use execute to review the media metadata, caption and every JID in-app, or approve in the trusted local CLI; preparation does not publish.",
    };
  }

  async executePublish(id: string, input: unknown) {
    const parsed = publishStatusActionSchema.safeParse(input);
    if (!parsed.success) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid approved status publication");
    }
    if (!this.publisher.canPublishStatus()) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "WhatsApp status publishing is unavailable");
    }
    let mediaBytes: Buffer | undefined;
    if (parsed.data.payload.type !== "text") {
      if (!this.options.mediaInspector) {
        throw new AppError(ERROR_CODES.UNAVAILABLE, "Status media validation is unavailable");
      }
      const file = await this.options.mediaInspector.inspectLocalFile(parsed.data.payload.filePath);
      if (
        file.path !== parsed.data.payload.filePath ||
        file.fileName !== parsed.data.payload.fileName ||
        file.mime !== parsed.data.payload.mime ||
        file.sizeBytes !== parsed.data.payload.sizeBytes ||
        file.sha256 !== parsed.data.payload.sha256
      ) {
        throw new AppError(
          ERROR_CODES.APPROVAL_MISMATCH,
          "Status media changed since approval preparation",
        );
      }
      mediaBytes = file.bytes;
    }
    const action = publishStatusActionSchema.parse(this.gate.consume(id, parsed.data));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const dispatch =
        action.payload.type === "text"
          ? this.publisher.publishTextStatus(action.payload.text, action.payload.audienceJids)
          : this.publisher.publishMediaStatus(
              action.payload.type,
              mediaBytes as Buffer,
              action.payload.mime,
              action.payload.caption,
              action.payload.audienceJids,
            );
      const messageId = await Promise.race([
        dispatch,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("status dispatch timeout")), this.timeoutMs);
        }),
      ]);
      if (!messageId) throw new Error("missing status message ID");
      this.audit(id, "submitted");
      return {
        status: "submitted",
        messageId,
        audienceCount: action.payload.audienceJids.length,
        statusType: action.payload.type,
        delivery: "unknown",
        warning:
          "Status publication was submitted once to the exact approved audience. Delivery, visibility and expiry are not independently confirmed.",
      };
    } catch {
      try {
        this.audit(id, "ambiguous");
      } catch {
        /* approval remains consumed */
      }
      throw new AppError(
        ERROR_CODES.AMBIGUOUS_SEND,
        "Status publication outcome is unknown. Do not retry automatically; inspect WhatsApp first.",
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private audit(id: string, event: string): void {
    this.repo.db
      .query(
        "INSERT INTO action_approval_audit(approval_id,account_id,action,event,occurred_at_ms) VALUES(?,?,?,?,?)",
      )
      .run(id, this.repo.accountId, "publish_status", event, this.now());
  }
}
