import { ApprovalGate } from "../core/approvals";
import type { WhatsAppRepository } from "../storage/repository";
import { formatApprovalReview } from "./approval-display";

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
  const result = await prompt(formatApprovalReview(review, repository));
  if (result.action === "accept" && result.content?.decision === "approve") {
    gate.decide(id, review.digest, "approve");
    return "approved";
  } else if (
    result.action === "decline" ||
    (result.action === "accept" && result.content?.decision === "decline")
  ) {
    gate.decide(id, review.digest, "reject");
    return "rejected";
  }
  return "cancelled";
}
