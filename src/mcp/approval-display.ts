import type { ApprovalGate } from "../core/approvals";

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

export function formatApprovalReview(review: ReturnType<ApprovalGate["review"]>): string {
  const lines = [
    "Review this WhatsApp action. Approving may cause an external change.",
    `Account: ${JSON.stringify(review.accountId)}`,
    `Linked account: ${JSON.stringify(review.accountIdentity)}`,
    `Action: ${label(review.action)}`,
    `To: ${JSON.stringify(review.recipient)}`,
  ];
  for (const [key, value] of Object.entries(review.payload)) describe(value, label(key), lines);
  lines.push(`Expires: ${review.expiresAt}`);
  return lines.join("\n");
}
