import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  type GroupMetadata,
  generateWAMessageContent,
  WAMessageAddressingMode,
} from "@whiskeysockets/baileys";
import { ApprovalGate } from "../../src/core/approvals";
import { formatApprovalReview } from "../../src/mcp/approval-display";
import { MessagingMutations, type TextSender } from "../../src/modules/messaging/mutations";
import { WhatsAppRepository } from "../../src/storage/repository";

const group = "12345@g.us";
const first = "111@lid";
const second = "222@lid";
const firstPhone = "2348000000001@s.whatsapp.net";
const secondPhone = "2348000000002@s.whatsapp.net";

function fixture() {
  const db = new Database(":memory:");
  const repo = new WhatsAppRepository(db, "fixture");
  repo.setConnectionState("open", "123@s.whatsapp.net");
  repo.saveChat({ id: group, name: "Fixture group" });
  repo.saveContact({ id: first, name: "あにき", phoneNumber: firstPhone });
  repo.saveContact({ id: second, name: "あにき", phoneNumber: secondPhone });
  let metadata: GroupMetadata = {
    id: group,
    subject: "Fixture group",
    owner: first,
    addressingMode: WAMessageAddressingMode.LID,
    participants: [
      { id: first, phoneNumber: firstPhone },
      { id: second, phoneNumber: secondPhone },
    ],
  };
  const calls: Array<[string, string, string]> = [];
  const sender: TextSender = {
    canSend: () => true,
    sendText: async () => {
      throw new Error("ordinary text must not be used for a mention");
    },
    getGroupMetadata: async () => metadata,
    sendMention: async (recipient, wireText, participant) => {
      calls.push([recipient, wireText, participant]);
      return "fixture-message-id";
    },
  };
  return {
    db,
    repo,
    calls,
    sender,
    gate: new ApprovalGate(repo),
    service: new MessagingMutations(repo, sender),
    setMetadata(value: GroupMetadata) {
      metadata = value;
    },
    getMetadata() {
      return metadata;
    },
  };
}

