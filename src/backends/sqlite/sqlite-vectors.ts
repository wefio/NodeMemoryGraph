import { currentResidentMemoryLimit, currentScan } from "../../compute/runtime/scheduler.ts";
import type { EvaluationTrace } from "../../compute/evaluation-timing.ts";
import type { DatabaseSync } from "node:sqlite";
import { cosineScorerWithNorm } from "../../compute/vector.ts";
import {
  SegmentedVectorSoa,
  type SharedVectorSoaSnapshot,
} from "../../compute/segmented-vector-soa.ts";
import {
  ProgressiveBinaryMatrix,
  type ProgressiveBitWidth,
  type ProgressiveMoments,
  type SharedProgressiveMatrixSnapshot,
} from "../../compute/progressive-vectors.ts";
import { MIN_REGISTER_SHIFT_DOCS } from "../../engine/operators/query-register-shift.ts";
import {
  dotF32,
  normalizeF32,
  SIMD_MIN_DIMENSIONS,
  squaredL2Norm,
} from "../../compute/vector-kernels.ts";
import {
  memoryEmbeddingModelId,
  memoryEmbeddingText,
  type StoreRow,
} from "../../engine/operators/search-ranking.ts";
import { planEmbeddingWindows, resolveEmbedChunkChars } from "../../providers/text-chunking.ts";
import { encodeVector, scoringVector } from "./legacy/vector-codec.ts";
import { SqliteDataFusionCoordinator } from "./sqlite-datafusion.ts";
import { SqliteProgressiveVectorStore } from "./sqlite-progressive-vectors.ts";
import type {
  MemoryEntityQuery,
  MemoryReadView,
  MemoryVectorCandidate,
  MemoryVectorCursor,
  MemoryVectorDocument,
  MemoryVectorIndex,
  MemoryVectorQuery,
  ProgressiveHotSnapshot,
  ProgressiveVectorEntry,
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

interface SoaKey {
  db: DatabaseSync;
  version: number;
  changes: number;
  model: string;
  dimensions: number;
}

type SoaState = SoaKey &
  (
    | { readonly ok: false }
    | {
        readonly ok: true;
        soa: SegmentedVectorSoa;
        chunks: Map<string, Float32Array[]>;
        chunkBytes: number;
      }
  );

export type SqliteVectorStorageMode = "auto" | "fp32" | "progressive" | "dual";

export interface SqliteMemoryVectorsOptions {
  readonly storageMode?: SqliteVectorStorageMode;
  readonly progressiveCoarseK?: number;
  readonly progressiveTotalBits?: ProgressiveBitWidth;
  readonly sharedVectors?: boolean;
}

export interface SharedProgressiveReadState {
  readonly rowCount: number;
  readonly maxSlot: number;
  readonly epoch: number;
  readonly deleteEpoch: number;
  readonly model: string;
  readonly dimensions: number;
  readonly paddedDims: number;
  readonly totalBits: ProgressiveBitWidth;
  readonly ids: string[];
  readonly slots: Int32Array;
  readonly matrix: SharedProgressiveMatrixSnapshot;
  readonly fullSoa?: SharedVectorSoaSnapshot;
  readonly sampleSoa?: SharedVectorSoaSnapshot;
}

export interface SharedVectorReadState {
  readonly key: string;
  readonly model: string;
  readonly dimensions: number;
  readonly progressive: SharedProgressiveReadState;
}

export interface ProgressiveCoarseScreenResult {
  readonly totalRows: number;
  readonly candidateIds: string[];
  readonly scores: Map<string, number>;
  readonly globalVectorMoments?: ProgressiveMoments;
  readonly primaryVectors: Map<string, Float32Array>;
  readonly vectorSoa: SegmentedVectorSoa;
  readonly whiteningSoa?: SegmentedVectorSoa;
  readonly shortlisted: boolean;
}

export interface ProgressiveScreenStage {
  readonly topCandidateIds: string[];
  readonly emptyResult?: ProgressiveCoarseScreenResult;
  readonly queryUnit: Float32Array;
  readonly isZero: boolean;
  readonly eligibleCount: number;
  readonly top: { slots: Int32Array; scores: Float32Array; moments: ProgressiveMoments };
}

const DEFAULT_PROGRESSIVE_COARSE_K = 500;
const DEFAULT_PROGRESSIVE_TOTAL_BITS: ProgressiveBitWidth = 8;
const MAX_RECONSTRUCTED_CACHE_SLOTS = 2048;
const MAX_ATTACHED_SHARED_RECONSTRUCTED_SLOTS = 512;
const LARGE_CORPUS_WHITENING_SAMPLES = 1024;
const MIN_DEBIAS_PAIRS = 16;

interface ProgressiveHotCache {
  db: DatabaseSync;
  version: number;
  changes: number;
  readonly model: string;
  readonly rowCount: number;
  readonly maxSlot: number;
  readonly epoch: number;
  readonly deleteEpoch: number;
  readonly snapshot: ProgressiveHotSnapshot;
  readonly idToSlot: Map<string, number>;
  readonly reconstructedCache: Map<number, Float32Array>;
  reconstructedBytes: number;
  fullSoa?: SegmentedVectorSoa;
  sampleSoa?: SegmentedVectorSoa;
  sharedSeq?: number;
  readonly shared?: boolean;
  readonly attachedShared?: boolean;
}

function carryOverProgressiveCache(
  prev: ProgressiveHotCache | undefined,
  snapshot: ProgressiveHotSnapshot,
  idToSlot: Map<string, number>,
  deleteEpoch: number,
): {
  reconstructedCache: Map<number, Float32Array>;
  reconstructedBytes: number;
  sampleSoa?: SegmentedVectorSoa;
} {
  if (
    !prev ||
    prev.snapshot.dimensions !== snapshot.dimensions ||
    prev.deleteEpoch !== deleteEpoch
  ) {
    return { reconstructedCache: new Map(), reconstructedBytes: 0 };
  }
  const reconstructedCache = new Map<number, Float32Array>();
  let reconstructedBytes = 0;
  for (const [slot, vec] of prev.reconstructedCache) {
    const oldRow = prev.snapshot.slotToRow.get(slot);
    if (oldRow === undefined) continue;
    const id = prev.snapshot.ids[oldRow];
    if (id === undefined || idToSlot.get(id) !== slot) continue;
    reconstructedCache.set(slot, vec);
    reconstructedBytes += vec.byteLength;
  }
  const prevCount = prev.snapshot.ids.length;
  const keepSample =
    prev.sampleSoa && snapshot.ids.length <= Math.max(prevCount * 1.25, prevCount + 256);
  return {
    reconstructedCache,
    reconstructedBytes,
    ...(keepSample ? { sampleSoa: prev.sampleSoa } : {}),
  };
}

function soaKey(db: DatabaseSync, model: string, dimensions: number): SoaKey {
  const version = Number(db.prepare("PRAGMA data_version").get()!.data_version);
  const changes = Number(db.prepare("SELECT total_changes() AS n").get()!.n);
  return { db, version, changes, model, dimensions };
}

/** SQLite owns the vectors, the persisted missing-vector queue and the candidate queries. */
export class SqliteMemoryVectors implements MemoryVectorIndex {
  private readonly db: DatabaseSync;
  private readonly namespace: string;
  private readonly reader: (view: MemoryReadView) => DatabaseSync;
  // At most one versioned pool per backend. Only requested IDs are scored. Version stamps are
  // connection-local and must never be compared across pooled readers.
  private snapshot?: {
    db: DatabaseSync;
    version: number;
    revision: number;
    model: string;
    dimensions: number;
    copy: ReturnType<typeof vectorPageWriter>;
    rowCount: number;
    groups: Map<string, SnapshotVector[]>;
  };
  private emptyPending?: { indexId: string; version: number; changes: number };
  private soaState?: SoaState;
  private readonly soaMaxBytes?: number;
  private readonly sharedVectors: boolean;
  private nextSharedSeq = 1;
  private attachedSharedKey?: string;
  private cachedSharedState?: SharedVectorReadState;
  private readonly datafusion: SqliteDataFusionCoordinator;
  private readonly storageMode: Exclude<SqliteVectorStorageMode, "auto">;
  private readonly progressiveCoarseK: number;
  private readonly progressiveTotalBits: ProgressiveBitWidth;
  private readonly progressiveStore?: SqliteProgressiveVectorStore;
  private progressiveHotCache?: ProgressiveHotCache;
  private progressiveEpoch = 0;
  private progressiveDeleteEpoch = 0;

  private invalidateProgressiveHotCache(): void {
    this.progressiveHotCache = undefined;
    this.cachedSharedState = undefined;
    this.progressiveEpoch += 1;
    this.progressiveDeleteEpoch += 1;
  }

  private bumpProgressiveEpochForSave(documents: readonly MemoryVectorDocument[]): void {
    const prev = this.progressiveHotCache;
    if (this.sharedVectors) {
      // Never mutate a published SharedArrayBuffer snapshot in place while workers may read it.
      this.progressiveHotCache = undefined;
      this.cachedSharedState = undefined;
      this.progressiveEpoch += 1;
      return;
    }
    if (prev) {
      for (const doc of documents) {
        const slot = prev.idToSlot.get(doc.id);
        if (slot === undefined) continue;
        const oldVec = prev.reconstructedCache.get(slot);
        if (!oldVec) continue;
        prev.reconstructedCache.delete(slot);
        prev.reconstructedBytes -= oldVec.byteLength;
      }
    }
    this.progressiveEpoch += 1;
  }

  constructor(
    db: DatabaseSync,
    namespace: string,
    reader: (view: MemoryReadView) => DatabaseSync,
    soaMaxBytes?: number,
    options?: SqliteMemoryVectorsOptions,
  ) {
    this.soaMaxBytes = soaMaxBytes;
    this.sharedVectors = options?.sharedVectors === true;
    this.db = db;
    this.namespace = namespace;
    this.reader = reader;
    this.progressiveCoarseK = options?.progressiveCoarseK ?? DEFAULT_PROGRESSIVE_COARSE_K;
    this.progressiveTotalBits = options?.progressiveTotalBits ?? DEFAULT_PROGRESSIVE_TOTAL_BITS;
    this.datafusion = new SqliteDataFusionCoordinator(db, namespace);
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
    this.storageMode = resolveStorageMode(db, namespace, options?.storageMode);
    if (this.storageMode !== "fp32") {
      this.progressiveStore = new SqliteProgressiveVectorStore(db, namespace);
    }
  }

  private isProgressiveOnly(): boolean {
    return this.storageMode === "progressive";
  }

  private vectorTableName(): "nmg_progressive_vectors_hot" | "nmg_memory_vectors" {
    return this.isProgressiveOnly() ? "nmg_progressive_vectors_hot" : "nmg_memory_vectors";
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
    const table = this.vectorTableName();
    return !!this.db
      .prepare(
        `SELECT 1 FROM ${table} WHERE namespace=? AND model=?
      AND (? IS NULL OR dimensions=?) LIMIT 1`,
      )
      .get(this.namespace, indexId, dimensions ?? null, dimensions ?? null);
  }

  stats(indexId: string) {
    const table = this.vectorTableName();
    const indexed = this.db
      .prepare(`SELECT count(*) AS n FROM ${table} WHERE namespace=? AND model=?`)
      .get(this.namespace, indexId);
    const pending = this.db
      .prepare(
        `SELECT count(*) AS n FROM nmg_memories m
      WHERE ${missingVectorSql(table)}`,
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
    const table = this.vectorTableName();
    const start = [this.namespace, indexId] as const;
    const selection = after
      ? `same_time AS MATERIALIZED (
          ${pendingSelection("AND m.created_at=? AND m.id>?", "?", "m.id", table)}
        ), pending AS MATERIALIZED (
          SELECT * FROM same_time
          UNION ALL
          SELECT * FROM (${pendingSelection("AND m.created_at<?", "(SELECT ? - count(*) FROM same_time)", undefined, table)})
        )`
      : `pending AS MATERIALIZED (${pendingSelection("", "?", "m.created_at DESC, m.id", table)})`;
    const bind = after
      ? [...start, after.createdAt, after.id, limit, ...start, after.createdAt, limit]
      : [...start, limit];
    const rows = this.db
      .prepare(
        `WITH ${selection}
      SELECT m.id, m.statement, m.createdAt, m.eventTime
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
    if (this.isProgressiveOnly()) {
      this.saveProgressiveOnly(indexId, dimensions, documents, vectors);
      return;
    }
    const encoded = vectors.map(encodeVector);
    this.validateSoaBeforeWrite();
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
      if (this.storageMode === "dual" && this.progressiveStore) {
        this.upsertIndexableProgressive(indexId, documents, vectors);
      }
    });
    this.bumpProgressiveEpochForSave(documents);
    this.syncSoaAfterSave(indexId, dimensions, documents, vectors);
    this.datafusion.syncAfterSave(this.db, indexId, dimensions, documents, vectors);
  }

  private saveProgressiveOnly(
    indexId: string,
    dimensions: number,
    documents: readonly MemoryVectorDocument[],
    vectors: readonly (number[] | Float32Array)[],
  ): void {
    const store = this.progressiveStore!;
    vectorWrite(this.db, () => {
      const existingDims = store.dimensionsForModel(indexId);
      if (existingDims !== undefined && existingDims !== dimensions) {
        throw new Error("Embedding vector dimensions differ from the configured index");
      }
      this.upsertIndexableProgressive(indexId, documents, vectors);
    });
    this.emptyPending = undefined;
    this.bumpProgressiveEpochForSave(documents);
  }

  private upsertIndexableProgressive(
    indexId: string,
    documents: readonly MemoryVectorDocument[],
    vectors: readonly (number[] | Float32Array)[],
  ): void {
    const store = this.progressiveStore;
    if (!store) return;
    const findStatement = this.db.prepare(
      `SELECT 1 FROM nmg_memories m WHERE m.namespace=? AND m.id=? AND m.statement=? AND ${INDEXABLE_MEMORY}`,
    );
    const entries: ProgressiveVectorEntry[] = [];
    const chunkEntries: Array<{ id: string; chunkIndex: number; vector: Float32Array }> = [];
    for (let i = 0; i < documents.length; i++) {
      const doc = documents[i]!;
      if (!findStatement.get(this.namespace, doc.id, doc.statement)) continue;
      const raw = vectors[i]!;
      const vector = raw instanceof Float32Array ? raw : Float32Array.from(raw);
      if (doc.chunkIndex !== undefined) {
        chunkEntries.push({ id: doc.id, chunkIndex: doc.chunkIndex, vector });
      } else {
        entries.push({ id: doc.id, vector });
      }
    }
    if (entries.length > 0) store.upsertBatch(indexId, entries, this.progressiveTotalBits);
    if (chunkEntries.length > 0) {
      store.upsertChunksBatch(indexId, chunkEntries, this.progressiveTotalBits);
    }
  }

  /** Remove derived vectors immediately when a memory is deleted, forgotten, or retained. */
  deleteForMemory(memoryId: string): void {
    this.validateSoaBeforeWrite();
    vectorWrite(this.db, () => {
      this.deleteMemoryRows(memoryId);
      this.progressiveStore?.deleteMemoryAllModels(memoryId);
    });
    this.invalidateProgressiveHotCache();
    this.datafusion.syncAfterDelete(memoryId);
    const cur = this.soaState;
    if (!cur?.ok) {
      // Removing rows may make a previously rejected projection fit.
      this.soaState = undefined;
      return;
    }
    cur.soa.delete(memoryId);
    for (const chunk of cur.chunks.get(memoryId) ?? []) cur.chunkBytes -= chunk?.byteLength ?? 0;
    cur.chunks.delete(memoryId);
    this.refreshSoaAfterWrite(cur);
  }

  // Never bless stale rows with a new stamp or publish changes subject to rollback.
  private validateSoaBeforeWrite(): void {
    const cur = this.soaState;
    if (!cur) return;
    if (!cur.ok || cur.db !== this.db || this.db.isTransaction) {
      this.soaState = undefined;
      return;
    }
    const key = soaKey(this.db, cur.model, cur.dimensions);
    if (key.version !== cur.version || key.changes !== cur.changes) this.soaState = undefined;
  }

  private refreshSoaAfterWrite(cur: SoaState): void {
    const key = soaKey(this.db, cur.model, cur.dimensions);
    if (cur.version !== key.version) this.soaState = undefined;
    else cur.changes = key.changes;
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
      this.progressiveStore?.pruneOrphans();
      rebuildVecIndexes(this.db);
    });
    this.soaState = undefined;
    this.invalidateProgressiveHotCache();
    this.datafusion.invalidate();
  }

  /** Remove derived vector entries whose backing memory is absent, deleted, forgotten, or retained. */
  pruneOrphans(): void {
    vectorWrite(this.db, () => {
      pruneVecOrphans(this.db, this.namespace);
      this.pruneOrphanRows();
      this.progressiveStore?.pruneOrphans();
    });
    this.soaState = undefined;
    this.invalidateProgressiveHotCache();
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
    if (this.isProgressiveOnly()) {
      const unfiltered =
        filter.metadataOnly &&
        query.scope === undefined &&
        query.excludeScope === undefined &&
        !query.sessionId;
      return this.progressiveCandidates(db, filter, semantic, unit, limit, unfiltered);
    }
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
    const db = this.reader(view);
    if (this.isProgressiveOnly()) {
      const ids = db
        .prepare(`SELECT m.id FROM nmg_memories m WHERE ${filter.sql} AND ${INDEXABLE_MEMORY}`)
        .all(...filter.bind)
        .map((row) => String(row.id));
      return this.progressiveScoresForIds(db, ids, semantic);
    }
    return this.filteredScores(db, filter, semantic, candidateScorer(semantic));
  }

  scoresFor(
    view: MemoryReadView,
    ids: readonly string[],
    semantic: MemoryVectorQuery,
    primary?: Map<string, Float32Array>,
    trace?: EvaluationTrace,
  ) {
    const db = this.reader(view);
    if (this.isProgressiveOnly()) {
      return this.progressiveScoresForIds(db, ids, semantic, primary);
    }
    return this.scoresForIds(
      db,
      ids,
      semantic,
      candidateScorer(semantic),
      undefined,
      primary,
      trace,
    );
  }

  residentBytes() {
    const cached = (this.snapshot?.copy.allocatedBytes() ?? 0) + this.datafusion.residentBytes();
    const prog = progressiveResidentBytes(this.progressiveHotCache);
    const state = this.soaState;
    if (!state?.ok) return { packing: prog.packing, vectors: cached + prog.vectors };
    const { total, packing } = state.soa.residentBytes();
    return {
      packing: packing + prog.packing,
      vectors: cached + total - packing + state.chunkBytes + prog.vectors,
    };
  }

  releasePacking() {
    if (this.soaState?.ok) this.soaState.soa.releasePacking();
    this.progressiveHotCache?.snapshot.matrix.releasePacking();
    this.progressiveHotCache?.fullSoa?.releasePacking();
    this.progressiveHotCache?.sampleSoa?.releasePacking();
  }

  finishRead(db: DatabaseSync) {
    this.datafusion.finishRead(db);
  }

  clearSnapshot() {
    this.snapshot = undefined;
    this.soaState = undefined;
    this.invalidateProgressiveHotCache();
    this.datafusion.releaseResident();
  }

  get supportsProgressive(): boolean {
    return this.progressiveStore !== undefined;
  }

  canScoreProgressive(view: MemoryReadView, model: string): boolean {
    if (this.progressiveHotCache?.attachedShared && this.progressiveHotCache.model === model) {
      return true;
    }
    return !!this.progressiveStore && this.progressiveStore.count(model, this.reader(view)) > 0;
  }

  getProgressiveCoarseK(): number {
    return this.progressiveCoarseK;
  }

  private isProgressiveCacheFresh(
    cur: ProgressiveHotCache | undefined,
    model: string,
    rowCount: number,
    maxSlot: number,
  ): cur is ProgressiveHotCache {
    if (!cur || cur.model !== model || cur.epoch !== this.progressiveEpoch) return false;
    return cur.rowCount === rowCount && cur.maxSlot === maxSlot;
  }

  private isWriterProgressiveCacheFresh(
    cur: ProgressiveHotCache | undefined,
    db: DatabaseSync,
    model: string,
    version: number,
    changes: number,
  ): cur is ProgressiveHotCache {
    return Boolean(
      cur &&
      cur.db === db &&
      cur.version === version &&
      cur.changes === changes &&
      cur.model === model &&
      cur.epoch === this.progressiveEpoch,
    );
  }

  private buildProgressiveHotCache(
    db: DatabaseSync,
    model: string,
    version: number,
    changes: number,
    rowCount: number,
    maxSlot: number,
    snapshot: ProgressiveHotSnapshot,
  ): ProgressiveHotCache {
    const idToSlot = new Map<string, number>();
    for (let i = 0; i < snapshot.ids.length; i++) {
      idToSlot.set(snapshot.ids[i]!, snapshot.slots[i]!);
    }
    const carried = this.sharedVectors
      ? { reconstructedCache: new Map<number, Float32Array>(), reconstructedBytes: 0 }
      : carryOverProgressiveCache(
          this.progressiveHotCache?.model === model ? this.progressiveHotCache : undefined,
          snapshot,
          idToSlot,
          this.progressiveDeleteEpoch,
        );
    return {
      db,
      version,
      changes,
      model,
      rowCount,
      maxSlot,
      epoch: this.progressiveEpoch,
      deleteEpoch: this.progressiveDeleteEpoch,
      snapshot,
      idToSlot,
      reconstructedCache: carried.reconstructedCache,
      reconstructedBytes: carried.reconstructedBytes,
      ...(carried.sampleSoa ? { sampleSoa: carried.sampleSoa } : {}),
      shared: this.sharedVectors,
      sharedSeq: this.nextSharedSeq++,
    };
  }

  private ensureProgressiveHot(db: DatabaseSync, model: string): ProgressiveHotCache | null {
    const store = this.progressiveStore;
    if (!store) return null;
    const cur = this.progressiveHotCache;
    if (cur?.attachedShared && cur.model === model) return cur;
    const version = Number(db.prepare("PRAGMA data_version").get()!.data_version);
    const changes = Number(db.prepare("SELECT total_changes() AS n").get()!.n);
    if (db === this.db && this.isWriterProgressiveCacheFresh(cur, db, model, version, changes)) {
      return cur;
    }
    const stats = db
      .prepare(
        "SELECT COUNT(*) AS n, COALESCE(MAX(slot), -1) AS max_slot FROM nmg_progressive_vectors_hot WHERE namespace=? AND model=?",
      )
      .get(this.namespace, model) as { n: number; max_slot: number };
    const rowCount = Number(stats.n);
    const maxSlot = Number(stats.max_slot);
    if (this.isProgressiveCacheFresh(cur, model, rowCount, maxSlot)) {
      if (db === this.db && !db.isTransaction) {
        cur.db = db;
        cur.version = version;
        cur.changes = changes;
      }
      return cur;
    }
    const limit = currentResidentMemoryLimit();
    const maxBytes =
      typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? limit : Infinity;
    const snapshot = store.loadHotMatrix(model, maxBytes, db, this.sharedVectors);
    if (!snapshot) {
      this.invalidateProgressiveHotCache();
      return null;
    }
    const cache = this.buildProgressiveHotCache(
      db,
      model,
      version,
      changes,
      rowCount,
      maxSlot,
      snapshot,
    );
    this.progressiveHotCache = cache;
    this.cachedSharedState = undefined;
    return cache;
  }

  private buildSharedProgressiveState(cache: ProgressiveHotCache): SharedVectorReadState {
    const { snapshot } = cache;
    const seq = cache.sharedSeq ?? (cache.sharedSeq = this.nextSharedSeq++);
    const key = `p:${seq}:${snapshot.model}:${cache.fullSoa ? 1 : 0}:${cache.sampleSoa ? 1 : 0}`;
    if (this.cachedSharedState?.key === key) return this.cachedSharedState;
    const state: SharedVectorReadState = {
      key,
      model: snapshot.model,
      dimensions: snapshot.dimensions,
      progressive: {
        rowCount: cache.rowCount,
        maxSlot: cache.maxSlot,
        epoch: cache.epoch,
        deleteEpoch: cache.deleteEpoch,
        model: snapshot.model,
        dimensions: snapshot.dimensions,
        paddedDims: snapshot.paddedDims,
        totalBits: snapshot.totalBits,
        ids: snapshot.ids,
        slots: snapshot.slots,
        matrix: snapshot.matrix.exportSharedSnapshot(),
        ...(cache.fullSoa ? { fullSoa: cache.fullSoa.exportSharedSnapshot() } : {}),
        ...(cache.sampleSoa ? { sampleSoa: cache.sampleSoa.exportSharedSnapshot() } : {}),
      },
    };
    this.cachedSharedState = state;
    return state;
  }

  /** Export an immutable SharedArrayBuffer-backed progressive vector snapshot for read workers. */
  exportSharedReadState(
    view: MemoryReadView,
    model: string,
    _dimensions: number,
  ): SharedVectorReadState | undefined {
    if (!this.progressiveStore) return undefined;
    // Use the coordinator connection when not in a write transaction so pooled
    // reader rotation never churns the cached SharedArrayBuffer snapshot key.
    const db = this.db.isTransaction ? this.reader(view) : this.db;
    const cache = this.ensureProgressiveHot(db, model);
    if (!cache) return undefined;
    if (cache.snapshot.ids.length <= MAX_RECONSTRUCTED_CACHE_SLOTS) {
      ensureSmallCorpusFullSoa(cache, this.progressiveStore, model, db);
    } else {
      ensureLargeCorpusSampleSoa(cache, this.progressiveStore, model, db);
    }
    return this.buildSharedProgressiveState(cache);
  }

  /** Attach an immutable SharedArrayBuffer progressive vector snapshot produced by the coordinator thread. */
  attachSharedReadState(state: SharedVectorReadState): void {
    if (this.attachedSharedKey === state.key) return;
    const p = state.progressive;
    const slotToRow = new Map<number, number>();
    const idToSlot = new Map<string, number>();
    for (let i = 0; i < p.ids.length; i++) {
      const slot = p.slots[i]!;
      slotToRow.set(slot, i);
      idToSlot.set(p.ids[i]!, slot);
    }
    const snapshot: ProgressiveHotSnapshot = {
      model: p.model,
      matrix: ProgressiveBinaryMatrix.fromSharedSnapshot(p.matrix),
      ids: p.ids,
      slots: p.slots,
      slotToRow,
      dimensions: p.dimensions,
      paddedDims: p.paddedDims,
      totalBits: p.totalBits,
    };
    this.progressiveHotCache = {
      db: this.db,
      version: 0,
      changes: 0,
      model: p.model,
      rowCount: p.rowCount,
      maxSlot: p.maxSlot,
      epoch: p.epoch,
      deleteEpoch: p.deleteEpoch,
      snapshot,
      idToSlot,
      reconstructedCache: new Map(),
      reconstructedBytes: 0,
      ...(p.fullSoa ? { fullSoa: SegmentedVectorSoa.fromSharedSnapshot(p.fullSoa) } : {}),
      ...(p.sampleSoa ? { sampleSoa: SegmentedVectorSoa.fromSharedSnapshot(p.sampleSoa) } : {}),
      attachedShared: true,
    };
    this.attachedSharedKey = state.key;
  }

  screenProgressiveTopSlots(
    view: MemoryReadView,
    semantic: MemoryVectorQuery,
    coarseK = this.progressiveCoarseK,
    allowedIds?: ReadonlySet<string>,
  ): ProgressiveScreenStage | null {
    const db = this.reader(view);
    const cache = this.ensureProgressiveHot(db, semantic.indexId);
    if (!cache || !this.progressiveStore) return null;
    const { snapshot, idToSlot } = cache;
    const queryUnit = normalizeF32(semantic.vector);
    const queryNorm = Math.sqrt(squaredL2Norm(queryUnit));
    const isZero =
      queryUnit.length !== snapshot.dimensions || !Number.isFinite(queryNorm) || queryNorm <= 0;
    const filter = buildAllowedFilter(snapshot, idToSlot, allowedIds);
    const eligibleCount = allowedIds ? filter.count : snapshot.ids.length;
    if (eligibleCount === 0) {
      return {
        topCandidateIds: [],
        emptyResult: emptyProgressiveScreenResult(snapshot.dimensions),
        queryUnit,
        isZero,
        eligibleCount,
        top: {
          slots: new Int32Array(0),
          scores: new Float32Array(0),
          moments: { count: 0, mean: 0, m2: 0 },
        },
      };
    }
    const top = isZero
      ? {
          slots: new Int32Array(0),
          scores: new Float32Array(0),
          moments: { count: 0, mean: 0, m2: 0 },
        }
      : selectProgressiveTopSlots(snapshot, queryUnit, coarseK, filter);
    return {
      topCandidateIds: collectSlotCandidateIds(snapshot, top.slots),
      queryUnit,
      isZero,
      eligibleCount,
      top,
    };
  }

  finalizeProgressiveScreen(
    view: MemoryReadView,
    semantic: MemoryVectorQuery,
    stage: ProgressiveScreenStage,
    extraIds: readonly string[],
    allowedIds?: ReadonlySet<string>,
  ): ProgressiveCoarseScreenResult | null {
    if (stage.emptyResult) return stage.emptyResult;
    const db = this.reader(view);
    const cache = this.ensureProgressiveHot(db, semantic.indexId);
    if (!cache || !this.progressiveStore) return null;
    const { snapshot, idToSlot } = cache;
    const { queryUnit, isZero, eligibleCount, top } = stage;
    const unionSlots = collectUnionSlots(top.slots, extraIds, idToSlot, allowedIds);
    const isSmallCorpus = snapshot.ids.length <= MAX_RECONSTRUCTED_CACHE_SLOTS;
    const fullSoa = isSmallCorpus
      ? ensureSmallCorpusFullSoa(cache, this.progressiveStore, semantic.indexId, db)
      : undefined;
    const reconstructed = fullSoa
      ? readSlotsFromFullSoa(snapshot, fullSoa, unionSlots)
      : fetchWithReconstructedCache(cache, this.progressiveStore, semantic.indexId, unionSlots, db);
    const materialized = materializeShortlistVectors(
      cache,
      unionSlots,
      reconstructed,
      queryUnit,
      isZero,
      fullSoa,
    );
    const shortlisted = unionSlots.length < eligibleCount;
    const globalVectorMoments =
      !isZero && shortlisted
        ? debiasQuantizedMoments(top.moments, top.slots, top.scores, snapshot, materialized.scores)
        : undefined;
    if (!isZero) {
      applyProgressiveChunks(
        this.progressiveStore,
        semantic.indexId,
        db,
        queryUnit,
        materialized.candidateIds,
        materialized.scores,
      );
    }
    const whiteningSoa = isSmallCorpus
      ? fullSoa
      : ensureLargeCorpusSampleSoa(cache, this.progressiveStore, semantic.indexId, db);
    return {
      totalRows: snapshot.ids.length,
      ...materialized,
      globalVectorMoments,
      whiteningSoa,
      shortlisted,
    };
  }

  coarseScreenProgressive(
    view: MemoryReadView,
    semantic: MemoryVectorQuery,
    extraIds: readonly string[],
    coarseK = this.progressiveCoarseK,
    allowedIds?: ReadonlySet<string>,
  ): ProgressiveCoarseScreenResult | null {
    const stage = this.screenProgressiveTopSlots(view, semantic, coarseK, allowedIds);
    if (!stage) return null;
    return this.finalizeProgressiveScreen(view, semantic, stage, extraIds, allowedIds);
  }

  canScoreWithDataFusion(
    view: MemoryReadView,
    semantic: MemoryVectorQuery,
    _retainPrimaryVectors?: boolean,
  ): boolean {
    return this.datafusion.isActive(this.reader(view), semantic.indexId, semantic.vector.length);
  }

  async scoresWithDataFusionAsync(
    view: MemoryReadView,
    ids: readonly string[],
    semantic: MemoryVectorQuery,
    primary?: Map<string, Float32Array>,
    trace?: EvaluationTrace,
    rows?: ReadonlyMap<string, number>,
  ): Promise<{
    readonly scores: Pick<ReadonlyMap<string, number>, "get" | "has">;
    readonly vectorSoa?: SegmentedVectorSoa;
    readonly whiteScores?: Pick<ReadonlyMap<string, number>, "get">;
    readonly rawScores?: Float64Array;
    readonly alignedSlots?: Int32Array;
    readonly datafusionVectors?: import("../../engine/operators/rerank-types.ts").DataFusionVectorAccess;
  }> {
    const db = this.reader(view);
    const dimensions = semantic.vector.length;
    if (!ids.length || dimensions < 1) return { scores: new Map() };
    let fallbackResult:
      { readonly scores: Map<string, number>; readonly vectorSoa?: SegmentedVectorSoa } | undefined;
    const result = await this.datafusion.scoreIdsAsync(
      db,
      ids,
      semantic,
      () => {
        fallbackResult = this.scoresWithSoa(view, ids, semantic, primary, trace);
        return fallbackResult.scores;
      },
      trace,
      rows,
    );
    if (result.usedDataFusion) {
      return {
        scores: result.scores,
        ...(result.whiteScores ? { whiteScores: result.whiteScores } : {}),
        ...(result.rawScores ? { rawScores: result.rawScores } : {}),
        ...(result.alignedSlots ? { alignedSlots: result.alignedSlots } : {}),
        ...(result.datafusionVectors ? { datafusionVectors: result.datafusionVectors } : {}),
      };
    }
    return fallbackResult ?? { scores: result.scores };
  }

  scoresWithSoa(
    view: MemoryReadView,
    ids: readonly string[],
    semantic: MemoryVectorQuery,
    primary?: Map<string, Float32Array>,
    trace?: EvaluationTrace,
  ): { readonly scores: Map<string, number>; readonly vectorSoa?: SegmentedVectorSoa } {
    const db = this.reader(view);
    const dimensions = semantic.vector.length;
    if (!ids.length || dimensions < 1) return { scores: new Map() };
    if (this.isProgressiveOnly()) {
      return { scores: this.progressiveScoresForIds(db, ids, semantic, primary) };
    }
    if (dimensions < SIMD_MIN_DIMENSIONS || (db === this.db && db.isTransaction !== false)) {
      return { scores: this.scoresFor(view, ids, semantic, primary, trace) };
    }
    const state = this.ensureSoaState(db, semantic.indexId, dimensions);
    if (!state) {
      return { scores: this.scoresFor(view, ids, semantic, primary, trace) };
    }
    return {
      scores: scoreWithSoaProjection(state.soa, state.chunks, ids, semantic, primary, trace),
      vectorSoa: state.soa,
    };
  }

  meanVector(view: MemoryReadView, indexId: string, dimensions: number): Float64Array | undefined {
    const db = this.reader(view);
    if (this.isProgressiveOnly()) {
      return this.progressiveMeanVector(db, indexId, dimensions);
    }
    if (dimensions < SIMD_MIN_DIMENSIONS || (db === this.db && db.isTransaction !== false)) {
      return undefined;
    }
    const state = this.ensureSoaState(db, indexId, dimensions);
    if (!state || state.soa.aliveCount < MIN_REGISTER_SHIFT_DOCS) return undefined;
    return state.soa.computeMean();
  }

  private ensureSoaState(db: DatabaseSync, model: string, dimensions: number) {
    const key = soaKey(db, model, dimensions);
    const cur = this.soaState;
    if (
      cur &&
      cur.db === db &&
      cur.version === key.version &&
      cur.changes === key.changes &&
      cur.model === model &&
      cur.dimensions === dimensions
    ) {
      return cur.ok ? cur : undefined;
    }
    this.soaState = undefined;
    const built = buildSoaFromSqlite(db, this.namespace, model, dimensions, this.soaMaxBytes);
    if (!built) {
      this.soaState = { ...key, ok: false };
      return undefined;
    }
    this.soaState = { ...key, ok: true, ...built };
    return this.soaState;
  }

  private syncSoaAfterSave(
    indexId: string,
    dimensions: number,
    documents: readonly MemoryVectorDocument[],
    vectors: readonly (number[] | Float32Array)[],
  ): void {
    const cur = this.soaState;
    if (!cur?.ok || cur.db !== this.db || cur.model !== indexId || cur.dimensions !== dimensions) {
      this.soaState = undefined;
      return;
    }
    const stmt = this.db.prepare(
      `SELECT m.event_time AS eventTime FROM nmg_memory_vectors v
      JOIN nmg_memories m ON m.namespace=v.namespace AND m.id=v.id
      WHERE v.namespace=? AND v.model=? AND v.id=? AND v.dimensions=?`,
    );
    for (let i = 0; i < documents.length; i++) {
      const doc = documents[i]!;
      const vec = vectors[i]!;
      const f32 = vec instanceof Float32Array ? vec : Float32Array.from(vec);
      if (doc.chunkIndex === undefined) {
        // savePrimaryBatch uses INSERT OR IGNORE; an existing primary stays unchanged.
        if (cur.soa.has(doc.id)) continue;
        const meta = stmt.get(this.namespace, indexId, doc.id, dimensions) as
          { eventTime?: string | null } | undefined;
        if (!meta) continue;
        const t = meta.eventTime ? Date.parse(meta.eventTime) : undefined;
        if (!cur.soa.upsert(doc.id, f32, t)) {
          cur.soa.compact();
          if (cur.soa.upsert(doc.id, f32, t)) continue;
          this.soaState = { ...soaKey(this.db, indexId, dimensions), ok: false };
          return;
        }
      } else {
        cur.chunkBytes += storeChunk(cur.chunks, doc.id, f32, doc.chunkIndex);
      }
    }
    this.refreshSoaAfterWrite(cur);
  }

  private matchingSnapshot(
    db: DatabaseSync,
    view: MemoryReadView,
    version: number,
    semantic: MemoryVectorQuery,
  ) {
    const cached = this.snapshot;
    if (
      cached &&
      cached.db === db &&
      cached.version === version &&
      cached.revision === view.revision &&
      cached.model === semantic.indexId &&
      cached.dimensions === semantic.vector.length
    ) {
      return cached;
    }
    return undefined;
  }

  private snapshotVersion(db: DatabaseSync, ids: readonly string[], dimensions: number) {
    // Only a pinned query-only connection can recycle a decoded snapshot.
    // Vector saves need not advance the memory head. SQLite data_version
    // observes those commits on the next transaction of this same reader.
    if (db === this.db || !db.isTransaction || !ids.length || ids.length > 100000 || dimensions < 1)
      return;
    return Number(db.prepare("PRAGMA data_version").get()!.data_version);
  }

  cachedSnapshotScores(
    view: MemoryReadView,
    ids: readonly string[],
    semantic: MemoryVectorQuery,
    count?: (name: string, n: number) => void,
    primary?: Map<string, Float32Array>,
  ) {
    const db = this.reader(view);
    if (this.isProgressiveOnly()) {
      return this.progressiveScoresForIds(db, ids, semantic, primary);
    }
    const dimensions = semantic.vector.length;
    const cosine = candidateScorer(semantic);
    const version = this.snapshotVersion(db, ids, dimensions);
    if (version === undefined)
      return this.scoresForIds(db, ids, semantic, cosine, undefined, primary);
    const cached = this.matchingSnapshot(db, view, version, semantic);
    const groups = cached?.groups ?? new Map<string, SnapshotVector[]>();
    const missing = cached ? ids.filter((id) => !groups.has(id)) : ids;
    const scores = cached
      ? scoreSnapshotGroups(groups, ids, cosine, count, primary)
      : new Map<string, number>();
    if (!missing.length) return scores;
    // Never publish a partially populated group on a cursor error. Previously
    // admitted vector pages are never overwritten, even as a time window grows.
    this.snapshot = undefined;
    const maxRows = Math.min(150000, Math.floor((256 * 1024 ** 2) / (dimensions * 4 + 8)));
    const copy = cached?.copy ?? vectorPageWriter(dimensions, maxRows, ids.length);
    const old = cached?.rowCount ?? 0;
    const added = collectSnapshotRows(groups, dimensions, maxRows - old, copy, missing);
    const fresh = this.scoresForIds(db, missing, semantic, cosine, added.observe, primary);
    for (const [id, score] of fresh) scores.set(id, score);
    if (added.cacheable)
      this.snapshot = {
        db,
        version,
        revision: view.revision,
        model: semantic.indexId,
        dimensions,
        copy,
        rowCount: old + added.read,
        groups,
      };
    count?.("readVectorRows", added.read);
    return scores;
  }

  private scoresForIds(
    db: DatabaseSync,
    ids: readonly string[],
    semantic: MemoryVectorQuery,
    cosine: VectorScorer,
    observe?: VectorObserver,
    primary?: Map<string, Float32Array>,
    trace?: EvaluationTrace,
  ): Map<string, number> {
    if (!ids.length) return new Map();
    const timer = trace ? new VectorTiming(trace) : undefined;
    const rows = db
      .prepare(
        `SELECT v.id, v.vector${primary || observe ? ", 1 AS main" : ""} FROM json_each(?) wanted
        CROSS JOIN nmg_memory_vectors v ON v.namespace=? AND v.model=?
          AND v.id=wanted.value AND v.dimensions=?
        UNION ALL
        SELECT c.id, c.vector${primary || observe ? ", 0 AS main" : ""} FROM json_each(?) wanted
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
    const scores = aggregateVectorRows(rows, cosine, observe, primary, timer);
    timer?.finish();
    return scores;
  }

  private progressiveCandidates(
    db: DatabaseSync,
    filter: SqlFilter,
    semantic: MemoryVectorQuery,
    unit: Float32Array,
    limit: number,
    unfiltered: boolean,
  ): MemoryVectorCandidate[] {
    const cache = this.ensureProgressiveHot(db, semantic.indexId);
    if (!cache || !this.progressiveStore || unit.length !== cache.snapshot.dimensions) return [];
    const allowedIds = unfiltered
      ? undefined
      : new Set(
          db
            .prepare(`SELECT m.id FROM nmg_memories m WHERE ${filter.sql} AND ${INDEXABLE_MEMORY}`)
            .all(...filter.bind)
            .map((row) => String(row.id)),
        );
    const allowed = buildAllowedFilter(cache.snapshot, cache.idToSlot, allowedIds);
    if (allowedIds && allowed.count === 0) return [];
    const top = selectProgressiveTopSlots(
      cache.snapshot,
      unit,
      Math.max(limit * 4, this.progressiveCoarseK),
      allowed,
    );
    const slots = Array.from(top.slots);
    const reconstructed = fetchWithReconstructedCache(
      cache,
      this.progressiveStore,
      semantic.indexId,
      slots,
      db,
    );
    const scores = new Map<string, number>();
    const ids: string[] = [];
    for (const slot of slots) {
      const row = cache.snapshot.slotToRow.get(slot);
      const vec = reconstructed.get(slot);
      if (row === undefined || !vec) continue;
      const id = cache.snapshot.ids[row]!;
      ids.push(id);
      scores.set(id, finiteCosine(dotF32(unit, vec)));
    }
    if (ids.length === 0) return [];
    applyProgressiveChunks(this.progressiveStore, semantic.indexId, db, unit, ids, scores);
    const rows = loadProgressiveCandidateRows(db, filter, ids);
    const { memories } = hydrateMemoriesFromRows(db, this.namespace, rows);
    return memories
      .map((value) => ({
        entity: { kind: "memory" as const, value },
        recordScore: scores.get(value.id)!,
      }))
      .sort(
        (a, b) =>
          b.recordScore - a.recordScore ||
          (a.entity.value.id < b.entity.value.id
            ? -1
            : Number(a.entity.value.id > b.entity.value.id)),
      )
      .slice(0, limit);
  }

  private progressiveScoresForIds(
    db: DatabaseSync,
    ids: readonly string[],
    semantic: MemoryVectorQuery,
    primary?: Map<string, Float32Array>,
  ): Map<string, number> {
    const out = new Map<string, number>();
    if (!ids.length || !semantic.vector.length) return out;
    const vecs = this.progressiveVectorsForIds(db, ids, semantic.indexId, semantic.vector.length);
    const queryUnit = normalizeF32(semantic.vector);
    const isZero = !queryUnit.some((v) => v !== 0);
    const chunks =
      !isZero && this.progressiveStore
        ? this.progressiveStore.reconstructChunksForIds(semantic.indexId, ids, db)
        : undefined;
    for (const [id, vec] of vecs) {
      const primaryScore = isZero ? 0 : finiteCosine(dotF32(queryUnit, vec));
      const chunkList = chunks?.get(id);
      out.set(
        id,
        chunkList ? combineSoaRecordScore(queryUnit, primaryScore, chunkList) : primaryScore,
      );
      if (primary) primary.set(id, vec);
    }
    return out;
  }

  private progressiveVectorsForIds(
    db: DatabaseSync,
    ids: readonly string[],
    indexId: string,
    dimensions: number,
  ): Map<string, Float32Array> {
    const out = new Map<string, Float32Array>();
    const cache = this.ensureProgressiveHot(db, indexId);
    if (!cache || !this.progressiveStore || cache.snapshot.dimensions !== dimensions) return out;
    const slots: number[] = [];
    for (const id of ids) {
      const slot = cache.idToSlot.get(id);
      if (slot !== undefined) slots.push(slot);
    }
    if (slots.length === 0) return out;
    const reconstructed = cache.fullSoa
      ? readSlotsFromFullSoa(cache.snapshot, cache.fullSoa, slots)
      : fetchWithReconstructedCache(cache, this.progressiveStore, indexId, slots, db);
    for (const slot of slots) {
      const row = cache.snapshot.slotToRow.get(slot);
      const vec = reconstructed.get(slot);
      if (row !== undefined && vec) out.set(cache.snapshot.ids[row]!, vec);
    }
    return out;
  }

  private progressiveMeanVector(
    db: DatabaseSync,
    indexId: string,
    dimensions: number,
  ): Float64Array | undefined {
    if (dimensions <= 0) return undefined;
    const cache = this.ensureProgressiveHot(db, indexId);
    if (!cache || !this.progressiveStore || cache.snapshot.dimensions !== dimensions) {
      return undefined;
    }
    const n = cache.snapshot.slots.length;
    if (n < MIN_REGISTER_SHIFT_DOCS) return undefined;
    const step = n > MAX_RECONSTRUCTED_CACHE_SLOTS ? n / MAX_RECONSTRUCTED_CACHE_SLOTS : 1;
    const sampleCount = Math.min(n, MAX_RECONSTRUCTED_CACHE_SLOTS);
    const slots: number[] = new Array(sampleCount);
    for (let i = 0; i < sampleCount; i++) {
      slots[i] = cache.snapshot.slots[Math.min(n - 1, Math.floor(i * step))]!;
    }
    const reconstructed = fetchWithReconstructedCache(
      cache,
      this.progressiveStore,
      indexId,
      slots,
      db,
    );
    const mean = new Float64Array(dimensions);
    let count = 0;
    for (const vec of reconstructed.values()) {
      for (let d = 0; d < dimensions; d++) mean[d]! += vec[d]!;
      count += 1;
    }
    if (count < MIN_REGISTER_SHIFT_DOCS) return undefined;
    for (let d = 0; d < dimensions; d++) mean[d]! /= count;
    return mean;
  }

  vectorsForIds(
    view: MemoryReadView,
    ids: readonly string[],
    indexId: string,
    dimensions: number,
  ): Map<string, Float32Array> {
    if (!ids.length || dimensions <= 0) return new Map<string, Float32Array>();
    const db = this.reader(view);
    if (this.isProgressiveOnly()) {
      return this.progressiveVectorsForIds(db, [...new Set(ids)], indexId, dimensions);
    }
    const unique = [...new Set(ids)];
    const rows = db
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

function hasTableRows(db: DatabaseSync, table: string, whereSql = "", ...bind: string[]): boolean {
  const exists = Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table),
  );
  if (!exists) return false;
  return Boolean(db.prepare(`SELECT 1 FROM ${table} ${whereSql} LIMIT 1`).get(...bind));
}

function resolveStorageMode(
  db: DatabaseSync,
  namespace: string,
  requested?: SqliteVectorStorageMode,
): Exclude<SqliteVectorStorageMode, "auto"> {
  const envRaw = process.env.NMG_VECTOR_STORAGE_MODE?.trim().toLowerCase();
  const mode =
    requested ??
    (envRaw === "fp32" || envRaw === "progressive" || envRaw === "dual" || envRaw === "auto"
      ? envRaw
      : "auto");
  if (mode !== "auto") return mode;
  if (hasTableRows(db, "nmg_progressive_vectors_hot", "WHERE namespace=?", namespace)) {
    return "progressive";
  }
  if (hasTableRows(db, "nmg_memory_vectors", "WHERE namespace=?", namespace)) return "fp32";
  if (hasTableRows(db, "memory_embeddings")) return "fp32";
  return "progressive";
}

function loadProgressiveCandidateRows(
  db: DatabaseSync,
  filter: SqlFilter,
  ids: readonly string[],
): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (let start = 0; start < ids.length; start += 500) {
    const batch = ids.slice(start, start + 500);
    const placeholders = batch.map(() => "?").join(",");
    const part = db
      .prepare(
        `SELECT ${MEMORY_SELECT_COLUMNS} FROM nmg_memories m
         WHERE ${filter.sql} AND ${INDEXABLE_MEMORY} AND m.id IN (${placeholders})`,
      )
      .all(...filter.bind, ...batch) as Record<string, unknown>[];
    for (const row of part) rows.push(row);
  }
  return rows;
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

type SnapshotVector = { main: boolean; vector: Float32Array; squaredNorm: number | undefined };

function collectSnapshotRows(
  groups: Map<string, SnapshotVector[]>,
  dimensions: number,
  remaining: number,
  copy: ReturnType<typeof vectorPageWriter>,
  missing: readonly string[],
) {
  // Empty arrays distinguish a known absent vector from an unread ID.
  for (const id of missing) groups.set(id, []);
  const result = { read: 0, cacheable: groups.size <= 100000, observe };
  function observe(
    id: string,
    vector: ArrayLike<number>,
    squaredNorm: number | undefined,
    main: boolean,
  ) {
    result.read++;
    if (
      !(vector instanceof Float32Array) ||
      vector.length !== dimensions ||
      result.read > remaining
    )
      result.cacheable = false;
    else if (result.cacheable) groups.get(id)!.push({ vector: copy(vector), squaredNorm, main });
  }
  return result;
}

function vectorPageWriter(dimensions: number, remaining: number, records: number) {
  const pageRows = Math.min(records, Math.max(1, Math.floor(1024 ** 2 / (4 * dimensions))));
  let page = new Float32Array(0);
  let offset = 0;
  let bytes = 0;
  const copy = (source: Float32Array) => {
    if (offset === page.length) {
      const count = Math.min(remaining, pageRows);
      page = new Float32Array(count * dimensions);
      bytes += page.byteLength;
      remaining -= count;
      offset = 0;
    }
    const row = page.subarray(offset, offset + dimensions);
    row.set(source);
    offset += dimensions;
    return row;
  };
  return Object.assign(copy, { allocatedBytes: () => bytes });
}

function recordResponse(max: number, sum: number, count: number) {
  return 0.8 * max + 0.2 * (sum / count);
}

// The snapshot owns the grouping, including original within-record order.
// Preserve the first term exactly, even for a singleton or a signed zero.
function scoreSnapshotGroups(
  groups: ReadonlyMap<string, SnapshotVector[]>,
  ids: readonly string[],
  cosine: VectorScorer,
  count?: (name: string, n: number) => void,
  primary?: Map<string, Float32Array>,
) {
  const result = new Map<string, number>();
  let reused = 0;
  for (const id of ids) {
    const group = groups.get(id);
    if (!group?.length) continue;
    reused += group.length;
    const first = group[0]!;
    if (first.main && primary) primary.set(id, first.vector.slice());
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
  if (reused) count?.("cachedVectorRows", reused);
  return result;
}

function finiteCosine(value: number) {
  return Number.isFinite(value) ? value : 0;
}

type VectorObserver = (
  id: string,
  vector: ArrayLike<number>,
  squaredNorm: number | undefined,
  main: boolean,
) => void;
function snapshotNorm(
  id: string,
  vector: ArrayLike<number>,
  observe: VectorObserver,
  main: boolean,
) {
  const norm =
    vector instanceof Float32Array && vector.length >= SIMD_MIN_DIMENSIONS
      ? squaredL2Norm(vector)
      : undefined;
  observe(id, vector, norm, main);
  return norm;
}
// Optional diagnostic probe. SQL includes statement preparation, cursor
// advances and BLOB delivery. Timing calls add overhead, especially on tiny rows.
class VectorTiming {
  private cursor = 0;
  private decode = 0;
  private score = 0;
  private stamp = performance.now();
  private readonly trace: EvaluationTrace;
  constructor(trace: EvaluationTrace) {
    this.trace = trace;
  }
  private elapsed() {
    const now = performance.now();
    const delta = now - this.stamp;
    this.stamp = now;
    return delta;
  }
  fetched() {
    this.cursor += this.elapsed();
  }
  decoded() {
    this.decode += this.elapsed();
  }
  scored() {
    this.score += this.elapsed();
  }
  next() {
    this.stamp = performance.now();
  }
  finish() {
    this.trace("sqliteVectorCursor", this.cursor);
    this.trace("sqliteVectorDecode", this.decode);
    this.trace("sqliteVectorCosine", this.score);
  }
}
function aggregateVectorRows(
  rows: Iterable<StoreRow>,
  cosine: VectorScorer,
  observe?: VectorObserver,
  primary?: Map<string, Float32Array>,
  timer?: VectorTiming,
): Map<string, number> {
  const aggregates = new Map<string, { max: number; sum: number; count: number }>();
  for (const row of rows) {
    timer?.fetched();
    const vector = scoringVector(row);
    timer?.decoded();
    const id = String(row.id);
    // The cursor may lend a view. Own only primary rows requested by a later kernel.
    if (primary && row.main === 1) primary.set(id, Float32Array.from(vector));
    const norm = observe ? snapshotNorm(id, vector, observe, row.main === 1) : undefined;
    timer?.next();
    const score = finiteCosine(cosine(vector, norm));
    timer?.scored();
    const current = aggregates.get(id);
    if (!current) {
      aggregates.set(id, { max: score, sum: score, count: 1 });
    } else {
      current.max = Math.max(current.max, score);
      current.sum += score;
      current.count++;
    }
    timer?.next();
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

// Initial loading appends in SQLite order. Incremental writes replace a slot
// and charge only its size delta.
function storeChunk(
  chunks: Map<string, Float32Array[]>,
  id: string,
  vector: ArrayLike<number>,
  index?: number,
): number {
  const list = chunks.get(id) ?? [];
  const slot = index ?? list.length;
  const previous = list[slot]?.byteLength ?? 0;
  const chunk = normalizeF32(vector);
  list[slot] = chunk;
  chunks.set(id, list);
  return chunk.byteLength - previous;
}

function buildSoaFromSqlite(
  db: DatabaseSync,
  namespace: string,
  model: string,
  dimensions: number,
  maxBytes?: number,
) {
  const soa = new SegmentedVectorSoa({ dimensions, maxBytes });
  const primaryRows = db
    .prepare(
      `SELECT v.id, v.vector, m.event_time AS eventTime FROM nmg_memory_vectors v
      LEFT JOIN nmg_memories m ON m.namespace=v.namespace AND m.id=v.id
      WHERE v.namespace=? AND v.model=? AND v.dimensions=?
      ORDER BY m.event_time, v.id`,
    )
    .iterate(namespace, model, dimensions) as Iterable<StoreRow & { eventTime?: string | null }>;
  for (const row of primaryRows) {
    const raw = scoringVector(row);
    const f32 = raw instanceof Float32Array ? raw : Float32Array.from(raw);
    const t = row.eventTime ? Date.parse(String(row.eventTime)) : undefined;
    if (!soa.upsert(String(row.id), f32, t)) return undefined;
  }
  soa.seal();
  const chunks = new Map<string, Float32Array[]>();
  let chunkBytes = 0;
  const chunkRows = db
    .prepare(
      `SELECT id, vector FROM nmg_memory_vector_chunks
      WHERE namespace=? AND model=? AND dimensions=? ORDER BY id, chunk_index`,
    )
    .iterate(namespace, model, dimensions) as Iterable<StoreRow>;
  for (const row of chunkRows) {
    chunkBytes += storeChunk(chunks, String(row.id), scoringVector(row));
  }
  return { soa, chunks, chunkBytes };
}

function combineSoaRecordScore(
  queryUnit: Float32Array,
  primaryScore: number,
  chunkList: readonly Float32Array[] | undefined,
): number {
  const pScore = finiteCosine(primaryScore);
  if (!chunkList?.length) return pScore;
  let max = pScore;
  let sum = pScore;
  for (const chunkUnit of chunkList) {
    const cScore = finiteCosine(dotF32(queryUnit, chunkUnit));
    if (cScore > max) max = cScore;
    sum += cScore;
  }
  return recordResponse(max, sum, 1 + chunkList.length);
}

function scoreSoaZeroQuery(
  soa: SegmentedVectorSoa,
  ids: readonly string[],
  primary?: Map<string, Float32Array>,
): Map<string, number> {
  const scores = new Map<string, number>();
  for (const id of ids) {
    if (!soa.has(id)) continue;
    scores.set(id, 0);
    if (primary) primary.set(id, soa.getNormalizedRow(id)!);
  }
  return scores;
}

function scoreWithSoaProjection(
  soa: SegmentedVectorSoa,
  chunks: ReadonlyMap<string, Float32Array[]>,
  ids: readonly string[],
  semantic: MemoryVectorQuery,
  primary?: Map<string, Float32Array>,
  trace?: EvaluationTrace,
): Map<string, number> {
  const t0 = trace ? performance.now() : 0;
  const queryUnit = normalizeF32(semantic.vector);
  const queryNorm = Math.sqrt(squaredL2Norm(queryUnit));
  if (!Number.isFinite(queryNorm) || queryNorm <= 0) {
    const scores = scoreSoaZeroQuery(soa, ids, primary);
    if (trace) trace("sqliteVectorCosine", performance.now() - t0);
    return scores;
  }
  const scores = new Map<string, number>();
  const shared = currentScan()?.vector(soa, ids, semantic.vector);
  const primaryScores = shared?.scores ?? new Float64Array(ids.length);
  if (shared) trace?.count?.("sharedVectorWidth", shared.width);
  else soa.scoreIds(queryUnit, ids, primaryScores);
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]!;
    if (!soa.has(id)) continue;
    if (primary) primary.set(id, soa.getNormalizedRow(id)!);
    scores.set(id, combineSoaRecordScore(queryUnit, primaryScores[i]!, chunks.get(id)));
  }
  if (trace) trace("sqliteVectorCosine", performance.now() - t0);
  return scores;
}

function applyProgressiveChunks(
  store: SqliteProgressiveVectorStore,
  model: string,
  db: DatabaseSync,
  queryUnit: Float32Array,
  ids: readonly string[],
  scores: Map<string, number>,
): void {
  if (ids.length === 0) return;
  const chunks = store.reconstructChunksForIds(model, ids, db);
  for (const [id, chunkList] of chunks) {
    const primaryScore = scores.get(id);
    if (primaryScore === undefined) continue;
    scores.set(id, combineSoaRecordScore(queryUnit, primaryScore, chunkList));
  }
}

function soaResidentSplit(soa: SegmentedVectorSoa | undefined): { packing: number; data: number } {
  if (!soa) return { packing: 0, data: 0 };
  const stats = soa.residentBytes();
  return { packing: stats.packing, data: stats.total - stats.packing };
}

function progressiveResidentBytes(cache: ProgressiveHotCache | undefined): {
  packing: number;
  vectors: number;
} {
  if (!cache) return { packing: 0, vectors: 0 };
  const matTotal = cache.snapshot.matrix.byteLength;
  const matPacking = cache.snapshot.matrix.packingBytes;
  const full = soaResidentSplit(cache.fullSoa);
  const sample = soaResidentSplit(cache.sampleSoa);
  return {
    packing: matPacking + full.packing + sample.packing,
    vectors: matTotal - matPacking + cache.reconstructedBytes + full.data + sample.data,
  };
}

function emptyProgressiveScreenResult(dimensions: number): ProgressiveCoarseScreenResult {
  const vectorSoa = new SegmentedVectorSoa({ dimensions });
  vectorSoa.seal();
  return {
    totalRows: 0,
    candidateIds: [],
    scores: new Map(),
    primaryVectors: new Map(),
    vectorSoa,
    shortlisted: false,
  };
}

interface AllowedSlotFilter {
  readonly mask?: Uint8Array;
  readonly slots?: Int32Array;
  readonly count: number;
}

function buildAllowedFilter(
  snapshot: ProgressiveHotSnapshot,
  idToSlot: ReadonlyMap<string, number>,
  allowedIds?: ReadonlySet<string>,
): AllowedSlotFilter {
  if (!allowedIds) return { count: snapshot.ids.length };
  const mask = new Uint8Array(snapshot.ids.length);
  const slots: number[] = [];
  for (const id of allowedIds) {
    const slot = idToSlot.get(id);
    if (slot === undefined) continue;
    const row = snapshot.slotToRow.get(slot);
    if (row === undefined || mask[row] === 1) continue;
    mask[row] = 1;
    slots.push(slot);
  }
  return { mask, slots: Int32Array.from(slots), count: slots.length };
}

function collectSlotCandidateIds(snapshot: ProgressiveHotSnapshot, slots: Int32Array): string[] {
  const ids: string[] = [];
  for (let i = 0; i < slots.length; i++) {
    const row = snapshot.slotToRow.get(slots[i]!);
    if (row !== undefined) ids.push(snapshot.ids[row]!);
  }
  return ids;
}

function selectProgressiveTopSlots(
  snapshot: ProgressiveHotSnapshot,
  queryUnit: Float32Array,
  coarseK: number,
  filter: AllowedSlotFilter,
): { slots: Int32Array; scores: Float32Array; moments: ProgressiveMoments } {
  if (filter.slots && filter.count <= coarseK) {
    // Skip approximate pruning when every eligible row fits inside the shortlist budget.
    return {
      slots: filter.slots,
      scores: new Float32Array(0),
      moments: { count: 0, mean: 0, m2: 0 },
    };
  }
  return snapshot.matrix.topK(queryUnit, coarseK, { allowedMask: filter.mask });
}

function debiasQuantizedMoments(
  raw: ProgressiveMoments,
  topSlots: Int32Array,
  topScores: Float32Array,
  snapshot: ProgressiveHotSnapshot,
  exactScores: ReadonlyMap<string, number>,
): ProgressiveMoments {
  if (raw.count <= 0 || topSlots.length === 0 || topScores.length !== topSlots.length) return raw;
  let sqErr = 0;
  let pairs = 0;
  for (let i = 0; i < topSlots.length; i++) {
    const row = snapshot.slotToRow.get(topSlots[i]!);
    if (row === undefined) continue;
    const exact = exactScores.get(snapshot.ids[row]!);
    if (exact === undefined || !Number.isFinite(exact)) continue;
    const diff = topScores[i]! - exact;
    sqErr += diff * diff;
    pairs += 1;
  }
  if (pairs < MIN_DEBIAS_PAIRS) return raw;
  const rawVar = raw.m2 / raw.count;
  const quantVar = sqErr / pairs;
  const debiasedVar = Math.max(rawVar * 0.1, rawVar - quantVar);
  return { count: raw.count, mean: raw.mean, m2: debiasedVar * raw.count };
}

function ensureLargeCorpusSampleSoa(
  cache: ProgressiveHotCache,
  store: SqliteProgressiveVectorStore,
  model: string,
  db: DatabaseSync,
): SegmentedVectorSoa {
  if (cache.sampleSoa) return cache.sampleSoa;
  const { snapshot } = cache;
  const n = snapshot.slots.length;
  const sampleCount = Math.min(n, LARGE_CORPUS_WHITENING_SAMPLES);
  const step = n / sampleCount;
  const slots = new Array<number>(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    slots[i] = snapshot.slots[Math.min(n - 1, Math.floor(i * step))]!;
  }
  const reconstructed = store.reconstructSlots(model, snapshot, slots, db);
  const soa = new SegmentedVectorSoa({ dimensions: snapshot.dimensions, shared: cache.shared });
  for (const slot of slots) {
    const row = snapshot.slotToRow.get(slot);
    const vec = reconstructed.get(slot);
    if (row !== undefined && vec) soa.upsert(snapshot.ids[row]!, vec);
  }
  soa.seal();
  cache.sampleSoa = soa;
  return soa;
}

function ensureSmallCorpusFullSoa(
  cache: ProgressiveHotCache,
  store: SqliteProgressiveVectorStore,
  model: string,
  db: DatabaseSync,
): SegmentedVectorSoa {
  if (cache.fullSoa) return cache.fullSoa;
  const { snapshot } = cache;
  // Shared mode publishes fullSoa as the single immutable copy (RCU drops the cache on writes).
  const reconstructed = cache.shared
    ? store.reconstructSlots(model, snapshot, snapshot.slots, db)
    : fetchWithReconstructedCache(cache, store, model, snapshot.slots, db);
  cache.fullSoa = buildFullProgressiveSoa(snapshot, reconstructed, cache.shared);
  return cache.fullSoa;
}

function readSlotsFromFullSoa(
  snapshot: ProgressiveHotSnapshot,
  fullSoa: SegmentedVectorSoa,
  slots: readonly number[],
): Map<number, Float32Array> {
  const out = new Map<number, Float32Array>();
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i]!;
    const row = snapshot.slotToRow.get(slot);
    if (row === undefined) continue;
    const vec = fullSoa.vectorView(snapshot.ids[row]!);
    if (vec) out.set(slot, vec);
  }
  return out;
}

function materializeShortlistVectors(
  cache: ProgressiveHotCache,
  unionSlots: readonly number[],
  reconstructed: ReadonlyMap<number, Float32Array>,
  queryUnit: Float32Array,
  isZero: boolean,
  fullSoa?: SegmentedVectorSoa,
) {
  const { snapshot } = cache;
  const scores = new Map<string, number>();
  const primaryVectors = new Map<string, Float32Array>();
  const candidateIds: string[] = [];
  const reuseFullSoa = Boolean(fullSoa);
  const vectorSoa = fullSoa ?? new SegmentedVectorSoa({ dimensions: snapshot.dimensions });
  for (const slot of unionSlots) {
    const row = snapshot.slotToRow.get(slot);
    const vec = reconstructed.get(slot);
    if (row === undefined || !vec) continue;
    const id = snapshot.ids[row]!;
    candidateIds.push(id);
    scores.set(id, isZero ? 0 : finiteCosine(dotF32(queryUnit, vec)));
    primaryVectors.set(id, vec);
    if (!reuseFullSoa) vectorSoa.upsert(id, vec);
  }
  if (!reuseFullSoa) vectorSoa.seal();
  return { candidateIds, scores, primaryVectors, vectorSoa };
}

function buildFullProgressiveSoa(
  snapshot: ProgressiveHotSnapshot,
  reconstructed: ReadonlyMap<number, Float32Array>,
  shared = false,
): SegmentedVectorSoa {
  const soa = new SegmentedVectorSoa({ dimensions: snapshot.dimensions, shared });
  for (let r = 0; r < snapshot.ids.length; r++) {
    const vec = reconstructed.get(snapshot.slots[r]!);
    if (vec) soa.upsert(snapshot.ids[r]!, vec);
  }
  soa.seal();
  return soa;
}

function fetchWithReconstructedCache(
  cache: ProgressiveHotCache,
  store: SqliteProgressiveVectorStore,
  model: string,
  slots: ArrayLike<number>,
  db: DatabaseSync,
): Map<number, Float32Array> {
  const out = new Map<number, Float32Array>();
  const missing: number[] = [];
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i]!;
    const hit = cache.reconstructedCache.get(slot);
    if (hit) out.set(slot, hit);
    else missing.push(slot);
  }
  if (missing.length === 0) return out;
  const loaded = store.reconstructSlots(model, cache.snapshot, missing, db);
  const maxSlots = cache.attachedShared
    ? MAX_ATTACHED_SHARED_RECONSTRUCTED_SLOTS
    : MAX_RECONSTRUCTED_CACHE_SLOTS;
  for (const [slot, vec] of loaded) {
    out.set(slot, vec);
    if (cache.reconstructedCache.size >= maxSlots) {
      const oldest = cache.reconstructedCache.keys().next().value;
      if (oldest !== undefined) {
        const oldVec = cache.reconstructedCache.get(oldest);
        cache.reconstructedCache.delete(oldest);
        if (oldVec) cache.reconstructedBytes -= oldVec.byteLength;
      }
    }
    cache.reconstructedCache.set(slot, vec);
    cache.reconstructedBytes += vec.byteLength;
  }
  return out;
}

