import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { ApprovalGate } from "../core/approvals";
import { containsSensitiveMessageFields } from "../core/sensitive-message";
import type { WhatsAppRepository } from "../storage/repository";

export async function runApprovalCommand(repository: WhatsAppRepository, args: string[]) {
  if (!stdin.isTTY || !stdout.isTTY || args.length !== 1 || !args[0]) {
    throw new Error(
      "Approval requires one request ID and an interactive terminal; no --yes option is accepted.",
    );
  }
  const gate = new ApprovalGate(repository);
  const request = gate.review(args[0]);
  if (request.state !== "pending") throw new Error("Approval is no longer pending.");
  // Older pending requests may embed raw source snapshots in the payload.
  // Never print their private protocol fields, even to a local terminal.
  for (const field of ["quotedJson", "sourceJson", "originalJson"]) {
    const snapshot = request.payload[field];
    if (typeof snapshot !== "string") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(snapshot);
    } catch {
      throw new Error("Stored source snapshot is malformed; prepare the action again.");
    }
    if (containsSensitiveMessageFields(parsed)) {
      throw new Error(
        "Stored source contains private protocol fields and cannot be reviewed safely; prepare the action again after it is supported.",
      );
    }
  }
  // Escape non-ASCII as well as JSON control characters, so untrusted
  // bidirectional text cannot visually reorder the approval prompt.
  console.log(
    JSON.stringify(request, null, 2).replace(
      /[\u007f-\uffff]/g,
      (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
    ),
  );
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const answer = await rl.question(
      "Type APPROVE to approve this exact action, or REJECT to reject it: ",
    );
    if (answer !== "APPROVE" && answer !== "REJECT") {
      console.error("No decision recorded.");
      process.exitCode = 1;
      return;
    }
    gate.decide(request.id, request.digest, answer === "APPROVE" ? "approve" : "reject");
    console.log(answer === "APPROVE" ? "Approved once." : "Rejected.");
  } finally {
    rl.close();
  }
}
