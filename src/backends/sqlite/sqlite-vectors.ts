import type { DatabaseSync } from "node:sqlite";
import { cosineScorer } from "../../compute/vector.ts";
import {
  memoryEmbeddingModelId,
  memoryEmbeddingText,
  type StoreRow,
} from "../../engine/operators/search-ranking.ts";
import { planEmbeddingWindows, resolveEmbedChunkChars } from "../../providers/text-chunking.ts";
import { encodeVector, scoringVector } from "./legacy/vector-codec.ts";
import type {
  MemoryEntityQuery,
  MemoryReadView,
  MemoryVectorCandidate,
  MemoryVectorCursor,
  MemoryVectorDocument,
  MemoryVectorIndex,
  MemoryVectorQuery,
} from "../backend.ts";
import { queryBounds } from "../entity-rows.ts";
import { ensureVectorGenerations, indexableMemory } from "./sqlite-vector-generations.ts";
import { rankVectorMatrix, SqliteVectorMatrices } from "./sqlite-vector-matrix.ts";
import {
  MEMORY_SELECT_COLUMNS,
  type SqlFilter,
  buildMemoryQueryFilter,
  hydrateMemoriesFromRows,
} from "./sqlite-relational.ts";

/** SQLite owns the vectors, the persisted missing-vector queue and the candidate queries. */
export class SqliteMemoryVectors implements MemoryVectorIndex {
  private readonly db: DatabaseSync;
  private readonly namespace: string;
  private readonly reader: (view: MemoryReadView) => DatabaseSync;
  private readonly matrices = new SqliteVectorMatrices();
  private emptyPending?: { indexId: string; version: number; changes: number };

  releaseMatrix(): void {
    this.matrices.clear();
  }

  constructor(db: DatabaseSync, namespace: string, reader: (view: MemoryReadView) => DatabaseSync) {
    this.db = db;
    this.namespace = namespace;
    this.reader = reader;
    db.exec(`CREATE TABLE IF NOT EXISTS nmg_memory_vectors (
      namespace TEXT NOT NULL, model TEXT NOT NULL, id TEXT NOT NULL,
      dimensions INTEGER NOT NULL, vector BLOB NOT NULL,
      PRIMARY KEY(namespace, model, id));
      CREATE TABLE IF NOT EXISTS nmg_memory_vector_chunks (
        namespace TEXT NOT NULL, model TEXT NOT NULL, id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL, dimensions INTEGER NOT NULL, vector BLOB NOT NULL,
        PRIMARY KEY(namespace, model, id, chunk_index));
      CREATE TABLE IF NOT EXISTS nmg_memory_vector_import (
        namespace TEXT PRIMARY KEY);`);
    ensureVectorGenerations(db);
  }

  importLegacy(): void {
    const existing = this.db.prepare("SELECT 1 FROM nmg_memory_vector_import WHERE namespace=?");
    if (existing.get(this.namespace)) return;
    const insert = this.db.prepare(`INSERT OR IGNORE INTO nmg_memory_vectors
      SELECT ?, model, memory_id, dimensions, COALESCE(vector_blob, vector_json)
      FROM memory_embeddings JOIN nmg_memories m ON m.namespace = ? AND m.id = memory_id`);
    insert.run(this.namespace, this.namespace);
    this.db
      .prepare(
        `INSERT OR IGNORE INTO nmg_memory_vectors
      SELECT ?, ?, memory_id, dimensions, COALESCE(vector_blob, vector_json)
      FROM memory_embeddings JOIN nmg_memories m ON m.namespace = ? AND m.id = memory_id
      WHERE model='nmg-hashing-v1'`,
      )
      .run(this.namespace, memoryEmbeddingModelId("nmg-hashing-v1"), this.namespace);
    this.db.prepare("INSERT INTO nmg_memory_vector_import VALUES (?)").run(this.namespace);
  }

  has(indexId: string, dimensions?: number): boolean {
    return !!this.db
      .prepare(
        `SELECT 1 FROM nmg_memory_vectors WHERE namespace=? AND model=?
      AND (? IS NULL OR dimensions=?) LIMIT 1`,
      )
      .get(this.namespace, indexId, dimensions ?? null, dimensions ?? null);
  }

