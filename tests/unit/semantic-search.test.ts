import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import {
  type EmbeddingBackend,
  LocalHttpEmbeddingBackend,
  SemanticSearch,
  SqliteVectorIndex,
  semanticModelKey,
} from "../../src/modules/search/semantic";
import { WhatsAppRepository } from "../../src/storage/repository";

class FixtureBackend implements EmbeddingBackend {
  readonly model = "fixture-v1";
  readonly backendId = "fixture-backend";
  readonly backendVersion = "v1";
  readonly calls: string[][] = [];
  async embed(texts: readonly string[]): Promise<readonly (readonly number[])[]> {
    this.calls.push([...texts]);
    return texts.map((text) => {
      if (text.includes("car")) return [0.8, 0.2];
      if (text.includes("banana")) return [0, 1];
      if (text.toLowerCase().includes("automobile")) return [1, 0];
      return [0.4, 0.6];
    });
  }
}

class LabeledEvaluationBackend implements EmbeddingBackend {
  readonly model = "labeled-eval-v1";
  readonly backendId = "labeled-fixture";
  readonly backendVersion = "v1";
  async embed(texts: readonly string[]): Promise<readonly (readonly number[])[]> {
    return texts.map((text) => {
      const value = text.toLowerCase();
      if (value.includes("car") || value.includes("automobile")) return [1, 0, 0];
      if (value.includes("banana") || value.includes("fruit")) return [0, 1, 0];
      if (value.includes("train") || value.includes("locomotive")) return [0, 0, 1];
      return [1, 1, 1];
    });
  }
}

