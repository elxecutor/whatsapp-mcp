import type { WhatsAppRepository } from "./repository";

export type DisplayNameSource = "saved" | "profile" | "group" | "chat";
export type DisplayName = { name: string; source: DisplayNameSource } | null;

type ContactName = {
  jid: string;
  lid: string | null;
  phone_number: string | null;
  name: string | null;
  notify: string | null;
};

function nonblank(value: string | null): string | null {
  return value?.trim() ? value : null;
}

/** A masked phone label is a fallback, not evidence of a saved contact name. */
function savedName(value: string | null): string | null {
  const name = nonblank(value);
  if (
    name &&
    /^\+?\d{2,3}[\d\s().\-∙•●*×xX]{4,30}$/u.test(name.trim()) &&
    /[∙•●*×xX]/u.test(name)
  ) {
    return null;
  }
  return name;
}

/** A tilde distinguishes an unsaved, self-selected profile name. */
export function formatDisplayName(display: DisplayName): string | null {
  if (!display) return null;
  return display.source === "profile" ? `~ ${display.name}` : display.name;
}

/**
 * Resolve presentation only, never the recipient used for dispatch.
 * Alternate IDs are considered only when explicitly recorded on one contact.
 */
export function resolveDisplayName(
  repo: WhatsAppRepository,
  jid: string,
  observedChatName?: string | null,
): DisplayName {
  const chatName = () => {
    if (observedChatName !== undefined) return nonblank(observedChatName);
    const row = repo.db
      .query(
        `SELECT CASE WHEN length(CAST(name AS BLOB))<=2048 THEN name END AS name
         FROM chats WHERE account_id=? AND jid=?`,
      )
      .get(repo.accountId, jid) as { name: string | null } | null;
    return nonblank(row?.name ?? null);
  };

  if (jid.endsWith("@g.us")) {
    const name = chatName();
    return name ? { name, source: "group" } : null;
  }
  if (jid.endsWith("@lid") || jid.endsWith("@s.whatsapp.net")) {
    const columns = `jid,
      CASE WHEN length(CAST(lid AS BLOB))<=255 THEN lid END AS lid,
      CASE WHEN length(CAST(phone_number AS BLOB))<=255 THEN phone_number END AS phone_number,
      CASE WHEN length(CAST(name AS BLOB))<=512 THEN name END AS name,
      CASE WHEN length(CAST(notify AS BLOB))<=512 THEN notify END AS notify`;
    const exact = repo.db
      .query(`SELECT ${columns} FROM contacts WHERE account_id=? AND jid=?`)
      .get(repo.accountId, jid) as ContactName | null;
    const observedAlias = jid.endsWith("@lid") ? exact?.phone_number : exact?.lid;
    const expectedSuffix = jid.endsWith("@lid") ? "@s.whatsapp.net" : "@lid";
    const aliasId = observedAlias?.endsWith(expectedSuffix) ? observedAlias : "";
    const aliases = repo.db
      .query(
        `SELECT ${columns} FROM contacts
         WHERE account_id=? AND jid<>? AND (lid=? OR phone_number=? OR jid=?) LIMIT 2`,
      )
      .all(repo.accountId, jid, jid, jid, aliasId) as ContactName[];
    // Conflicting observed mappings must not be used to guess an identity.
    const alias = aliases.length === 1 ? aliases[0] : undefined;
    const saved = savedName(exact?.name ?? null) ?? savedName(alias?.name ?? null);
    if (saved) return { name: saved, source: "saved" };
    const profile = nonblank(exact?.notify ?? null) ?? nonblank(alias?.notify ?? null);
    if (profile) return { name: profile, source: "profile" };
    // History can contain a sender's profile name even when no contact update
    // was synced. Look only at recent incoming direct messages for this exact ID.
    const message = repo.db
      .query(
        `WITH recent AS MATERIALIZED (
           SELECT message_json,timestamp_ms,message_id FROM messages
           WHERE account_id=? AND chat_jid=? AND from_me=0 AND tombstone_scope IS NULL
             AND message_json IS NOT NULL
           ORDER BY timestamp_ms DESC,message_id DESC LIMIT 25
         ), valid AS MATERIALIZED (
           SELECT CASE
             WHEN length(CAST(message_json AS BLOB))<=8192 AND json_valid(message_json)
             THEN message_json END AS json,timestamp_ms,message_id
           FROM recent
         )
         SELECT json_extract(json,'$.pushName') AS name FROM valid
         WHERE json_type(json,'$.pushName')='text'
           AND length(CAST(json_extract(json,'$.pushName') AS BLOB))<=512
           AND length(trim(json_extract(json,'$.pushName')))>0
         ORDER BY timestamp_ms DESC,message_id DESC LIMIT 1`,
      )
      .get(repo.accountId, jid) as { name: string } | null;
    const observedProfile = nonblank(message?.name ?? null);
    if (observedProfile) return { name: observedProfile, source: "profile" };
  }
  const name = chatName();
  return name ? { name, source: "chat" } : null;
}
