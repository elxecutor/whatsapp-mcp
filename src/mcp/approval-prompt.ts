import { ApprovalGate } from "../core/approvals";
import type { WhatsAppRepository } from "../storage/repository";

type PromptResult = {
  action: "accept" | "decline" | "cancel";
  content?: Record<string, unknown> | undefined;
};

function label(key: string): string {
  const words = key.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function describe(value: unknown, prefix: string, lines: string[]): void {
  if (Array.isArray(value)) {
    if (!value.length) lines.push(`${prefix}: (none)`);
    for (const [index, item] of value.entries()) describe(item, `${prefix} ${index + 1}`, lines);
  } else if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    if (!entries.length) lines.push(`${prefix}: (empty)`);
    for (const [key, item] of entries) describe(item, `${prefix} › ${label(key)}`, lines);
  } else {
    // Escape control characters so message contents cannot impersonate labels.
    lines.push(`${prefix}: ${typeof value === "string" ? JSON.stringify(value) : String(value)}`);
  }
}

/** Only a trusted client UI may supply the response; never expose a self-approval tool. */
export async function promptApproval(
  repository: WhatsAppRepository,
  id: string,
  prompt: (message: string) => Promise<PromptResult>,
): Promise<"approved" | "rejected" | "cancelled" | "unchanged"> {
  const gate = new ApprovalGate(repository);
  const review = gate.review(id);
  if (review.state !== "pending") return "unchanged";
  const lines = [
    "Review this WhatsApp action. Approving may cause an external change.",
    `Account: ${JSON.stringify(review.accountId)}`,
    `Linked account: ${JSON.stringify(review.accountIdentity)}`,
    `Action: ${label(review.action)}`,
    `To: ${JSON.stringify(review.recipient)}`,
  ];
  for (const [key, value] of Object.entries(review.payload)) describe(value, label(key), lines);
  lines.push(`Expires: ${review.expiresAt}`);
  const message = lines.join("\n");
  const result = await prompt(message);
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
