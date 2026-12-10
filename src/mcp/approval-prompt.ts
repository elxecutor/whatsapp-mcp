import { ApprovalGate } from "../core/approvals";
import type { WhatsAppRepository } from "../storage/repository";

type PromptResult = {
  action: "accept" | "decline" | "cancel";
  content?: Record<string, unknown> | undefined;
};

/** Only a trusted client UI may supply the response; never expose a self-approval tool. */
export async function promptApproval(
  repository: WhatsAppRepository,
  id: string,
  prompt: (message: string) => Promise<PromptResult>,
): Promise<"approved" | "rejected" | "cancelled" | "unchanged"> {
  const gate = new ApprovalGate(repository);
  const review = gate.review(id);
  if (review.state !== "pending") return "unchanged";
  const message = [
    "Review this WhatsApp action. Approving may cause an external change.",
    JSON.stringify(
      {
        account: review.accountId,
        action: review.action,
        recipient: review.recipient,
        payload: review.payload,
        expiresAt: review.expiresAt,
      },
      null,
      2,
    ),
  ].join("\n\n");
  const result = await prompt(message);
  if (result.action === "accept" && result.content?.approve === true) {
    gate.decide(id, review.digest, "approve");
    return "approved";
  } else if (result.action === "decline") {
    gate.decide(id, review.digest, "reject");
    return "rejected";
  }
  return "cancelled";
}
