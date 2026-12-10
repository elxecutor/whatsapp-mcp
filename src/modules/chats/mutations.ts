import { createHash } from "node:crypto";
import { BufferJSON, type WAMessageKey } from "@whiskeysockets/baileys";
import { z } from "zod";
import { ApprovalGate } from "../../core/approvals";
import { AppError, ERROR_CODES } from "../../core/errors";
import type { WhatsAppRepository } from "../../storage/repository";

const jid = z
  .string()
  .max(255)
  .regex(/^[a-zA-Z0-9_.:-]+@(s\.whatsapp\.net|g\.us|lid)$/);
const referenceSchema = z.strictObject({
  messageId: z.string().min(1).max(255),
  participant: z.string().max(255),
  fromMe: z.boolean(),
  timestampSeconds: z.number().int().positive().safe(),
  snapshotHash: z.string().regex(/^[0-9a-f]{64}$/),
});
export const chatArchiveActionSchema = z.strictObject({
  action: z.enum(["archive_chat", "unarchive_chat"]),
  recipient: jid,
  payload: z.strictObject({ reference: referenceSchema }),
});
export const chatMuteActionSchema = z.strictObject({
  action: z.literal("mute_chat"),
  recipient: jid,
  payload: z.strictObject({ muteUntilMs: z.number().int().positive().safe().nullable() }),
});

export interface ChatArchiveMutator {
  canArchiveChat(): boolean;
  archiveChat(
    jid: string,
    archive: boolean,
    message: { key: WAMessageKey; messageTimestamp: number },
  ): Promise<void>;
  canMuteChat?(): boolean;
  muteChat?(jid: string, muteUntilMs: number | null): Promise<void>;
}

export class ChatMutations {
  private readonly gate: ApprovalGate;
  constructor(
    private readonly repo: WhatsAppRepository,
    private readonly mutator?: ChatArchiveMutator,
    private readonly timeoutMs = 20_000,
    private readonly now: () => number = Date.now,
  ) {
    this.gate = new ApprovalGate(repo, now);
  }

  private knownChat(recipient: string) {
    if (
      !this.repo.db
        .query("SELECT 1 FROM chats WHERE account_id=? AND jid=?")
        .get(this.repo.accountId, recipient)
    ) {
      throw new AppError(ERROR_CODES.NOT_FOUND, "Chat not found in local data");
    }
  }

  private reference(recipient: string, messageId: string, participant: string) {
    this.knownChat(recipient);
    const row = this.repo.db
      .query(`
      SELECT from_me,timestamp_ms,tombstone_scope,
        CASE WHEN length(CAST(message_json AS BLOB))<=24000 THEN message_json END AS message_json
      FROM messages WHERE account_id=? AND chat_jid=? AND message_id=? AND participant_jid=?
    `)
      .get(this.repo.accountId, recipient, messageId, participant) as {
      from_me: number;
      timestamp_ms: number | null;
      tombstone_scope: string | null;
      message_json: string | null;
    } | null;
    if (!row || row.tombstone_scope || !row.message_json) {
      throw new AppError(
        ERROR_CODES.NOT_FOUND,
        "Referenced message is not available in local data",
      );
    }
    let message: { key?: WAMessageKey; messageTimestamp?: unknown };
    try {
      message = JSON.parse(row.message_json, BufferJSON.reviver);
    } catch {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Referenced message is malformed");
    }
    const key = message?.key;
    const raw = message?.messageTimestamp;
    const seconds =
      typeof raw === "number"
        ? raw
        : typeof raw === "string" && /^\d+$/.test(raw)
          ? Number(raw)
          : typeof raw === "object" &&
              raw !== null &&
              "toNumber" in raw &&
              typeof raw.toNumber === "function"
            ? raw.toNumber()
            : NaN;
    if (
      !key ||
      key.remoteJid !== recipient ||
      key.id !== messageId ||
      (key.participant ?? "") !== participant ||
      typeof key.fromMe !== "boolean" ||
      Number(key.fromMe) !== row.from_me ||
      (recipient.endsWith("@g.us") && !key.fromMe && !participant) ||
      !Number.isSafeInteger(seconds) ||
      seconds <= 0 ||
      !Number.isSafeInteger(seconds * 1000) ||
      row.timestamp_ms !== seconds * 1000 ||
      row.timestamp_ms > this.now()
    ) {
      throw new AppError(
        ERROR_CODES.UNAVAILABLE,
        "Referenced message key or timestamp is inconsistent",
      );
    }
    return {
      messageId,
      participant,
      fromMe: key.fromMe,
      timestampSeconds: seconds,
      snapshotHash: createHash("sha256").update(row.message_json).digest("hex"),
    };
  }

  private checkMuteEnd(value: number | null) {
    if (value !== null && (value <= this.now() || value > this.now() + 366 * 24 * 60 * 60_000)) {
      throw new AppError(
        ERROR_CODES.INVALID_INPUT,
        "Mute end must be in the future and within 366 days",
      );
    }
  }