describe("local semantic search", () => {
  test("backend key canonicalizes provenance fields and rejects invalid labels", () => {
    const canonical = semanticModelKey({
      backendId: "local",
      backendVersion: "1.2",
      model: "embed-small",
    });
    const reordered = semanticModelKey({
      model: "embed-small",
      backendId: "local",
      backendVersion: "1.2",
    });
    expect(reordered).toBe(canonical);
    expect(
      semanticModelKey({
        backendId: "local",
        backendVersion: "1.3",
        model: "embed-small",
      }),
    ).not.toBe(canonical);
    expect(() => semanticModelKey({ backendId: "", backendVersion: "1", model: "model" })).toThrow(
      /Invalid semantic backend backendId/,
    );
    expect(() =>
      semanticModelKey({ backendId: "local", backendVersion: "x".repeat(129), model: "model" }),
    ).toThrow(/Invalid semantic backend backendVersion/);
  });

  test("ranks semantic fixtures, refreshes edited text, and removes tombstones", async () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "account-a");
      repo.saveMessage(
        {
          key: { remoteJid: "1@s.whatsapp.net", id: "car", fromMe: false },
          message: { conversation: "car parked outside" },
        },
        "event",
      );
      repo.saveMessage(
        {
          key: { remoteJid: "1@s.whatsapp.net", id: "fruit", fromMe: false },
          message: { conversation: "banana is yellow" },
        },
        "event",
      );
      const backend = new FixtureBackend();
      const index = new SqliteVectorIndex(db, repo.accountId);
      const service = new SemanticSearch(db, repo.accountId, backend, index);
      const first = await service.search("automobile", 5);
      expect(first.items[0]?.messageId).toBe("car");
      expect(first).toMatchObject({
        model: "fixture-v1",
        backendId: "fixture-backend",
        backendVersion: "v1",
      });
      expect(first.indexedMessages).toBe(2);
      expect(backend.calls).toHaveLength(2);

      repo.updateMessage(
        { remoteJid: "1@s.whatsapp.net", id: "car", fromMe: false },
        { message: { conversation: "banana is yellow now" } },
      );
      const updated = await service.search("automobile", 5);
      expect(updated.items.find((hit) => hit.messageId === "car")?.snippet).toContain("banana");
      expect(backend.calls[2]).toEqual(["banana is yellow now"]);

      repo.tombstoneMessage({ remoteJid: "1@s.whatsapp.net", id: "car" }, "everyone");
      expect(
        index
          .getTextHashes(
            semanticModelKey({
              backendId: backend.backendId,
              backendVersion: backend.backendVersion,
              model: backend.model,
            }),
          )
          .has(JSON.stringify(["1@s.whatsapp.net", "car", "", "message"])),
      ).toBe(false);
      expect(
        (await service.search("automobile", 5)).items.some((hit) => hit.messageId === "car"),
      ).toBe(false);
      expect(backend.calls).toHaveLength(5);
    } finally {
      db.close();
    }
  });

  test("backend version provenance separates otherwise identical model vectors", async () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "provenance");
      repo.saveMessage(
        {
          key: { remoteJid: "prov@s.whatsapp.net", id: "one", fromMe: false },
          message: { conversation: "provenance fixture" },
        },
        "event",
      );
      const index = new SqliteVectorIndex(db, repo.accountId);
      const backend = (backendVersion: string): EmbeddingBackend => ({
        model: "same-model",
        backendId: "local-service",
        backendVersion,
        embed: async (texts) => texts.map(() => [1, 0]),
      });
      const v1 = await new SemanticSearch(db, repo.accountId, backend("1.0"), index).search(
        "query",
        5,
      );
      const v2 = await new SemanticSearch(db, repo.accountId, backend("2.0"), index).search(
        "query",
        5,
      );
      expect(v1).toMatchObject({
        model: "same-model",
        backendId: "local-service",
        backendVersion: "1.0",
      });
      expect(v2.backendVersion).toBe("2.0");
      expect(
        db
          .query(
            `SELECT meta.backend_id,meta.backend_version,meta.model,COUNT(*) AS vectors
             FROM semantic_embedding_models meta
             JOIN semantic_vectors v ON v.account_id=meta.account_id AND v.model=meta.model_key
             WHERE meta.account_id=? GROUP BY meta.backend_id,meta.backend_version,meta.model
             ORDER BY meta.backend_version`,
          )
          .all(repo.accountId),
      ).toEqual([
        {
          backend_id: "local-service",
          backend_version: "1.0",
          model: "same-model",
          vectors: 1,
        },
        {
          backend_id: "local-service",
          backend_version: "2.0",
          model: "same-model",
          vectors: 1,
        },
      ]);
    } finally {
      db.close();
    }
  });

  test("vector search skips malformed, non-finite, zero-norm, and mismatched persisted vectors", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "corrupt-vectors");
      const chatId = "vectors@s.whatsapp.net";
      for (const id of ["malformed", "nonfinite", "zero", "dimensions", "valid"]) {
        repo.saveMessage(
          {
            key: { remoteJid: chatId, id, fromMe: false },
            message: { conversation: `fixture ${id}` },
          },
          "event",
        );
      }
      const index = new SqliteVectorIndex(db, repo.accountId);
      const modelKey = index.registerBackend({
        backendId: "fixture",
        backendVersion: "1",
        model: "two-dimensional",
      });
      index.upsert(
        modelKey,
        ["malformed", "nonfinite", "zero", "dimensions", "valid"].map((messageId) => ({
          chatId,
          messageId,
          participantId: "",
          source: "message" as const,
          textHash: "b".repeat(64),
          vector: [1, 0],
        })),
      );
      const corruptions = [
        ["malformed", "vector_json='not-json'"],
        ["nonfinite", "vector_json='[1,1e999]'"],
        ["zero", "vector_json='[0,0]'"],
        ["dimensions", "dimensions=3"],
      ] as const;
      for (const [messageId, update] of corruptions) {
        db.query(`UPDATE semantic_vectors SET ${update} WHERE account_id=? AND message_id=?`).run(
          repo.accountId,
          messageId,
        );
      }

      const hits = index.search(modelKey, [1, 0], { limit: 10 });
      expect(hits.map((hit) => hit.messageId)).toEqual(["valid"]);
    } finally {
      db.close();
    }
  });

  test("vector search restricts eligible keys in SQLite before iteration", () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "bounded-sql");
      const other = new WhatsAppRepository(db, "bounded-other");
      const chatId = "bounded@s.whatsapp.net";
      for (const account of [repo, other]) {
        for (const id of ["included", "excluded"]) {
          account.saveMessage(
            {
              key: { remoteJid: chatId, id, fromMe: false },
              message: { conversation: `fixture ${id}` },
            },
            "event",
          );
        }
        const index = new SqliteVectorIndex(db, account.accountId);
        index.upsert(
          "fixture",
          ["included", "excluded"].map((messageId) => ({
            chatId,
            messageId,
            participantId: "",
            source: "message" as const,
            textHash: (account === repo ? "a" : "b").repeat(64),
            vector: [1, 0],
          })),
        );
      }
      const spy = spyOn(db, "query");
      try {
        const index = new SqliteVectorIndex(db, repo.accountId);
        const eligibleKeys = new Set([JSON.stringify([chatId, "included", "", "message"])]);
        expect(index.search("fixture", [1, 0], { limit: 10, eligibleKeys })).toHaveLength(1);
        expect(index.search("fixture", [1, 0], { limit: 10, eligibleKeys: new Set() })).toEqual([]);
        expect([...index.getTextHashes("fixture", eligibleKeys).values()]).toEqual([
          "a".repeat(64),
        ]);
        expect(index.getTextHashes("fixture", new Set()).size).toBe(0);
        expect([
          ...new SqliteVectorIndex(db, other.accountId)
            .getTextHashes("fixture", eligibleKeys)
            .values(),
        ]).toEqual(["b".repeat(64)]);
        const sql = String(spy.mock.calls[0]?.[0]);
        expect(sql).toContain("FROM json_each(?)");
        expect(sql).toContain("v.account_id=? AND v.model=?");
        expect(String(spy.mock.calls[2]?.[0])).toContain("FROM json_each(?)");
      } finally {
        spy.mockRestore();
      }
    } finally {
      db.close();
    }
  });

  test("equal-score ordering uses locale-independent code-point order", async () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "stable-order");
      const chatId = "ordering@s.whatsapp.net";
      for (const id of ["a", "é", "_", "A", "-"]) {
        repo.saveMessage(
          {
            key: { remoteJid: chatId, id, fromMe: false },
            message: { conversation: `same text ${id}` },
          },
          "event",
        );
      }
      const backend: EmbeddingBackend = {
        model: "same-vector",
        backendId: "fixture",
        backendVersion: "1",
        embed: async (texts) => texts.map(() => [1, 0]),
      };
      const result = await new SemanticSearch(
        db,
        repo.accountId,
        backend,
        new SqliteVectorIndex(db, repo.accountId),
      ).search("query", 10);
      expect(result.items.map((item) => item.messageId)).toEqual(["-", "A", "_", "a", "é"]);
    } finally {
      db.close();
    }
  });

  test("indexes stored voice transcripts separately and removes them on deletion", async () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "transcripts");
      repo.saveMessage(
        {
          key: { remoteJid: "voice@s.whatsapp.net", id: "voice-1", fromMe: false },
          message: { audioMessage: { ptt: true } },
        },
        "event",
      );
      repo.saveVoiceTranscript({
        chatId: "voice@s.whatsapp.net",
        messageId: "voice-1",
        text: "the weather forecast predicts rain",
        language: "en",
        model: "local-fixture",
      });
      const backend: EmbeddingBackend = {
        model: "transcript-fixture-v1",
        backendId: "transcript-fixture",
        backendVersion: "v1",
        embed: async (texts) =>
          texts.map((text) =>
            text.includes("forecast") || text.includes("weather") ? [1, 0] : [0, 1],
          ),
      };
      const index = new SqliteVectorIndex(db, repo.accountId);
      const search = new SemanticSearch(db, repo.accountId, backend, index);
      const result = await search.search("weather forecast", 5);
      expect(result.items[0]).toMatchObject({ messageId: "voice-1", source: "transcript" });
      expect(result).toMatchObject({
        indexedRecords: 1,
        indexedMessages: 0,
        indexedTranscripts: 1,
      });
      repo.saveVoiceTranscript({
        chatId: "voice@s.whatsapp.net",
        messageId: "voice-1",
        text: "weekly meeting schedule",
        language: "en",
        model: "local-fixture",
      });
      const refreshed = await search.search("weather forecast", 5);
      expect(refreshed.items[0]?.snippet).toBe("weekly meeting schedule");
      repo.tombstoneMessage({ remoteJid: "voice@s.whatsapp.net", id: "voice-1" }, "everyone");
      expect(
        index.getTextHashes(
          semanticModelKey({
            backendId: backend.backendId ?? "custom",
            backendVersion: backend.backendVersion ?? "unspecified",
            model: backend.model,
          }),
        ).size,
      ).toBe(0);
      expect((await search.search("weather forecast", 5)).items).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("labeled offline retrieval set has recall@1 of 1.0", async () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "evaluation");
      for (const [id, text] of [
        ["car", "car travels on a road"],
        ["fruit", "banana is a fruit"],
        ["rail", "train runs on rail"],
      ] as const) {
        repo.saveMessage(
          {
            key: { remoteJid: "eval@s.whatsapp.net", id, fromMe: false },
            message: { conversation: text },
          },
          "event",
        );
      }
      const search = new SemanticSearch(
        db,
        repo.accountId,
        new LabeledEvaluationBackend(),
        new SqliteVectorIndex(db, repo.accountId),
      );
      const labeled = [
        { query: "automobile", relevant: "car" },
        { query: "fruit", relevant: "fruit" },
        { query: "locomotive", relevant: "rail" },
      ];
      let relevantAtOne = 0;
      for (const item of labeled) {
        const result = await search.search(item.query, 1);
        if (result.items[0]?.messageId === item.relevant) relevantAtOne += 1;
      }
      expect(relevantAtOne / labeled.length).toBe(1);
    } finally {
      db.close();
    }
  });

  test("semantic filters constrain account/source/chat/participant/time and cursors page stable ties", async () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "page-account");
      const other = new WhatsAppRepository(db, "other-page-account");
      const rows = [
        ["a", "one@s.whatsapp.net", "speaker@lid", 1_700_000_000],
        ["b", "one@s.whatsapp.net", "speaker@lid", 1_700_000_001],
        ["c", "one@s.whatsapp.net", "other@lid", 1_700_000_002],
        ["d", "two@s.whatsapp.net", "speaker@lid", 1_700_000_003],
      ] as const;
      for (const [id, chatId, participantId, timestamp] of rows) {
        repo.saveMessage(
          {
            key: { remoteJid: chatId, id, participant: participantId, fromMe: false },
            messageTimestamp: timestamp,
            message: { conversation: `neutral fixture ${id}` },
          },
          "event",
        );
      }
      repo.saveMessage(
        {
          key: {
            remoteJid: "one@s.whatsapp.net",
            id: "voice",
            participant: "speaker@lid",
            fromMe: false,
          },
          message: { audioMessage: { ptt: true } },
        },
        "event",
      );
      repo.saveVoiceTranscript({
        chatId: "one@s.whatsapp.net",
        messageId: "voice",
        participantId: "speaker@lid",
        text: "neutral transcript",
        language: "en",
        model: "fixture",
      });
      other.saveMessage(
        {
          key: {
            remoteJid: "one@s.whatsapp.net",
            id: "foreign",
            participant: "speaker@lid",
            fromMe: false,
          },
          message: { conversation: "neutral foreign account" },
        },
        "event",
      );
      const backend: EmbeddingBackend = {
        model: "stable-v1",
        embed: async (texts) => texts.map(() => [1, 0]),
      };
      const search = new SemanticSearch(
        db,
        repo.accountId,
        backend,
        new SqliteVectorIndex(db, repo.accountId),
      );
      const args = {
        chatId: "one@s.whatsapp.net",
        participantId: "speaker@lid",
        source: "message" as const,
        fromMs: 1_700_000_000_000,
        toMs: 1_700_000_001_000,
      };
      const first = await search.search("neutral query", 1, args);
      expect(first.items.map((item) => item.messageId)).toEqual(["a"]);
      expect(first.nextCursor).toBeTruthy();
      if (!first.nextCursor) throw new Error("Expected cursor for second page");
      const second = await search.search("neutral query", 1, {
        ...args,
        cursor: first.nextCursor,
      });
      expect(second.items.map((item) => item.messageId)).toEqual(["b"]);
      expect(second.nextCursor).toBeNull();
      await expect(
        search.search("neutral query", 1, {
          ...args,
          source: "transcript",
          cursor: first.nextCursor,
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await expect(
        search.search("different query", 1, { ...args, cursor: first.nextCursor }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await expect(
        search.search("neutral query", 1, { chatId: "not-a-jid" }),
      ).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });

      const allMessages = await search.search("neutral query", 10, { source: "message" });
      expect(allMessages.items.map((item) => item.messageId)).toEqual(["a", "b", "c", "d"]);
      const transcripts = await search.search("neutral query", 10, { source: "transcript" });
      expect(transcripts.items.map((item) => item.messageId)).toEqual(["voice"]);
      await expect(
        search.search("neutral query", 5, { fromMs: 2_000, toMs: 1_000 }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    } finally {
      db.close();
    }
  });

  test("semantic cursor rejects a changed bounded corpus", async () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "cursor-changes");
      const chatId = "changes@s.whatsapp.net";
      for (const id of ["a", "b"]) {
        repo.saveMessage(
          {
            key: { remoteJid: chatId, id, fromMe: false },
            message: { conversation: `text ${id}` },
          },
          "event",
        );
      }
      const search = new SemanticSearch(
        db,
        repo.accountId,
        { model: "fixture", embed: async (texts) => texts.map(() => [1, 0]) },
        new SqliteVectorIndex(db, repo.accountId),
      );
      const first = await search.search("query", 1);
      if (!first.nextCursor) throw new Error("Expected next page");
      repo.updateMessage(
        { remoteJid: chatId, id: "b", fromMe: false },
        { message: { conversation: "edited text" } },
      );
      await expect(search.search("query", 1, { cursor: first.nextCursor })).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
    } finally {
      db.close();
    }
  });

  test("bounds a larger corpus to 5,000 records and reports partial coverage", async () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "large-corpus");
      for (let index = 0; index < 5_001; index += 1) {
        repo.saveMessage(
          {
            key: {
              remoteJid: "large@s.whatsapp.net",
              id: `message-${String(index).padStart(5, "0")}`,
              fromMe: false,
            },
            message: {
              conversation: `local fixture record ${index}`,
              ...(index === 4_999 ? { audioMessage: { ptt: true } } : {}),
            },
          },
          "event",
        );
      }
      repo.saveVoiceTranscript({
        chatId: "large@s.whatsapp.net",
        messageId: "message-04999",
        text: "boundary transcript",
        language: "en",
        model: "fixture",
      });
      const other = new WhatsAppRepository(db, "large-corpus-other");
      other.saveMessage(
        {
          key: { remoteJid: "large@s.whatsapp.net", id: "message-04999", fromMe: false },
          message: { conversation: "other account" },
        },
        "event",
      );
      const backend = new FixtureBackend();
      const index = new SqliteVectorIndex(db, repo.accountId);
      const modelKey = index.registerBackend({
        backendId: backend.backendId,
        backendVersion: backend.backendVersion,
        model: backend.model,
      });
      // A prior narrower search may have indexed this high-scoring 5001st row.
      index.upsert(modelKey, [
        {
          chatId: "large@s.whatsapp.net",
          messageId: "message-05000",
          participantId: "",
          source: "message",
          textHash: "a".repeat(64),
          vector: [1, 0],
        },
        {
          chatId: "large@s.whatsapp.net",
          messageId: "message-04999",
          participantId: "",
          source: "transcript",
          textHash: "b".repeat(64),
          vector: [1, 0],
        },
      ]);
      new SqliteVectorIndex(db, other.accountId).upsert(modelKey, [
        {
          chatId: "large@s.whatsapp.net",
          messageId: "message-04999",
          participantId: "",
          source: "message",
          textHash: "c".repeat(64),
          vector: [1, 0],
        },
      ]);
      const search = new SemanticSearch(db, repo.accountId, backend, index);
      const hashSpy = spyOn(index, "getTextHashes");
      const result = await search.search("automobile", 1, { chatId: "large@s.whatsapp.net" });
      const selectedKeys = hashSpy.mock.calls[0]?.[1];
      expect(selectedKeys?.size).toBe(5_000);
      expect(
        selectedKeys?.has(JSON.stringify(["large@s.whatsapp.net", "message-05000", "", "message"])),
      ).toBe(false);
      const messageKey = JSON.stringify(["large@s.whatsapp.net", "message-04999", "", "message"]);
      const transcriptKey = JSON.stringify([
        "large@s.whatsapp.net",
        "message-04999",
        "",
        "transcript",
      ]);
      expect(selectedKeys?.has(messageKey)).toBe(true);
      expect(selectedKeys?.has(transcriptKey)).toBe(false);
      expect(
        index.getTextHashes(modelKey, new Set([messageKey, transcriptKey])).get(transcriptKey),
      ).toBe("b".repeat(64));
      expect(index.getTextHashes(modelKey, new Set([messageKey])).has(transcriptKey)).toBe(false);
      expect(
        index
          .search(modelKey, [1, 0], { limit: 5, eligibleKeys: new Set([transcriptKey]) })
          .map((hit) => hit.source),
      ).toEqual(["transcript"]);
      expect(
        index
          .search(modelKey, [1, 0], { limit: 5, eligibleKeys: new Set([messageKey]) })
          .map((hit) => hit.source),
      ).toEqual(["message"]);
      expect(
        new SqliteVectorIndex(db, other.accountId)
          .getTextHashes(modelKey, new Set([messageKey, transcriptKey]))
          .get(messageKey),
      ).toBe("c".repeat(64));
      hashSpy.mockRestore();
      expect(result).toMatchObject({
        partial: true,
        indexedRecords: 5_000,
        indexedMessages: 5_000,
        indexedTranscripts: 0,
      });
      expect(backend.calls.slice(0, -1).flat().length).toBe(5_000);
      expect(Math.max(...backend.calls.slice(0, -1).map((batch) => batch.length))).toBe(32);
      expect(backend.calls.at(-1)).toEqual(["automobile"]);
      expect(result.items.map((item) => item.messageId)).toEqual(["message-00000"]);
      expect(result.nextCursor).toBeTruthy();
      if (!result.nextCursor) throw new Error("Expected second page");
      const next = await search.search("automobile", 1, {
        chatId: "large@s.whatsapp.net",
        cursor: result.nextCursor,
      });
      expect(next.items.map((item) => item.messageId)).toEqual(["message-00001"]);
      const transcriptOnly = await search.search("automobile", 1, {
        chatId: "large@s.whatsapp.net",
        source: "transcript",
      });
      expect(transcriptOnly.items.map((item) => [item.messageId, item.source])).toEqual([
        ["message-04999", "transcript"],
      ]);
    } finally {
      db.close();
    }
  });

  test("local HTTP adapter parses indexed OpenAI-compatible vectors and rejects malformed output", async () => {
    const backend = new LocalHttpEmbeddingBackend(
      "model-v1",
      "http://127.0.0.1:11434",
      async (input, init) => {
        expect(String(input)).toBe("http://127.0.0.1:11434/v1/embeddings");
        expect(init?.redirect).toBe("error");
        expect(JSON.parse(String(init?.body))).toMatchObject({
          model: "model-v1",
          input: ["one", "two"],
        });
        return new Response(
          JSON.stringify({
            data: [
              { index: 1, embedding: [0, 1] },
              { index: 0, embedding: [1, 0] },
            ],
          }),
          { status: 200 },
        );
      },
    );
    expect(await backend.embed(["one", "two"])).toEqual([
      [1, 0],
      [0, 1],
    ]);
    const malformed = new LocalHttpEmbeddingBackend(
      "model-v1",
      "http://127.0.0.1:1",
      async () =>
        new Response(JSON.stringify({ data: [{ index: 0, embedding: [Number.NaN] }] }), {
          status: 200,
        }),
    );
    await expect(malformed.embed(["bad"])).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  test("local embedding request timeout and caller cancellation are distinct", async () => {
    const waitForAbort = (_input: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) throw new Error("expected abort signal");
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    const timedOut = new LocalHttpEmbeddingBackend(
      "model-v1",
      "http://127.0.0.1:11434",
      waitForAbort,
      5,
    );
    await expect(timedOut.embed(["wait"])).rejects.toMatchObject({ code: "TIMEOUT" });

    const controller = new AbortController();
    const cancelled = new LocalHttpEmbeddingBackend(
      "model-v1",
      "http://127.0.0.1:11434",
      (input, init) => {
        const request = waitForAbort(input, init);
        controller.abort();
        return request;
      },
      1_000,
    );
    await expect(cancelled.embed(["cancel"], controller.signal)).rejects.toMatchObject({
      code: "CANCELLED",
    });
  });

  test("embedding response is byte-bounded while streaming and body reads honor timeout", async () => {
    let cancelled = false;
    const oversizedBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(20 * 1024 * 1024));
        controller.enqueue(new Uint8Array(1));
      },
      cancel() {
        cancelled = true;
      },
    });
    const oversized = new LocalHttpEmbeddingBackend(
      "model-v1",
      "http://127.0.0.1:11434",
      async () => new Response(oversizedBody, { status: 200 }),
    );
    await expect(oversized.embed(["large"])).rejects.toMatchObject({
      code: "UNAVAILABLE",
      message: "Local embedding backend response exceeds size limit",
    });
    expect(cancelled).toBe(true);

    let timedReadSignal: AbortSignal | undefined;
    const stalledBodyBackend = new LocalHttpEmbeddingBackend(
      "model-v1",
      "http://127.0.0.1:11434",
      async (_input, init) => {
        timedReadSignal = init?.signal ?? undefined;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            timedReadSignal?.addEventListener(
              "abort",
              () => controller.error(timedReadSignal?.reason),
              { once: true },
            );
          },
        });
        return new Response(body, { status: 200 });
      },
      5,
    );
    await expect(stalledBodyBackend.embed(["stalled"])).rejects.toMatchObject({
      code: "TIMEOUT",
    });
  });

  test("pre-cancelled semantic search does no embedding work", async () => {
    const db = new Database(":memory:");
    try {
      const repo = new WhatsAppRepository(db, "cancelled");
      repo.saveMessage(
        {
          key: { remoteJid: "1@s.whatsapp.net", id: "one", fromMe: false },
          message: { conversation: "must not be embedded" },
        },
        "event",
      );
      const backend = new FixtureBackend();
      const search = new SemanticSearch(
        db,
        repo.accountId,
        backend,
        new SqliteVectorIndex(db, repo.accountId),
      );
      const controller = new AbortController();
      controller.abort();
      await expect(search.search("query", 5, { signal: controller.signal })).rejects.toMatchObject({
        code: "CANCELLED",
      });
      expect(backend.calls).toEqual([]);
      expect(
        new SqliteVectorIndex(db, repo.accountId).getTextHashes(
          semanticModelKey({
            backendId: backend.backendId,
            backendVersion: backend.backendVersion,
            model: backend.model,
          }),
        ).size,
      ).toBe(0);
    } finally {
      db.close();
    }
  });

  test("stale model cleanup is account-scoped and preserves the active model", () => {
    const db = new Database(":memory:");
    try {
      const account = new WhatsAppRepository(db, "cleanup-account");
      const other = new WhatsAppRepository(db, "other-account");
      const key = (id: string) => ({
        remoteJid: "cleanup@s.whatsapp.net",
        id,
        fromMe: false,
      });
      account.saveMessage({ key: key("one"), message: { conversation: "cleanup one" } }, "event");
      other.saveMessage({ key: key("two"), message: { conversation: "cleanup two" } }, "event");
      const index = new SqliteVectorIndex(db, account.accountId);
      const otherIndex = new SqliteVectorIndex(db, other.accountId);
      const oldKey = index.registerBackend({
        backendId: "example-server",
        backendVersion: "1",
        model: "old-model-v1",
      });
      const activeKey = index.registerBackend({
        backendId: "example-server",
        backendVersion: "2",
        model: "active-model-v2",
      });
      const otherOldKey = otherIndex.registerBackend({
        backendId: "example-server",
        backendVersion: "1",
        model: "old-model-v1",
      });
      const vector = (chatId: string, messageId: string) => ({
        chatId,
        messageId,
        participantId: "",
        source: "message" as const,
        textHash: "a".repeat(64),
        vector: [1, 0],
      });
      index.upsert(oldKey, [vector("cleanup@s.whatsapp.net", "one")]);
      index.upsert(activeKey, [vector("cleanup@s.whatsapp.net", "one")]);
      otherIndex.upsert(otherOldKey, [vector("cleanup@s.whatsapp.net", "two")]);

      expect(index.staleModelCounts(activeKey)).toEqual([
        {
          modelKey: oldKey,
          backendId: "example-server",
          backendVersion: "1",
          model: "old-model-v1",
          vectors: 1,
        },
      ]);
      expect(index.deleteStaleModels(activeKey)).toBe(1);
      expect(index.getTextHashes(activeKey).size).toBe(1);
      expect(index.getTextHashes(oldKey).size).toBe(0);
      expect(otherIndex.getTextHashes(otherOldKey).size).toBe(1);
    } finally {
      db.close();
    }
  });
});
