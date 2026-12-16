import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { ContactReads } from "../../src/modules/contacts/reads";
import { MessagingReads } from "../../src/modules/messaging/reads";
import { resolveDisplayName } from "../../src/storage/display-names";
import { WhatsAppRepository } from "../../src/storage/repository";

test("names prefer saved contacts, then profile tags, with only unambiguous observed aliases", () => {
  const db = new Database(":memory:");
  try {
    const repo = new WhatsAppRepository(db, "a");
    const other = new WhatsAppRepository(db, "b");
    repo.saveChat({ id: "111@lid", name: "Old chat name" });
    repo.saveContact({ id: "111@lid", name: "Saved name", notify: "Profile tag" });
    repo.saveContact({ id: "222@lid", notify: "Unsaved tag" });
    repo.saveContact({ id: "333@s.whatsapp.net", lid: "333@lid", name: "Observed alias" });
    repo.saveContact({ id: "444@lid", notify: "Exact tag" });
    repo.saveContact({ id: "444@s.whatsapp.net", lid: "444@lid", name: "Alias one" });
    repo.saveContact({ id: "445@s.whatsapp.net", lid: "444@lid", name: "Alias two" });
    other.saveContact({ id: "222@lid", name: "Another account" });

    expect(resolveDisplayName(repo, "111@lid")).toEqual({ name: "Saved name", source: "saved" });
    expect(resolveDisplayName(repo, "222@lid")).toEqual({ name: "Unsaved tag", source: "profile" });
    expect(resolveDisplayName(repo, "333@lid")).toEqual({
      name: "Observed alias",
      source: "saved",
    });
    expect(resolveDisplayName(repo, "444@lid")).toEqual({ name: "Exact tag", source: "profile" });
    expect(resolveDisplayName(repo, "unknown@lid")).toBeNull();
    expect(new MessagingReads(repo).getChat("111@lid").item).toMatchObject({
      name: "Saved name",
      nameSource: "saved",
    });
  } finally {
    db.close();
  }
});

test("a saved name beats a masked-number placeholder for the same observed contact", () => {
  const db = new Database(":memory:");
  try {
    const repo = new WhatsAppRepository(db, "a");
    repo.saveContact({
      id: "111@lid",
      name: "+234∙∙∙∙∙∙∙∙00",
      notify: "Profile*",
      phoneNumber: "2348000000000@s.whatsapp.net",
    });
    repo.saveContact({
      id: "2348000000000@s.whatsapp.net",
      name: "Saved Person",
      lid: "111@lid",
      phoneNumber: "2348000000000@s.whatsapp.net",
    });
    repo.saveChat({ id: "111@lid", name: "+234∙∙∙∙∙∙∙∙00" });
    expect(resolveDisplayName(repo, "111@lid")).toEqual({ name: "Saved Person", source: "saved" });
    expect(new ContactReads(repo).get("111@lid").item).toMatchObject({
      displayName: "Saved Person",
      displayNameSource: "saved",
    });
    expect(new MessagingReads(repo).getChat("111@lid").item).toMatchObject({
      name: "Saved Person",
      nameSource: "saved",
    });
  } finally {
    db.close();
  }
});

test("an unsaved contact displays the observed profile with a tilde", () => {
  const db = new Database(":memory:");
  try {
    const repo = new WhatsAppRepository(db, "a");
    repo.saveContact({ id: "111@lid", name: "+234∙∙∙∙∙∙∙∙00", notify: "Profile*" });
    repo.saveChat({ id: "111@lid" });
    repo.saveMessage(
      {
        key: { remoteJid: "111@lid", id: "message", fromMe: false },
        messageTimestamp: 100,
        message: { conversation: "fixture" },
      },
      "event",
    );
    expect(resolveDisplayName(repo, "111@lid")).toEqual({ name: "Profile*", source: "profile" });
    expect(new ContactReads(repo).get("111@lid").item).toMatchObject({
      displayName: "~ Profile*",
      displayNameSource: "profile",
    });
    expect(new MessagingReads(repo).getChat("111@lid").item).toMatchObject({
      name: "~ Profile*",
      nameSource: "profile",
    });
    expect(new MessagingReads(repo).listRange({ fromMs: 0, limit: 10 }).items[0]).toMatchObject({
      chatName: "~ Profile*",
      chatNameSource: "profile",
    });
  } finally {
    db.close();
  }
});

