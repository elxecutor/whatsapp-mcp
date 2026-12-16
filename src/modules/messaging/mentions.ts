import type { GroupMetadata } from "@whiskeysockets/baileys";
import { AppError, ERROR_CODES } from "../../core/errors";
import type { WhatsAppRepository } from "../../storage/repository";

export interface MentionMetadataSource {
  getGroupMetadata(jid: string): Promise<GroupMetadata>;
}

export interface MentionTarget {
  readonly groupSubject: string;
  readonly participantPhone: string | null;
}

/** Observe the exact member, without translating or guessing between identities. */
export async function inspectMentionTarget(
  repo: WhatsAppRepository,
  source: MentionMetadataSource,
  group: string,
  participant: string,
  timeoutMs: number,
): Promise<MentionTarget> {
  if (
    !repo.db.query("SELECT 1 FROM chats WHERE account_id=? AND jid=?").get(repo.accountId, group)
  ) {
    throw new AppError(ERROR_CODES.NOT_FOUND, "Group is not present in local account data");
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let metadata: GroupMetadata;
  try {
    metadata = await Promise.race([
      source.getGroupMetadata(group),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new AppError(ERROR_CODES.TIMEOUT, "Group metadata request timed out")),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (
    !metadata ||
    metadata.id !== group ||
    typeof metadata.subject !== "string" ||
    !metadata.subject.trim() ||
    Buffer.byteLength(metadata.subject, "utf8") > 512 ||
    !Array.isArray(metadata.participants) ||
    metadata.participants.length > 10_000
  ) {
    throw new AppError(ERROR_CODES.UNAVAILABLE, "Group metadata is inconsistent or incomplete");
  }
  if (metadata.addressingMode !== "lid" && metadata.addressingMode !== "pn") {
    throw new AppError(ERROR_CODES.UNSUPPORTED, "Group mention addressing mode is unavailable");
  }
  const suffix = metadata.addressingMode === "lid" ? "@lid" : "@s.whatsapp.net";
  if (!participant.endsWith(suffix)) {
    throw new AppError(
      ERROR_CODES.UNSUPPORTED,
      "Mention must use the exact participant ID in the group's addressing mode",
    );
  }
  const matches = metadata.participants.filter((member) => member?.id === participant);
  if (matches.length === 0)
    throw new AppError(
      ERROR_CODES.NOT_FOUND,
      "Mentioned person is not in the current group snapshot",
    );
  if (matches.length !== 1)
    throw new AppError(ERROR_CODES.UNAVAILABLE, "Group metadata contains duplicate participants");
  const providedPhone = matches[0]?.phoneNumber;
  if (
    providedPhone !== undefined &&
    providedPhone !== null &&
    (typeof providedPhone !== "string" || !/^[0-9]{1,20}@s\.whatsapp\.net$/.test(providedPhone))
  ) {
    throw new AppError(ERROR_CODES.UNAVAILABLE, "Mentioned person's phone mapping is invalid");
  }
  if (suffix === "@s.whatsapp.net" && providedPhone && providedPhone !== participant) {
    throw new AppError(ERROR_CODES.UNAVAILABLE, "Mentioned person's phone mapping is inconsistent");
  }
  return {
    groupSubject: metadata.subject,
    participantPhone: providedPhone ?? (suffix === "@s.whatsapp.net" ? participant : null),
  };
}
