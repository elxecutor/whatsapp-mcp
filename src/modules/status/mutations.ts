import { z } from "zod";
import { ApprovalGate } from "../../core/approvals";
import { AppError, ERROR_CODES } from "../../core/errors";
import type { WhatsAppRepository } from "../../storage/repository";

const directJid = z
  .string()
  .min(3)
  .max(255)
  .regex(/^[a-zA-Z0-9_.:-]+@(s\.whatsapp\.net|lid)$/);
export const publishStatusActionSchema = z.strictObject({
  action: z.literal("publish_status"),
  recipient: z.literal("status@broadcast"),
  payload: z.strictObject({
    type: z.literal("text"),
    text: z.string().min(1).max(4096),
    audienceJids: z
      .array(directJid)
      .min(1)
      .max(100)
      .refine((jids) => new Set(jids).size === jids.length, "Audience JIDs must be unique"),
  }),
});
export type PublishStatusAction = z.infer<typeof publishStatusActionSchema>;

export interface StatusPublisher {
  canPublishStatus(): boolean;
  publishTextStatus(text: string, audienceJids: string[]): Promise<string | undefined>;
}

export class StatusMutations {
  private readonly gate: ApprovalGate;
  constructor(
    private readonly repo: WhatsAppRepository,
    private readonly publisher: StatusPublisher,
    private readonly timeoutMs = 30_000,
    private readonly now: () => number = Date.now,
  ) {
    this.gate = new ApprovalGate(repo, now);
  }

  preparePublish(text: string, audienceJids: string[]) {
    if (!text.trim() || Buffer.byteLength(text, "utf8") > 4096) {
      throw new AppError(
        ERROR_CODES.INVALID_INPUT,
        "Status text cannot be blank or exceed 4 KiB of UTF-8",
      );
    }
    const parsed = publishStatusActionSchema.safeParse({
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
        "This publishes a WhatsApp status to the exact listed audience. Review the text and every JID in the trusted local CLI; preparation does not publish.",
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
    const action = publishStatusActionSchema.parse(this.gate.consume(id, parsed.data));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const messageId = await Promise.race([
        this.publisher.publishTextStatus(action.payload.text, action.payload.audienceJids),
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
