import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isolatedEnv } from "../../scripts/isolated-test-env";
import { SqliteVectorIndex } from "../../src/modules/search/semantic";
import { WhatsAppRepository } from "../../src/storage/repository";

const root = resolve(import.meta.dir, "../..");
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function runCleanup(dataDir: string, approved: boolean) {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "run",
      resolve(root, "src/cli/index.ts"),
      "semantic-cleanup",
      ...(approved ? ["--yes"] : []),
    ],
    {
      cwd: root,
      env: {
        ...isolatedEnv(dataDir),
        WHATSAPP_MCP_EMBEDDING_ENDPOINT: "http://127.0.0.1:11434",
        WHATSAPP_MCP_EMBEDDING_MODEL: "current-v2",
        WHATSAPP_MCP_EMBEDDING_BACKEND_ID: "cleanup-fixture",
        WHATSAPP_MCP_EMBEDDING_BACKEND_VERSION: "2",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

describe("semantic vector cleanup CLI", () => {
  test("requires explicit confirmation and then removes only old model vectors", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "whatsapp-mcp-semantic-cleanup-"));
    dirs.push(dataDir);
    const db = new Database(join(dataDir, "whatsapp.db"));
    const repository = new WhatsAppRepository(db, "default");
    repository.saveMessage(
      {
        key: { remoteJid: "cleanup@s.whatsapp.net", id: "one", fromMe: false },
        message: { conversation: "local cleanup fixture" },
      },
      "event",
    );
    const index = new SqliteVectorIndex(db, repository.accountId);
    const base = {
      chatId: "cleanup@s.whatsapp.net",
      messageId: "one",
      participantId: "",
      source: "message" as const,
      textHash: "b".repeat(64),
      vector: [0.5, 0.5],
    };
    const oldKey = index.registerBackend({
      backendId: "cleanup-fixture",
      backendVersion: "1",
      model: "old-v1",
    });
    const currentKey = index.registerBackend({
      backendId: "cleanup-fixture",
      backendVersion: "2",
      model: "current-v2",
    });
    index.upsert(oldKey, [base]);
    index.upsert(currentKey, [base]);
    db.close();

    const refused = await runCleanup(dataDir, false);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("Refusing destructive operation");

    const approved = await runCleanup(dataDir, true);
    expect(approved.exitCode).toBe(0);
    expect(JSON.parse(approved.stdout.trim())).toEqual({
      activeBackendId: "cleanup-fixture",
      activeBackendVersion: "2",
      activeModel: "current-v2",
      deletedVectors: 1,
    });
    const verify = new Database(join(dataDir, "whatsapp.db"), { readonly: true });
    try {
      expect(verify.query("SELECT model FROM semantic_vectors ORDER BY model").all()).toEqual([
        { model: currentKey },
      ]);
      expect(
        verify
          .query("SELECT backend_id,backend_version,model FROM semantic_embedding_models")
          .all(),
      ).toEqual([{ backend_id: "cleanup-fixture", backend_version: "2", model: "current-v2" }]);
    } finally {
      verify.close();
    }
  }, 30_000);
});
