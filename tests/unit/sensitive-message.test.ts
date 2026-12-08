import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  containsSensitiveMessageFields,
  redactSensitiveMessageFields,
} from "../../src/core/sensitive-message";
import { MessagingMutations } from "../../src/modules/messaging/mutations";
import { WhatsAppRepository } from "../../src/storage/repository";

describe("private protocol fields", () => {
  test("recognizes nested secrets and serialized binary without mutating stored data", () => {
    const parsed = JSON.parse(
      '{"message":{"messageContextInfo":{"messageSecret":"fixture"},"nested":{"type":"Buffer","data":"c2VjcmV0"}}}',
    );
    expect(containsSensitiveMessageFields(parsed)).toBe(true);
    expect(redactSensitiveMessageFields(parsed)).toBe(true);
    expect(parsed.message.messageContextInfo).toBe("[REDACTED]");
    expect(parsed.message.nested).toBe("[REDACTED]");
  });

  test("fails closed for snapshot-bearing actions with private protocol fields", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "fixture");
      repo.setConnectionState("open", "123@s.whatsapp.net");
      const now = 1_700_000_000_000;
      const source = {
        key: { remoteJid: "456@s.whatsapp.net", id: "id", fromMe: true },
        messageTimestamp: now / 1000,
        message: { conversation: "visible", messageContextInfo: { messageSecret: "private" } },
      };
      repo.saveMessage(source, "event");
      const service = new MessagingMutations(
        repo,
        { canSend: () => false, sendText: async () => undefined },
        50,
        () => now,
      );
      const forward = service.prepareForward("789@s.whatsapp.net", "456@s.whatsapp.net", "id");
      expect(JSON.stringify(forward)).not.toContain("private");
      expect(forward.action.payload.sourceText).toBe("visible");
      const edit = service.prepareEdit("456@s.whatsapp.net", "id", "", "edited");
      expect(JSON.stringify(edit)).not.toContain("private");
      expect(edit.action.payload.originalText).toBe("visible");
      const deletion = service.prepareDelete("456@s.whatsapp.net", "id", "", "local");
      expect(JSON.stringify(deletion)).not.toContain("private");
      expect(deletion.action.payload.originalText).toBe("visible");
      const reply = service.prepareReply("456@s.whatsapp.net", "reply", "id");
      expect(JSON.stringify(reply)).not.toContain("private");
      expect(reply.action.payload.quotedText).toBe("visible");
    } finally {
      db.close();
    }
  });
});