  stats(indexId: string) {
    const indexed = this.db
      .prepare("SELECT count(*) AS n FROM nmg_memory_vectors WHERE namespace=? AND model=?")
      .get(this.namespace, indexId);
    const pending = this.db
      .prepare(
        `SELECT count(*) AS n FROM nmg_memories m
      WHERE ${MISSING_VECTOR}`,
      )
      .get(this.namespace, indexId);
    return { indexed: Number(indexed?.n), pending: Number(pending?.n) };
  }

  pending(
    indexId: string,
    limit: number,
    after?: MemoryVectorCursor,
  ): (MemoryVectorDocument & MemoryVectorCursor)[] {
    const snapshot =
      !after && Number.isSafeInteger(limit) && limit > 0
        ? this.pendingSnapshot(indexId)
        : undefined;
    if (
      snapshot &&
      this.emptyPending?.indexId === indexId &&
      this.emptyPending.version === snapshot.version &&
      this.emptyPending.changes === snapshot.changes
    )
      return [];
    const start = [this.namespace, indexId] as const;
    const selection = after
      ? `same_time AS MATERIALIZED (
          ${pendingSelection("AND m.created_at=? AND m.id>?", "?", "m.id")}
        ), pending AS MATERIALIZED (
          SELECT * FROM same_time
          UNION ALL
          SELECT * FROM (${pendingSelection("AND m.created_at<?", "(SELECT ? - count(*) FROM same_time)")})
        )`
      : `pending AS MATERIALIZED (${pendingSelection()})`;
    const bind = after
      ? [...start, after.createdAt, after.id, limit, ...start, after.createdAt, limit]
      : [...start, limit];
    const rows = this.db
      .prepare(
        `WITH ${selection}
      SELECT m.id, m.statement, m.createdAt, m.eventTime,
        ${PREVIOUS_TURN} previousTurn
      FROM pending m ORDER BY m.createdAt DESC, m.id`,
      )
      .all(...bind);
    if (snapshot && rows.length === 0) this.emptyPending = snapshot;
    const chunkChars = resolveEmbedChunkChars();
    return rows.flatMap((row) => expandPendingRow(row, chunkChars));
  }

  private pendingSnapshot(indexId: string) {
    // data_version changes on other connections' commits. total_changes covers
    // this writer. Observe only autocommit state so a rollback cannot cache emptiness.
    if (this.db.isTransaction !== false) return;
    const version = Number(this.db.prepare("PRAGMA data_version").get()!.data_version);
    const changes = Number(this.db.prepare("SELECT total_changes() AS n").get()!.n);
    return { indexId, version, changes };
  }

