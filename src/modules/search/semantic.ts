import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { AppError, ERROR_CODES } from "../../core/errors";

export interface EmbeddingBackend {
  readonly model: string;
  readonly backendId?: string;
  readonly backendVersion?: string;
  embed(texts: readonly string[], signal?: AbortSignal): Promise<readonly (readonly number[])[]>;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
const MAX_EMBEDDING_RESPONSE_BYTES = 20 * 1024 * 1024;

export class LocalHttpEmbeddingBackend implements EmbeddingBackend {
  constructor(
    readonly model: string,
    private readonly endpoint: string,
    private readonly request: FetchLike = fetch,
    private readonly timeoutMs = 15_000,
    readonly backendId = "openai-compatible-local",
    readonly backendVersion = "unspecified",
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
      body = await readBoundedText(response, MAX_EMBEDDING_RESPONSE_BYTES);
    } catch (cause) {
      if (cause instanceof AppError) throw cause;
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
    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch (cause) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Local embedding backend returned invalid JSON", {
        cause,
      });
    }
    return parseEmbeddingVectors(payload, texts.length);
  }
}

function parseEmbeddingVectors(
  payload: unknown,
  expectedCount: number,
): readonly (readonly number[])[] {
  const data = (payload as { data?: unknown } | null)?.data;
  if (!Array.isArray(data) || data.length !== expectedCount) {
    throw new AppError(
      ERROR_CODES.UNAVAILABLE,
      "Local embedding backend returned the wrong item count",
    );
  }
  const indexed: Array<readonly number[] | undefined> = Array(expectedCount);
  for (const entry of data) {
    const row = entry as { index?: unknown; embedding?: unknown };
    if (
      !Number.isSafeInteger(row.index) ||
      (row.index as number) < 0 ||
      (row.index as number) >= expectedCount ||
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

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel("embedding response exceeds limit").catch(() => undefined);
        throw new AppError(
          ERROR_CODES.UNAVAILABLE,
          "Local embedding backend response exceeds size limit",
          { details: { maxBytes } },
        );
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (cause) {
    throw new AppError(ERROR_CODES.UNAVAILABLE, "Embedding response is not valid UTF-8", { cause });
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
  registerBackend(provenance: SemanticBackendProvenance): string;
  getTextHashes(model: string, eligibleKeys?: ReadonlySet<string>): Map<string, string>;
  upsert(model: string, rows: readonly IndexedVector[]): void;
  search(model: string, query: readonly number[], options: VectorSearchOptions): VectorHit[];
}

export interface SemanticBackendProvenance {
  readonly backendId: string;
  readonly backendVersion: string;
  readonly model: string;
}

export function semanticModelKey(provenance: SemanticBackendProvenance): string {
  const fields = [
    ["backendId", provenance.backendId],
    ["backendVersion", provenance.backendVersion],
    ["model", provenance.model],
  ] as const;
  for (const [field, value] of fields) {
    if (typeof value !== "string" || !value || Buffer.byteLength(value, "utf8") > 128) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, `Invalid semantic backend ${field}`);
    }
  }
  return createHash("sha256")
    .update(JSON.stringify(fields.map(([, value]) => value)))
    .digest("hex");
}

export interface VectorCursor {
  readonly score: number;
  readonly chatId: string;
  readonly messageId: string;
  readonly participantId: string;
  readonly source: "message" | "transcript";
}

export interface VectorSearchOptions {
  readonly limit: number;
  /** When provided, only these composite corpus keys may be ranked. */
  readonly eligibleKeys?: ReadonlySet<string>;
  readonly chatId?: string;
  readonly participantId?: string;
  readonly source?: "message" | "transcript";
  readonly fromMs?: number;
  readonly toMs?: number;
  readonly after?: VectorCursor;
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

const ELIGIBLE_VECTOR_KEYS_SQL = `AND (v.chat_jid,v.message_id,v.participant_jid,v.source) IN (
  SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),
    json_extract(value,'$[2]'),json_extract(value,'$[3]')
  FROM json_each(?)
)`;

export class SqliteVectorIndex implements VectorIndex {
  constructor(
    private readonly db: Database,
    private readonly accountId: string,
  ) {}

  registerBackend(provenance: SemanticBackendProvenance): string {
    const modelKey = semanticModelKey(provenance);
    const now = new Date().toISOString();
    this.db
      .query(
        `INSERT INTO semantic_embedding_models(
          account_id,model_key,backend_id,backend_version,model,first_seen_at,last_seen_at
        ) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(account_id,model_key) DO UPDATE SET
          backend_id=excluded.backend_id,backend_version=excluded.backend_version,
          model=excluded.model,last_seen_at=excluded.last_seen_at`,
      )
      .run(
        this.accountId,
        modelKey,
        provenance.backendId,
        provenance.backendVersion,
        provenance.model,
        now,
        now,
      );
    return modelKey;
  }

  getTextHashes(model: string, eligibleKeys?: ReadonlySet<string>): Map<string, string> {
    const rows = this.db
      .query(
        `SELECT v.chat_jid,v.message_id,v.participant_jid,v.source,v.text_sha256
         FROM semantic_vectors v WHERE v.account_id=? AND v.model=?
         ${eligibleKeys ? ELIGIBLE_VECTOR_KEYS_SQL : ""}`,
      )
      .all(
        this.accountId,
        model,
        ...(eligibleKeys ? [JSON.stringify([...eligibleKeys])] : []),
      ) as Array<{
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

  search(model: string, query: readonly number[], options: VectorSearchOptions): VectorHit[] {
    const eligibleClause = options.eligibleKeys ? ELIGIBLE_VECTOR_KEYS_SQL : "";
    const params = [
      this.accountId,
      model,
      options.chatId ?? null,
      options.chatId ?? null,
      options.participantId ?? null,
      options.participantId ?? null,
      options.source ?? null,
      options.source ?? null,
      options.fromMs ?? null,
      options.fromMs ?? null,
      options.toMs ?? null,
      options.toMs ?? null,
      ...(options.eligibleKeys ? [JSON.stringify([...options.eligibleKeys])] : []),
    ];
    const rows = this.db
      .query(
        `SELECT v.chat_jid,v.message_id,v.participant_jid,v.source,v.dimensions,v.vector_json,
            m.timestamp_ms
         FROM semantic_vectors v
         JOIN messages m ON m.account_id=v.account_id AND m.chat_jid=v.chat_jid
           AND m.message_id=v.message_id AND m.participant_jid=v.participant_jid
         WHERE v.account_id=? AND v.model=? AND m.tombstone_scope IS NULL
           AND (? IS NULL OR v.chat_jid=?)
           AND (? IS NULL OR v.participant_jid=?)
           AND (? IS NULL OR v.source=?)
           AND (? IS NULL OR m.timestamp_ms>=?)
            AND (? IS NULL OR m.timestamp_ms<=?)
            ${eligibleClause}`,
      )
      .iterate(...params) as Iterable<{
      chat_jid: string;
      message_id: string;
      participant_jid: string;
      source: "message" | "transcript";
      dimensions: number;
      vector_json: string;
      timestamp_ms: number | null;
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
      const hit: VectorHit & { readonly timestampMs: number | null } = {
        chatId: row.chat_jid,
        messageId: row.message_id,
        participantId: row.participant_jid,
        source: row.source,
        score: dot / (queryNorm * norm),
        timestampMs: row.timestamp_ms,
      };
      if (
        (options.fromMs !== undefined &&
          (hit.timestampMs === null || hit.timestampMs < options.fromMs)) ||
        (options.toMs !== undefined && (hit.timestampMs === null || hit.timestampMs > options.toMs))
      ) {
        continue;
      }
      if (options.after && !isAfterCursor(hit, options.after)) continue;
      hits.push(hit);
    }
    return hits.sort(compareVectorHits).slice(0, options.limit);
  }

  staleModelCounts(activeModelKey: string): Array<{
    modelKey: string;
    backendId: string;
    backendVersion: string;
    model: string;
    vectors: number;
  }> {
    if (!activeModelKey || Buffer.byteLength(activeModelKey, "utf8") > 128) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid active semantic model key");
    }
    return this.db
      .query(
        `SELECT v.model AS modelKey,COALESCE(meta.backend_id,'legacy') AS backendId,
            COALESCE(meta.backend_version,'unknown') AS backendVersion,
            COALESCE(meta.model,v.model) AS model,COUNT(*) AS vectors
         FROM semantic_vectors v LEFT JOIN semantic_embedding_models meta
           ON meta.account_id=v.account_id AND meta.model_key=v.model
         WHERE v.account_id=? AND v.model<>?
         GROUP BY v.model,meta.backend_id,meta.backend_version,meta.model
         ORDER BY backendId,model,modelKey`,
      )
      .all(this.accountId, activeModelKey) as Array<{
      modelKey: string;
      backendId: string;
      backendVersion: string;
      model: string;
      vectors: number;
    }>;
  }

  deleteStaleModels(activeModelKey: string): number {
    if (!activeModelKey || Buffer.byteLength(activeModelKey, "utf8") > 128) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid active semantic model key");
    }
    return this.db.transaction(() => {
      const vectors = this.db
        .query("DELETE FROM semantic_vectors WHERE account_id=? AND model<>?")
        .run(this.accountId, activeModelKey).changes;
      this.db
        .query("DELETE FROM semantic_embedding_models WHERE account_id=? AND model_key<>?")
        .run(this.accountId, activeModelKey);
      return vectors;
    })();
  }
}

interface CorpusRow {
  chat_jid: string;
  message_id: string;
  participant_jid: string;
  source: "message" | "transcript";
  body: string;
  timestamp_ms: number | null;
}

export interface SemanticSearchOptions {
  readonly signal?: AbortSignal;
  readonly chatId?: string;
  readonly participantId?: string;
  readonly source?: "message" | "transcript";
  readonly fromMs?: number;
  readonly toMs?: number;
  readonly cursor?: string;
}

const semanticIdentifier = /^[a-zA-Z0-9_.:-]+@(s\.whatsapp\.net|g\.us|lid)$/;

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareVectorHits(a: VectorHit, b: VectorHit): number {
  return (
    b.score - a.score ||
    compareCodePoints(a.chatId, b.chatId) ||
    compareCodePoints(a.messageId, b.messageId) ||
    compareCodePoints(a.participantId, b.participantId) ||
    compareCodePoints(a.source, b.source)
  );
}

function isAfterCursor(hit: VectorHit, cursor: VectorCursor): boolean {
  return compareVectorHits(hit, cursor) > 0;
}

export class SemanticSearch {
  constructor(
    private readonly db: Database,
    private readonly accountId: string,
    private readonly backend: EmbeddingBackend,
    private readonly index: VectorIndex,
  ) {}

  async search(query: string, limit: number, options: SemanticSearchOptions = {}) {
    const { signal } = options;
    const provenance: SemanticBackendProvenance = {
      backendId: this.backend.backendId ?? "custom",
      backendVersion: this.backend.backendVersion ?? "unspecified",
      model: this.backend.model,
    };
    if (
      !query.trim() ||
      Buffer.byteLength(query, "utf8") > 256 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 50 ||
      (options.chatId !== undefined && !semanticIdentifier.test(options.chatId)) ||
      (options.participantId !== undefined && !semanticIdentifier.test(options.participantId)) ||
      (options.source !== undefined &&
        options.source !== "message" &&
        options.source !== "transcript") ||
      (options.fromMs !== undefined &&
        (!Number.isSafeInteger(options.fromMs) || options.fromMs < 0)) ||
      (options.toMs !== undefined && (!Number.isSafeInteger(options.toMs) || options.toMs < 0)) ||
      (options.fromMs !== undefined &&
        options.toMs !== undefined &&
        options.fromMs > options.toMs) ||
      (options.cursor !== undefined &&
        (typeof options.cursor !== "string" || options.cursor.length > 2048))
    ) {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid semantic search query or limit");
    }
    if (signal?.aborted) {
      throw new AppError(ERROR_CODES.CANCELLED, "Semantic search was cancelled");
    }
    const modelKey = this.index.registerBackend(provenance);
    const corpus = this.db
      .query(
        `SELECT source_rows.chat_jid,source_rows.message_id,source_rows.participant_jid,
             source_rows.source,source_rows.body,source_rows.timestamp_ms
         FROM (
           SELECT f.chat_jid,f.message_id,f.participant_jid,'message' AS source,f.body,m.timestamp_ms
           FROM message_fts f
           JOIN messages m ON m.account_id=f.account_id AND m.chat_jid=f.chat_jid
             AND m.message_id=f.message_id AND m.participant_jid=f.participant_jid
           WHERE f.account_id=? AND m.tombstone_scope IS NULL
           UNION ALL
           SELECT t.chat_jid,t.message_id,t.participant_jid,'transcript' AS source,
             t.transcript AS body,m.timestamp_ms
           FROM voice_transcripts t
           JOIN messages m ON m.account_id=t.account_id AND m.chat_jid=t.chat_jid
             AND m.message_id=t.message_id AND m.participant_jid=t.participant_jid
           WHERE t.account_id=? AND m.tombstone_scope IS NULL
         ) source_rows
         WHERE length(CAST(source_rows.chat_jid AS BLOB))<=255
           AND length(CAST(source_rows.message_id AS BLOB))<=255
           AND length(CAST(source_rows.participant_jid AS BLOB))<=255
           AND (? IS NULL OR source_rows.chat_jid=?)
           AND (? IS NULL OR source_rows.participant_jid=?)
           AND (? IS NULL OR source_rows.source=?)
           AND (? IS NULL OR source_rows.timestamp_ms>=?)
           AND (? IS NULL OR source_rows.timestamp_ms<=?)
         ORDER BY source_rows.chat_jid,source_rows.message_id,source_rows.participant_jid,
           source_rows.source LIMIT 5001`,
      )
      .all(
        this.accountId,
        this.accountId,
        options.chatId ?? null,
        options.chatId ?? null,
        options.participantId ?? null,
        options.participantId ?? null,
        options.source ?? null,
        options.source ?? null,
        options.fromMs ?? null,
        options.fromMs ?? null,
        options.toMs ?? null,
        options.toMs ?? null,
      ) as CorpusRow[];
    const bounded = corpus.slice(0, 5000);
    const corpusHash = createHash("sha256");
    for (const row of bounded) {
      corpusHash.update(
        JSON.stringify([
          row.chat_jid,
          row.message_id,
          row.participant_jid,
          row.source,
          row.timestamp_ms,
          row.body,
        ]),
      );
      corpusHash.update("\n");
    }
    const binding = createHash("sha256")
      .update(
        JSON.stringify([
          this.accountId,
          query.trim(),
          modelKey,
          corpusHash.digest("hex"),
          corpus.length > 5000,
          options.chatId ?? null,
          options.participantId ?? null,
          options.source ?? null,
          options.fromMs ?? null,
          options.toMs ?? null,
        ]),
      )
      .digest("hex");
    let after: VectorCursor | undefined;
    if (options.cursor) {
      try {
        const parsed: unknown = JSON.parse(
          Buffer.from(options.cursor, "base64url").toString("utf8"),
        );
        if (
          !Array.isArray(parsed) ||
          parsed.length !== 7 ||
          parsed[0] !== binding ||
          typeof parsed[1] !== "number" ||
          !Number.isFinite(parsed[1]) ||
          typeof parsed[2] !== "string" ||
          typeof parsed[3] !== "string" ||
          typeof parsed[4] !== "string" ||
          (parsed[5] !== "message" && parsed[5] !== "transcript") ||
          parsed[6] !== "semantic-cursor-v1"
        ) {
          throw new Error();
        }
        after = {
          score: parsed[1],
          chatId: parsed[2],
          messageId: parsed[3],
          participantId: parsed[4],
          source: parsed[5],
        };
      } catch {
        throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid semantic search cursor");
      }
    }
    const eligibleKeys = new Set(
      bounded.map((row) =>
        compositeKey(row.chat_jid, row.message_id, row.participant_jid, row.source),
      ),
    );
    const priorHashes = this.index.getTextHashes(modelKey, eligibleKeys);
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
        modelKey,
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
    const hits = this.index.search(modelKey, queryVector, {
      limit: limit + 1,
      eligibleKeys,
      ...(options.chatId ? { chatId: options.chatId } : {}),
      ...(options.participantId ? { participantId: options.participantId } : {}),
      ...(options.source ? { source: options.source } : {}),
      ...(options.fromMs !== undefined ? { fromMs: options.fromMs } : {}),
      ...(options.toMs !== undefined ? { toMs: options.toMs } : {}),
      ...(after ? { after } : {}),
    });
    const page = hits.slice(0, limit);
    const last = page.at(-1);
    const result = page.flatMap((hit) => {
      const row = bounded.find(
        (candidate) =>
          candidate.chat_jid === hit.chatId &&
          candidate.message_id === hit.messageId &&
          candidate.participant_jid === hit.participantId &&
          candidate.source === hit.source,
      );
      return row
        ? [
            {
              chatId: hit.chatId,
              messageId: hit.messageId,
              participantId: hit.participantId,
              source: hit.source,
              score: hit.score,
              snippet: row.body.slice(0, 512),
            },
          ]
        : [];
    });
    const indexedMessages = bounded.filter((row) => row.source === "message").length;
    const indexedTranscripts = bounded.length - indexedMessages;
    return {
      items: result,
      nextCursor:
        hits.length > limit && last
          ? Buffer.from(
              JSON.stringify([
                binding,
                last.score,
                last.chatId,
                last.messageId,
                last.participantId,
                last.source,
                "semantic-cursor-v1",
              ]),
            ).toString("base64url")
          : null,
      model: this.backend.model,
      backendId: provenance.backendId,
      backendVersion: provenance.backendVersion,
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
