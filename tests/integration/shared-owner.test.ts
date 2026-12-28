import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { isolatedEnv } from "../../scripts/isolated-test-env";
import { loadConfig } from "../../src/config";
import { ApprovalGate } from "../../src/core/approvals";
import { ownerSocketPath } from "../../src/service/paths";
import { WhatsAppRepository } from "../../src/storage/repository";

test("concurrent MCP clients share one owner and receive only their own approval prompts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wa-owner-"));
  const env = isolatedEnv(dir);
  const config = loadConfig({ env, cwd: resolve(".") });
  const db = new Database(config.dbPath);
  db.exec("PRAGMA foreign_keys=ON");
  const repo = new WhatsAppRepository(db, config.accountId);
  repo.setConnectionState("disconnected", "123@s.whatsapp.net");
  const gate = new ApprovalGate(repo);
  const owner = Bun.spawn(
    [process.execPath, "--no-env-file", "run", resolve("src/service/owner.ts")],
    { env, cwd: resolve("."), stdin: "ignore", stdout: "ignore", stderr: "pipe" },
  );
  const clients: Client[] = [];
  try {
    const deadline = Date.now() + 10_000;
    while (true) {
      try {
        await lstat(ownerSocketPath(config));
        break;
      } catch {
        if (Date.now() >= deadline) throw new Error("Owner socket did not appear");
        await Bun.sleep(25);
      }
    }
    const duplicate = Bun.spawn(
      [process.execPath, "--no-env-file", "run", resolve("src/service/owner.ts")],
      { env, cwd: resolve("."), stdin: "ignore", stdout: "ignore", stderr: "pipe" },
    );
    expect(await duplicate.exited).toBe(1);

    const prompts: string[][] = [[], []];
    let approveSecond = false;
    for (let i = 0; i < 2; i++) {
      const client = new Client(
        { name: `shared-client-${i}`, version: "1" },
        { capabilities: { elicitation: {} } },
      );
      client.setRequestHandler(ElicitRequestSchema, async (request) => {
        prompts[i]?.push(request.params.message);
        if (i === 1 && approveSecond) return { action: "accept", content: { decision: "approve" } };
        return { action: i === 0 ? "decline" : "cancel" };
      });
      clients.push(client);
    }
    await Promise.all(
      clients.map((client) =>
        client.connect(
          new StdioClientTransport({
            command: process.execPath,
            args: ["--no-env-file", "run", resolve("src/service/frontend.ts")],
            cwd: resolve("."),
            env,
            stderr: "pipe",
          }),
        ),
      ),
    );
    const tools = await Promise.all(clients.map((client) => client.listTools()));
    expect(tools.map((result) => result.tools.length)).toEqual([12, 12]);

    const first = {
      action: "send_message" as const,
      recipient: "456@s.whatsapp.net",
      payload: { text: "first-session-fixture" },
    };
    const second = {
      action: "send_message" as const,
      recipient: "789@s.whatsapp.net",
      payload: { text: "second-session-fixture" },
    };
    const firstRequest = gate.prepare(first);
    const secondRequest = gate.prepare(second);
    const results = await Promise.all([
      clients[0]?.callTool({
        name: "execute",
        arguments: { approvalId: firstRequest.id, action: first },
      }),
      clients[1]?.callTool({
        name: "execute",
        arguments: { approvalId: secondRequest.id, action: second },
      }),
    ]);
    expect(results.map((result) => result?.isError)).toEqual([undefined, undefined]);
    expect(prompts[0]).toHaveLength(1);
    expect(prompts[1]).toHaveLength(1);
    expect(prompts[0]?.[0]).toContain("first-session-fixture");
    expect(prompts[0]?.[0]).not.toContain("second-session-fixture");
    expect(prompts[1]?.[0]).toContain("second-session-fixture");
    expect(prompts[1]?.[0]).not.toContain("first-session-fixture");
    expect(gate.review(firstRequest.id).state).toBe("rejected");
    expect(gate.review(secondRequest.id).state).toBe("pending");

    const replay = await clients[1]?.callTool({
      name: "execute",
      arguments: { approvalId: firstRequest.id, action: first },
    });
    expect(replay?.isError).toBe(true);
    expect(prompts[1]).toHaveLength(1);
    expect(gate.review(firstRequest.id).state).toBe("rejected");

    approveSecond = true;
    const approved = await clients[1]?.callTool({
      name: "execute",
      arguments: { approvalId: secondRequest.id, action: second },
    });
    expect(approved?.isError).toBe(true); // No live socket; nothing can be sent.
    expect(gate.review(secondRequest.id).state).toBe("approved");
    expect(prompts[0]).toHaveLength(1);
    expect(prompts[1]).toHaveLength(2);

    await clients[0]?.close();
    const health = await clients[1]?.callTool({ name: "health", arguments: {} });
    expect(health?.isError).toBeFalsy();
  } finally {
    await Promise.allSettled(clients.map((client) => client.close()));
    owner.kill("SIGTERM");
    const exitCode = await owner.exited;
    db.close();
    await rm(dir, { recursive: true, force: true });
    expect(exitCode).toBe(0);
  }
}, 30_000);

test("concurrent frontends automatically start and reuse an owner", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wa-auto-"));
  const env = { ...isolatedEnv(dir), WHATSAPP_MCP_LOG_LEVEL: "info" };
  const config = loadConfig({ env, cwd: resolve(".") });
  const clients = Array.from(
    { length: 3 },
    (_, index) => new Client({ name: `auto-${index}`, version: "1" }),
  );
  let ownerPid: number | undefined;
  try {
    await Promise.all(
      clients.map((client) =>
        client.connect(
          new StdioClientTransport({
            command: process.execPath,
            args: ["--no-env-file", "run", resolve("src/service/frontend.ts")],
            cwd: resolve("."),
            env,
            stderr: "pipe",
          }),
        ),
      ),
    );
    const health = await Promise.all(
      clients.map((client) => client.callTool({ name: "health", arguments: {} })),
    );
    expect(health.every((result) => !result.isError)).toBe(true);
    const log = await readFile(join(dir, "owner.log"), "utf8");
    const ready = log
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { msg?: string; pid?: number })
      .filter((record) => record.msg === "shared owner ready");
    expect(ready).toHaveLength(1);
    ownerPid = ready[0]?.pid;
    expect(ownerPid).toBeGreaterThan(1);
    expect((await lstat(ownerSocketPath(config))).isSocket()).toBe(true);
    await Promise.all(clients.map((client) => client.close()));
    if (process.env.TEST_OWNER_LONG_IDLE === "1") await Bun.sleep(65_000);
    const returning = new Client({ name: "returning", version: "1" });
    clients.push(returning);
    await returning.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["--no-env-file", "run", resolve("src/service/frontend.ts")],
        cwd: resolve("."),
        env,
        stderr: "pipe",
      }),
    );
    expect((await returning.callTool({ name: "health", arguments: {} })).isError).toBeFalsy();
    expect(
      (await readFile(join(dir, "owner.log"), "utf8")).match(/shared owner ready/g),
    ).toHaveLength(1);
  } finally {
    await Promise.allSettled(clients.map((client) => client.close()));
    if (ownerPid && ownerPid > 1) {
      process.kill(ownerPid, "SIGTERM");
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        try {
          await lstat(ownerSocketPath(config));
          await Bun.sleep(25);
        } catch {
          break;
        }
      }
    }
    await rm(dir, { recursive: true, force: true });
  }
}, 100_000);
