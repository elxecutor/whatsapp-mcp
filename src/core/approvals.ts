import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { WhatsAppRepository } from "../storage/repository";
import { AppError, ERROR_CODES } from "./errors";

const MAX_LIFETIME_MS = 5 * 60_000;
const DEFAULT_LIFETIME_MS = 2 * 60_000;
const MAX_PAYLOAD_BYTES = 32_768;
const actionSchema = z.enum([
  "send_message",
  "send_media",
  "send_audio",
  "publish_status",
  "reply",
  "forward",
  "edit",
  "delete",
  "reaction",
  "add_members",
  "remove_members",
  "create_group",
  "archive_chat",
  "unarchive_chat",
  "mute_chat",
]);
// JIDs are accepted verbatim, not translated from phone numbers or mapped between LIDs and PNs.
const recipientSchema = z
  .string()
  .min(3)
  .max(255)
  .regex(/^(?:[a-zA-Z0-9_.:-]+@(s\.whatsapp\.net|g\.us|lid)|status@broadcast)$/);
const inputSchema = z.strictObject({
  action: actionSchema,
  recipient: recipientSchema,
  payload: z.record(z.string().min(1).max(128), z.json()),
});
export type ApprovalAction = z.infer<typeof inputSchema>;

type Row = {
  id: string;
  account_id: string;
  account_identity: string;
  action: string;
  recipient: string;
  payload_json: string;
  digest: string;
  state: "pending" | "approved" | "rejected" | "consumed";
  created_at_ms: number;
  expires_at_ms: number;
};

