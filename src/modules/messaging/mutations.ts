import { createHash } from "node:crypto";
import { BufferJSON, type WAMessage, type WAMessageKey } from "@whiskeysockets/baileys";
import { z } from "zod";
import { ApprovalGate } from "../../core/approvals";
import { AppError, ERROR_CODES } from "../../core/errors";
import type { WhatsAppRepository } from "../../storage/repository";

const recipientSchema = z
  .string()
  .min(3)
  .max(255)
  .regex(/^[a-zA-Z0-9_.:-]+@(s\.whatsapp\.net|g\.us|lid)$/);
const textSchema = z
  .string()
  .min(1)
  .refine((v) => Buffer.byteLength(v, "utf8") <= 4096, "Text exceeds 4096 bytes");
export const sendActionSchema = z.strictObject({
  action: z.literal("send_message"),
  recipient: recipientSchema,
  payload: z.strictObject({ text: textSchema }),
});
export type SendAction = z.infer<typeof sendActionSchema>;
const messageIdSchema = z.string().min(1).max(255);
export const replyActionSchema = z.strictObject({
  action: z.literal("reply"),
  recipient: recipientSchema,
  payload: z.strictObject({
    text: textSchema,
    messageId: messageIdSchema,
    participant: z.string().max(255),
    quotedHash: z.string().regex(/^[0-9a-f]{64}$/),
    quotedText: z.string().refine((v) => Buffer.byteLength(v, "utf8") <= 4096),
    quotedType: z.enum(["conversation", "extendedTextMessage"]),
  }),
});
export const forwardActionSchema = z.strictObject({
  action: z.literal("forward"),
  recipient: recipientSchema,
  payload: z.strictObject({
    sourceChat: recipientSchema,
    messageId: messageIdSchema,
    participant: z.string().max(255),
    sourceHash: z.string().regex(/^[0-9a-f]{64}$/),
    sourceText: z.string().refine((v) => Buffer.byteLength(v, "utf8") <= 4096),
    sourceType: z.enum(["conversation", "extendedTextMessage"]),
  }),
});
const reactionKeySchema = z.strictObject({
  remoteJid: recipientSchema,
  id: messageIdSchema,
  fromMe: z.boolean(),
  participant: z.string().min(1).max(255).nullable(),
});
// Empty string explicitly removes the reaction. Otherwise accept one Unicode
// grapheme containing an emoji, without changing or normalizing it.
const reactionTextSchema = z.string().refine((value) => {
  if (value === "") return true;
  if (Buffer.byteLength(value, "utf8") > 64) return false;
  return (
    [...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(value)].length === 1 &&
    /(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3)/u.test(value)
  );
}, "Use one emoji or an empty string to remove a reaction");
export const reactionActionSchema = z.strictObject({
  action: z.literal("reaction"),
  recipient: recipientSchema,
  payload: z.strictObject({ key: reactionKeySchema, text: reactionTextSchema }),
});
export const editActionSchema = z.strictObject({
  action: z.literal("edit"),
  recipient: recipientSchema,
  payload: z.strictObject({
    messageId: messageIdSchema,
    participant: z.string().max(255),
    originalHash: z.string().regex(/^[0-9a-f]{64}$/),
    originalText: z.string().refine((v) => Buffer.byteLength(v, "utf8") <= 4096),
    originalType: z.enum(["conversation", "extendedTextMessage"]),
    originalTimestampMs: z.number().int().positive().safe(),
    text: textSchema,
  }),
});
const deleteBase = {
  messageId: messageIdSchema,
  participant: z.string().max(255),
  originalHash: z.string().regex(/^[0-9a-f]{64}$/),
  originalText: z.string().refine((v) => Buffer.byteLength(v, "utf8") <= 4096),
  originalType: z.enum(["conversation", "extendedTextMessage"]),
  originalTimestampMs: z.number().int().positive().safe(),
};
export const deleteActionSchema = z.strictObject({
  action: z.literal("delete"),
  recipient: recipientSchema,
  payload: z.discriminatedUnion("scope", [
    z.strictObject({ ...deleteBase, scope: z.literal("local"), deleteMedia: z.literal(false) }),
    z.strictObject({ ...deleteBase, scope: z.literal("everyone") }),
  ]),
});
export const mutationActionSchema = z.discriminatedUnion("action", [
  sendActionSchema,
  replyActionSchema,
  forwardActionSchema,
  reactionActionSchema,
  editActionSchema,
  deleteActionSchema,
]);

