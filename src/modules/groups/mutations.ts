import type { GroupMetadata } from "@whiskeysockets/baileys";
import { z } from "zod";
import { ApprovalGate } from "../../core/approvals";
import { AppError, ERROR_CODES } from "../../core/errors";
import type { WhatsAppRepository } from "../../storage/repository";

const group = z.string().regex(/^[0-9-]{1,240}@g\.us$/);
const participant = z
  .string()
  .max(255)
  .regex(/^[a-zA-Z0-9_.:-]+@(s\.whatsapp\.net|lid)$/);
const participants = z
  .array(participant)
  .min(1)
  .max(10)
  .refine((ids) => new Set(ids).size === ids.length);
function reportedStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const output = "output" in error ? error.output : undefined;
  const candidate =
    output && typeof output === "object" && "statusCode" in output
      ? output.statusCode
      : "statusCode" in error
        ? error.statusCode
        : undefined;
  return typeof candidate === "number" &&
    Number.isInteger(candidate) &&
    candidate >= 100 &&
    candidate <= 599
    ? candidate
    : undefined;
}
export const groupMutationActionSchema = z.strictObject({
  action: z.enum(["add_members", "remove_members"]),
  recipient: group,
  payload: z.strictObject({ participants }),
});
export type GroupMutationAction = z.infer<typeof groupMutationActionSchema>;
export const groupCreateActionSchema = z.strictObject({
  action: z.literal("create_group"),
  recipient: participant,
  payload: z.strictObject({
    subject: z
      .string()
      .min(1)
      .refine((v) => v.trim().length > 0 && Buffer.byteLength(v, "utf8") <= 100),
    participants,
  }),
});

export interface GroupParticipantMutator {
  canUpdateGroupParticipants(): boolean;
  updateGroupParticipants(
    jid: string,
    participants: string[],
    action: "add" | "remove",
  ): Promise<Array<{ status: string; jid: string | undefined }>>;
  canCreateGroup?(): boolean;
  createGroup?(subject: string, participants: string[]): Promise<GroupMetadata>;
}

export class GroupMutations {
  private readonly gate: ApprovalGate;
  constructor(
    private readonly repo: WhatsAppRepository,
    private readonly mutator?: GroupParticipantMutator,
    private readonly timeoutMs = 20_000,
  ) {
    this.gate = new ApprovalGate(repo);
  }

  private knownGroup(jid: string): void {
    if (
      !this.repo.db
        .query("SELECT 1 FROM chats WHERE account_id=? AND jid=?")
        .get(this.repo.accountId, jid)
    ) {
      throw new AppError(ERROR_CODES.NOT_FOUND, "Group is not present in local account data");
    }
  }

  prepare(action: "add_members" | "remove_members", recipient: string, members: string[]) {
    const parsed = groupMutationActionSchema.safeParse({
      action,
      recipient,
      payload: { participants: members },
    });
    if (!parsed.success)
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid group or participant IDs");
    this.knownGroup(recipient);
    return {
      approval: this.gate.prepare(parsed.data),
      action: parsed.data,
      instruction:
        "Use execute to review the exact group, action and participant IDs in-app, or approve in the local CLI; preparation does not change the group.",
    };
  }

  prepareCreate(subject: string, members: string[]) {
    const identity = this.repo.getIdentity().meJid;
    if (!identity)
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Linked account identity is unavailable");
    const parsed = groupCreateActionSchema.safeParse({
      action: "create_group",
      recipient: identity,
      payload: { subject, participants: members },
    });
    if (!parsed.success)
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid group subject or participant IDs");
    return {
      approval: this.gate.prepare(parsed.data),
      action: parsed.data,
      instruction:
        "Use execute to review the linked account, group subject and participant IDs in-app, or approve in the local CLI; preparation creates nothing.",
    };
  }

