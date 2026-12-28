import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import type {
  AnyMessageContent,
  AuthenticationState,
  ChatModification,
  MiscMessageGenerationOptions,
  WAMessage,
} from "@whiskeysockets/baileys";
import { createNullLogger } from "../../src/core/logger";
import { WhatsAppRepository } from "../../src/storage/repository";
import type { SocketAdapter, SocketEvents, SocketFactory } from "../../src/whatsapp/adapter";
import { WhatsAppLifecycle } from "../../src/whatsapp/lifecycle";

type EventName =
  | "connection.update"
  | "creds.update"
  | "messaging-history.set"
  | "messaging-history.status"
  | "chats.upsert"
  | "chats.update"
  | "chats.delete"
  | "contacts.upsert"
  | "contacts.update"
  | "messages.upsert"
  | "messages.update"
  | "messages.delete"
  | "message-receipt.update";

class FakeSocket implements SocketAdapter {
  groupMetadata: NonNullable<SocketAdapter["groupMetadata"]> = async () => {
    throw new Error("not configured");
  };
  readonly listeners = new Map<EventName, Array<(data: never) => void>>();
  readonly ev: SocketEvents = {
    on: (event: EventName, listener: (data: never) => void) => {
      const listeners = this.listeners.get(event) ?? [];
      listeners.push(listener);
      this.listeners.set(event, listeners);
    },
  } as SocketEvents;
  readonly user = { id: "123@s.whatsapp.net", lid: "abc@lid" };
  connectCalls = 0;
  endCalls = 0;
  logoutCalls = 0;
  sent: Array<{ jid: string; content: AnyMessageContent; options?: MiscMessageGenerationOptions }> =
    [];
  modifications: Array<{ jid: string; modification: ChatModification }> = [];

  emit(event: EventName, data: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) listener(data as never);
  }

  async connect(): Promise<void> {
    this.connectCalls += 1;
    this.emit("connection.update", { connection: "open" });
  }

  async end(): Promise<void> {
    this.endCalls += 1;
  }

  async logout(): Promise<void> {
    this.logoutCalls += 1;
  }

  async sendMessage(
    jid: string,
    content: AnyMessageContent,
    options?: MiscMessageGenerationOptions,
  ): Promise<WAMessage> {
    this.sent.push({ jid, content, ...(options ? { options } : {}) });
    return { key: { remoteJid: jid, id: "fixture-sent", fromMe: true } };
  }

  async chatModify(modification: ChatModification, jid: string): Promise<void> {
    this.modifications.push({ jid, modification });
  }
}

const resources: Array<{ db: Database; dir: string }> = [];
afterEach(async () => {
  for (const { db, dir } of resources.splice(0)) {
    try {
      db.close();
    } catch {
      // Already closed by a failing test.
    }
    await rm(dir, { recursive: true, force: true });
  }
});

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initAuthCreds } from "@whiskeysockets/baileys";

async function setup(): Promise<{ repo: WhatsAppRepository; dir: string; db: Database }> {
  const dir = await mkdtemp(join(tmpdir(), "whatsapp-mcp-life-"));
  const db = new Database(":memory:");
  const repo = new WhatsAppRepository(db, "lifecycle-test");
  resources.push({ db, dir });
  return { repo, dir, db };
}

function factoryFor(sockets: FakeSocket[], authStates: AuthenticationState[] = []): SocketFactory {
  return (_auth: AuthenticationState) => {
    authStates.push(_auth);
    const socket = new FakeSocket();
    sockets.push(socket);
    return socket;
  };
}

