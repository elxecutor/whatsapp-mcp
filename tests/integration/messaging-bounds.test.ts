import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MAX_PAGE_MESSAGE_JSON_BYTES } from "../../src/modules/messaging/reads";
import { WhatsAppRepository } from "../../src/storage/repository";

function payload(result: unknown): {
  data: {
    items?: Array<{ id: string; contentTruncated: boolean }>;
    item?: { contentTruncated: boolean };
    contentTruncated: boolean;
    contentWarning: string;
    nextCursor: string | null;
  };
} {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
  const text = content?.[0]?.text;
  if (text === undefined) throw new Error("Missing MCP text response");
  return JSON.parse(text);
}

describe("bounded messaging over MCP stdio", () => {
  test("returns explicit omissions and stable cursors without emitting oversized text", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-bounded-"));
    const dbPath = join(dir, "test.db");
    const db = new Database(dbPath);
    const repo = new WhatsAppRepository(db, "fixture");
    repo.setConnectionState("disconnected", "123@s.whatsapp.net");
    repo.saveContact({ id: "contact@lid", name: "Contact fixture" });
    repo.saveChat({ id: "123@g.us", name: "Group fixture" });
    repo.saveChat({ id: "own@s.whatsapp.net", name: "Archive fixture" });
    repo.saveMessage(
      {
        key: { remoteJid: "own@s.whatsapp.net", id: "attachment", fromMe: true },
        message: {
          documentMessage: {
            fileName: "integration-report.pdf",
            mediaKey: Buffer.from("integration-secret"),
          },
        },
      },
      "event",
    );
    const secret = Buffer.from("integration-private-protocol-secret");
    for (let i = 0; i < 12; i++) {
      repo.saveMessage(
        {
          key: { remoteJid: "chat@s.whatsapp.net", id: String(i).padStart(2, "0"), fromMe: false },
          message:
            i === 11
              ? { conversation: "quoted fixture", messageContextInfo: { messageSecret: secret } }
              : { conversation: i === 0 ? "Z".repeat(20_000) : "x".repeat(7700) },
        },
        "event",
      );
    }
    repo.saveMessage(
      {
        key: { remoteJid: "own@s.whatsapp.net", id: "own", fromMe: true },
        messageTimestamp: Math.floor(Date.now() / 1000) - 1,
        message: {
          conversation: "safe review fixture",
          messageContextInfo: { messageSecret: secret },
        },
      },
      "event",
    );
    db.close();

    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env))
      if (value !== undefined) env[key] = value;
    env.WHATSAPP_MCP_DATA_DIR = dir;
    env.WHATSAPP_MCP_DB_PATH = dbPath;
    env.WHATSAPP_MCP_ACCOUNT_ID = "fixture";
    env.WHATSAPP_MCP_LIVE_TESTS = "0";
    env.WHATSAPP_MCP_LOG_LEVEL = "error";
    const root = resolve(import.meta.dir, "../..");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["run", join(root, "src/index.ts")],
      cwd: root,
      env,
      stderr: "pipe",
    });
    const client = new Client({ name: "bounded-fixture", version: "1" });
    try {
      await client.connect(transport);
      const contacts = await client.callTool({
        name: "search_contacts",
        arguments: { query: "Contact fixture" },
      });
      expect(contacts.isError).toBeFalsy();
      const contactsRaw = (contacts as { content: Array<{ text: string }> }).content[0]?.text ?? "";
      expect(contactsRaw).toContain("contact@lid");
      expect(contactsRaw).toContain('"partial":true');
      const contact = await client.callTool({
        name: "get_contact",
        arguments: { id: "contact@lid" },
      });
      expect(contact.isError).toBeFalsy();
      const groups = await client.callTool({ name: "list_groups", arguments: {} });
      expect(groups.isError).toBeFalsy();
      const groupsRaw = (groups as { content: Array<{ text: string }> }).content[0]?.text ?? "";
      expect(groupsRaw).toContain("Group fixture");
      expect(groupsRaw).toContain('"partial":true');
      const group = await client.callTool({ name: "get_group", arguments: { jid: "123@g.us" } });
      const groupRaw = (group as { content: Array<{ text: string }> }).content[0]?.text ?? "";
      expect(groupRaw).toContain("UNAVAILABLE");
      const prepareGroup = await client.callTool({
        name: "prepare_add_members",
        arguments: { recipient: "123@g.us", participants: ["1@lid"] },
      });
      expect(prepareGroup.isError).toBeFalsy();
      const groupActionRaw =
        (prepareGroup as { content: Array<{ text: string }> }).content[0]?.text ?? "";
      const groupAction = JSON.parse(groupActionRaw) as {
        data: { approval: { id: string }; action: unknown };
      };
      const executeGroup = await client.callTool({
        name: "execute_approved_action",
        arguments: { approvalId: groupAction.data.approval.id, action: groupAction.data.action },
      });
      const executeRaw =
        (executeGroup as { content: Array<{ text: string }> }).content[0]?.text ?? "";
      expect(executeRaw).toContain("UNAVAILABLE");
      const prepareCreate = await client.callTool({
        name: "prepare_create_group",
        arguments: { subject: "offline fixture", participants: ["1@lid"] },
      });
      expect(prepareCreate.isError).toBeFalsy();
      const createRaw =
        (prepareCreate as { content: Array<{ text: string }> }).content[0]?.text ?? "";
      const createAction = JSON.parse(createRaw) as {
        data: { approval: { id: string }; action: unknown };
      };
      const executeCreate = await client.callTool({
        name: "execute_approved_action",
        arguments: { approvalId: createAction.data.approval.id, action: createAction.data.action },
      });
      expect(
        (executeCreate as { content: Array<{ text: string }> }).content[0]?.text ?? "",
      ).toContain("UNAVAILABLE");
      for (const name of ["prepare_archive_chat", "prepare_unarchive_chat"] as const) {
        const prepared = await client.callTool({
          name,
          arguments: { recipient: "own@s.whatsapp.net", messageId: "own" },
        });
        expect(prepared.isError).toBeFalsy();
        const raw = (prepared as { content: Array<{ text: string }> }).content[0]?.text ?? "";
        expect(raw).not.toContain(secret.toString("base64"));
        const action = JSON.parse(raw) as { data: { approval: { id: string }; action: unknown } };
        const execution = await client.callTool({
          name: "execute_approved_action",
          arguments: { approvalId: action.data.approval.id, action: action.data.action },
        });
        expect(
          (execution as { content: Array<{ text: string }> }).content[0]?.text ?? "",
        ).toContain("UNAVAILABLE");
      }
      const mute = await client.callTool({
        name: "prepare_mute_chat",
        arguments: { recipient: "own@s.whatsapp.net", muteUntilMs: null },
      });
      expect(mute.isError).toBeFalsy();
      const muteRaw = (mute as { content: Array<{ text: string }> }).content[0]?.text ?? "";
      const muteAction = JSON.parse(muteRaw) as {
        data: { approval: { id: string }; action: unknown };
      };
      const muteExec = await client.callTool({
        name: "execute_approved_action",
        arguments: { approvalId: muteAction.data.approval.id, action: muteAction.data.action },
      });
      expect((muteExec as { content: Array<{ text: string }> }).content[0]?.text ?? "").toContain(
        "UNAVAILABLE",
      );
      const result = await client.callTool({
        name: "list_messages",
        arguments: {
          jid: "chat@s.whatsapp.net",
          limit: 10,
        },
      });
      expect(result.isError).toBeFalsy();
      const raw = (result as { content: Array<{ text: string }> }).content[0]?.text ?? "";
      expect(raw).not.toContain("Z".repeat(100));
      // The payload budget plus bounded per-item metadata and MCP envelope.
      expect(Buffer.byteLength(raw, "utf8")).toBeLessThan(MAX_PAGE_MESSAGE_JSON_BYTES + 20_000);
      const first = payload(result).data;
      expect(first.items?.map((item) => item.id)).toEqual(
        Array.from({ length: 10 }, (_, i) => String(i).padStart(2, "0")),
      );
      expect(first.items?.[0]?.contentTruncated).toBe(true);
      expect(first.contentTruncated).toBe(true);
      expect(first.contentWarning).toContain("omitted");
      const second = payload(
        await client.callTool({
          name: "list_messages",
          arguments: {
            jid: "chat@s.whatsapp.net",
            limit: 10,
            cursor: first.nextCursor,
          },
        }),
      ).data;
      expect(second.items?.map((item) => item.id)).toEqual(["10", "11"]);
      expect(second.nextCursor).toBeNull();
      const single = payload(
        await client.callTool({
          name: "get_message",
          arguments: {
            jid: "chat@s.whatsapp.net",
            messageId: "00",
          },
        }),
      ).data;
      expect(single.item?.contentTruncated).toBe(true);
      expect(single.contentWarning).toContain("omitted");
      const readSecret = await client.callTool({
        name: "get_message",
        arguments: { jid: "chat@s.whatsapp.net", messageId: "11" },
      });
      const readRaw = (readSecret as { content: Array<{ text: string }> }).content[0]?.text ?? "";
      expect(readRaw).not.toContain(secret.toString("base64"));
      expect(readRaw).toContain("[REDACTED]");
      const prepare = await client.callTool({
        name: "prepare_reply",
        arguments: { recipient: "chat@s.whatsapp.net", messageId: "11", text: "reply" },
      });
      expect(prepare.isError).toBeFalsy();
      const preparedRaw = (prepare as { content: Array<{ text: string }> }).content[0]?.text ?? "";
      expect(preparedRaw).not.toContain(secret.toString("base64"));
      expect(preparedRaw).not.toContain("messageSecret");
      expect(preparedRaw).toContain("quotedHash");
      expect(preparedRaw).toContain("quoted fixture");
      const search = await client.callTool({
        name: "search_messages",
        arguments: { query: "quoted fixture", chatId: "chat@s.whatsapp.net" },
      });
      expect(search.isError).toBeFalsy();
      const searchRaw = (search as { content: Array<{ text: string }> }).content[0]?.text ?? "";
      expect(searchRaw).toContain("quoted fixture");
      expect(searchRaw).not.toContain(secret.toString("base64"));
      expect(searchRaw).toContain('"partial":true');
      const attachmentSearch = await client.callTool({
        name: "search_attachments",
        arguments: { query: "integration", mediaType: "document" },
      });
      expect(attachmentSearch.isError).toBeFalsy();
      const attachmentRaw =
        (attachmentSearch as { content: Array<{ text: string }> }).content[0]?.text ?? "";
      expect(attachmentRaw).toContain("integration");
      expect(attachmentRaw).not.toContain(Buffer.from("integration-secret").toString("base64"));
      const mediaList = await client.callTool({
        name: "list_media",
        arguments: { chatId: "own@s.whatsapp.net", mediaType: "document" },
      });
      expect(mediaList.isError).toBeFalsy();
      const mediaListRaw =
        (mediaList as { content: Array<{ text: string }> }).content[0]?.text ?? "";
      expect(mediaListRaw).toContain("attachment");
      expect(mediaListRaw).not.toContain("integration-report.pdf");
      const mediaMetadata = await client.callTool({
        name: "get_media_metadata",
        arguments: { chatId: "own@s.whatsapp.net", messageId: "attachment" },
      });
      expect(mediaMetadata.isError).toBeFalsy();
      const mediaRaw =
        (mediaMetadata as { content: Array<{ text: string }> }).content[0]?.text ?? "";
      expect(mediaRaw).toContain("integration-report.pdf");
      expect(mediaRaw).not.toContain(Buffer.from("integration-secret").toString("base64"));
      const conversationSearch = await client.callTool({
        name: "search_conversations",
        arguments: { query: "Group fixture", source: "chat" },
      });
      expect(conversationSearch.isError).toBeFalsy();
      expect(
        (conversationSearch as { content: Array<{ text: string }> }).content[0]?.text ?? "",
      ).toContain("Group fixture");
      for (const [name, args, hashField] of [
        [
          "prepare_forward",
          { recipient: "other@s.whatsapp.net", sourceChat: "own@s.whatsapp.net", messageId: "own" },
          "sourceHash",
        ],
        [
          "prepare_edit",
          { recipient: "own@s.whatsapp.net", messageId: "own", text: "replacement" },
          "originalHash",
        ],
        [
          "prepare_delete",
          { recipient: "own@s.whatsapp.net", messageId: "own", scope: "local" },
          "originalHash",
        ],
        [
          "prepare_delete",
          { recipient: "own@s.whatsapp.net", messageId: "own", scope: "everyone" },
          "originalHash",
        ],
      ] as const) {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError).toBeFalsy();
        const raw = (result as { content: Array<{ text: string }> }).content[0]?.text ?? "";
        expect(raw).toContain("safe review fixture");
        expect(raw).toContain(hashField);
        expect(raw).not.toContain(secret.toString("base64"));
        expect(raw).not.toContain("messageSecret");
        expect(raw).not.toContain("originalJson");
        expect(raw).not.toContain("sourceJson");
      }
    } finally {
      await client.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
