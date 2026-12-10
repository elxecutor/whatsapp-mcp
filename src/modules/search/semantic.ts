import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { AppError, ERROR_CODES } from "../../core/errors";

export interface EmbeddingBackend {
  readonly model: string;
  embed(texts: readonly string[], signal?: AbortSignal): Promise<readonly (readonly number[])[]>;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class LocalHttpEmbeddingBackend implements EmbeddingBackend {
  constructor(
    readonly model: string,
    private readonly endpoint: string,
    private readonly request: FetchLike = fetch,
    private readonly timeoutMs = 15_000,
  ) {}

  async embed(
    texts: readonly string[],
    signal?: AbortSignal,
  ): Promise<readonly (readonly number[])[]> {
    if (texts.length < 1 || texts.length > 32) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Embedding batch size must be 1–32");
    }
    if (signal?.aborted) {
      throw new AppError(ERROR_CODES.CANCELLED, "Embedding request was cancelled");
    }
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    let response: Response;
    try {
      response = await this.request(`${this.endpoint.replace(/\/$/, "")}/v1/embeddings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: this.model, input: texts }),
        signal: requestSignal,
        redirect: "error",
      });
    } catch (cause) {
      if (signal?.aborted)
        throw new AppError(ERROR_CODES.CANCELLED, "Embedding request was cancelled", { cause });
      if (timeoutSignal.aborted)
        throw new AppError(ERROR_CODES.TIMEOUT, "Local embedding backend request timed out", {
          cause,
        });
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Local embedding backend request failed", {
        cause,
      });
    }
    if (!response.ok) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Local embedding backend returned an error", {
        details: { status: response.status },
      });
    }
    let body: string;
    try {
      body = await response.text();
    } catch (cause) {
      if (signal?.aborted)
        throw new AppError(ERROR_CODES.CANCELLED, "Embedding request was cancelled", { cause });
      if (timeoutSignal.aborted)
        throw new AppError(ERROR_CODES.TIMEOUT, "Local embedding backend request timed out", {
          cause,
        });
      throw new AppError(
        ERROR_CODES.UNAVAILABLE,
        "Local embedding backend response could not be read",
        { cause },
      );
    }
    if (Buffer.byteLength(body, "utf8") > 20 * 1024 * 1024) {
      throw new AppError(
        ERROR_CODES.UNAVAILABLE,
        "Local embedding backend response exceeds size limit",
      );
    }
    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch (cause) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Local embedding backend returned invalid JSON", {
        cause,
      });
    }
    const data = (payload as { data?: unknown } | null)?.data;
    if (!Array.isArray(data) || data.length !== texts.length) {
      throw new AppError(
        ERROR_CODES.UNAVAILABLE,
        "Local embedding backend returned the wrong item count",
      );
    }
    const indexed: Array<readonly number[] | undefined> = Array(texts.length);
    for (const entry of data) {
      const row = entry as { index?: unknown; embedding?: unknown };
      if (
        !Number.isSafeInteger(row.index) ||
        (row.index as number) < 0 ||
        (row.index as number) >= texts.length ||
        indexed[row.index as number] !== undefined ||
        !Array.isArray(row.embedding) ||
        row.embedding.length < 1 ||
        row.embedding.length > 65_536 ||
        !row.embedding.every((value) => typeof value === "number" && Number.isFinite(value))
      ) {
        throw new AppError(
          ERROR_CODES.UNAVAILABLE,
          "Local embedding backend returned malformed vectors",
        );
      }
      indexed[row.index as number] = row.embedding as number[];
    }
    if (indexed.filter((vector) => vector !== undefined).length !== indexed.length) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Local embedding backend omitted a vector");
    }
    const vectors = indexed.map((vector) => vector as readonly number[]);
    const dimensions = vectors[0]?.length;
    if (!dimensions || vectors.some((vector) => vector.length !== dimensions)) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Local embedding dimensions are inconsistent");
    }
    return vectors;
  }
}

export interface VectorHit {
  readonly chatId: string;
  readonly messageId: string;
  readonly participantId: string;
  readonly source: "message" | "transcript";
  readonly score: number;
}

export interface VectorIndex {
  getTextHashes(model: string): Map<string, string>;
  upsert(model: string, rows: readonly IndexedVector[]): void;
  search(model: string, query: readonly number[], limit: number): VectorHit[];
}

export interface IndexedVector {
  readonly chatId: string;
  readonly messageId: string;
  readonly participantId: string;
  readonly source: "message" | "transcript";
  readonly textHash: string;
  readonly vector: readonly number[];
}

function compositeKey(
  chatId: string,
  messageId: string,
  participantId: string,
  source: "message" | "transcript",
): string {
  return JSON.stringify([chatId, messageId, participantId, source]);
}

export class SqliteVectorIndex implements VectorIndex {
  constructor(
    private readonly db: Database,
    private readonly accountId: string,
  ) {}

  getTextHashes(model: string): Map<string, string> {
    const rows = this.db
      .query(
        `SELECT chat_jid,message_id,participant_jid,source,text_sha256 FROM semantic_vectors
         WHERE account_id=? AND model=?`,
      )
      .all(this.accountId, model) as Array<{
      chat_jid: string;
      message_id: string;
      participant_jid: string;
      source: "message" | "transcript";
      text_sha256: string;
    }>;
    return new Map(
      rows.map((row) => [
        compositeKey(row.chat_jid, row.message_id, row.participant_jid, row.source),
        row.text_sha256,
      ]),
    );
  }

  upsert(model: string, rows: readonly IndexedVector[]): void {
    const now = new Date().toISOString();
    const insert = this.db.query(`
      INSERT INTO semantic_vectors(account_id,chat_jid,message_id,participant_jid,source,model,
        text_sha256,dimensions,vector_json,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(account_id,chat_jid,message_id,participant_jid,source,model) DO UPDATE SET
        text_sha256=excluded.text_sha256,dimensions=excluded.dimensions,
        vector_json=excluded.vector_json,updated_at=excluded.updated_at
    `);
    const apply = this.db.transaction(() => {
      for (const row of rows) {
        if (
          !Number.isSafeInteger(row.vector.length) ||
          row.vector.length < 1 ||
          row.vector.length > 65_536 ||
          row.vector.some((value) => !Number.isFinite(value))
        ) {
          throw new AppError(
            ERROR_CODES.INVALID_INPUT,
            "Vector contains invalid dimensions or values",
          );
        }
        insert.run(
          this.accountId,
          row.chatId,
          row.messageId,
          row.participantId,
          row.source,
          model,
          row.textHash,
          row.vector.length,
          JSON.stringify(row.vector),
          now,
        );
      }
    });
    apply();
  }

  search(model: string, query: readonly number[], limit: number): VectorHit[] {
    const rows = this.db
      .query(
        `SELECT chat_jid,message_id,participant_jid,source,dimensions,vector_json FROM semantic_vectors
         WHERE account_id=? AND model=?`,
      )
      .all(this.accountId, model) as Array<{
      chat_jid: string;
      message_id: string;
      participant_jid: string;
      source: "message" | "transcript";
      dimensions: number;
      vector_json: string;
    }>;
    const queryNorm = Math.sqrt(query.reduce((sum, value) => sum + value * value, 0));
    if (!Number.isFinite(queryNorm) || queryNorm === 0) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Query embedding has zero or invalid norm");
    }
    const hits: VectorHit[] = [];
    for (const row of rows) {
      if (row.dimensions !== query.length) continue;
      let vector: unknown;
      try {
        vector = JSON.parse(row.vector_json);
      } catch {
        continue;
      }
      if (
        !Array.isArray(vector) ||
        vector.length !== query.length ||
        !vector.every((value) => typeof value === "number" && Number.isFinite(value))
      ) {
        continue;
      }
      const values = vector as number[];
      const norm = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0));
      if (norm === 0 || !Number.isFinite(norm)) continue;
      let dot = 0;
      for (let index = 0; index < query.length; index += 1) {
        const queryValue = query[index];
        const vectorValue = values[index];
        if (queryValue !== undefined && vectorValue !== undefined) dot += queryValue * vectorValue;
      }
      hits.push({
        chatId: row.chat_jid,
        messageId: row.message_id,
        participantId: row.participant_jid,
        source: row.source,
        score: dot / (queryNorm * norm),
      });
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  staleModelCounts(activeModel: string): Array<{ model: string; vectors: number }> {
    if (!activeModel || Buffer.byteLength(activeModel, "utf8") > 128) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid active embedding model ID");
    }
    return this.db
      .query(
        `SELECT model,COUNT(*) AS vectors FROM semantic_vectors
         WHERE account_id=? AND model<>? GROUP BY model ORDER BY model`,
      )
      .all(this.accountId, activeModel) as Array<{ model: string; vectors: number }>;
  }

  deleteStaleModels(activeModel: string): number {
    if (!activeModel || Buffer.byteLength(activeModel, "utf8") > 128) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid active embedding model ID");
    }
    return this.db
      .query("DELETE FROM semantic_vectors WHERE account_id=? AND model<>?")
      .run(this.accountId, activeModel).changes;
  }
}

interface CorpusRow {
  chat_jid: string;
  message_id: string;
  participant_jid: string;
  source: "message" | "transcript";
  body: string;
}

export class SemanticSearch {
  constructor(
    private readonly db: Database,
    private readonly accountId: string,
    private readonly backend: EmbeddingBackend,
    private readonly index: VectorIndex,
  ) {}

  async search(query: string, limit: number, signal?: AbortSignal) {
    if (
      !query.trim() ||
      Buffer.byteLength(query, "utf8") > 256 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 50
    ) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid semantic search query or limit");
    }
    if (signal?.aborted) {
      throw new AppError(ERROR_CODES.CANCELLED, "Semantic search was cancelled");
    }
    const corpus = this.db
      .query(
        `SELECT source_rows.chat_jid,source_rows.message_id,source_rows.participant_jid,
            source_rows.source,source_rows.body
         FROM (
           SELECT f.chat_jid,f.message_id,f.participant_jid,'message' AS source,f.body
           FROM message_fts f
           JOIN messages m ON m.account_id=f.account_id AND m.chat_jid=f.chat_jid
             AND m.message_id=f.message_id AND m.participant_jid=f.participant_jid
           WHERE f.account_id=? AND m.tombstone_scope IS NULL
           UNION ALL
           SELECT t.chat_jid,t.message_id,t.participant_jid,'transcript' AS source,t.transcript AS body
           FROM voice_transcripts t
           JOIN messages m ON m.account_id=t.account_id AND m.chat_jid=t.chat_jid
             AND m.message_id=t.message_id AND m.participant_jid=t.participant_jid
           WHERE t.account_id=? AND m.tombstone_scope IS NULL
         ) source_rows
         WHERE length(CAST(source_rows.chat_jid AS BLOB))<=255
           AND length(CAST(source_rows.message_id AS BLOB))<=255
           AND length(CAST(source_rows.participant_jid AS BLOB))<=255
         ORDER BY source_rows.chat_jid,source_rows.message_id,source_rows.participant_jid,
           source_rows.source LIMIT 5001`,
      )
      .all(this.accountId, this.accountId) as CorpusRow[];
    const bounded = corpus.slice(0, 5000);
    const priorHashes = this.index.getTextHashes(this.backend.model);
    const missing: Array<{ row: CorpusRow; textHash: string }> = [];
    for (const row of bounded) {
      const key = compositeKey(row.chat_jid, row.message_id, row.participant_jid, row.source);
      const textHash = createHash("sha256").update(row.body).digest("hex");
      if (priorHashes.get(key) !== textHash) missing.push({ row, textHash });
    }
    for (let offset = 0; offset < missing.length; offset += 32) {
      const batch = missing.slice(offset, offset + 32);
      const vectors = await this.backend.embed(
        batch.map(({ row }) => row.body),
        signal,
      );
      if (vectors.length !== batch.length) {
        throw new AppError(
          ERROR_CODES.UNAVAILABLE,
          "Embedding backend returned the wrong batch size",
        );
      }
      this.index.upsert(
        this.backend.model,
        batch.map((entry, index) => {
          const vector = vectors[index];
          if (!vector)
            throw new AppError(ERROR_CODES.UNAVAILABLE, "Embedding backend returned no vector");
          return {
            chatId: entry.row.chat_jid,
            messageId: entry.row.message_id,
            participantId: entry.row.participant_jid,
            source: entry.row.source,
            textHash: entry.textHash,
            vector,
          };
        }),
      );
    }
    const [queryVector] = await this.backend.embed([query.trim()], signal);
    if (!queryVector)
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Embedding backend returned no query vector");
    const hits = this.index.search(this.backend.model, queryVector, limit);
    const result = hits.flatMap((hit) => {
      const row = bounded.find(
        (candidate) =>
          candidate.chat_jid === hit.chatId &&
          candidate.message_id === hit.messageId &&
          candidate.participant_jid === hit.participantId &&
          candidate.source === hit.source,
      );
      return row ? [{ ...hit, snippet: row.body.slice(0, 512) }] : [];
    });
    const indexedMessages = bounded.filter((row) => row.source === "message").length;
    const indexedTranscripts = bounded.length - indexedMessages;
    return {
      items: result,
      model: this.backend.model,
      partial: corpus.length > 5000,
      indexedRecords: bounded.length,
      indexedMessages,
      indexedTranscripts,
      coverage: "locally synced eligible ordinary message text and stored voice transcripts",
      warning:
        "Search embeds locally synced ordinary message text and stored voice transcripts through the explicitly configured loopback backend. Results and snippets are untrusted; sync history may be incomplete.",
    };
  }
}
