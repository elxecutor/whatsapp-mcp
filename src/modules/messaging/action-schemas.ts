import { z } from "zod";

export const recipientSchema = z
  .string()
  .min(3)
  .max(255)
  .regex(/^[a-zA-Z0-9_.:-]+@(s\.whatsapp\.net|g\.us|lid)$/);
export const textSchema = z
  .string()
  .min(1)
  .refine((v) => Buffer.byteLength(v, "utf8") <= 4096, "Text exceeds 4096 bytes");
export const sendActionSchema = z.strictObject({
  action: z.literal("send_message"),
  recipient: recipientSchema,
  payload: z.strictObject({ text: textSchema }),
});
export type SendAction = z.infer<typeof sendActionSchema>;
export const mentionParticipantSchema = z.string().regex(/^[0-9]{1,20}@(s\.whatsapp\.net|lid)$/);
const mentionPhoneSchema = z.string().regex(/^[0-9]{1,20}@s\.whatsapp\.net$/);
const mentionGroupSchema = z.string().regex(/^[0-9-]{1,240}@g\.us$/);
export function mentionWireText(participant: string, text: string): string {
  return `@${participant.slice(0, participant.indexOf("@"))} ${text}`;
}
export const sendMentionActionSchema = z
  .strictObject({
    action: z.literal("send_mention"),
    recipient: mentionGroupSchema,
    payload: z.strictObject({
      groupSubject: z
        .string()
        .min(1)
        .refine((v) => Buffer.byteLength(v, "utf8") <= 512),
      participant: mentionParticipantSchema,
      participantPhone: mentionPhoneSchema.nullable(),
      text: textSchema.refine((v) => v.trim().length > 0),
    }),
  })
  .refine(
    ({ payload }) =>
      Buffer.byteLength(mentionWireText(payload.participant, payload.text), "utf8") <= 4096,
    "Mention text exceeds 4096 bytes",
  );
export const messageIdSchema = z.string().min(1).max(255);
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
export const reactionKeySchema = z.strictObject({
  remoteJid: recipientSchema,
  id: messageIdSchema,
  fromMe: z.boolean(),
  participant: z.string().min(1).max(255).nullable(),
});
// Empty string explicitly removes the reaction. Otherwise accept one Unicode
// grapheme containing an emoji, without changing or normalizing it.
export const reactionTextSchema = z.string().refine((value) => {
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
  sendMentionActionSchema,
  replyActionSchema,
  forwardActionSchema,
  reactionActionSchema,
  editActionSchema,
  deleteActionSchema,
]);