  save(
    indexId: string,
    documents: readonly MemoryVectorDocument[],
    vectors: readonly (number[] | Float32Array)[],
  ): void {
    validateVectors(vectors, documents.length);
    const dimensions = vectors[0]!.length;
    const encoded = vectors.map(encodeVector);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare("SELECT dimensions FROM nmg_memory_vectors WHERE namespace=? AND model=? LIMIT 1")
        .get(this.namespace, indexId);
      if (existing && Number(existing.dimensions) !== dimensions)
        throw new Error("Embedding vector dimensions differ from the configured index");
      const primary = documents
        .map((doc, i) => ({ doc, vec: encoded[i]! }))
        .filter((entry) => entry.doc.chunkIndex === undefined);
      const chunks = documents
        .map((doc, i) => ({ doc, vec: encoded[i]! }))
        .filter((entry) => entry.doc.chunkIndex !== undefined);
      this.savePrimaryBatch(indexId, dimensions, primary);
      this.saveChunkBatch(indexId, dimensions, chunks);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Remove derived vectors immediately when a memory is deleted, forgotten, or retained. */
  deleteForMemory(memoryId: string): void {
    this.db
      .prepare("DELETE FROM nmg_memory_vectors WHERE namespace=? AND id=?")
      .run(this.namespace, memoryId);
    this.db
      .prepare("DELETE FROM nmg_memory_vector_chunks WHERE namespace=? AND id=?")
      .run(this.namespace, memoryId);
  }

  /** Remove derived vector entries whose backing memory is absent, deleted, forgotten, or retained. */
  pruneOrphans(): void {
    const staleCondition = `NOT EXISTS (
      SELECT 1 FROM nmg_memories m
      WHERE m.namespace = v.namespace AND m.id = v.id AND ${INDEXABLE_MEMORY}
    )`;
    this.db
      .prepare(`DELETE FROM nmg_memory_vectors AS v WHERE v.namespace=? AND ${staleCondition}`)
      .run(this.namespace);
    this.db
      .prepare(
        `DELETE FROM nmg_memory_vector_chunks AS v WHERE v.namespace=? AND ${staleCondition}`,
      )
      .run(this.namespace);
  }

  private savePrimaryBatch(
    indexId: string,
    dimensions: number,
    entries: readonly { doc: MemoryVectorDocument; vec: Uint8Array }[],
  ): void {
    for (let offset = 0; offset < entries.length; offset += 64) {
      const batch = entries.slice(offset, offset + 64);
      const bind = batch.flatMap(({ doc, vec }) => [doc.id, doc.statement, vec]);
      this.db
        .prepare(
          `WITH incoming(id, statement, vector) AS (VALUES ${batch.map(() => "(?, ?, ?)").join(",")})
          INSERT OR IGNORE INTO nmg_memory_vectors
          SELECT m.namespace, ?, m.id, ?, incoming.vector FROM incoming
          JOIN nmg_memories m ON m.namespace=? AND m.id=incoming.id AND m.statement=incoming.statement
          WHERE ${INDEXABLE_MEMORY}`,
        )
        .run(...bind, indexId, dimensions, this.namespace);
    }
  }

  private saveChunkBatch(
    indexId: string,
    dimensions: number,
    entries: readonly { doc: MemoryVectorDocument; vec: Uint8Array }[],
  ): void {
    for (let offset = 0; offset < entries.length; offset += 64) {
      const batch = entries.slice(offset, offset + 64);
      const bind = batch.flatMap(({ doc, vec }) => [doc.id, doc.statement, doc.chunkIndex!, vec]);
      this.db
        .prepare(
          `WITH incoming(id, statement, chunk_index, vector) AS (VALUES ${batch.map(() => "(?, ?, ?, ?)").join(",")})
          INSERT OR REPLACE INTO nmg_memory_vector_chunks
          SELECT m.namespace, ?, m.id, incoming.chunk_index, ?, incoming.vector FROM incoming
          JOIN nmg_memories m ON m.namespace=? AND m.id=incoming.id AND m.statement=incoming.statement
          WHERE ${INDEXABLE_MEMORY}`,
        )
        .run(...bind, indexId, dimensions, this.namespace);
    }
  }

  candidates(
    view: MemoryReadView,
    query: MemoryEntityQuery,
    semantic: MemoryVectorQuery,
  ): MemoryVectorCandidate[] {
    const db = this.reader(view);
    if (db !== this.db) return this.readCandidates(db, query, semantic);
    // An existing writer transaction may roll back and reuse its generation.
    if (db.isTransaction !== false) return this.readCandidates(db, query, semantic, false);
    // The request-scoped writer has no long-lived read transaction. Pin one
    // snapshot for the generation, matrix, and selected records in this synchronous call.
    db.exec("BEGIN");
    try {
      return this.readCandidates(db, query, semantic);
    } finally {
      db.exec("ROLLBACK");
    }
  }

  private readCandidates(
    db: DatabaseSync,
    query: MemoryEntityQuery,
    semantic: MemoryVectorQuery,
    cache = true,
  ): MemoryVectorCandidate[] {
    const { limit } = queryBounds(query);
    const filter = buildMemoryQueryFilter(this.namespace, query, "m");
    const matrix = cache
      ? this.matrices.read(db, this.namespace, semantic.indexId, semantic.vector.length)
      : undefined;
    const rows = matrix
      ? this.matrixCandidateRows(
          db,
          filter.additionalFilter,
          matrix,
          semantic,
          limit,
          query.sessionId ?? "",
        )
      : this.sqlCandidateRows(db, filter, semantic, limit);
    const { memories } = hydrateMemoriesFromRows(db, this.namespace, rows);
    return memories.map((value, idx) => ({
      entity: { kind: "memory", value },
      recordScore: Number(rows[idx]!.recordScore),
    }));
  }

  private matrixCandidateRows(
    db: DatabaseSync,
    filter: SqlFilter | undefined,
    matrix: NonNullable<ReturnType<SqliteVectorMatrices["read"]>>,
    semantic: MemoryVectorQuery,
    limit: number,
    sessionId: string,
  ): Array<Record<string, unknown>> {
    const eligibleIds = filter
      ? db
          .prepare(`SELECT m.id FROM nmg_memories m WHERE ${filter.sql}`)
          .all(...filter.bind)
          .map(({ id }) => String(id))
      : undefined;
    const selected = rankVectorMatrix(matrix, semantic.vector, limit, sessionId, eligibleIds);
    if (selected.length === 0) return [];
    const rows = db
      .prepare(
        `SELECT ${MEMORY_SELECT_COLUMNS}
      FROM json_each(?) wanted CROSS JOIN nmg_memories m ON m.namespace=? AND m.id=wanted.value
      ORDER BY wanted.key`,
      )
      .all(JSON.stringify(selected.map(({ id }) => id)), this.namespace);
    rows.forEach((row, index) => {
      row.recordScore = selected[index]!.recordScore;
    });
    return rows;
  }

  private sqlCandidateRows(
    db: DatabaseSync,
    filter: SqlFilter,
    semantic: MemoryVectorQuery,
    limit: number,
  ): Array<Record<string, unknown>> {
    const cosine = cosineScorer(semantic.vector);
    db.function("nmg_memory_cosine", { deterministic: true }, (value) => {
      if (typeof value === "bigint") return 0;
      const score = cosine(scoringVector({ vector: value }));
      return Number.isFinite(score) ? score : 0;
    });
    return db
      .prepare(
        `WITH eligible AS (
      SELECT namespace, id, rowid AS mem_rowid FROM nmg_memories m
      WHERE ${filter.sql} AND ${INDEXABLE_MEMORY}
    ), raw_scores AS (
      SELECT m.id, m.mem_rowid, nmg_memory_cosine(v.vector) AS s
      FROM eligible m JOIN nmg_memory_vectors v
        ON v.namespace=m.namespace AND v.model=? AND v.id=m.id AND v.dimensions=?
      UNION ALL
      SELECT m.id, m.mem_rowid, nmg_memory_cosine(c.vector) AS s
      FROM eligible m JOIN nmg_memory_vector_chunks c
        ON c.namespace=m.namespace AND c.model=? AND c.id=m.id AND c.dimensions=?
    ), scores AS MATERIALIZED (
      SELECT id, mem_rowid, (0.8 * MAX(s) + 0.2 * AVG(s)) AS recordScore
      FROM raw_scores GROUP BY id, mem_rowid
    ), selected AS (
      SELECT * FROM scores
      WHERE recordScore>0 ORDER BY recordScore DESC, id LIMIT ?
    )
    SELECT ${MEMORY_SELECT_COLUMNS}, selected.recordScore FROM selected
    CROSS JOIN nmg_memories m ON m.rowid=selected.mem_rowid
    ORDER BY selected.recordScore DESC, selected.id`,
      )
      .all(
        ...filter.bind,
        semantic.indexId,
        semantic.vector.length,
        semantic.indexId,
        semantic.vector.length,
        limit,
      );
  }

  scoresFor(view: MemoryReadView, ids: readonly string[], semantic: MemoryVectorQuery) {
    if (!ids.length) return new Map<string, number>();
    const cosine = cosineScorer(semantic.vector);
    const rows = this.reader(view)
      .prepare(
        `SELECT v.id, v.vector FROM json_each(?) wanted
        CROSS JOIN nmg_memory_vectors v ON v.namespace=? AND v.model=?
          AND v.id=wanted.value AND v.dimensions=?
        UNION ALL
        SELECT c.id, c.vector FROM json_each(?) wanted
        CROSS JOIN nmg_memory_vector_chunks c ON c.namespace=? AND c.model=?
          AND c.id=wanted.value AND c.dimensions=?`,
      )
      .all(
        JSON.stringify(ids),
        this.namespace,
        semantic.indexId,
        semantic.vector.length,
        JSON.stringify(ids),
        this.namespace,
        semantic.indexId,
        semantic.vector.length,
      ) as StoreRow[];
    const acc = new Map<string, { max: number; sum: number; count: number }>();
    for (const row of rows) {
      const id = String(row.id);
      const score = cosine(scoringVector(row));
      if (!Number.isFinite(score)) continue;
      const cur = acc.get(id);
      if (!cur) {
        acc.set(id, { max: score, sum: score, count: 1 });
      } else {
        cur.max = Math.max(cur.max, score);
        cur.sum += score;
        cur.count += 1;
      }
    }
    return new Map(
      Array.from(acc.entries(), ([id, v]) => [id, 0.8 * v.max + 0.2 * (v.sum / v.count)]),
    );
  }

  vectorsForIds(
    view: MemoryReadView,
    ids: readonly string[],
    indexId: string,
    dimensions: number,
  ): Map<string, Float32Array> {
    if (!ids.length || dimensions <= 0) return new Map<string, Float32Array>();
    const unique = [...new Set(ids)];
    const rows = this.reader(view)
      .prepare(
        `SELECT v.id, v.vector FROM json_each(?) wanted
        CROSS JOIN nmg_memory_vectors v ON v.namespace=? AND v.model=?
          AND v.id=wanted.value AND v.dimensions=?`,
      )
      .all(JSON.stringify(unique), this.namespace, indexId, dimensions) as StoreRow[];
    const out = new Map<string, Float32Array>();
    for (const row of rows) {
      const vec = Float32Array.from(scoringVector(row));
      if (vec.length === dimensions) out.set(String(row.id), vec);
    }
    return out;
  }
}

const INDEXABLE_MEMORY = indexableMemory("m");
const MISSING_VECTOR = `m.namespace=? AND ${INDEXABLE_MEMORY}
  AND NOT EXISTS (SELECT 1 FROM nmg_memory_vectors v
    WHERE v.namespace=m.namespace AND v.model=? AND v.id=m.id)`;

function pendingSelection(boundary = "", limit = "?", order = "m.created_at DESC, m.id"): string {
  return `SELECT m.namespace, m.id, m.statement, m.event_time AS eventTime, m.created_at AS createdAt
    FROM nmg_memories m WHERE ${MISSING_VECTOR} ${boundary}
    ORDER BY ${order} LIMIT ${limit}`;
}

const PREVIOUS_TURN = `(SELECT prev.content
  FROM nmg_memory_evidence ev
  CROSS JOIN nmg_sources h ON h.namespace=m.namespace AND h.id=ev.source_id
  CROSS JOIN nmg_sources prev ON prev.rowid=(
    SELECT candidate.rowid FROM nmg_sources candidate
    WHERE candidate.namespace=m.namespace
      AND candidate.session_id=h.session_id
      AND candidate.source_message_id GLOB '[0-9]*'
      AND candidate.ordinal<h.ordinal
    ORDER BY candidate.ordinal DESC, candidate.id LIMIT 1
  )
  WHERE ev.namespace=m.namespace AND ev.memory_id=m.id
    AND h.source_message_id GLOB '[0-9]*'
  ORDER BY prev.ordinal DESC, ev.ordinal LIMIT 1)`;

function expandPendingRow(
  row: Record<string, unknown>,
  chunkChars: number,
): (MemoryVectorDocument & MemoryVectorCursor)[] {
  const id = String(row.id);
  const createdAt = String(row.createdAt);
  const statement = String(row.statement);
  const eventTime = row.eventTime ? String(row.eventTime) : null;
  const primary: MemoryVectorDocument & MemoryVectorCursor = {
    id,
    createdAt,
    statement,
    text: memoryEmbeddingText(statement, {
      eventTime,
      previousTurn: row.previousTurn as string | null | undefined,
    }),
  };
  if (chunkChars <= 0) return [primary];
  const extraWindows = planEmbeddingWindows(statement, { windowChars: chunkChars });
  if (extraWindows.length === 0) return [primary];
  return [
    primary,
    ...extraWindows.map((chunk, chunkIndex) => ({
      id,
      createdAt,
      statement,
      chunkIndex,
      text: memoryEmbeddingText(chunk, { eventTime }),
    })),
  ];
}

function validateVectors(vectors: readonly (number[] | Float32Array)[], expected: number): void {
  const dimensions = vectors[0]?.length;
  if (
    vectors.length !== expected ||
    !dimensions ||
    !vectors.every(
      (vector) =>
        vector.length === dimensions &&
        vector.every((value) => Number.isFinite(Math.fround(value))),
    )
  )
    throw new Error("Embedding provider returned an invalid vector batch");
}