  prepareMute(recipient: string, muteUntilMs: number | null) {
    const parsed = chatMuteActionSchema.safeParse({
      action: "mute_chat",
      recipient,
      payload: { muteUntilMs },
    });
    if (!parsed.success) throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid chat or mute end");
    this.knownChat(recipient);
    this.checkMuteEnd(muteUntilMs);
    return {
      approval: this.gate.prepare(parsed.data),
      action: parsed.data,
      instruction:
        muteUntilMs === null
          ? "Use execute to review unmuting this exact chat in-app, or approve in the local CLI; preparation makes no change."
          : `Use execute to review muting this exact chat until ${new Date(muteUntilMs).toISOString()} in-app, or approve in the local CLI; preparation makes no change.`,
    };
  }

  async executeMute(id: string, input: unknown) {
    const parsed = chatMuteActionSchema.safeParse(input);
    if (!parsed.success) throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid chat mute action");
    this.knownChat(parsed.data.recipient);
    this.checkMuteEnd(parsed.data.payload.muteUntilMs);
    if (!this.mutator?.canMuteChat?.() || !this.mutator.muteChat) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Chat mute is unavailable");
    }
    const approved = chatMuteActionSchema.parse(this.gate.consume(id, parsed.data));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.mutator.muteChat(approved.recipient, approved.payload.muteUntilMs),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("dispatch timeout")), this.timeoutMs);
        }),
      ]);
      this.audit(id, "mute_chat", "submitted");
      return {
        status: "submitted",
        warning:
          "Mute patch was accepted; the resulting state and expiration are not independently confirmed.",
      };
    } catch {
      try {
        this.audit(id, "mute_chat", "ambiguous");
      } catch {
        /* approval remains consumed */
      }
      throw new AppError(
        ERROR_CODES.AMBIGUOUS_SEND,
        "Chat mute outcome is unknown. Do not retry automatically; inspect WhatsApp first.",
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  prepare(
    action: "archive_chat" | "unarchive_chat",
    recipient: string,
    messageId: string,
    participant: string,
  ) {
    const input = z
      .strictObject({
        recipient: jid,
        messageId: z.string().min(1).max(255),
        participant: z.string().max(255),
      })
      .safeParse({ recipient, messageId, participant });
    if (!input.success)
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid archive chat reference");
    const result = chatArchiveActionSchema.parse({
      action,
      recipient,
      payload: { reference: this.reference(recipient, messageId, participant) },
    });
    return {
      approval: this.gate.prepare(result),
      action: result,
      instruction:
        "Use execute to review the chat, archive action and exact message range reference in-app, or approve in the local CLI. Synced history may be incomplete; this reference is not guaranteed to be the latest WhatsApp message.",
    };
  }

  async execute(id: string, input: unknown) {
    const parsed = chatArchiveActionSchema.safeParse(input);
    if (!parsed.success)
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid chat archive action");
    const { recipient, payload } = parsed.data;
    const actual = this.reference(
      recipient,
      payload.reference.messageId,
      payload.reference.participant,
    );
    if (JSON.stringify(actual) !== JSON.stringify(payload.reference)) {
      throw new AppError(
        ERROR_CODES.APPROVAL_MISMATCH,
        "Chat message reference changed since preparation",
      );
    }
    if (!this.mutator?.canArchiveChat())
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Chat archive is unavailable");
    const approved = chatArchiveActionSchema.parse(this.gate.consume(id, parsed.data));
    const ref = approved.payload.reference;
    const key: WAMessageKey = {
      remoteJid: approved.recipient,
      id: ref.messageId,
      fromMe: ref.fromMe,
      ...(ref.participant ? { participant: ref.participant } : {}),
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.mutator.archiveChat(approved.recipient, approved.action === "archive_chat", {
          key,
          messageTimestamp: ref.timestampSeconds,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("dispatch timeout")), this.timeoutMs);
        }),
      ]);
      this.audit(id, approved.action, "submitted");
      return {
        status: "submitted",
        warning:
          "Archive patch was accepted; current state and message-range completeness are not independently confirmed.",
      };
    } catch {
      try {
        this.audit(id, approved.action, "ambiguous");
      } catch {
        /* approval remains consumed */
      }
      throw new AppError(
        ERROR_CODES.AMBIGUOUS_SEND,
        "Chat archive outcome is unknown. Do not retry automatically; inspect WhatsApp first.",
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private audit(
    id: string,
    action: "archive_chat" | "unarchive_chat" | "mute_chat",
    event: string,
  ) {
    this.repo.db
      .query(
        "INSERT INTO action_approval_audit(approval_id,account_id,action,event,occurred_at_ms) VALUES(?,?,?,?,?)",
      )
      .run(id, this.repo.accountId, action, event, this.now());
  }
}
