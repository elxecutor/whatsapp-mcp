import type { ApprovalGate } from "../core/approvals";
import { AppError, ERROR_CODES } from "../core/errors";
import { sendMentionActionSchema } from "../modules/messaging/action-schemas";
import { formatDisplayName, resolveDisplayName } from "../storage/display-names";
import type { WhatsAppRepository } from "../storage/repository";

function label(key: string): string {
  if (key === "audienceJids") return "Audience";
  if (key === "remoteJid") return "Chat";
  const words = key.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Keep ordinary Unicode readable, but make invisible controls and escapes explicit. */
function safeText(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029\u206a-\u206f]/gu, (character) => {
      if (character === "\n") return character;
      const code = character.charCodeAt(0).toString(16).padStart(4, "0");
      return `\\u${code}`;
    });
}

function inline(value: string): string {
  return safeText(value).replaceAll("\n", "\\n");
}

function phoneNumber(jid: string): string | null {
  const match = /^([0-9]{3,15})(?::[0-9]+)?@s\.whatsapp\.net$/.exec(jid);
  return match?.[1] ? `+${match[1]}` : null;
}

/** Use a phone number for a LID only when an unambiguous mapping was observed. */
function observedPhone(repository: WhatsAppRepository, jid: string): string | null {
  const exact = repository.db
    .query(
      `SELECT CASE WHEN length(CAST(phone_number AS BLOB))<=255 THEN phone_number END AS phone
       FROM contacts WHERE account_id=? AND jid=?`,
    )
    .get(repository.accountId, jid) as { phone: string | null } | null;
  const aliases = repository.db
    .query(
      `SELECT CASE WHEN length(CAST(jid AS BLOB))<=255 THEN jid END AS jid,
        CASE WHEN length(CAST(phone_number AS BLOB))<=255 THEN phone_number END AS phone
       FROM contacts WHERE account_id=? AND lid=? AND jid<>? LIMIT 2`,
    )
    .all(repository.accountId, jid, jid) as Array<{ jid: string | null; phone: string | null }>;
  if (aliases.length > 1) return null;
  const candidate = aliases[0];
  const numbers = [
    exact?.phone ? phoneNumber(exact.phone) : null,
    candidate?.phone ? phoneNumber(candidate.phone) : null,
    candidate?.jid ? phoneNumber(candidate.jid) : null,
  ].filter((value): value is string => value !== null);
  return new Set(numbers).size === 1 ? (numbers[0] ?? null) : null;
}

function recipientName(jid: string, repository?: WhatsAppRepository): string {
  if (jid === "status@broadcast") return "WhatsApp status";
  const display = repository ? resolveDisplayName(repository, jid) : null;
  if (display) {
    const name = inline(formatDisplayName(display) ?? display.name);
    if (display.source === "group") return `${name} (group)`;
    if (display.source === "chat") return `${name} (chat name, unverified)`;
    if (display.source === "profile") {
      const phone =
        phoneNumber(jid) ??
        (repository && jid.endsWith("@lid") ? observedPhone(repository, jid) : null);
      return phone ? `${phone} (${name})` : `${name} (phone number unavailable)`;
    }
    return name;
  }
  if (jid.endsWith("@g.us")) return "Unknown group (name unavailable; verify before approving)";
  const phone =
    phoneNumber(jid) ??
    (repository && jid.endsWith("@lid") ? observedPhone(repository, jid) : null);
  return phone ?? "Unknown contact (name and phone number unavailable; verify before approving)";
}

const IDENTITY_FIELDS = new Set([
  "participant",
  "participants",
  "audienceJids",
  "sourceChat",
  "remoteJid",
]);
const WHATSAPP_ID = /^(?:[a-zA-Z0-9_.:-]+@(s\.whatsapp\.net|g\.us|lid)|status@broadcast)$/;

function describe(
  value: unknown,
  prefix: string,
  lines: string[],
  repository?: WhatsAppRepository,
  identity = false,
): void {
  if (Array.isArray(value)) {
    if (!value.length) lines.push(`${prefix}: (none)`);
    for (const [index, item] of value.entries())
      describe(item, `${prefix} ${index + 1}`, lines, repository, identity);
  } else if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    if (!entries.length) lines.push(`${prefix}: (empty)`);
    for (const [key, item] of entries)
      describe(
        item,
        `${prefix} › ${inline(label(key))}`,
        lines,
        repository,
        IDENTITY_FIELDS.has(key),
      );
  } else if (typeof value === "string") {
    if (value === "") lines.push(`${prefix}: (empty string)`);
    else if (identity && WHATSAPP_ID.test(value))
      lines.push(`${prefix}: ${recipientName(value, repository)}`);
    else {
      lines.push(`${prefix}:`);
      for (const line of safeText(value).split("\n")) lines.push(`│ ${line}`);
    }
  } else {
    lines.push(`${prefix}: ${String(value)}`);
  }
}

export function formatApprovalReview(
  review: ReturnType<ApprovalGate["review"]>,
  repository?: WhatsAppRepository,
): string {
  const parsedMention =
    review.action === "send_mention"
      ? sendMentionActionSchema.safeParse({
          action: review.action,
          recipient: review.recipient,
          payload: review.payload,
        })
      : null;
  if (parsedMention && !parsedMention.success)
    throw new AppError(ERROR_CODES.INVALID_INPUT, "Stored group mention cannot be reviewed safely");
  const mention = parsedMention?.success ? parsedMention.data : undefined;
  const action =
    review.action === "send_message" || mention ? "Send WhatsApp message" : label(review.action);
  const lines = [
    action,
    "",
    `To: ${
      mention
        ? `${inline(mention.payload.groupSubject)} (group)`
        : review.action === "create_group"
          ? "your WhatsApp account"
          : recipientName(review.recipient, repository)
    }`,
    "",
  ];
  if (mention) {
    const display = repository ? resolveDisplayName(repository, mention.payload.participant) : null;
    const phone = mention.payload.participantPhone
      ? phoneNumber(mention.payload.participantPhone)
      : null;
    const name =
      display?.source === "profile" && phone
        ? `${phone} (${formatDisplayName(display)})`
        : display
          ? (formatDisplayName(display) ?? display.name)
          : (phone ?? "Unknown contact");
    const messageName = display?.name ?? phone ?? "Unknown contact";
    const qualifier = phone
      ? `number ending ${phone.slice(-4)}`
      : "phone number unavailable; verify before approving";
    const body = safeText(mention.payload.text).split("\n");
    lines.push(
      `Tag: ${inline(name)} (${qualifier})`,
      "",
      "Message:",
      `│ @${inline(messageName)} ${body[0] ?? ""}`,
      ...body.slice(1).map((line) => `│ ${line}`),
    );
  } else {
    for (const [key, value] of Object.entries(review.payload)) {
      describe(
        value,
        key === "text" ? "Message" : inline(label(key)),
        lines,
        repository,
        IDENTITY_FIELDS.has(key),
      );
    }
  }
  return lines.join("\n");
}