test("a mention binds the exact group, member, phone and text before one dispatch", async () => {
  const f = fixture();
  try {
    const prepared = await f.service.prepareMention(group, second, "Tag test");
    expect(prepared.action).toEqual({
      action: "send_mention",
      recipient: group,
      payload: {
        groupSubject: "Fixture group",
        participant: second,
        participantPhone: secondPhone,
        text: "Tag test",
      },
    });
    const review = formatApprovalReview(f.gate.review(prepared.approval.id), f.repo);
    expect(review).toContain("To: Fixture group (group)");
    expect(review).toContain("Tag: あにき (number ending 0002)");
    expect(review).toContain("Message:\n│ @あにき Tag test");
    expect(review).not.toContain("@lid");
    expect(review).not.toContain("@s.whatsapp.net");
    await expect(f.service.execute(prepared.approval.id, prepared.action)).rejects.toMatchObject({
      code: "APPROVAL_REQUIRED",
    });
    expect(f.calls).toEqual([]);
    f.gate.decide(prepared.approval.id, prepared.approval.digest, "approve");
    await expect(
      f.service.execute(prepared.approval.id, {
        ...prepared.action,
        payload: { ...prepared.action.payload, text: "Changed text" },
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });
    expect(f.gate.review(prepared.approval.id).state).toBe("approved");
    expect(await f.service.execute(prepared.approval.id, prepared.action)).toMatchObject({
      status: "submitted",
      delivery: "unknown",
      messageId: "fixture-message-id",
    });
    expect(f.calls).toEqual([[group, "@222 Tag test", second]]);
    await expect(f.service.execute(prepared.approval.id, prepared.action)).rejects.toMatchObject({
      code: "APPROVAL_REPLAYED",
    });
    expect(f.calls).toHaveLength(1);
    expect(JSON.stringify(f.db.query("SELECT * FROM action_approval_audit").all())).not.toContain(
      "Tag test",
    );
  } finally {
    f.db.close();
  }
});

test("only exact current members in a known addressing mode can be mentioned", async () => {
  const f = fixture();
  try {
    await expect(
      f.service.prepareMention("123@s.whatsapp.net", second, "Hi"),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(f.service.prepareMention(group, "abc@lid", "Hi")).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    await expect(f.service.prepareMention(group, second, "x".repeat(4096))).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    await expect(f.service.prepareMention(group, "999@lid", "Hi")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(f.service.prepareMention(group, secondPhone, "Hi")).rejects.toMatchObject({
      code: "UNSUPPORTED",
    });
    const { addressingMode: _addressingMode, ...withoutAddressingMode } = f.getMetadata();
    f.setMetadata(withoutAddressingMode);
    await expect(f.service.prepareMention(group, second, "Hi")).rejects.toMatchObject({
      code: "UNSUPPORTED",
    });
    f.setMetadata({
      ...f.getMetadata(),
      addressingMode: WAMessageAddressingMode.LID,
      participants: [{ id: second }, { id: second }],
    });
    await expect(f.service.prepareMention(group, second, "Hi")).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    expect(f.db.query("SELECT COUNT(*) AS count FROM action_approvals").get()).toEqual({
      count: 0,
    });
    expect(f.calls).toEqual([]);
  } finally {
    f.db.close();
  }
});

test("changed group or member data prevents dispatch without spending approval", async () => {
  const f = fixture();
  try {
    const prepared = await f.service.prepareMention(group, second, "Hi");
    f.gate.decide(prepared.approval.id, prepared.approval.digest, "approve");
    const original = f.getMetadata();
    f.setMetadata({ ...original, subject: "Changed group" });
    await expect(f.service.execute(prepared.approval.id, prepared.action)).rejects.toMatchObject({
      code: "APPROVAL_MISMATCH",
    });
    f.setMetadata({
      ...original,
      participants: [{ id: second, phoneNumber: firstPhone }],
    });
    await expect(f.service.execute(prepared.approval.id, prepared.action)).rejects.toMatchObject({
      code: "APPROVAL_MISMATCH",
    });
    f.setMetadata({ ...original, participants: [{ id: first, phoneNumber: firstPhone }] });
    await expect(f.service.execute(prepared.approval.id, prepared.action)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(f.gate.review(prepared.approval.id).state).toBe("approved");
    expect(f.calls).toEqual([]);
  } finally {
    f.db.close();
  }
});

test("PN-mode mentions use the observed phone ID without guessing an alias", async () => {
  const f = fixture();
  try {
    f.setMetadata({
      ...f.getMetadata(),
      addressingMode: WAMessageAddressingMode.PN,
      participants: [{ id: secondPhone }],
    });
    const prepared = await f.service.prepareMention(group, secondPhone, "Hi");
    expect(prepared.action.payload.participant).toBe(secondPhone);
    expect(prepared.action.payload.participantPhone).toBe(secondPhone);
    f.gate.decide(prepared.approval.id, prepared.approval.digest, "approve");
    await f.service.execute(prepared.approval.id, prepared.action);
    expect(f.calls).toEqual([[group, "@2348000000002 Hi", secondPhone]]);
    f.setMetadata({
      ...f.getMetadata(),
      participants: [{ id: secondPhone, phoneNumber: firstPhone }],
    });
    await expect(f.service.prepareMention(group, secondPhone, "Hi")).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
  } finally {
    f.db.close();
  }
});

test("unsaved mention approval shows the observed phone and profile name", async () => {
  const f = fixture();
  try {
    f.repo.saveContact({ id: second, name: "", notify: "Profile", phoneNumber: secondPhone });
    const prepared = await f.service.prepareMention(group, second, "Hi");
    const review = formatApprovalReview(f.gate.review(prepared.approval.id), f.repo);
    expect(review).toContain("Tag: +2348000000002 (~ Profile)");
    expect(review).toContain("Message:\n│ @Profile Hi");
    expect(review).not.toContain("@lid");
    expect(review).not.toContain("@s.whatsapp.net");
  } finally {
    f.db.close();
  }
});

test("an ambiguous mention send consumes the approval and is never retried", async () => {
  const f = fixture();
  let attempts = 0;
  f.sender.sendMention = async () => {
    attempts++;
    throw new Error("upstream details must not leak");
  };
  try {
    const prepared = await f.service.prepareMention(group, second, "Hi");
    f.gate.decide(prepared.approval.id, prepared.approval.digest, "approve");
    await expect(f.service.execute(prepared.approval.id, prepared.action)).rejects.toMatchObject({
      code: "AMBIGUOUS_SEND",
    });
    await expect(f.service.execute(prepared.approval.id, prepared.action)).rejects.toMatchObject({
      code: "APPROVAL_REPLAYED",
    });
    expect(attempts).toBe(1);
  } finally {
    f.db.close();
  }
});

test("pinned Baileys encodes the selected mention in message context", async () => {
  const content = await generateWAMessageContent(
    { text: "@222 Tag test", mentions: [second], linkPreview: null },
    {
      upload: async () => {
        throw new Error("unexpected upload");
      },
    },
  );
  expect(content.extendedTextMessage?.text).toBe("@222 Tag test");
  expect(content.extendedTextMessage?.contextInfo?.mentionedJid).toEqual([second]);
});