describe("WhatsAppLifecycle", () => {
  test("dispatches a group mention with the exact participant metadata", async () => {
    const { repo, dir } = await setup();
    const sockets: FakeSocket[] = [];
    const lifecycle = new WhatsAppLifecycle({
      accountId: "lifecycle-test",
      lockPath: join(dir, "connection.lock"),
      repository: repo,
      logger: createNullLogger(),
      socketFactory: factoryFor(sockets),
    });
    try {
      await lifecycle.start(true);
      const socket = sockets[0] as FakeSocket;
      socket.emit("connection.update", { connection: "open" });
      expect(await lifecycle.sendMention("123@g.us", "@222 Test", "222@lid")).toBe("fixture-sent");
      expect(socket.sent).toEqual([
        {
          jid: "123@g.us",
          content: { text: "@222 Test", mentions: ["222@lid"], linkPreview: null },
        },
      ]);
    } finally {
      await lifecycle.stop();
    }
  });

  test("rejects malformed event envelopes and continues ingesting valid events", async () => {
    const { repo, dir } = await setup();
    const sockets: FakeSocket[] = [];
    const lifecycle = new WhatsAppLifecycle({
      accountId: "lifecycle-test",
      lockPath: join(dir, "connection.lock"),
      repository: repo,
      logger: createNullLogger(),
      socketFactory: factoryFor(sockets),
    });
    try {
      await lifecycle.start(true);
      const socket = sockets[0] as FakeSocket;
      for (const event of [
        "connection.update",
        "messaging-history.set",
        "messaging-history.status",
        "chats.upsert",
        "chats.update",
        "chats.delete",
        "contacts.upsert",
        "contacts.update",
        "messages.upsert",
        "messages.update",
        "messages.delete",
        "message-receipt.update",
      ] as EventName[]) {
        expect(() => socket.emit(event, null)).not.toThrow();
      }
      expect(() => socket.emit("chats.upsert", [{ id: "partial@g.us" }, null])).not.toThrow();
      expect(repo.db.query("SELECT COUNT(*) AS n FROM chats").get()).toEqual({ n: 0 });
      socket.emit("connection.update", { connection: "open" });
      socket.emit("messages.upsert", {
        messages: [
          {
            key: { remoteJid: "fixture@s.whatsapp.net", id: "valid", fromMe: false },
            message: { conversation: "fixture" },
          },
        ],
      });
      expect(repo.getConnectionState()).toBe("open");
      expect(repo.db.query("SELECT message_id FROM messages").all()).toEqual([
        { message_id: "valid" },
      ]);
    } finally {
      await lifecycle.stop();
    }
  });

  test("late socket events after unlink and database close are ignored", async () => {
    const { repo, dir, db } = await setup();
    const sockets: FakeSocket[] = [];
    const lifecycle = new WhatsAppLifecycle({
      accountId: "lifecycle-test",
      lockPath: join(dir, "connection.lock"),
      repository: repo,
      logger: createNullLogger(),
      socketFactory: factoryFor(sockets),
    });
    await lifecycle.start(true);
    const socket = sockets[0] as FakeSocket;
    socket.emit("connection.update", { connection: "open" });
    await lifecycle.unlink(async () => true);
    await lifecycle.stop();
    expect(repo.loadCreds()).toBeUndefined();
    expect(repo.getConnectionState()).toBe("logged_out");
    socket.emit("creds.update", {});
    expect(repo.loadCreds()).toBeUndefined();
    db.close();
    for (const [event, data] of [
      [
        "connection.update",
        { connection: "close", lastDisconnect: { error: { output: { statusCode: 401 } } } },
      ],
      ["connection.update", { connection: "open" }],
      ["creds.update", {}],
      ["messaging-history.set", {}],
      ["messaging-history.status", {}],
      ["chats.upsert", [{ id: "1@g.us" }]],
      ["chats.update", [{ id: "1@g.us" }]],
      ["chats.delete", ["1@g.us"]],
      ["contacts.upsert", [{ id: "1@lid" }]],
      ["contacts.update", [{ id: "1@lid" }]],
      ["messages.upsert", { messages: [] }],
      ["messages.update", []],
      ["messages.delete", { keys: [] }],
      ["message-receipt.update", []],
    ] as Array<[EventName, unknown]>) {
      expect(() => socket.emit(event, data)).not.toThrow();
    }
  });

  test("failed or offline logout retains local credentials and signal keys", async () => {
    const { repo, dir } = await setup();
    const sockets: FakeSocket[] = [];
    const lifecycle = new WhatsAppLifecycle({
      accountId: "lifecycle-test",
      lockPath: join(dir, "connection.lock"),
      repository: repo,
      logger: createNullLogger(),
      socketFactory: factoryFor(sockets),
    });
    await lifecycle.start(true);
    repo.setKeys({ session: { "fixture-key": Buffer.from("fixture") } });
    const socket = sockets[0] as FakeSocket;
    socket.emit("connection.update", { connection: "open" });
    socket.logout = async () => {
      throw new Error("fixture network failure");
    };
    await expect(lifecycle.unlink(async () => true)).rejects.toThrow("fixture network failure");
    expect(repo.loadCreds()).toBeDefined();
    expect(repo.getKeys("session", ["fixture-key"])["fixture-key"]).toBeDefined();
    await lifecycle.stop();
    await expect(lifecycle.unlink(async () => true)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(repo.loadCreds()).toBeDefined();
    expect(repo.getKeys("session", ["fixture-key"])["fixture-key"]).toBeDefined();
  });

  test("unconfirmed remote logout retains credentials even after logout request succeeds", async () => {
    const { repo, dir } = await setup();
    const sockets: FakeSocket[] = [];
    const lifecycle = new WhatsAppLifecycle({
      accountId: "lifecycle-test",
      lockPath: join(dir, "connection.lock"),
      repository: repo,
      logger: createNullLogger(),
      socketFactory: factoryFor(sockets),
    });
    await lifecycle.start(true);
    const socket = sockets[0] as FakeSocket;
    socket.emit("connection.update", { connection: "open" });
    repo.setKeys({ session: { "fixture-key": Buffer.from("fixture") } });
    await expect(lifecycle.unlink(async () => false)).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    expect(socket.logoutCalls).toBe(1);
    expect(repo.loadCreds()).toBeDefined();
    expect(repo.getKeys("session", ["fixture-key"])["fixture-key"]).toBeDefined();
    await lifecycle.stop();
  });
  test("mute and unmute pass exact explicit values through chatModify", async () => {
    const { repo, dir } = await setup();
    const sockets: FakeSocket[] = [];
    const lifecycle = new WhatsAppLifecycle({
      accountId: "lifecycle-test",
      lockPath: join(dir, "connection.lock"),
      repository: repo,
      logger: createNullLogger(),
      socketFactory: factoryFor(sockets),
    });
    try {
      await lifecycle.start(true);
      const socket = sockets[0] as FakeSocket;
      socket.emit("connection.update", { connection: "open" });
      await lifecycle.muteChat("123@g.us", 1800000060000);
      await lifecycle.muteChat("123@g.us", null);
      expect(socket.modifications).toEqual([
        { jid: "123@g.us", modification: { mute: 1800000060000 } },
        { jid: "123@g.us", modification: { mute: null } },
      ]);
    } finally {
      await lifecycle.stop();
    }
  });
  test("group metadata surfaces permission and rate errors without leaking upstream details", async () => {
    const { repo, dir } = await setup();
    const sockets: FakeSocket[] = [];
    const lifecycle = new WhatsAppLifecycle({
      accountId: "lifecycle-test",
      lockPath: join(dir, "connection.lock"),
      repository: repo,
      logger: createNullLogger(),
      socketFactory: factoryFor(sockets),
    });
    try {
      await expect(lifecycle.getGroupMetadata("1@g.us")).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
      await lifecycle.start(true);
      const socket = sockets[0] as FakeSocket;
      socket.emit("connection.update", { connection: "open" });
      socket.groupMetadata = async () => {
        throw { output: { statusCode: 403 }, secret: "private" };
      };
      await expect(lifecycle.getGroupMetadata("1@g.us")).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
      });
      socket.groupMetadata = async () => {
        throw { output: { statusCode: 429 } };
      };
      await expect(lifecycle.getGroupMetadata("1@g.us")).rejects.toMatchObject({
        code: "RATE_LIMITED",
      });
    } finally {
      await lifecycle.stop();
    }
  });
  test("uses distinct Baileys operations for local deletion and revoke", async () => {
    const { repo, dir } = await setup();
    const sockets: FakeSocket[] = [];
    const lifecycle = new WhatsAppLifecycle({
      accountId: "lifecycle-test",
      lockPath: join(dir, "connection.lock"),
      repository: repo,
      logger: createNullLogger(),
      socketFactory: factoryFor(sockets),
    });
    try {
      await lifecycle.start(true);
      const socket = sockets[0] as FakeSocket;
      socket.emit("connection.update", { connection: "open" });
      const key = { remoteJid: "chat@s.whatsapp.net", id: "original", fromMe: true };
      expect(lifecycle.canDeleteForMe()).toBe(true);
      await lifecycle.deleteForMe("chat@s.whatsapp.net", key, 1700000000);
      expect(socket.modifications).toEqual([
        {
          jid: "chat@s.whatsapp.net",
          modification: { deleteForMe: { key, timestamp: 1700000000, deleteMedia: false } },
        },
      ]);
      expect(await lifecycle.deleteForEveryone("chat@s.whatsapp.net", key)).toBe("fixture-sent");
      expect(socket.sent).toEqual([{ jid: "chat@s.whatsapp.net", content: { delete: key } }]);
    } finally {
      await lifecycle.stop();
    }
  });
  test("passes the approved edit key and disables link preview fetch", async () => {
    const { repo, dir } = await setup();
    const sockets: FakeSocket[] = [];
    const lifecycle = new WhatsAppLifecycle({
      accountId: "lifecycle-test",
      lockPath: join(dir, "connection.lock"),
      repository: repo,
      logger: createNullLogger(),
      socketFactory: factoryFor(sockets),
    });
    try {
      await lifecycle.start(true);
      const socket = sockets[0] as FakeSocket;
      socket.emit("connection.update", { connection: "open" });
      const key = { remoteJid: "chat@s.whatsapp.net", id: "original", fromMe: true };
      expect(await lifecycle.editText("chat@s.whatsapp.net", key, "replacement")).toBe(
        "fixture-sent",
      );
      expect(socket.sent).toEqual([
        {
          jid: "chat@s.whatsapp.net",
          content: { text: "replacement", edit: key, linkPreview: null },
        },
      ]);
    } finally {
      await lifecycle.stop();
    }
  });
  test("uses Baileys reaction content with the exact approved key and empty-string removal", async () => {
    const { repo, dir } = await setup();
    const sockets: FakeSocket[] = [];
    const lifecycle = new WhatsAppLifecycle({
      accountId: "lifecycle-test",
      lockPath: join(dir, "connection.lock"),
      repository: repo,
      logger: createNullLogger(),
      socketFactory: factoryFor(sockets),
    });
    try {
      await lifecycle.start(true);
      const socket = sockets[0] as FakeSocket;
      socket.emit("connection.update", { connection: "open" });
      const key = { remoteJid: "123@g.us", id: "original", fromMe: false, participant: "999@lid" };
      expect(await lifecycle.sendReaction("123@g.us", key, "")).toBe("fixture-sent");
      expect(socket.sent).toEqual([
        {
          jid: "123@g.us",
          content: { react: { key, text: "" } },
        },
      ]);
    } finally {
      await lifecycle.stop();
    }
  });
  test("uses Baileys native forwarding content without changing the approved snapshot", async () => {
    const { repo, dir } = await setup();
    const sockets: FakeSocket[] = [];
    const lifecycle = new WhatsAppLifecycle({
      accountId: "lifecycle-test",
      lockPath: join(dir, "connection.lock"),
      repository: repo,
      logger: createNullLogger(),
      socketFactory: factoryFor(sockets),
    });
    try {
      await lifecycle.start(true);
      const socket = sockets[0] as FakeSocket;
      socket.emit("connection.update", { connection: "open" });
      const source: WAMessage = {
        key: { remoteJid: "source@s.whatsapp.net", id: "original", fromMe: false },
        message: { conversation: "fixture" },
      };
      expect(await lifecycle.forwardMessage("destination@s.whatsapp.net", source)).toBe(
        "fixture-sent",
      );
      expect(socket.sent).toEqual([
        {
          jid: "destination@s.whatsapp.net",
          content: { forward: source },
        },
      ]);
    } finally {
      await lifecycle.stop();
    }
  });
  test("passes exact quoted message and disables link previews when replying", async () => {
    const { repo, dir } = await setup();
    const sockets: FakeSocket[] = [];
    const lifecycle = new WhatsAppLifecycle({
      accountId: "lifecycle-test",
      lockPath: join(dir, "connection.lock"),
      repository: repo,
      logger: createNullLogger(),
      socketFactory: factoryFor(sockets),
    });
    try {
      await lifecycle.start(true);
      const socket = sockets[0] as FakeSocket;
      socket.emit("connection.update", { connection: "open" });
      const quoted: WAMessage = {
        key: { remoteJid: "chat@s.whatsapp.net", id: "quoted", fromMe: false },
        message: { conversation: "fixture" },
      };
      expect(await lifecycle.sendReply("chat@s.whatsapp.net", "reply", quoted)).toBe(
        "fixture-sent",
      );
      expect(socket.sent).toEqual([
        {
          jid: "chat@s.whatsapp.net",
          content: { text: "reply", linkPreview: null },
          options: { quoted },
        },
      ]);
    } finally {
      await lifecycle.stop();
    }
  });
  test("uses Baileys' canonical Opus MIME when sending Ogg audio", async () => {
    const { repo, dir } = await setup();
    const sockets: FakeSocket[] = [];
    const lifecycle = new WhatsAppLifecycle({
      accountId: "lifecycle-test",
      lockPath: join(dir, "connection.lock"),
      repository: repo,
      logger: createNullLogger(),
      socketFactory: factoryFor(sockets),
    });
    try {
      await lifecycle.start(true);
      const socket = sockets[0] as FakeSocket;
      socket.emit("connection.update", { connection: "open" });
      const audio = Buffer.from("OggSfixture");
      expect(
        await lifecycle.sendMedia("chat@s.whatsapp.net", {
          mime: "audio/ogg",
          bytes: audio,
          fileName: "fixture.ogg",
          caption: "fixture",
        }),
      ).toBe("fixture-sent");
      expect(socket.sent[0]?.content).toEqual({
        audio,
        mimetype: "audio/ogg; codecs=opus",
      });
    } finally {
      await lifecycle.stop();
    }
  });

  test("sets the PTT flag only for the separately approved voice-note audio path", async () => {
    const { repo, dir } = await setup();
    const sockets: FakeSocket[] = [];
    const lifecycle = new WhatsAppLifecycle({
      accountId: "lifecycle-test",
      lockPath: join(dir, "connection.lock"),
      repository: repo,
      logger: createNullLogger(),
      socketFactory: factoryFor(sockets),
    });
    try {
      await lifecycle.start(true);
      const socket = sockets[0] as FakeSocket;
      socket.emit("connection.update", { connection: "open" });
      const bytes = Buffer.from("OggSfixture");
      await lifecycle.sendMedia("chat@s.whatsapp.net", {
        mime: "audio/ogg",
        bytes,
        fileName: "voice.ogg",
        caption: "",
        ptt: true,
      });
      expect(socket.sent[0]?.content).toEqual({
        audio: bytes,
        mimetype: "audio/ogg; codecs=opus",
        ptt: true,
      });
    } finally {
      await lifecycle.stop();
    }
  });

  test("publishes status only to the explicitly supplied audience", async () => {
    const { repo, dir } = await setup();
    const sockets: FakeSocket[] = [];
    const lifecycle = new WhatsAppLifecycle({
      accountId: "lifecycle-test",
      lockPath: join(dir, "connection.lock"),
      repository: repo,
      logger: createNullLogger(),
      socketFactory: factoryFor(sockets),
    });
    try {
      await lifecycle.start(true);
      const socket = sockets[0] as FakeSocket;
      socket.emit("connection.update", { connection: "open" });
      const audience = ["123@s.whatsapp.net", "456@lid"];
      await lifecycle.publishTextStatus("explicit audience only", audience);
      expect(socket.sent).toEqual([
        {
          jid: "status@broadcast",
          content: { text: "explicit audience only" },
          options: { statusJidList: audience },
        },
      ]);
      const image = Buffer.from("validated-image");
      await lifecycle.publishMediaStatus("image", image, "image/png", "caption", audience);
      expect(socket.sent[1]).toEqual({
        jid: "status@broadcast",
        content: { image, mimetype: "image/png", caption: "caption" },
        options: { statusJidList: audience },
      });
      const video = Buffer.from("validated-video");
      await lifecycle.publishMediaStatus("video", video, "video/mp4", "", audience);
      expect(socket.sent[2]).toEqual({
        jid: "status@broadcast",
        content: { video, mimetype: "video/mp4" },
        options: { statusJidList: audience },
      });
      expect(lifecycle.canPublishStatus()).toBe(true);
    } finally {
      await lifecycle.stop();
    }
  });
  test("initializes auth for explicit link, persists QR state and identity on open", async () => {
    const { repo, dir } = await setup();
    const sockets: FakeSocket[] = [];
    const authStates: AuthenticationState[] = [];
    const qrs: string[] = [];
    const lifecycle = new WhatsAppLifecycle({
      accountId: "lifecycle-test",
      lockPath: join(dir, "connection.lock"),
      repository: repo,
      logger: createNullLogger(),
      socketFactory: factoryFor(sockets, authStates),
      onQr: (qr) => qrs.push(qr),
    });
    await lifecycle.start(true);
    const socket = sockets[0];
    expect(socket).toBeDefined();
    socket?.emit("connection.update", { qr: "fixture-qr" });
    expect(repo.getConnectionState()).toBe("qr");
    expect(qrs).toEqual(["fixture-qr"]);
    socket?.emit("connection.update", { connection: "open" });
    expect(repo.getConnectionState()).toBe("open");
    expect(repo.getIdentity()).toEqual({ meJid: "123@s.whatsapp.net", meLid: "abc@lid" });
    await lifecycle.stop();
    expect(socket?.endCalls).toBe(1);
    expect(repo.getConnectionState()).toBe("disconnected");
  });

  test("persists creds updates and ingests incoming events", async () => {
    const { repo, dir } = await setup();
    const sockets: FakeSocket[] = [];
    const authStates: AuthenticationState[] = [];
    const lifecycle = new WhatsAppLifecycle({
      accountId: "lifecycle-test",
      lockPath: join(dir, "connection.lock"),
      repository: repo,
      logger: createNullLogger(),
      socketFactory: factoryFor(sockets, authStates),
    });
    await lifecycle.start(true);
    const socket = sockets[0] as FakeSocket;
    socket.emit("messages.upsert", {
      type: "notify",
      messages: [
        {
          key: { remoteJid: "chat@s.whatsapp.net", id: "incoming", fromMe: false },
          messageTimestamp: 1_700_000_000,
          message: { conversation: "fixture content" },
        },
      ],
    });
    const count = repo.db.query("SELECT count(*) AS n FROM messages").get();
    expect(count).toEqual({ n: 1 });
    if (authStates[0]) authStates[0].creds.registered = true;
    socket.emit("creds.update", {});
    expect(repo.loadCreds()?.registered).toBe(true);
    await lifecycle.stop();
  });

  test("terminal logout does not reconnect; user must explicitly relink", async () => {
    const { repo, dir } = await setup();
    const sockets: FakeSocket[] = [];
    const lifecycle = new WhatsAppLifecycle({
      accountId: "lifecycle-test",
      lockPath: join(dir, "connection.lock"),
      repository: repo,
      logger: createNullLogger(),
      socketFactory: factoryFor(sockets),
      sleep: async () => {},
    });
    await lifecycle.start(true);
    sockets[0]?.emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: 401 } } },
    });
    expect(repo.getConnectionState()).toBe("logged_out");
    expect(sockets).toHaveLength(1);
    await lifecycle.stop();
    expect(repo.getConnectionState()).toBe("logged_out");
  });

  test("terminal logout cancels an already waiting transient reconnect", async () => {
    const { repo, dir } = await setup();
    const sockets: FakeSocket[] = [];
    let resume: (() => void) | undefined;
    const lifecycle = new WhatsAppLifecycle({
      accountId: "lifecycle-test",
      lockPath: join(dir, "connection.lock"),
      repository: repo,
      logger: createNullLogger(),
      socketFactory: factoryFor(sockets),
      sleep: () =>
        new Promise<void>((resolve) => {
          resume = resolve;
        }),
    });
    try {
      await lifecycle.start(true);
      const socket = sockets[0] as FakeSocket;
      socket.emit("connection.update", {
        connection: "close",
        lastDisconnect: { error: { output: { statusCode: 408 } } },
      });
      expect(repo.getConnectionState()).toBe("reconnecting");
      socket.emit("connection.update", {
        connection: "close",
        lastDisconnect: { error: { output: { statusCode: 401 } } },
      });
      expect(repo.getConnectionState()).toBe("logged_out");
      socket.emit("connection.update", { connection: "open" });
      expect(repo.getConnectionState()).toBe("logged_out");
      if (!resume) throw new Error("Expected reconnect delay");
      resume();
      await Bun.sleep(0);
      expect(socket.connectCalls).toBe(0);
      expect(repo.getConnectionState()).toBe("logged_out");
    } finally {
      await lifecycle.stop();
    }
  });

  test("terminal logout prevents socket replacement when an in-flight reconnect fails", async () => {
    const { repo, dir } = await setup();
    const sockets: FakeSocket[] = [];
    let rejectConnect: ((error: Error) => void) | undefined;
    const lifecycle = new WhatsAppLifecycle({
      accountId: "lifecycle-test",
      lockPath: join(dir, "connection.lock"),
      repository: repo,
      logger: createNullLogger(),
      socketFactory: factoryFor(sockets),
      sleep: async () => {},
    });
    try {
      await lifecycle.start(true);
      const socket = sockets[0] as FakeSocket;
      socket.connect = () =>
        new Promise<void>((_resolve, reject) => {
          rejectConnect = reject;
        });
      socket.emit("connection.update", {
        connection: "close",
        lastDisconnect: { error: { output: { statusCode: 408 } } },
      });
      await Bun.sleep(0);
      if (!rejectConnect) throw new Error("Expected reconnect attempt");
      socket.emit("connection.update", {
        connection: "close",
        lastDisconnect: { error: { output: { statusCode: 401 } } },
      });
      rejectConnect(new Error("synthetic failure"));
      await Bun.sleep(0);
      expect(sockets).toHaveLength(1);
      expect(repo.getConnectionState()).toBe("logged_out");
    } finally {
      await lifecycle.stop();
    }
  });

  test("refuses to overwrite a linked account during link", async () => {
    const { repo, dir } = await setup();
    const creds = initAuthCreds();
    creds.registered = true;
    creds.me = { id: "linked@s.whatsapp.net" };
    repo.saveCreds(creds);
    const lifecycle = new WhatsAppLifecycle({
      accountId: "lifecycle-test",
      lockPath: join(dir, "connection.lock"),
      repository: repo,
      logger: createNullLogger(),
      socketFactory: factoryFor([]),
    });
    await expect(lifecycle.start(true)).rejects.toMatchObject({ code: "CONFLICT" });
    repo.setConnectionState("logged_out");
    await expect(lifecycle.start(true)).rejects.toThrow("bun run cli -- unlink");
    await expect(lifecycle.unlink(async () => false)).rejects.toThrow("retained");
    expect(repo.loadCreds()?.me?.id).toBe("linked@s.whatsapp.net");
  });

  test("transient close during connect keeps retrying at the cap until recovery", async () => {
    const { repo, dir } = await setup();
    repo.saveCreds(initAuthCreds());
    const sockets: FakeSocket[] = [];
    const delays: number[] = [];
    const lifecycle = new WhatsAppLifecycle({
      accountId: "lifecycle-test",
      lockPath: join(dir, "connection.lock"),
      repository: repo,
      logger: createNullLogger(),
      socketFactory: factoryFor(sockets),
      sleep: async (ms) => {
        delays.push(ms);
      },
      random: () => 0,
      baseReconnectDelayMs: 100,
      maxReconnectDelayMs: 200,
      maxReconnectAttempts: 2,
    });
    await lifecycle.start(false);
    const socket = sockets[0] as FakeSocket;
    const close = () =>
      socket.emit("connection.update", {
        connection: "close",
        lastDisconnect: { error: { statusCode: 408 } },
      });
    socket.connect = async () => {
      if (++socket.connectCalls < 5) close();
      else socket.emit("connection.update", { connection: "open" });
    };
    close();
    await Bun.sleep(0);
    expect(delays).toEqual([50, 100, 200, 200, 200]);
    expect(lifecycle.snapshot()).toMatchObject({ state: "open", reconnectAttempt: 0 });
    expect(lifecycle.snapshot().nextReconnectAt).toBeUndefined();
    await lifecycle.stop();
  });

  test("retries transient disconnect with bounded backoff", async () => {
    const { repo, dir } = await setup();
    repo.saveCreds(initAuthCreds());
    const sockets: FakeSocket[] = [];
    const delays: number[] = [];
    const lifecycle = new WhatsAppLifecycle({
      accountId: "lifecycle-test",
      lockPath: join(dir, "connection.lock"),
      repository: repo,
      logger: createNullLogger(),
      socketFactory: factoryFor(sockets),
      sleep: async (ms) => {
        delays.push(ms);
      },
      random: () => 0,
      baseReconnectDelayMs: 100,
      maxReconnectDelayMs: 200,
      maxReconnectAttempts: 2,
    });
    await lifecycle.start(false);
    const socket = sockets[0] as FakeSocket;
    socket.emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: 408 } } },
    });
    await Bun.sleep(0);
    expect(socket.connectCalls).toBe(1);
    expect(delays).toEqual([50]);
    expect(repo.getConnectionState()).toBe("open");
    await lifecycle.stop();
  });
});