/** Deterministic JSON for exact payload binding; object property order is immaterial. */
function canonical(value: z.infer<ReturnType<typeof z.json>>): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => {
      const item = value[key];
      if (item === undefined) throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid JSON payload");
      return `${JSON.stringify(key)}:${canonical(item)}`;
    })
    .join(",")}}`;
}

function parseAction(input: unknown): ApprovalAction {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid approval action");
  const encoded = canonical(parsed.data.payload);
  if (Buffer.byteLength(encoded, "utf8") > MAX_PAYLOAD_BYTES) {
    throw new AppError(ERROR_CODES.INVALID_INPUT, "Approval payload exceeds size limit");
  }
  return parsed.data;
}

function digest(
  accountId: string,
  identity: string,
  action: ApprovalAction,
  id: string,
  created: number,
  expires: number,
): string {
  return createHash("sha256")
    .update(
      canonical({
        version: 1,
        id,
        created,
        expires,
        accountId,
        identity,
        action: action.action,
        recipient: action.recipient,
        payload: action.payload,
      }),
    )
    .digest("hex");
}

/** Database gate only: calling consume never performs or retries a WhatsApp action. */
export class ApprovalGate {
  constructor(
    private readonly repo: WhatsAppRepository,
    private readonly now: () => number = Date.now,
  ) {}

  private identity(): string {
    const identity = this.repo.getIdentity().meJid;
    if (!identity)
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Linked account identity is unavailable");
    return identity;
  }

  private find(id: string): Row {
    const row = this.repo.db
      .query("SELECT * FROM action_approvals WHERE id=? AND account_id=?")
      .get(id, this.repo.accountId) as Row | null;
    if (!row) throw new AppError(ERROR_CODES.NOT_FOUND, "Approval request not found");
    return row;
  }

  private checked(row: Row): ApprovalAction {
    if (row.account_identity !== this.identity())
      throw new AppError(ERROR_CODES.APPROVAL_MISMATCH, "Linked account changed");
    let payload: unknown;
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      throw new AppError(ERROR_CODES.APPROVAL_MISMATCH, "Stored approval payload is invalid");
    }
    const action = parseAction({ action: row.action, recipient: row.recipient, payload });
    if (
      digest(
        row.account_id,
        row.account_identity,
        action,
        row.id,
        row.created_at_ms,
        row.expires_at_ms,
      ) !== row.digest
    ) {
      throw new AppError(
        ERROR_CODES.APPROVAL_MISMATCH,
        "Stored approval does not match its binding",
      );
    }
    return action;
  }

  private checkExpiry(row: Row): void {
    if (this.now() >= row.expires_at_ms)
      throw new AppError(ERROR_CODES.APPROVAL_EXPIRED, "Approval expired");
  }

  private audit(row: Pick<Row, "id" | "account_id" | "action">, event: string): void {
    this.repo.db
      .query(
        "INSERT INTO action_approval_audit(approval_id,account_id,action,event,occurred_at_ms) VALUES(?,?,?,?,?)",
      )
      .run(row.id, row.account_id, row.action, event, this.now());
  }

  prepare(input: unknown, lifetimeMs = DEFAULT_LIFETIME_MS) {
    if (!Number.isInteger(lifetimeMs) || lifetimeMs < 1 || lifetimeMs > MAX_LIFETIME_MS) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid approval lifetime");
    }
    const action = parseAction(input);
    const identity = this.identity();
    const id = randomUUID();
    const created = this.now();
    const binding = digest(
      this.repo.accountId,
      identity,
      action,
      id,
      created,
      created + lifetimeMs,
    );
    this.repo.db
      .transaction(() => {
        this.repo.db
          .query(
            `INSERT INTO action_approvals(id,account_id,account_identity,action,recipient,payload_json,digest,state,created_at_ms,expires_at_ms)
         VALUES(?,?,?,?,?,?,?,'pending',?,?)`,
          )
          .run(
            id,
            this.repo.accountId,
            identity,
            action.action,
            action.recipient,
            canonical(action.payload),
            binding,
            created,
            created + lifetimeMs,
          );
        this.audit({ id, account_id: this.repo.accountId, action: action.action }, "prepared");
      })
      .immediate();
    return { id, digest: binding, expiresAt: new Date(created + lifetimeMs).toISOString() };
  }

  /** For a trusted local display only. Payloads are sensitive and untrusted. */
  review(id: string) {
    const row = this.find(id);
    this.checkExpiry(row);
    const action = this.checked(row);
    return {
      id: row.id,
      accountId: row.account_id,
      accountIdentity: row.account_identity,
      ...action,
      digest: row.digest,
      expiresAt: new Date(row.expires_at_ms).toISOString(),
      state: row.state,
    };
  }

  /** Must only be called by a trusted user interaction, never by an MCP tool. */
  decide(id: string, reviewedDigest: string, decision: "approve" | "reject"): void {
    this.repo.db
      .transaction(() => {
        const row = this.find(id);
        this.checkExpiry(row);
        this.checked(row);
        if (row.state !== "pending")
          throw new AppError(ERROR_CODES.CONFLICT, "Approval is no longer pending");
        if (row.digest !== reviewedDigest)
          throw new AppError(ERROR_CODES.APPROVAL_MISMATCH, "Approval changed since review");
        const state = decision === "approve" ? "approved" : "rejected";
        this.repo.db
          .query(
            "UPDATE action_approvals SET state=?, decided_at_ms=? WHERE id=? AND state='pending'",
          )
          .run(state, this.now(), row.id);
        this.audit(row, state);
      })
      .immediate();
  }

  /** Atomically spend an approval before dispatch. A crash or ambiguous send must not be retried. */
  consume(id: string, expected: unknown): ApprovalAction {
    return this.repo.db
      .transaction(() => {
        const row = this.find(id);
        this.checkExpiry(row);
        const stored = this.checked(row);
        const action = parseAction(expected);
        if (
          digest(
            this.repo.accountId,
            this.identity(),
            action,
            row.id,
            row.created_at_ms,
            row.expires_at_ms,
          ) !== row.digest
        ) {
          throw new AppError(ERROR_CODES.APPROVAL_MISMATCH, "Action does not match the approval");
        }
        if (row.state === "consumed")
          throw new AppError(ERROR_CODES.APPROVAL_REPLAYED, "Approval already consumed");
        if (row.state === "rejected")
          throw new AppError(ERROR_CODES.PERMISSION_DENIED, "Approval was rejected");
        if (row.state !== "approved")
          throw new AppError(ERROR_CODES.APPROVAL_REQUIRED, "Local approval is required");
        const result = this.repo.db
          .query(
            "UPDATE action_approvals SET state='consumed',consumed_at_ms=? WHERE id=? AND state='approved'",
          )
          .run(this.now(), row.id);
        if (result.changes !== 1)
          throw new AppError(ERROR_CODES.APPROVAL_REPLAYED, "Approval already consumed");
        this.audit(row, "consumed");
        return stored;
      })
      .immediate();
  }
}
