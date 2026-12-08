import { z } from "zod";
import { ApprovalGate } from "../../core/approvals";
import { AppError, ERROR_CODES } from "../../core/errors";
import type { WhatsAppRepository } from "../../storage/repository";

const recipient = z
  .string()
  .min(3)
  .max(255)
  .regex(/^[a-zA-Z0-9_.:-]+@(s\.whatsapp\.net|g\.us|lid)$/);
const text = z
  .string()
  .min(1)
  .refine((v) => Buffer.byteLength(v, "utf8") <= 4096, "Text exceeds 4096 bytes");
export const sendActionSchema = z.strictObject({
  action: z.literal("send_message"),
  recipient,
  payload: z.strictObject({ text }),
});
export type SendAction = z.infer<typeof sendActionSchema>;

export interface TextSender {
  canSend(): boolean;
  sendText(recipient: string, text: string): Promise<string | undefined>;
}

export class MessagingMutations {
  private readonly gate: ApprovalGate;
  constructor(
    private readonly repo: WhatsAppRepository,
    private readonly sender: TextSender,
    private readonly timeoutMs = 20_000,
  ) {
    this.gate = new ApprovalGate(repo);
  }

  prepareSend(recipient: string, text: string) {
    const parsed = sendActionSchema.safeParse({
      action: "send_message",
      recipient,
      payload: { text },
    });
    if (!parsed.success)
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid recipient or message text");
    const approval = this.gate.prepare(parsed.data);
    return {
      approval,
      action: parsed.data,
      instruction: "Review and approve in the local CLI; preparation does not send.",
    };
  }

  private outcome(id: string, event: "submitted" | "ambiguous"): void {
    this.repo.db
      .query(
        "INSERT INTO action_approval_audit(approval_id,account_id,action,event,occurred_at_ms) VALUES(?,?,'send_message',?,?)",
      )
      .run(id, this.repo.accountId, event, Date.now());
  }

  async execute(id: string, input: unknown) {
    const parsed = sendActionSchema.safeParse(input);
    if (!parsed.success) throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid send action");
    if (!this.sender.canSend())
      throw new AppError(ERROR_CODES.UNAVAILABLE, "WhatsApp connection is not open");
    // The transaction commits before dispatch: even a process crash cannot cause an automatic retry.
    const approved = this.gate.consume(id, parsed.data);
    const action = sendActionSchema.parse(approved);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const messageId = await Promise.race([
        this.sender.sendText(action.recipient, action.payload.text),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("dispatch timeout")), this.timeoutMs);
        }),
      ]);
      if (!messageId) throw new Error("send returned no message ID");
      this.outcome(id, "submitted");
      return {
        status: "submitted",
        messageId,
        delivery: "unknown",
        warning: "Submission does not establish delivery or read status.",
      };
    } catch {
      try {
        this.outcome(id, "ambiguous");
      } catch {
        /* Consumed remains durable if audit fails. */
      }
      throw new AppError(
        ERROR_CODES.AMBIGUOUS_SEND,
        "Send outcome is unknown. Do not retry automatically; inspect WhatsApp before taking further action.",
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