export interface TextSender {
  canSend(): boolean;
  sendText(recipient: string, text: string): Promise<string | undefined>;
  sendReply?(recipient: string, text: string, quoted: WAMessage): Promise<string | undefined>;
  forwardMessage?(recipient: string, source: WAMessage): Promise<string | undefined>;
  sendReaction?(recipient: string, key: WAMessageKey, text: string): Promise<string | undefined>;
  editText?(recipient: string, key: WAMessageKey, text: string): Promise<string | undefined>;
  canDeleteForMe?(): boolean;
  deleteForMe?(recipient: string, key: WAMessageKey, timestampSeconds: number): Promise<void>;
  deleteForEveryone?(recipient: string, key: WAMessageKey): Promise<string | undefined>;
}

export class MessagingMutations {
  private readonly gate: ApprovalGate;
  constructor(
    private readonly repo: WhatsAppRepository,
    private readonly sender: TextSender,
    private readonly timeoutMs = 20_000,
    private readonly now: () => number = Date.now,
  ) {
    this.gate = new ApprovalGate(repo, now);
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
      instruction:
        "Use execute to request in-app approval, or approve through the local CLI; preparation does not send.",
    };
  }

  private sourceMessage(
    sourceChat: string,
    id: string,
    participant: string,
  ): { json: string; message: WAMessage; timestampMs: number | null } {
    const row = this.repo.db
      .query(
        `SELECT message_json, tombstone_scope, from_me, timestamp_ms FROM messages
       WHERE account_id=? AND chat_jid=? AND message_id=? AND participant_jid=?`,
      )
      .get(this.repo.accountId, sourceChat, id, participant) as {
      message_json: string | null;
      tombstone_scope: string | null;
      from_me: number;
      timestamp_ms: number | null;
    } | null;
    if (!row || row.tombstone_scope || !row.message_json) {
      throw new AppError(ERROR_CODES.NOT_FOUND, "Source message is not available in local data");
    }
    if (Buffer.byteLength(row.message_json, "utf8") > 24_000) {
      throw new AppError(ERROR_CODES.UNSUPPORTED, "Source message is too large to approve safely");
    }
    let message: WAMessage;
    try {
      message = JSON.parse(row.message_json, BufferJSON.reviver) as WAMessage;
    } catch {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Source message is malformed");
    }
    if (
      !message ||
      typeof message !== "object" ||
      !message.key ||
      message.key.remoteJid !== sourceChat ||
      message.key.id !== id ||
      (message.key.participant ?? "") !== participant ||
      typeof message.key.fromMe !== "boolean" ||
      Number(message.key.fromMe) !== row.from_me ||
      !message.message ||
      typeof message.message !== "object"
    ) {
      throw new AppError(
        ERROR_CODES.UNSUPPORTED,
        "Source message lacks a consistent message key or content",
      );
    }
    return { json: row.message_json, message, timestampMs: row.timestamp_ms };
  }

  private replyPreview(
    message: WAMessage,
    allowGroupSenderKey = false,
  ): {
    quotedText: string;
    quotedType: "conversation" | "extendedTextMessage";
  } {
    const content = message.message;
    if (!content || message.key.isViewOnce) {
      throw new AppError(
        ERROR_CODES.UNSUPPORTED,
        "Only ordinary text messages can be quoted safely",
      );
    }
    const keys = Object.keys(content).filter(
      (key) =>
        key !== "messageContextInfo" &&
        !(
          allowGroupSenderKey &&
          message.key.remoteJid?.endsWith("@g.us") &&
          key === "senderKeyDistributionMessage"
        ),
    );
    if (keys.length !== 1)
      throw new AppError(
        ERROR_CODES.UNSUPPORTED,
        "Only ordinary text messages can be quoted safely",
      );
    let quotedText: string;
    let quotedType: "conversation" | "extendedTextMessage";
    if (keys[0] === "conversation" && typeof content.conversation === "string") {
      quotedType = "conversation";
      quotedText = content.conversation;
    } else if (
      keys[0] === "extendedTextMessage" &&
      typeof content.extendedTextMessage?.text === "string" &&
      Object.keys(content.extendedTextMessage).every((key) => key === "text")
    ) {
      quotedType = "extendedTextMessage";
      quotedText = content.extendedTextMessage.text;
    } else {
      throw new AppError(
        ERROR_CODES.UNSUPPORTED,
        "Only plain text without extra quote metadata can be quoted safely",
      );
    }
    if (Buffer.byteLength(quotedText, "utf8") > 4096) {
      throw new AppError(ERROR_CODES.UNSUPPORTED, "Quoted text is too large to review safely");
    }
    return { quotedText, quotedType };
  }

  private snapshotHash(json: string): string {
    return createHash("sha256").update(json, "utf8").digest("hex");
  }

  prepareReply(recipient: string, text: string, messageId: string, participant = "") {
    // Validate the caller-controlled reference before looking up local records.
    const reference = z
      .strictObject({
        recipient: recipientSchema,
        text: textSchema,
        messageId: messageIdSchema,
        participant: z.string().max(255),
      })
      .safeParse({ recipient, text, messageId, participant });
    if (!reference.success)
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid reply reference or text");
    const quoted = this.sourceMessage(recipient, messageId, participant);
    this.validateReplyParticipant(quoted.message);
    const preview = this.replyPreview(quoted.message, true);
    const action = replyActionSchema.parse({
      action: "reply",
      recipient,
      payload: {
        text,
        messageId,
        participant,
        quotedHash: this.snapshotHash(quoted.json),
        ...preview,
      },
    });
    const approval = this.gate.prepare(action);
    return {
      approval,
      action,
      instruction:
        "Use execute to review the reply and quoted text in-app, or approve in the local CLI. The snapshot hash binds hidden protocol metadata; preparation does not send.",
    };
  }

  private validateReplyParticipant(message: WAMessage): void {
    if (!message.key.remoteJid?.endsWith("@g.us") || message.key.fromMe) return;
    if (
      !message.key.participant ||
      (message.participant && message.participant !== message.key.participant)
    ) {
      throw new AppError(
        ERROR_CODES.UNSUPPORTED,
        "Incoming group reply requires a consistent observed participant",
      );
    }
  }

  private validateForwardSource(message: WAMessage): {
    sourceText: string;
    sourceType: "conversation" | "extendedTextMessage";
  } {
    // Do not unwrap view-once, ephemeral or other message envelopes. Only
    // ordinary text is supported until other forward types are verified.
    if (message.key.isViewOnce) {
      throw new AppError(ERROR_CODES.UNSUPPORTED, "View-once messages cannot be forwarded");
    }
    const content = message.message;
    if (!content || typeof content !== "object") {
      throw new AppError(ERROR_CODES.UNSUPPORTED, "Source message has no forwardable text");
    }
    const context = content.extendedTextMessage?.contextInfo;
    if (context?.expiration || context?.ephemeralSettingTimestamp) {
      throw new AppError(ERROR_CODES.UNSUPPORTED, "Disappearing messages cannot be forwarded");
    }
    const preview = this.replyPreview(message);
    return { sourceText: preview.quotedText, sourceType: preview.quotedType };
  }

  prepareForward(recipient: string, sourceChat: string, messageId: string, participant = "") {
    const reference = z
      .strictObject({
        recipient: recipientSchema,
        sourceChat: recipientSchema,
        messageId: messageIdSchema,
        participant: z.string().max(255),
      })
      .safeParse({ recipient, sourceChat, messageId, participant });
    if (!reference.success)
      throw new AppError(
        ERROR_CODES.INVALID_INPUT,
        "Invalid forward recipient or source reference",
      );
    const source = this.sourceMessage(sourceChat, messageId, participant);
    const preview = this.validateForwardSource(source.message);
    const action = forwardActionSchema.parse({
      action: "forward",
      recipient,
      payload: {
        sourceChat,
        messageId,
        participant,
        sourceHash: this.snapshotHash(source.json),
        ...preview,
      },
    });
    const approval = this.gate.prepare(action);
    return {
      approval,
      action,
      instruction:
        "Use execute to review the recipient and source text in-app, or approve in the local CLI. The snapshot hash binds hidden protocol metadata; preparation does not send.",
    };
  }

  private reactionKey(
    chat: string,
    id: string,
    participant: string,
  ): z.infer<typeof reactionKeySchema> {
    const row = this.repo.db
      .query(
        `SELECT tombstone_scope,from_me,
        CASE WHEN length(CAST(message_json AS BLOB)) <= 1048576 THEN message_json END AS bounded_json,
        length(CAST(message_json AS BLOB)) AS json_bytes
       FROM messages WHERE account_id=? AND chat_jid=? AND message_id=? AND participant_jid=?`,
      )
      .get(this.repo.accountId, chat, id, participant) as {
      tombstone_scope: string | null;
      from_me: number;
      bounded_json: string | null;
      json_bytes: number | null;
    } | null;
    if (!row || row.tombstone_scope || row.json_bytes === null) {
      throw new AppError(ERROR_CODES.NOT_FOUND, "Target message is not available in local data");
    }
    if (row.bounded_json === null)
      throw new AppError(ERROR_CODES.UNSUPPORTED, "Target message is too large to inspect safely");
    let value: WAMessage;
    try {
      value = JSON.parse(row.bounded_json, BufferJSON.reviver) as WAMessage;
    } catch {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Target message is malformed");
    }
    const key = value?.key;
    if (
      !key ||
      key.remoteJid !== chat ||
      key.id !== id ||
      typeof key.fromMe !== "boolean" ||
      Number(key.fromMe) !== row.from_me ||
      (key.participant ?? "") !== participant
    ) {
      throw new AppError(ERROR_CODES.UNSUPPORTED, "Target message has an inconsistent key");
    }
    if (chat.endsWith("@g.us") && !key.fromMe && !participant) {
      throw new AppError(
        ERROR_CODES.UNSUPPORTED,
        "Incoming group message requires an observed participant",
      );
    }
    return { remoteJid: chat, id, fromMe: key.fromMe, participant: participant || null };
  }

  prepareReaction(recipient: string, messageId: string, participant: string, text: string) {
    const reference = z
      .strictObject({
        recipient: recipientSchema,
        messageId: messageIdSchema,
        participant: z.string().max(255),
        text: reactionTextSchema,
      })
      .safeParse({ recipient, messageId, participant, text });
    if (!reference.success)
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid reaction or message reference");
    const key = this.reactionKey(recipient, messageId, participant);
    const action = reactionActionSchema.parse({
      action: "reaction",
      recipient,
      payload: { key, text },
    });
    const approval = this.gate.prepare(action);
    return {
      approval,
      action,
      instruction:
        text === ""
          ? "Use execute to review removal of the reaction in-app, or approve in the local CLI; preparation does not send."
          : "Use execute to review the reaction and exact target key in-app, or approve in the local CLI; preparation does not send.",
    };
  }

  /** Fail closed if the original time or content cannot be verified locally.
   * Meta documented a 15-minute edit limit:
   * https://about.fb.com/news/2023/05/edit-whatsapp-messages/
   * The server remains authoritative and can reject an otherwise eligible edit.
   */
  private editableSource(recipient: string, messageId: string, participant: string) {
    const source = this.sourceMessage(recipient, messageId, participant);
    if (source.message.key.fromMe !== true) {
      throw new AppError(ERROR_CODES.PERMISSION_DENIED, "Only your own messages can be edited");
    }
    const preview = this.replyPreview(source.message);

    const timestampMs = this.verifiedTimestamp(source);
    if (this.now() - timestampMs >= 15 * 60_000) {
      throw new AppError(
        ERROR_CODES.EDIT_WINDOW_EXPIRED,
        "The local 15-minute edit window has expired",
      );
    }
    return {
      ...source,
      timestampMs,
      originalText: preview.quotedText,
      originalType: preview.quotedType,
    };
  }

  /** Check the stored UTC timestamp against the original message snapshot. */
  private verifiedTimestamp(source: { message: WAMessage; timestampMs: number | null }): number {
    const raw: unknown = source.message.messageTimestamp;
    const seconds =
      typeof raw === "number"
        ? raw
        : typeof raw === "string" && /^\d+$/.test(raw)
          ? Number(raw)
          : typeof raw === "object" &&
              raw !== null &&
              "toNumber" in raw &&
              typeof raw.toNumber === "function"
            ? (raw.toNumber() as number)
            : NaN;
    const snapshotMs = seconds < 10_000_000_000 ? seconds * 1000 : seconds;
    const timestampMs = source.timestampMs;
    if (
      !Number.isSafeInteger(snapshotMs) ||
      snapshotMs <= 0 ||
      !Number.isSafeInteger(timestampMs) ||
      timestampMs !== snapshotMs ||
      timestampMs > this.now()
    ) {
      throw new AppError(
        ERROR_CODES.UNAVAILABLE,
        "Original message timestamp is missing, inconsistent, or in the future",
      );
    }
    return timestampMs;
  }

  prepareEdit(recipient: string, messageId: string, participant: string, text: string) {
    const reference = z
      .strictObject({
        recipient: recipientSchema,
        messageId: messageIdSchema,
        participant: z.string().max(255),
        text: textSchema,
      })
      .safeParse({ recipient, messageId, participant, text });
    if (!reference.success)
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid edit reference or replacement text");
    const source = this.editableSource(recipient, messageId, participant);
    const action = editActionSchema.parse({
      action: "edit",
      recipient,
      payload: {
        messageId,
        participant,
        originalHash: this.snapshotHash(source.json),
        originalText: source.originalText,
        originalType: source.originalType,
        originalTimestampMs: source.timestampMs,
        text,
      },
    });
    const approval = this.gate.prepare(action);
    return {
      approval,
      action,
      instruction:
        "Use execute to review the exact original message and replacement in-app, or approve in the local CLI; preparation does not edit.",
    };
  }

  private deletableSource(
    recipient: string,
    messageId: string,
    participant: string,
    scope: "local" | "everyone",
  ) {
    // Baileys' deleteForMe app-state index does not encode the group
    // participant. Do not guess which incoming group message it targets.
    if (scope === "local" && recipient.endsWith("@g.us")) {
      throw new AppError(ERROR_CODES.UNSUPPORTED, "Local group message deletion is not verified");
    }
    const source = this.sourceMessage(recipient, messageId, participant);
    const preview = this.replyPreview(source.message);
    if (scope === "everyone" && source.message.key.fromMe !== true) {
      throw new AppError(
        ERROR_CODES.PERMISSION_DENIED,
        "Only your own messages can be revoked for everyone",
      );
    }
    const timestampMs = this.verifiedTimestamp(source);
    if (timestampMs % 1000 !== 0) {
      throw new AppError(
        ERROR_CODES.UNSUPPORTED,
        "Message timestamp cannot be represented as whole seconds",
      );
    }
    // This is a conservative application cutoff, not a claim about
    // WhatsApp's current server-side window. The server remains authoritative.
    if (scope === "everyone" && this.now() - timestampMs >= 60 * 60_000) {
      throw new AppError(
        ERROR_CODES.DELETE_WINDOW_EXPIRED,
        "The local one-hour revoke cutoff has expired",
      );
    }
    return {
      ...source,
      timestampMs,
      originalText: preview.quotedText,
      originalType: preview.quotedType,
    };
  }

  prepareDelete(
    recipient: string,
    messageId: string,
    participant: string,
    scope: "local" | "everyone",
  ) {
    const parsed = z
      .strictObject({
        recipient: recipientSchema,
        messageId: messageIdSchema,
        participant: z.string().max(255),
        scope: z.enum(["local", "everyone"]),
      })
      .safeParse({ recipient, messageId, participant, scope });
    if (!parsed.success)
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid deletion scope or message reference");
    const source = this.deletableSource(recipient, messageId, participant, scope);
    const base = {
      messageId,
      participant,
      originalHash: this.snapshotHash(source.json),
      originalText: source.originalText,
      originalType: source.originalType,
      originalTimestampMs: source.timestampMs,
    };
    const payload =
      scope === "local"
        ? { ...base, scope: "local" as const, deleteMedia: false as const }
        : { ...base, scope: "everyone" as const };
    const action = deleteActionSchema.parse({ action: "delete", recipient, payload });
    const approval = this.gate.prepare(action);
    return {
      approval,
      action,
      instruction:
        scope === "local"
          ? "Use execute to review delete-for-me in-app, or approve in the local CLI. Media files are not requested for deletion."
          : "Use execute to review revoke-for-everyone in-app, or approve in the local CLI. Other recipients may already have retained the message.",
    };
  }

  private outcome(
    id: string,
    action: "send_message" | "reply" | "forward" | "reaction" | "edit" | "delete",
    event:
      | "submitted"
      | "ambiguous"
      | "submitted_local"
      | "submitted_everyone"
      | "ambiguous_local"
      | "ambiguous_everyone",
  ): void {
    this.repo.db
      .query(
        "INSERT INTO action_approval_audit(approval_id,account_id,action,event,occurred_at_ms) VALUES(?,?,?,?,?)",
      )
      .run(id, this.repo.accountId, action, event, this.now());
  }

  async execute(id: string, input: unknown) {
    const parsed = mutationActionSchema.safeParse(input);
    if (!parsed.success) throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid messaging action");
    if (!this.sender.canSend())
      throw new AppError(ERROR_CODES.UNAVAILABLE, "WhatsApp connection is not open");
    let source: WAMessage | undefined;
    if (parsed.data.action === "reply") {
      if (!this.sender.sendReply)
        throw new AppError(ERROR_CODES.UNAVAILABLE, "Reply dispatch is unavailable");
      const snapshot = this.sourceMessage(
        parsed.data.recipient,
        parsed.data.payload.messageId,
        parsed.data.payload.participant,
      );
      this.validateReplyParticipant(snapshot.message);
      const preview = this.replyPreview(snapshot.message, true);
      if (
        this.snapshotHash(snapshot.json) !== parsed.data.payload.quotedHash ||
        preview.quotedText !== parsed.data.payload.quotedText ||
        preview.quotedType !== parsed.data.payload.quotedType
      ) {
        throw new AppError(
          ERROR_CODES.APPROVAL_MISMATCH,
          "Quoted message changed since preparation",
        );
      }
      source = snapshot.message;
    } else if (parsed.data.action === "forward") {
      if (!this.sender.forwardMessage)
        throw new AppError(ERROR_CODES.UNAVAILABLE, "Forward dispatch is unavailable");
      const snapshot = this.sourceMessage(
        parsed.data.payload.sourceChat,
        parsed.data.payload.messageId,
        parsed.data.payload.participant,
      );
      const preview = this.validateForwardSource(snapshot.message);
      if (
        this.snapshotHash(snapshot.json) !== parsed.data.payload.sourceHash ||
        preview.sourceText !== parsed.data.payload.sourceText ||
        preview.sourceType !== parsed.data.payload.sourceType
      ) {
        throw new AppError(
          ERROR_CODES.APPROVAL_MISMATCH,
          "Forward source changed since preparation",
        );
      }
      source = snapshot.message;
    } else if (parsed.data.action === "reaction") {
      if (!this.sender.sendReaction)
        throw new AppError(ERROR_CODES.UNAVAILABLE, "Reaction dispatch is unavailable");
      const key = parsed.data.payload.key;
      if (key.remoteJid !== parsed.data.recipient) {
        throw new AppError(ERROR_CODES.APPROVAL_MISMATCH, "Reaction target differs from recipient");
      }
      const observed = this.reactionKey(key.remoteJid, key.id, key.participant ?? "");
      if (
        observed.remoteJid !== key.remoteJid ||
        observed.id !== key.id ||
        observed.fromMe !== key.fromMe ||
        observed.participant !== key.participant
      ) {
        throw new AppError(
          ERROR_CODES.APPROVAL_MISMATCH,
          "Reaction target key changed since preparation",
        );
      }
    } else if (parsed.data.action === "edit") {
      if (!this.sender.editText)
        throw new AppError(ERROR_CODES.UNAVAILABLE, "Edit dispatch is unavailable");
      const snapshot = this.editableSource(
        parsed.data.recipient,
        parsed.data.payload.messageId,
        parsed.data.payload.participant,
      );
      if (
        this.snapshotHash(snapshot.json) !== parsed.data.payload.originalHash ||
        snapshot.originalText !== parsed.data.payload.originalText ||
        snapshot.originalType !== parsed.data.payload.originalType ||
        snapshot.timestampMs !== parsed.data.payload.originalTimestampMs
      ) {
        throw new AppError(
          ERROR_CODES.APPROVAL_MISMATCH,
          "Original message changed since preparation",
        );
      }
      source = snapshot.message;
    } else if (parsed.data.action === "delete") {
      const payload = parsed.data.payload;
      if (
        payload.scope === "local" &&
        (!this.sender.deleteForMe || !this.sender.canDeleteForMe?.())
      ) {
        throw new AppError(ERROR_CODES.UNAVAILABLE, "Delete-for-me dispatch is unavailable");
      }
      if (payload.scope === "everyone" && !this.sender.deleteForEveryone) {
        throw new AppError(ERROR_CODES.UNAVAILABLE, "Revoke dispatch is unavailable");
      }
      const snapshot = this.deletableSource(
        parsed.data.recipient,
        payload.messageId,
        payload.participant,
        payload.scope,
      );
      if (
        this.snapshotHash(snapshot.json) !== payload.originalHash ||
        snapshot.originalText !== payload.originalText ||
        snapshot.originalType !== payload.originalType ||
        snapshot.timestampMs !== payload.originalTimestampMs
      ) {
        throw new AppError(
          ERROR_CODES.APPROVAL_MISMATCH,
          "Deletion target changed since preparation",
        );
      }
      source = snapshot.message;
    }
    // The transaction commits before dispatch: even a process crash cannot cause an automatic retry.
    const approved = this.gate.consume(id, parsed.data);
    const action = mutationActionSchema.parse(approved);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      type Receipt = { kind: "message"; messageId: string | undefined } | { kind: "local-delete" };
      let dispatch: Promise<Receipt>;
      const messageReceipt = (promise: Promise<string | undefined>): Promise<Receipt> =>
        promise.then((messageId) => ({ kind: "message", messageId }));
      if (action.action === "reply") {
        if (!this.sender.sendReply || !source) throw new Error("Reply dispatch unavailable");
        dispatch = messageReceipt(
          this.sender.sendReply(action.recipient, action.payload.text, source),
        );
      } else if (action.action === "forward") {
        if (!this.sender.forwardMessage || !source) throw new Error("Forward dispatch unavailable");
        dispatch = messageReceipt(this.sender.forwardMessage(action.recipient, source));
      } else if (action.action === "reaction") {
        if (!this.sender.sendReaction) throw new Error("Reaction dispatch unavailable");
        const { remoteJid, id: messageId, fromMe, participant } = action.payload.key;
        const key: WAMessageKey = {
          remoteJid,
          id: messageId,
          fromMe,
          ...(participant === null ? {} : { participant }),
        };
        dispatch = messageReceipt(
          this.sender.sendReaction(action.recipient, key, action.payload.text),
        );
      } else if (action.action === "edit") {
        if (!this.sender.editText || !source) throw new Error("Edit dispatch unavailable");
        dispatch = messageReceipt(
          this.sender.editText(action.recipient, source.key, action.payload.text),
        );
      } else if (action.action === "delete") {
        if (!source) throw new Error("Deletion target unavailable");
        if (action.payload.scope === "local") {
          if (!this.sender.deleteForMe) throw new Error("Delete-for-me dispatch unavailable");
          dispatch = this.sender
            .deleteForMe(action.recipient, source.key, action.payload.originalTimestampMs / 1000)
            .then(() => ({ kind: "local-delete" as const }));
        } else {
          if (!this.sender.deleteForEveryone) throw new Error("Revoke dispatch unavailable");
          dispatch = messageReceipt(this.sender.deleteForEveryone(action.recipient, source.key));
        }
      } else {
        dispatch = messageReceipt(this.sender.sendText(action.recipient, action.payload.text));
      }
      const receipt = await Promise.race([
        dispatch,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("dispatch timeout")), this.timeoutMs);
        }),
      ]);
      if (receipt.kind === "message" && !receipt.messageId)
        throw new Error("send returned no message ID");
      if (receipt.kind === "local-delete") {
        if (action.action !== "delete" || !source)
          throw new Error("Invalid local deletion receipt");
        this.repo.tombstoneMessage({ ...source.key }, "local");
      }
      this.outcome(
        id,
        action.action,
        action.action === "delete" ? `submitted_${action.payload.scope}` : "submitted",
      );
      return {
        status: "submitted",
        ...(receipt.kind === "message" ? { messageId: receipt.messageId } : {}),
        ...(action.action === "delete" ? { deletionScope: action.payload.scope } : {}),
        delivery: "unknown",
        warning:
          action.action === "delete"
            ? action.payload.scope === "local"
              ? "Delete-for-me patch was accepted; no deletion of media files or recipient copies is claimed."
              : "Revoke was submitted; deletion from recipient devices is not confirmed."
            : "Submission does not establish delivery or read status.",
      };
    } catch {
      try {
        this.outcome(
          id,
          action.action,
          action.action === "delete" ? `ambiguous_${action.payload.scope}` : "ambiguous",
        );
      } catch {
        /* Consumed remains durable if audit fails. */
      }
      throw new AppError(
        ERROR_CODES.AMBIGUOUS_SEND,
        "Action outcome is unknown. Do not retry automatically; inspect WhatsApp before taking further action.",
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