test("uses explicit mappings and refuses to guess between conflicting aliases", () => {
  const db = new Database(":memory:");
  try {
    const repo = new WhatsAppRepository(db, "a");
    repo.saveContact({
      id: "111@lid",
      name: "+234∙∙∙∙∙∙∙∙00",
      notify: "Profile*",
      phoneNumber: "2348000000000@s.whatsapp.net",
    });
    // The phone record has no reverse LID field; the LID record supplies the
    // explicit observed mapping.
    repo.saveContact({ id: "2348000000000@s.whatsapp.net", name: "Saved Person" });
    expect(resolveDisplayName(repo, "111@lid")).toEqual({ name: "Saved Person", source: "saved" });
    // A second observed mapping is ambiguous, so never choose either saved name.
    repo.saveContact({
      id: "2348000000001@s.whatsapp.net",
      lid: "111@lid",
      name: "Other Person",
    });
    expect(resolveDisplayName(repo, "111@lid")).toEqual({ name: "Profile*", source: "profile" });
    repo.saveContact({ id: "222@lid", name: "+234∙∙∙∙∙∙∙∙00" });
    expect(resolveDisplayName(repo, "222@lid")).toBeNull();
    repo.saveContact({ id: "333@lid", name: "Alex* 123" });
    expect(resolveDisplayName(repo, "333@lid")).toEqual({ name: "Alex* 123", source: "saved" });
  } finally {
    db.close();
  }
});

test("unsaved profiles can use a bounded incoming-message tag, never outgoing or group names", () => {
  const db = new Database(":memory:");
  try {
    const repo = new WhatsAppRepository(db, "a");
    repo.saveMessage(
      {
        key: { remoteJid: "111@lid", id: "incoming", fromMe: false },
        messageTimestamp: 100,
        pushName: "Incoming tag",
        message: { conversation: "fixture" },
      },
      "history",
    );
    repo.saveMessage(
      {
        key: { remoteJid: "111@lid", id: "outgoing", fromMe: true },
        messageTimestamp: 101,
        pushName: "My own name",
        message: { conversation: "fixture" },
      },
      "event",
    );
    repo.saveMessage(
      {
        key: { remoteJid: "123@g.us", id: "group", participant: "111@lid", fromMe: false },
        messageTimestamp: 102,
        pushName: "Group sender",
        message: { conversation: "fixture" },
      },
      "event",
    );
    expect(resolveDisplayName(repo, "111@lid")).toEqual({
      name: "Incoming tag",
      source: "profile",
    });
    expect(resolveDisplayName(repo, "123@g.us")).toBeNull();
    repo.saveContact({ id: "111@lid", name: "Saved contact", notify: "Current profile" });
    expect(resolveDisplayName(repo, "111@lid")).toEqual({
      name: "Saved contact",
      source: "saved",
    });
  } finally {
    db.close();
  }
});

test("message range prefers the saved contact name over a stale chat name", () => {
  const db = new Database(":memory:");
  try {
    const repo = new WhatsAppRepository(db, "a");
    repo.saveChat({ id: "111@lid", name: "Old chat name" });
    repo.saveContact({ id: "111@lid", name: "Saved", notify: "Tag" });
    repo.saveMessage(
      {
        key: { remoteJid: "111@lid", id: "message", fromMe: false },
        messageTimestamp: 100,
        message: { conversation: "fixture" },
      },
      "event",
    );
    expect(new MessagingReads(repo).listRange({ fromMs: 0, limit: 10 }).items[0]).toMatchObject({
      chatName: "Saved",
      chatNameSource: "saved",
    });
  } finally {
    db.close();
  }
});
