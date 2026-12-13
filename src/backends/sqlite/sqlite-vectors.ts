import type { DatabaseSync } from "node:sqlite";
import { cosineScorerWithNorm } from "../../compute/vector.ts";
import { normalizeF32, SIMD_MIN_DIMENSIONS, squaredL2Norm } from "../../compute/vector-kernels.ts";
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
import {
  deleteVecMemory,
  INDEXABLE_MEMORY,
  initializeVecIndexes,
  lookupVecIndex,
  pruneVecOrphans,
  rebuildVecIndexes,
  syncImportedVectors,
  syncMemoryVectors,
  syncSavedVectors,
  vectorWrite,
} from "./sqlite-vec-index.ts";
import {
  MEMORY_SELECT_COLUMNS,
  type SqlFilter,
  buildMemoryQueryFilter,
  buildVecMetadataFilter,
  hydrateMemoriesFromRows,
} from "./sqlite-relational.ts";

/** SQLite owns the vectors, the persisted missing-vector queue and the candidate queries. */
export class SqliteMemoryVectors implements MemoryVectorIndex {
  private readonly db: DatabaseSync;
  private readonly namespace: string;
  private readonly reader: (view: MemoryReadView) => DatabaseSync;
  // At most one exact candidate domain per backend. Version stamps are
  // connection-local and must never be compared across pooled readers.
  private snapshot?: {
    db: DatabaseSync;
    version: number;
    revision: number;
    model: string;
    dimensions: number;
    ids: readonly string[];
    rowCount: number;
    groups: Map<string, SnapshotVector[]>;
  };
  private emptyPending?: { indexId: string; version: number; changes: number };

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
    initializeVecIndexes(db);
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
    syncImportedVectors(this.db, this.namespace);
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
    vectorWrite(this.db, () => {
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
      const ids = [...new Set(documents.map(({ id }) => id))];
      syncSavedVectors(this.db, this.namespace, indexId, dimensions, ids);
    });
  }

  /** Remove derived vectors immediately when a memory is deleted, forgotten, or retained. */
  deleteForMemory(memoryId: string): void {
    vectorWrite(this.db, () => this.deleteMemoryRows(memoryId));
  }

  private deleteMemoryRows(memoryId: string): void {
    deleteVecMemory(this.db, this.namespace, memoryId);
    this.db
      .prepare("DELETE FROM nmg_memory_vectors WHERE namespace=? AND id=?")
      .run(this.namespace, memoryId);
    this.db
      .prepare("DELETE FROM nmg_memory_vector_chunks WHERE namespace=? AND id=?")
      .run(this.namespace, memoryId);
  }

  syncMemoryMetadata(id: string): void {
    syncMemoryVectors(this.db, this.namespace, id);
  }

  rebuildDerivedIndex(): void {
    vectorWrite(this.db, () => {
      this.pruneOrphanRows();
      rebuildVecIndexes(this.db);
    });
  }

  /** Remove derived vector entries whose backing memory is absent, deleted, forgotten, or retained. */
  pruneOrphans(): void {
    vectorWrite(this.db, () => {
      pruneVecOrphans(this.db, this.namespace);
      this.pruneOrphanRows();
    });
  }

  private pruneOrphanRows(): void {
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
    if (db.isTransaction) return this.readCandidates(db, query, semantic);
    // A request-scoped read shares the writer. Pin the KNN, rescoring and
    // selected-record reads to the same SQLite snapshot.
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
  ): MemoryVectorCandidate[] {
    const { limit } = queryBounds(query);
    const filter = buildMemoryQueryFilter(this.namespace, query, "m");
    const unit = normalizeF32(semantic.vector);
    if (!unit.some((value) => value !== 0)) return [];
    const cosine = candidateScorer(semantic, unit);
    const table = filter.metadataOnly
      ? lookupVecIndex(db, semantic.indexId, unit.length)
      : undefined;
    const indexed = table
      ? this.indexCandidates(db, table, query, semantic, unit, cosine, limit)
      : undefined;
    const selected =
      indexed ?? topRecordScores(this.filteredScores(db, filter, semantic, cosine), limit);
    if (!selected.length) return [];
    const rows = db
      .prepare(
        `SELECT ${MEMORY_SELECT_COLUMNS}
        FROM json_each(?) wanted CROSS JOIN nmg_memories m ON m.namespace=? AND m.id=wanted.value
        WHERE ${filter.sql} AND ${INDEXABLE_MEMORY}
        ORDER BY wanted.key`,
      )
      .all(JSON.stringify(selected.map(({ id }) => id)), this.namespace, ...filter.bind);
    const byId = new Map(selected.map(({ id, recordScore }) => [id, recordScore]));
    const { memories } = hydrateMemoriesFromRows(db, this.namespace, rows);
    return memories.map((value) => ({
      entity: { kind: "memory", value },
      recordScore: byId.get(value.id)!,
    }));
  }

  private indexCandidates(
    db: DatabaseSync,
    table: string,
    query: MemoryEntityQuery,
    semantic: MemoryVectorQuery,
    unit: Float32Array,
    cosine: VectorScorer,
    limit: number,
  ): ScoredRecord[] | undefined {
    const filter = buildVecMetadataFilter(this.namespace, query);
    const k = Math.min(Math.max(Math.ceil((limit * 22) / 10), 60), 512);
    const hits = db
      .prepare(
        `SELECT memory_id, distance FROM ${table}
         WHERE embedding MATCH ? AND ${filter.sql} AND k=? ORDER BY distance`,
      )
      .all(encodeVector(unit), ...filter.bind, k);
    const ids = [...new Set(hits.map((hit) => String(hit.memory_id)))];
    const best = topRecordScores(this.scoresForIds(db, ids, semantic, cosine), limit);
    if (hits.length < k) return best;

    // Unit vectors satisfy cosine = 1 - L2² / 2. A record cannot outscore
    // its best vector. Allow for normalization and Float32 distance rounding
    // before ruling out unseen rows. An ambiguous cutoff needs an exact scan.
    const distance = Number(hits[k - 1]!.distance);
    const roundingMargin = unit.length * 2 ** -20;
    const unseenMax = 1 - (distance * distance) / 2 + roundingMargin;
    if (unseenMax <= 0 || (best.length === limit && best[limit - 1]!.recordScore > unseenMax)) {
      return best;
    }
    return undefined;
  }

  private filteredScores(
    db: DatabaseSync,
    filter: SqlFilter,
    semantic: MemoryVectorQuery,
    cosine: VectorScorer,
  ): Map<string, number> {
    const rows = db
      .prepare(
        `WITH eligible AS MATERIALIZED (
          SELECT m.namespace, m.id FROM nmg_memories m WHERE ${filter.sql} AND ${INDEXABLE_MEMORY}
        )
        SELECT v.id, v.vector FROM eligible m CROSS JOIN nmg_memory_vectors v
          ON v.namespace=m.namespace AND v.model=? AND v.id=m.id AND v.dimensions=?
        UNION ALL
        SELECT c.id, c.vector FROM eligible m CROSS JOIN nmg_memory_vector_chunks c
          ON c.namespace=m.namespace AND c.model=? AND c.id=m.id AND c.dimensions=?`,
      )
      .iterate(
        ...filter.bind,
        semantic.indexId,
        semantic.vector.length,
        semantic.indexId,
        semantic.vector.length,
      ) as Iterable<StoreRow>;
    return aggregateVectorRows(rows, cosine);
  }

  scoreEligibleSnapshot(view: MemoryReadView, filter: SqlFilter, semantic: MemoryVectorQuery) {
    return this.filteredScores(this.reader(view), filter, semantic, candidateScorer(semantic));
  }

  scoresFor(
    view: MemoryReadView,
    ids: readonly string[],
    semantic: MemoryVectorQuery,
    primary?: Map<string, Float32Array>,
  ) {
    return this.scoresForIds(
      this.reader(view),
      ids,
      semantic,
      candidateScorer(semantic),
      undefined,
      primary,
    );
  }

  clearSnapshot() {
    this.snapshot = undefined;
  }

  private matchingSnapshot(
    db: DatabaseSync,
    view: MemoryReadView,
    version: number,
    ids: readonly string[],
    semantic: MemoryVectorQuery,
  ) {
    const cached = this.snapshot;
    if (
      cached &&
      cached.db === db &&
      cached.version === version &&
      cached.revision === view.revision &&
      cached.model === semantic.indexId &&
      cached.dimensions === semantic.vector.length &&
      ids.length === cached.ids.length &&
      ids.every((id, i) => id === cached.ids[i])
    ) {
      return cached;
    }
    return undefined;
  }

  cachedSnapshotScores(
    view: MemoryReadView,
    ids: readonly string[],
    semantic: MemoryVectorQuery,
    count?: (name: string, n: number) => void,
  ) {
    const db = this.reader(view);
    const dimensions = semantic.vector.length;
    const cosine = candidateScorer(semantic);
    // Only a pinned query-only connection can recycle a decoded snapshot.
    // Vector saves need not advance the memory head. SQLite data_version
    // observes those commits on the next transaction of this same reader.
    if (db === this.db || !db.isTransaction || !ids.length || ids.length > 100000 || dimensions < 1)
      return this.scoresForIds(db, ids, semantic, cosine);
    const version = Number(db.prepare("PRAGMA data_version").get()!.data_version);
    const cached = this.matchingSnapshot(db, view, version, ids, semantic);
    if (cached) {
      count?.("cachedVectorRows", cached.rowCount);
      return scoreSnapshotGroups(cached.groups, cosine);
    }
    this.snapshot = undefined;
    const maxRows = Math.min(150000, Math.floor((256 * 1024 ** 2) / (dimensions * 4 + 8)));
    const groups = new Map<string, SnapshotVector[]>();
    // Allocate contiguous pages only as rows arrive. Chunk count and missing
    // vectors are unknown until the SQLite cursor has been consumed.
    const copy = vectorPageWriter(dimensions, maxRows, ids.length);
    let cacheable = ids.length <= maxRows;
    let read = 0;
    const scores = this.scoresForIds(db, ids, semantic, cosine, (id, vector, squaredNorm) => {
      read++;
      if (!cacheable) return;
      if (!(vector instanceof Float32Array) || vector.length !== dimensions || read > maxRows) {
        cacheable = false;
        groups.clear();
        return;
      }
      const row = { vector: copy(vector), squaredNorm };
      const group = groups.get(id);
      if (group) group.push(row);
      else groups.set(id, [row]);
    });
    count?.("readVectorRows", read);
    if (cacheable)
      this.snapshot = {
        db,
        version,
        revision: view.revision,
        model: semantic.indexId,
        dimensions,
        ids: ids.slice(),
        rowCount: read,
        groups,
      };
    return scores;
  }

  private scoresForIds(
    db: DatabaseSync,
    ids: readonly string[],
    semantic: MemoryVectorQuery,
    cosine: VectorScorer,
    observe?: VectorObserver,
    primary?: Map<string, Float32Array>,
  ): Map<string, number> {
    if (!ids.length) return new Map();
    const rows = db
      .prepare(
        `SELECT v.id, v.vector${primary ? ", 1 AS main" : ""} FROM json_each(?) wanted
        CROSS JOIN nmg_memory_vectors v ON v.namespace=? AND v.model=?
          AND v.id=wanted.value AND v.dimensions=?
        UNION ALL
        SELECT c.id, c.vector${primary ? ", 0 AS main" : ""} FROM json_each(?) wanted
        CROSS JOIN nmg_memory_vector_chunks c ON c.namespace=? AND c.model=?
          AND c.id=wanted.value AND c.dimensions=?`,
      )
      .iterate(
        JSON.stringify(ids),
        this.namespace,
        semantic.indexId,
        semantic.vector.length,
        JSON.stringify(ids),
        this.namespace,
        semantic.indexId,
        semantic.vector.length,
      ) as Iterable<StoreRow>;
    return aggregateVectorRows(rows, cosine, observe, primary);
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

type VectorScorer = ReturnType<typeof cosineScorerWithNorm>;
type ScoredRecord = { id: string; recordScore: number };

function candidateScorer(semantic: MemoryVectorQuery, unit?: Float32Array): VectorScorer {
  return cosineScorerWithNorm(
    semantic.vector.length < SIMD_MIN_DIMENSIONS
      ? semantic.vector
      : (unit ?? normalizeF32(semantic.vector)),
  );
}

type SnapshotVector = { vector: Float32Array; squaredNorm: number | undefined };

function vectorPageWriter(dimensions: number, remaining: number, records: number) {
  const pageRows = Math.min(records, Math.max(1, Math.floor(1024 ** 2 / (4 * dimensions))));
  let page = new Float32Array(0);
  let offset = 0;
  return (source: Float32Array) => {
    if (offset === page.length) {
      const count = Math.min(remaining, pageRows);
      page = new Float32Array(count * dimensions);
      remaining -= count;
      offset = 0;
    }
    const row = page.subarray(offset, offset + dimensions);
    row.set(source);
    offset += dimensions;
    return row;
  };
}

function recordResponse(max: number, sum: number, count: number) {
  return 0.8 * max + 0.2 * (sum / count);
}

// The snapshot owns the grouping, including original within-record order.
// Preserve the first term exactly, even for a singleton or a signed zero.
function scoreSnapshotGroups(groups: ReadonlyMap<string, SnapshotVector[]>, cosine: VectorScorer) {
  const result = new Map<string, number>();
  for (const [id, group] of groups) {
    const first = group[0]!;
    let max = finiteCosine(cosine(first.vector, first.squaredNorm));
    let sum = max;
    for (let i = 1; i < group.length; i++) {
      const row = group[i]!;
      const score = finiteCosine(cosine(row.vector, row.squaredNorm));
      max = Math.max(max, score);
      sum += score;
    }
    result.set(id, recordResponse(max, sum, group.length));
  }
  return result;
}

function finiteCosine(value: number) {
  return Number.isFinite(value) ? value : 0;
}

type VectorObserver = (
  id: string,
  vector: ArrayLike<number>,
  squaredNorm: number | undefined,
) => void;
function snapshotNorm(id: string, vector: ArrayLike<number>, observe: VectorObserver) {
  const norm =
    vector instanceof Float32Array && vector.length >= SIMD_MIN_DIMENSIONS
      ? squaredL2Norm(vector)
      : undefined;
  observe(id, vector, norm);
  return norm;
}
function aggregateVectorRows(
  rows: Iterable<StoreRow>,
  cosine: VectorScorer,
  observe?: VectorObserver,
  primary?: Map<string, Float32Array>,
): Map<string, number> {
  const aggregates = new Map<string, { max: number; sum: number; count: number }>();
  for (const row of rows) {
    const id = String(row.id);
    const vector = scoringVector(row);
    // The cursor may lend a view. Own only primary rows requested by a later kernel.
    if (primary && row.main === 1) primary.set(id, Float32Array.from(vector));
    const norm = observe ? snapshotNorm(id, vector, observe) : undefined;
    const score = finiteCosine(cosine(vector, norm));
    const current = aggregates.get(id);
    if (!current) {
      aggregates.set(id, { max: score, sum: score, count: 1 });
      continue;
    }
    current.max = Math.max(current.max, score);
    current.sum += score;
    current.count++;
  }
  const result = new Map<string, number>();
  for (const [id, { max, sum, count }] of aggregates)
    result.set(id, recordResponse(max, sum, count));
  return result;
}

function topRecordScores(scores: ReadonlyMap<string, number>, limit: number): ScoredRecord[] {
  const positive: ScoredRecord[] = [];
  for (const [id, recordScore] of scores) {
    if (recordScore > 0) positive.push({ id, recordScore });
  }
  return positive
    .sort((left, right) => right.recordScore - left.recordScore || (left.id < right.id ? -1 : 1))
    .slice(0, limit);
}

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
