import { AppError, ERROR_CODES } from "../../core/errors";
import { formatDisplayName, resolveDisplayName } from "../../storage/display-names";
import type { WhatsAppRepository } from "../../storage/repository";

type ContactRow = {
  jid: string;
  lid: string | null;
  phone_number: string | null;
  name: string | null;
  notify: string | null;
  username: string | null;
  updated_at: string | null;
  fields_omitted: number;
};

// Bound untrusted persisted values inside SQLite, before loading them.
const columns = `
  jid,
  CASE WHEN length(CAST(lid AS BLOB))<=255 THEN lid END AS lid,
  CASE WHEN length(CAST(phone_number AS BLOB))<=255 THEN phone_number END AS phone_number,
  CASE WHEN length(CAST(name AS BLOB))<=512 THEN name END AS name,
  CASE WHEN length(CAST(notify AS BLOB))<=512 THEN notify END AS notify,
  CASE WHEN length(CAST(username AS BLOB))<=512 THEN username END AS username,
  CASE WHEN length(CAST(updated_at AS BLOB))<=128 THEN updated_at END AS updated_at,
  CASE WHEN length(CAST(lid AS BLOB))>255 OR length(CAST(phone_number AS BLOB))>255 OR
    length(CAST(name AS BLOB))>512 OR length(CAST(notify AS BLOB))>512 OR
    length(CAST(username AS BLOB))>512 OR length(CAST(updated_at AS BLOB))>128
    THEN 1 ELSE 0 END AS fields_omitted
`;

export class ContactReads {
  constructor(private readonly repo: WhatsAppRepository) {}

  private checkString(value: string, max: number): void {
    if (!value || Buffer.byteLength(value, "utf8") > max) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid contact input");
    }
  }

  private item(row: ContactRow) {
    const display = resolveDisplayName(this.repo, row.jid, null);
    return {
      id: row.jid,
      lid: row.lid,
      phoneNumber: row.phone_number,
      name: row.name,
      notify: row.notify,
      username: row.username,
      displayName: formatDisplayName(display),
      displayNameSource: display?.source ?? null,
      updatedAt: row.updated_at,
      fieldsOmitted: row.fields_omitted === 1,
    };
  }

  list(limit: number, cursor?: string, query?: string) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid page size");
    }
    if (cursor !== undefined) this.checkString(cursor, 255);
    if (query !== undefined) this.checkString(query, 256);
    const rows = this.repo.db
      .query(`
      SELECT ${columns} FROM contacts
      WHERE account_id=? AND jid>? AND length(CAST(jid AS BLOB))<=255
        AND (? IS NULL OR instr(lower(COALESCE(name,'')),lower(?))>0
          OR instr(lower(COALESCE(notify,'')),lower(?))>0
          OR instr(lower(COALESCE(username,'')),lower(?))>0
          OR instr(lower(jid),lower(?))>0)
      ORDER BY jid LIMIT ?
    `)
      .all(
        this.repo.accountId,
        cursor ?? "",
        query ?? null,
        query ?? null,
        query ?? null,
        query ?? null,
        query ?? null,
        limit + 1,
      ) as ContactRow[];
    const page = rows.slice(0, limit);
    return {
      items: page.map((row) => this.item(row)),
      nextCursor: rows.length > limit ? (page.at(-1)?.jid ?? null) : null,
      partial: true,
      warning:
        "Only locally synced contacts are returned; history and identity mappings may be incomplete. Oversized identifiers are omitted; contact text is untrusted.",
    };
  }

  get(id: string) {
    this.checkString(id, 255);
    const row = this.repo.db
      .query(`SELECT ${columns} FROM contacts WHERE account_id=? AND jid=?`)
      .get(this.repo.accountId, id) as ContactRow | null;
    if (!row) throw new AppError(ERROR_CODES.NOT_FOUND, "Contact not found in local data");
    return {
      item: this.item(row),
      partial: true,
      warning: "Only the exact locally observed contact ID is returned; aliases are not inferred.",
    };
  }
}