function collectUnionSlots(
  topSlots: Int32Array,
  extraIds: readonly string[],
  idToSlot: ReadonlyMap<string, number>,
  allowedIds?: ReadonlySet<string>,
): number[] {
  const seen = new Set<number>();
  const union: number[] = [];
  for (let i = 0; i < topSlots.length; i++) {
    const slot = topSlots[i]!;
    if (!seen.has(slot)) {
      seen.add(slot);
      union.push(slot);
    }
  }
  for (const id of extraIds) {
    if (allowedIds && !allowedIds.has(id)) continue;
    const slot = idToSlot.get(id);
    if (slot !== undefined && !seen.has(slot)) {
      seen.add(slot);
      union.push(slot);
    }
  }
  return union;
}

function missingVectorSql(table: "nmg_progressive_vectors_hot" | "nmg_memory_vectors"): string {
  return `m.namespace=? AND ${INDEXABLE_MEMORY}
  AND NOT EXISTS (SELECT 1 FROM ${table} v
    WHERE v.namespace=m.namespace AND v.model=? AND v.id=m.id)`;
}

function pendingSelection(
  boundary = "",
  limit = "?",
  order = "m.created_at DESC, m.id",
  table: "nmg_progressive_vectors_hot" | "nmg_memory_vectors" = "nmg_memory_vectors",
): string {
  return `SELECT m.namespace, m.id, m.statement, m.event_time AS eventTime, m.created_at AS createdAt
    FROM nmg_memories m WHERE ${missingVectorSql(table)} ${boundary}
    ORDER BY ${order} LIMIT ${limit}`;
}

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
    text: memoryEmbeddingText(statement),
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
