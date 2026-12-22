import type { DatabaseSync } from "node:sqlite";
import {
  type DataFusionProjection,
  type DfRowBatchInput,
  type LexicalSnapshot,
  type SearchSnapshot,
} from "./datafusion-backend.ts";

export const SQLITE_STREAM_CHUNK_ROWS = 4096;

/** Ensure the monotonic transactional revision counter table exists in SQLite. */
export function ensureDataFusionRevisionTable(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS nmg_df_revision (
    namespace TEXT PRIMARY KEY,
    revision INTEGER NOT NULL
  );`);
}

/** Read current transactional revision for a namespace without writing (safe on read-only connections). */
export function readDataFusionRevision(db: DatabaseSync, namespace: string): bigint {
  try {
    const row = db
      .prepare("SELECT revision FROM nmg_df_revision WHERE namespace = ?")
      .get(namespace) as { revision: number | bigint } | undefined;
    return row ? BigInt(row.revision) : 0n;
  } catch (err) {
    if (err instanceof Error && /no such table/i.test(err.message)) return 0n;
    throw err;
  }
}

/** Atomically advance and return the next monotonic transactional revision. */
export function bumpDataFusionRevision(db: DatabaseSync, namespace: string): bigint {
  ensureDataFusionRevisionTable(db);
  db.prepare(
    `INSERT INTO nmg_df_revision (namespace, revision) VALUES (?, 1)
     ON CONFLICT(namespace) DO UPDATE SET revision = revision + 1`,
  ).run(namespace);
  return readDataFusionRevision(db, namespace);
}

/** Raw row metadata shape returned by SQLite cold-start / delta queries. */
export interface SqliteVectorRow {
  readonly id: string;
  readonly sessionId: string;
  readonly turnOrd: number;
  readonly tsMs: number;
  readonly speaker: string;
  readonly lex: number;
  readonly vector: Uint8Array;
}

function copyBlobIntoFloat32(
  blob: Uint8Array,
  dest: Float32Array,
  offset: number,
  dims: number,
): void {
  const bytes = dims * 4;
  if (blob.byteLength < bytes) {
    throw new Error(`vector blob truncated: got ${blob.byteLength}, expected ${bytes}`);
  }
  const view =
    blob.byteOffset % 4 === 0
      ? new Float32Array(blob.buffer, blob.byteOffset, dims)
      : new Float32Array(blob.slice(0, bytes).buffer);
  dest.set(view, offset);
}

/**
 * Convert SQLite rows into a flat columnar `DfRowBatchInput` without per-float JS boxing.
 */
export function rowsToDfBatchInput(
  rows: readonly SqliteVectorRow[],
  dims: number,
): DfRowBatchInput {
  const n = rows.length;
  const ids: string[] = new Array(n);
  const sessionIds: string[] = new Array(n);
  const turnOrds = new Int32Array(n);
  const tsMs = new Float64Array(n);
  const speakers: string[] = new Array(n);
  const lex = new Float64Array(n);
  const vectors = new Float32Array(n * dims);
  for (let i = 0; i < n; i++) {
    const r = rows[i]!;
    ids[i] = r.id;
    sessionIds[i] = r.sessionId;
    turnOrds[i] = r.turnOrd;
    tsMs[i] = r.tsMs;
    speakers[i] = r.speaker;
    lex[i] = r.lex;
    copyBlobIntoFloat32(r.vector, vectors, i * dims, dims);
  }
  return { ids, sessionIds, turnOrds, tsMs, speakers, lex, vectors };
}

interface RawSqliteVectorRow {
  id: string;
  session_id: string;
  ts_ms: string | number;
  speaker: string;
  vector: Uint8Array;
}

/**
 * Streaming cold-start load from SQLite `nmg_memory_vectors` into DataFusion Sealed segments.
 * Uses `stmt.iterate()` in fixed 4,096-row chunks (~16 MB peak JS buffer at 1024 dims) so
 * a full 819 MB vector copy never coexists in the V8 heap alongside Arrow!
 */
export function loadProjectionFromSqlite(
  db: DatabaseSync,
  projection: DataFusionProjection,
  namespace: string,
  model: string,
  batchLimit?: number,
  chunkSize = SQLITE_STREAM_CHUNK_ROWS,
): {
  revision: bigint;
  rowCount: number;
  sqliteReadMs: number;
  arrowLoadMs: number;
  slotById: Map<string, number>;
} {
  const revision = readDataFusionRevision(db, namespace) || 1n;
  const limitSql = batchLimit ? ` LIMIT ${Math.floor(batchLimit)}` : "";
  const stmt = db.prepare(
    `SELECT v.id AS id,
            COALESCE(m.source_session_id, m.session_id, v.id) AS session_id,
            COALESCE(m.event_time, m.created_at, 0) AS ts_ms,
            COALESCE(m.source_actor, '') AS speaker,
            v.vector AS vector
     FROM nmg_memory_vectors v
     LEFT JOIN nmg_memories m ON m.namespace = v.namespace AND m.id = v.id
     WHERE v.namespace = ? AND v.model = ? AND v.dimensions = ?
     ORDER BY session_id ASC, ts_ms ASC, v.id ASC${limitSql}`,
  );

  projection.engine.beginLoad(Number(revision));
  const sessionTurn = new Map<string, number>();
  const slotById = new Map<string, number>();
  const effectiveChunk = Math.max(1, Math.floor(chunkSize));
  let chunk: SqliteVectorRow[] = [];
  let rowCount = 0;
  let sqliteReadMs = 0;
  let arrowLoadMs = 0;

  const flushChunk = () => {
    if (chunk.length === 0) return;
    const tBatch = performance.now();
    const input = rowsToDfBatchInput(chunk, projection.dims);
    sqliteReadMs += performance.now() - tBatch;

    const tArrow = performance.now();
    projection.engine.appendLoadChunk(input);
    arrowLoadMs += performance.now() - tArrow;
    chunk = [];
  };

  let tRead = performance.now();
  for (const raw of stmt.iterate(
    namespace,
    model,
    projection.dims,
  ) as Iterable<RawSqliteVectorRow>) {
    const sid = String(raw.session_id);
    const turnOrd = sessionTurn.get(sid) ?? 0;
    sessionTurn.set(sid, turnOrd + 1);
    slotById.set(raw.id, rowCount);
    rowCount += 1;
    chunk.push({
      id: raw.id,
      sessionId: sid,
      turnOrd,
      tsMs: typeof raw.ts_ms === "number" ? raw.ts_ms : Date.parse(String(raw.ts_ms)) || 0,
      speaker: String(raw.speaker ?? ""),
      lex: 0,
      vector: raw.vector,
    });
    if (chunk.length >= effectiveChunk) {
      sqliteReadMs += performance.now() - tRead;
      flushChunk();
      tRead = performance.now();
    }
  }
  sqliteReadMs += performance.now() - tRead;
  flushChunk();

  const tFinish = performance.now();
  projection.engine.finishLoad();
  arrowLoadMs += performance.now() - tFinish;

  return { revision, rowCount, sqliteReadMs, arrowLoadMs, slotById };
}

/**
 * Query the real `nmg_memory_fts` virtual table (never shadow table `nmg_memory_fts_rows`),
 * returning SPARSE `(slots, scores)` hit arrays (e.g. 12 hits = 96 bytes instead of 800 KB dense).
 */
export function queryFtsScatterScores(
  db: DatabaseSync,
  namespace: string,
  matchExpr: string,
  slotById: ReadonlyMap<string, number>,
  rowCount: number,
  limitK = 512,
): { slots: Int32Array; scores: Float32Array; hitCount: number } {
  if (!matchExpr.trim()) {
    return { slots: new Int32Array(0), scores: new Float32Array(0), hitCount: 0 };
  }
  const rows = db
    .prepare(
      `SELECT substr(r.key, 8) AS id, -bm25(nmg_memory_fts) AS score
       FROM nmg_memory_fts
       CROSS JOIN nmg_memory_fts_rows r ON r.namespace = ? AND r.fts_rowid = nmg_memory_fts.rowid
       WHERE nmg_memory_fts MATCH ? AND r.key GLOB 'memory:*'
       ORDER BY rank LIMIT ?`,
    )
    .all(namespace, matchExpr, Math.max(1, Math.floor(limitK))) as Array<{
    id: string;
    score: number;
  }>;
  const hitSlots: number[] = [];
  const hitScores: number[] = [];
  for (const r of rows) {
    const slot = slotById.get(r.id);
    if (slot === undefined || slot >= rowCount) continue;
    const positive = Number.isFinite(r.score) && r.score > 0 ? r.score : 0;
    if (positive > 0) {
      hitSlots.push(slot);
      hitScores.push(positive);
    }
  }
  return {
    slots: Int32Array.from(hitSlots),
    scores: Float32Array.from(hitScores),
    hitCount: hitSlots.length,
  };
}

/**
 * Acquire a coherent first-class `SearchSnapshot` pinning FTS5 lexical reads and
 * DataFusion Arrow vector reads to the exact same transactional revision.
 */
export function openSearchSnapshot(
  db: DatabaseSync,
  projection: DataFusionProjection,
  namespace: string,
  matchExpr: string,
  slotById: ReadonlyMap<string, number>,
  limitK = 512,
): SearchSnapshot {
  const revision = readDataFusionRevision(db, namespace);
  const stats = projection.engine.stats();
  const fts = queryFtsScatterScores(db, namespace, matchExpr, slotById, stats.totalRows, limitK);
  const lexical: LexicalSnapshot = {
    revision,
    ftsTable: "nmg_memory_fts",
    slots: fts.slots,
    scores: fts.scores,
    hitCount: fts.hitCount,
  };
  return {
    revision,
    projectionId: projection.projectionId,
    lexical,
    vectors: {
      revision,
      dims: stats.dims,
      mrlPrefixDim: stats.mrlPrefixDim,
      partitionCount: stats.partitionCount,
      rowCount: stats.totalRows,
    },
  };
}
