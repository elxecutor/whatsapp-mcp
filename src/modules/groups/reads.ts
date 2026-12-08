import { createHash } from "node:crypto";
import type { GroupMetadata } from "@whiskeysockets/baileys";
import { AppError, ERROR_CODES } from "../../core/errors";
import type { WhatsAppRepository } from "../../storage/repository";

export interface GroupMetadataSource {
  getGroupMetadata(jid: string): Promise<GroupMetadata>;
}

const groupId = /^[0-9-]{1,240}@g\.us$/;
const memberId = /^[a-zA-Z0-9_.:-]{1,240}@(s\.whatsapp\.net|lid)$/;
const bounded = (v: unknown, max: number): string | null =>
  typeof v === "string" && Buffer.byteLength(v, "utf8") <= max ? v : null;

export class GroupReads {
  constructor(
    private readonly repo: WhatsAppRepository,
    private readonly source?: GroupMetadataSource,
    private readonly timeoutMs = 15_000,
  ) {}

  private validateGroup(jid: string) {
    if (!groupId.test(jid)) throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid group ID");
    const row = this.repo.db
      .query("SELECT 1 AS present FROM chats WHERE account_id=? AND jid=?")
      .get(this.repo.accountId, jid);
    if (!row)
      throw new AppError(ERROR_CODES.NOT_FOUND, "Group is not present in local account data");
  }

  list(limit: number, cursor?: string) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50 || (cursor && !groupId.test(cursor))) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid group page or cursor");
    }
    const rows = this.repo.db
      .query(`
      SELECT jid, CASE WHEN length(CAST(name AS BLOB))<=512 THEN name END AS name,
        CASE WHEN length(CAST(name AS BLOB))>512 THEN 1 ELSE 0 END AS name_omitted,
        CASE WHEN length(CAST(updated_at AS BLOB))<=128 THEN updated_at END AS updated_at
      FROM chats WHERE account_id=? AND jid>? AND substr(jid,-5)='@g.us'
        AND length(CAST(jid AS BLOB))<=245 AND length(substr(jid,1,length(jid)-5))>0
        AND substr(jid,1,length(jid)-5) NOT GLOB '*[^0-9-]*' ORDER BY jid LIMIT ?
    `)
      .all(this.repo.accountId, cursor ?? "", limit + 1) as Array<{
      jid: string;
      name: string | null;
      name_omitted: number;
      updated_at: string | null;
    }>;
    const page = rows.slice(0, limit);
    return {
      items: page.map((row) => ({
        id: row.jid,
        name: row.name,
        nameOmitted: row.name_omitted === 1,
        updatedAt: row.updated_at,
      })),
      nextCursor: rows.length > limit ? (page.at(-1)?.jid ?? null) : null,
      partial: true,
      warning:
        "Locally synced group chats only; membership and completeness are not established. Oversized IDs are omitted; names are untrusted.",
    };
  }

  private async metadata(jid: string): Promise<GroupMetadata> {
    this.validateGroup(jid);
    if (!this.source)
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Group metadata connection is not available");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const data = await Promise.race([
        this.source.getGroupMetadata(jid),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new AppError(ERROR_CODES.TIMEOUT, "Group metadata request timed out")),
            this.timeoutMs,
          );
        }),
      ]);
      if (
        !data ||
        data.id !== jid ||
        !Array.isArray(data.participants) ||
        data.participants.length > 10_000
      ) {
        throw new AppError(
          ERROR_CODES.UNAVAILABLE,
          "Group metadata is inconsistent or exceeds safety limits",
        );
      }
      return data;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async get(jid: string) {
    const data = await this.metadata(jid);
    return {
      item: {
        id: data.id,
        subject: bounded(data.subject, 512),
        owner: bounded(data.owner, 255),
        linkedParent: bounded(data.linkedParent, 255),
        addressingMode:
          data.addressingMode === "lid" || data.addressingMode === "pn"
            ? data.addressingMode
            : null,
        restrict: typeof data.restrict === "boolean" ? data.restrict : null,
        announce: typeof data.announce === "boolean" ? data.announce : null,
        memberAddMode: typeof data.memberAddMode === "boolean" ? data.memberAddMode : null,
        joinApprovalMode: typeof data.joinApprovalMode === "boolean" ? data.joinApprovalMode : null,
        reportedSize: Number.isSafeInteger(data.size) && (data.size ?? -1) >= 0 ? data.size : null,
        observedParticipants: data.participants.length,
        retrievedAt: new Date().toISOString(),
      },
      partial: true,
      warning:
        "Live metadata is a snapshot and may be incomplete or change. Subject and identifiers are untrusted; invite codes are withheld.",
    };
  }

  async members(jid: string, limit: number, cursor?: string) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50 || (cursor && cursor.length > 2048)) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid member page or cursor");
    }
    const data = await this.metadata(jid);
    const participants = data.participants
      .map((p) => {
        if (!p || typeof p.id !== "string" || !memberId.test(p.id)) {
          throw new AppError(ERROR_CODES.UNAVAILABLE, "Group member metadata is inconsistent");
        }
        return {
          id: p.id,
          lid: bounded(p.lid, 255),
          phoneNumber: bounded(p.phoneNumber, 255),
          admin: p.admin === "admin" || p.admin === "superadmin" ? p.admin : null,
          isAdmin: typeof p.isAdmin === "boolean" ? p.isAdmin : null,
          isSuperAdmin: typeof p.isSuperAdmin === "boolean" ? p.isSuperAdmin : null,
        };
      })
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    if (participants.some((p, i) => i > 0 && p.id === participants[i - 1]?.id)) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Group member metadata has duplicate IDs");
    }
    const hash = createHash("sha256").update(JSON.stringify(participants)).digest("hex");
    let after = "";
    if (cursor) {
      let decoded: unknown;
      try {
        decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
      } catch {
        throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid member cursor");
      }
      if (
        !Array.isArray(decoded) ||
        decoded.length !== 3 ||
        decoded[0] !== jid ||
        typeof decoded[1] !== "string" ||
        typeof decoded[2] !== "string" ||
        !memberId.test(decoded[2])
      ) {
        throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid member cursor");
      }
      if (decoded[1] !== hash)
        throw new AppError(ERROR_CODES.CONFLICT, "Group membership changed; restart pagination");
      after = decoded[2];
    }
    const remaining = participants.filter((p) => p.id > after);
    const page = remaining.slice(0, limit);
    return {
      items: page,
      nextCursor:
        remaining.length > limit
          ? Buffer.from(JSON.stringify([jid, hash, page.at(-1)?.id])).toString("base64url")
          : null,
      partial: true,
      retrievedAt: new Date().toISOString(),
      warning:
        "Live membership may be incomplete. Each page re-fetches metadata and requires an unchanged snapshot; identities are not inferred.",
    };
  }
}