  async executeCreate(id: string, input: unknown) {
    const parsed = groupCreateActionSchema.safeParse(input);
    if (!parsed.success)
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid group creation action");
    if (parsed.data.recipient !== this.repo.getIdentity().meJid) {
      throw new AppError(ERROR_CODES.APPROVAL_MISMATCH, "Linked account changed");
    }
    if (!this.mutator?.canCreateGroup?.() || !this.mutator.createGroup) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Group creation is unavailable");
    }
    const approved = groupCreateActionSchema.parse(this.gate.consume(id, parsed.data));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let dispatchPending = true;
    try {
      const result = await Promise.race([
        this.mutator.createGroup(approved.payload.subject, approved.payload.participants),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("dispatch timeout")), this.timeoutMs);
        }),
      ]);
      dispatchPending = false;
      if (!result || !group.safeParse(result.id).success)
        throw new Error("invalid creation response");
      this.audit(id, "create_group", "submitted");
      return {
        status: "submitted",
        groupId: result.id,
        warning:
          "The returned group ID does not confirm every requested participant joined. Inspect group membership before further action.",
      };
    } catch (error) {
      try {
        this.audit(id, "create_group", "ambiguous");
      } catch {
        /* approval remains consumed */
      }
      const code = dispatchPending ? reportedStatus(error) : undefined;
      throw new AppError(
        ERROR_CODES.AMBIGUOUS_SEND,
        "Group creation outcome is unknown. Do not retry automatically; inspect WhatsApp first.",
        code === undefined ? {} : { details: { reportedStatusCode: code } },
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async execute(id: string, input: unknown) {
    const parsed = groupMutationActionSchema.safeParse(input);
    if (!parsed.success)
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid group participant action");
    this.knownGroup(parsed.data.recipient);
    if (!this.mutator?.canUpdateGroupParticipants()) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Group participant updates are unavailable");
    }
    const approved = this.gate.consume(id, parsed.data);
    const action = groupMutationActionSchema.parse(approved);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let dispatchPending = true;
    try {
      const rows = await Promise.race([
        this.mutator.updateGroupParticipants(
          action.recipient,
          action.payload.participants,
          action.action === "add_members" ? "add" : "remove",
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("dispatch timeout")), this.timeoutMs);
        }),
      ]);
      dispatchPending = false;
      if (!Array.isArray(rows) || rows.length > 100)
        throw new Error("invalid participant response");
      const results = action.payload.participants.map((jid) => {
        const matches = rows.filter((row) => row?.jid === jid);
        const status =
          matches.length === 1 &&
          typeof matches[0]?.status === "string" &&
          /^[0-9]{3}$/.test(matches[0].status)
            ? matches[0].status
            : null;
        return { jid, status };
      });
      // Baileys can report a participant using a different observed JID. Do
      // not guess whether it aliases a requested ID, but preserve bounded
      // server-reported statuses so callers can inspect the response.
      const unmatchedRows = rows.filter(
        (row) => !row?.jid || !action.payload.participants.includes(row.jid),
      );
      const unmatchedResults = unmatchedRows.slice(0, 20).map((row) => ({
        jid: row && participant.safeParse(row.jid).success ? row.jid : null,
        status:
          row && typeof row.status === "string" && /^[0-9]{3}$/.test(row.status)
            ? row.status
            : null,
      }));
      this.audit(id, action.action, "submitted");
      return {
        status: "submitted",
        results,
        unmatchedResults,
        unmatchedTruncated: unmatchedRows.length > 20,
        warning:
          "Statuses are server-reported; null means missing or inconsistent. Unmatched IDs are not assumed to identify requested participants. Inspect the group before further action.",
      };
    } catch (error) {
      try {
        this.audit(id, action.action, "ambiguous");
      } catch {
        /* approval remains consumed */
      }
      const code = dispatchPending ? reportedStatus(error) : undefined;
      throw new AppError(
        ERROR_CODES.AMBIGUOUS_SEND,
        "Group update outcome is unknown. Do not retry automatically; inspect the group first.",
        code === undefined ? {} : { details: { reportedStatusCode: code } },
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private audit(id: string, action: GroupMutationAction["action"] | "create_group", event: string) {
    this.repo.db
      .query(
        "INSERT INTO action_approval_audit(approval_id,account_id,action,event,occurred_at_ms) VALUES(?,?,?,?,?)",
      )
      .run(id, this.repo.accountId, action, event, Date.now());
  }
}
