import { reserveReadWorkspace } from "../../compute/runtime/scheduler.ts";
import type { DatabaseSync } from "node:sqlite";
import type { EvaluationTrace } from "../../compute/evaluation-timing.ts";
import {
  tryCreateDataFusionProjection,
  type DataFusionFallbackEvent,
  type DataFusionProjection,
} from "../../compute/datafusion-backend.ts";
import {
  bumpDataFusionRevision,
  loadProjectionFromSqlite,
  readDataFusionRevision,
  rowsToDfBatchInput,
  type SqliteVectorRow,
} from "../../compute/datafusion-sqlite.ts";
import { SIMD_MIN_DIMENSIONS } from "../../compute/vector-kernels.ts";
import type { DataFusionVectorAccess } from "../../engine/operators/rerank-types.ts";
import type { MemoryVectorDocument, MemoryVectorQuery } from "../backend.ts";

export type DataFusionRuntimeMode = "auto" | "off" | "shadow" | "primary";

export interface DataFusionRuntimeConfig {
  readonly mode: DataFusionRuntimeMode;
  readonly minRows: number;
  readonly mrlPrefixDim?: number;
}

export interface DataFusionShadowStats {
  readonly model: string;
  readonly candidateCount: number;
  readonly parityRatio: number;
  readonly maxScoreDiff: number;
  readonly legacyMs: number;
  readonly datafusionMs: number;
}

const DEFAULT_AUTO_MIN_ROWS = 2000;

function parseMode(raw?: string): DataFusionRuntimeMode {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "off" || normalized === "shadow" || normalized === "primary") {
    return normalized;
  }
  return "auto";
}

function parsePositiveInt(raw?: string): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** Resolve DataFusion runtime mode and thresholds from environment variables. */
export function resolveDataFusionRuntimeMode(
  env: NodeJS.ProcessEnv = process.env,
): DataFusionRuntimeConfig {
  const mode = parseMode(env.NMG_DATAFUSION_MODE);
  const defaultMin = mode === "auto" ? DEFAULT_AUTO_MIN_ROWS : 1;
  return {
    mode,
    minRows: parsePositiveInt(env.NMG_DATAFUSION_MIN_ROWS) ?? defaultMin,
    mrlPrefixDim: parsePositiveInt(env.NMG_EMBED_MRL_PREFIX_DIM),
  };
}

function normalizeUnitF32(vec: readonly number[] | Float32Array): Float32Array {
  const out = new Float32Array(vec.length);
  let n2 = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]!;
    out[i] = v;
    n2 += v * v;
  }
  const inv = n2 > 0 ? 1 / Math.sqrt(n2) : 0;
  if (inv > 0 && Math.abs(inv - 1) > 1e-6) {
    for (let i = 0; i < out.length; i++) out[i]! *= inv;
  }
  return out;
}

function hasChunkVectors(db: DatabaseSync, namespace: string, model: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM nmg_memory_vector_chunks WHERE namespace=? AND model=? LIMIT 1")
    .get(namespace, model);
  return row !== undefined;
}

function countPrimaryVectors(
  db: DatabaseSync,
  namespace: string,
  model: string,
  dimensions: number,
): number {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS n FROM nmg_memory_vectors WHERE namespace=? AND model=? AND dimensions=?",
    )
    .get(namespace, model, dimensions) as { n: number | bigint };
  return Number(row.n);
}

function dbStamp(db: DatabaseSync): { version: number; changes: number } {
  const version = Number(db.prepare("PRAGMA data_version").get()!.data_version);
  const changes = Number(db.prepare("SELECT total_changes() AS n").get()!.n);
  return { version, changes };
}

function compareTopParity(
  baseline: Map<string, number>,
  candidate: ScoreLookup,
  ids: readonly string[],
  limit = 20,
): { parityRatio: number; maxScoreDiff: number } {
  const rank = (m: ScoreLookup) =>
    ids
      .filter((id) => m.has(id))
      .map((id) => ({ id, score: m.get(id)! }))
      .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, limit);
  const baseTop = rank(baseline);
  const candTop = rank(candidate);
  const k = Math.max(baseTop.length, candTop.length);
  if (k === 0) return { parityRatio: 1, maxScoreDiff: 0 };
  const baseSet = new Set(baseTop.map((x) => x.id));
  let overlap = 0;
  let maxScoreDiff = 0;
  for (const x of candTop) {
    if (baseSet.has(x.id)) overlap += 1;
    const bs = baseline.get(x.id);
    if (bs !== undefined) {
      const diff = Math.abs(x.score - bs);
      if (diff > maxScoreDiff) maxScoreDiff = diff;
    }
  }
  return { parityRatio: overlap / k, maxScoreDiff };
}

type ScoreLookup = Pick<ReadonlyMap<string, number>, "get" | "has">;

function scoreLookup(values: Float64Array, slots: Pick<ScoreLookup, "get">): ScoreLookup {
  function get(id: string) {
    const slot = slots.get(id);
    if (slot === undefined || slot < 0) return undefined;
    const score = values[slot]!;
    return Number.isFinite(score) ? score : undefined;
  }
  return { get, has: (id) => get(id) !== undefined };
}

// An immutable candidate projection can reuse its row-to-slot translation.
// Filtered IDs never share a translation with an unfiltered snapshot.
function alignSlots(
  loaded: LoadedState,
  ids: readonly string[],
  rows?: ReadonlyMap<string, number>,
) {
  const cached = rows && loaded.alignments.get(rows);
  if (cached?.revision === loaded.revision) return cached.slots;
  const slots = loaded.projection.engine.resolveSlots(ids, loaded.revision);
  if (rows) loaded.alignments.set(rows, { revision: loaded.revision, slots });
  return slots;
}

async function runDataFusionScoreQuery(
  loaded: LoadedState,
  ids: readonly string[],
  qUnit: Float32Array,
  rows?: ReadonlyMap<string, number>,
) {
  const revOpts = { exactRevision: loaded.revision };
  const { projection } = loaded;
  const whitened = projection.engine.whitenQuery(qUnit, revOpts);
  const n = projection.engine.stats().totalRows;
  // Reserve the dense output columns and row translation for the read lifetime.
  reserveReadWorkspace(n * (whitened ? 16 : 8) + ids.length * 4);
  const aligned = alignSlots(loaded, ids, rows);
  if (!rows) {
    const index = new Map<string, number>();
    for (let i = 0; i < ids.length; i++) index.set(ids[i]!, i);
    rows = index;
  }
  const result = await projection.withPlan(
    revOpts,
    (root, df, p) => {
      if (!whitened)
        return root.withColumn("sim", p.vecDot(qUnit)).select([df.dfCol("slot"), df.dfCol("sim")]);
      const qPair = new Float32Array(qUnit.length * 2);
      qPair.set(qUnit);
      qPair.set(whitened.qWhite, qUnit.length);
      return root
        .withColumn("pair", p.vecDotBatch(qPair, 2))
        .withWhiteInvNorm("white_inv_norm")
        .select([df.dfCol("slot"), df.dfCol("pair"), df.dfCol("white_inv_norm")]);
    },
    (plan) => plan.collectSlotScores(whitened?.qWhiteDotMu),
  );
  let allAlignedValid = aligned.length === ids.length;
  if (allAlignedValid) {
    for (let i = 0; i < aligned.length; i++) {
      const s = aligned[i]!;
      if (s < 0 || !Number.isFinite(result.raw[s])) {
        allAlignedValid = false;
        break;
      }
    }
  }
  const slots = {
    get(id: string) {
      const row = rows.get(id);
      if (row === undefined) return undefined;
      const slot = aligned[row]!;
      return slot >= 0 && Number.isFinite(result.raw[slot]) ? slot : -1;
    },
  };
  return {
    scores: scoreLookup(result.raw, slots),
    whiteScores: result.white ? scoreLookup(result.white, slots) : undefined,
    rawScores: result.raw,
    alignedSlots: aligned,
    alignedIds: allAlignedValid ? ids : undefined,
    slots,
  };
}

function makeVectorAccess(
  loaded: LoadedState,
  slots: Pick<ScoreLookup, "get">,
  alignedIds?: readonly string[],
  alignedSlots?: Int32Array,
): DataFusionVectorAccess {
  const { engine } = loaded.projection;
  const revision = loaded.revision;
  const rev = { exactRevision: revision };
  const resolveSlots = (ids: readonly string[]) => {
    if (alignedIds && alignedSlots && ids.length === alignedIds.length) {
      let matched = true;
      for (let i = 0; i < ids.length; i++) {
        if (ids[i] !== alignedIds[i]) {
          matched = false;
          break;
        }
      }
      if (matched) return alignedSlots;
    }
    const out = new Int32Array(ids.length);
    for (let i = 0; i < ids.length; i++) out[i] = slots.get(ids[i]!) ?? -1;
    return out;
  };
  return {
    resolveSlots,
    feedbackMean: (order, next, threshold, bits) =>
      engine.feedbackMean(order, next, threshold, bits, revision),
    feedbackMax: (order, queries, offsets, sessions, out, rocchio) =>
      engine.feedbackMax(order, queries, offsets, sessions, out, revision, rocchio),
    getVectorsByIds(ids: readonly string[]): Map<string, Float32Array> {
      const list = [...ids];
      const fetched = engine.getVectorsByIds(list, rev);
      const out = new Map<string, Float32Array>();
      for (let i = 0; i < list.length; i++) {
        const vec = fetched[i];
        if (vec) out.set(list[i]!, vec);
      }
      return out;
    },
    scoreQueryForIds(query: Float32Array, ids: readonly string[]): Float64Array {
      return engine.scoreQueryForSlots(query, resolveSlots(ids), revision);
    },
  };
}

function normalizeSqlRowVector(rawBlob: Uint8Array, dims: number): Uint8Array {
  const bytes = dims * 4;
  if (rawBlob.byteLength < bytes) return rawBlob;
  const view =
    rawBlob.byteOffset % 4 === 0
      ? new Float32Array(rawBlob.buffer, rawBlob.byteOffset, dims)
      : new Float32Array(rawBlob.slice(0, bytes).buffer);
  const unit = normalizeUnitF32(view);
  return new Uint8Array(unit.buffer, unit.byteOffset, unit.byteLength);
}

interface LoadedState {
  db: DatabaseSync;
  version: number;
  changes: number;
  model: string;
  dimensions: number;
  revision: number;
  projection: DataFusionProjection;
  alignments: WeakMap<ReadonlyMap<string, number>, { revision: number; slots: Int32Array }>;
}

function matchesStamp(
  entry: { version: number; changes: number; model: string; dimensions: number } | undefined,
  model: string,
  dimensions: number,
  stamp: { version: number; changes: number },
): boolean {
  return (
    entry !== undefined &&
    entry.model === model &&
    entry.dimensions === dimensions &&
    entry.version === stamp.version &&
    entry.changes === stamp.changes
  );
}

/**
 * Host-wide DataFusion projection coordinator embedded inside `SqliteMemoryVectors`.
 * Gives HTTP, CLI, MCP, Pi, Codex, Antigravity, Magpie, and DSH automatic DataFusion
 * acceleration (with silent whole-stage fallback) from one single layer.
 */
export class SqliteDataFusionCoordinator {
  private readonly writerDb: DatabaseSync;
  private readonly namespace: string;
  private readonly onFallback?: (event: DataFusionFallbackEvent) => void;
  private readonly onShadow?: (stats: DataFusionShadowStats) => void;
  private state?: LoadedState;
  private rejectedStamp?: { version: number; changes: number; model: string; dimensions: number };
  private addonMissing = false;
  private readonly loadedReaders = new WeakSet<DatabaseSync>();

  // The cold vector scan maps SQLite pages that are duplicated by Arrow.
  // Unmap once, after ROLLBACK, without closing the connection used for stamps.
  finishRead(db: DatabaseSync): void {
    if (!this.loadedReaders.delete(db)) return;
    const size = Number(db.prepare("PRAGMA mmap_size").get()?.mmap_size);
    if (size > 0) db.exec(`PRAGMA mmap_size=0; PRAGMA mmap_size=${size}`);
  }

  constructor(
    writerDb: DatabaseSync,
    namespace: string,
    options: {
      onFallback?: (event: DataFusionFallbackEvent) => void;
      onShadow?: (stats: DataFusionShadowStats) => void;
    } = {},
  ) {
    this.writerDb = writerDb;
    this.namespace = namespace;
    this.onFallback = options.onFallback;
    this.onShadow = options.onShadow;
  }

  /** Fast check used before branching into async scoring inside `allHybridCandidatesAsync`. */
  isActive(db: DatabaseSync, model: string, dimensions: number): boolean {
    if (this.addonMissing || dimensions < SIMD_MIN_DIMENSIONS) return false;
    const cfg = resolveDataFusionRuntimeMode();
    if (cfg.mode === "off") return false;
    if (db === this.writerDb && db.isTransaction !== false) return false;
    const stamp = dbStamp(db);
    if (this.state?.db === db && matchesStamp(this.state, model, dimensions, stamp)) return true;
    if (matchesStamp(this.rejectedStamp, model, dimensions, stamp)) return false;
    if (countPrimaryVectors(db, this.namespace, model, dimensions) < cfg.minRows) {
      this.rejectedStamp = { ...stamp, model, dimensions };
      return false;
    }
    return true;
  }

  residentBytes(): number {
    return this.state?.projection.engine.residentVectorBytes() ?? 0;
  }

  // Only budget eviction and close guarantee an idle owner. Ordinary stamp
  // invalidation may race a pinned reader, which must keep its snapshot.
  releaseResident(): void {
    const state = this.state;
    this.invalidate();
    state?.projection.engine.releaseResident();
  }

  invalidate(): void {
    this.state = undefined;
    this.rejectedStamp = undefined;
  }

  /** Synchronize incremental writes into the live DataFusion projection (or invalidate on chunks). */
  syncAfterSave(
    db: DatabaseSync,
    indexId: string,
    dimensions: number,
    documents: readonly MemoryVectorDocument[],
    vectors: readonly (number[] | Float32Array)[],
  ): void {
    const cur = this.state;
    if (!cur || cur.model !== indexId || cur.dimensions !== dimensions) {
      this.rejectedStamp = undefined;
      return;
    }
    if (documents.some((d) => d.chunkIndex !== undefined)) {
      this.invalidate();
      return;
    }
    try {
      const nextRev = bumpDataFusionRevision(db, this.namespace);
      const rows: SqliteVectorRow[] = documents.map((doc, i) => {
        const unit = normalizeUnitF32(vectors[i]!);
        const buf = new Uint8Array(unit.buffer, unit.byteOffset, unit.byteLength);
        return {
          id: doc.id,
          sessionId: doc.id,
          turnOrd: i,
          tsMs: Date.now(),
          speaker: "",
          lex: 0,
          vector: buf,
        };
      });
      const input = rowsToDfBatchInput(rows, dimensions);
      cur.projection.engine.applyDelta(input, Number(nextRev));
      const stamp = dbStamp(db);
      cur.version = stamp.version;
      cur.changes = stamp.changes;
      cur.revision = Number(nextRev);
    } catch {
      this.invalidate();
    }
  }

  /** Immediately hide forgotten/deleted records across old and new snapshots via `forgetFence`. */
  syncAfterDelete(memoryId: string): void {
    const cur = this.state;
    if (!cur) {
      this.rejectedStamp = undefined;
      return;
    }
    try {
      const nextRev = bumpDataFusionRevision(this.writerDb, this.namespace);
      cur.projection.engine.deleteIds([memoryId], true, Number(nextRev));
      const stamp = dbStamp(this.writerDb);
      cur.version = stamp.version;
      cur.changes = stamp.changes;
      cur.revision = Number(nextRev);
    } catch {
      this.invalidate();
    }
  }

  /**
   * Score `ids` against `semantic.vector` using DataFusion (`auto`/`primary` or `shadow`),
   * falling back whole-stage to `legacy()` whenever unavailable or on any error.
   */
  async scoreIdsAsync(
    db: DatabaseSync,
    ids: readonly string[],
    semantic: MemoryVectorQuery,
    legacy: () => Map<string, number>,
    trace?: EvaluationTrace,
    rows?: ReadonlyMap<string, number>,
  ): Promise<{
    scores: ScoreLookup;
    whiteScores?: ScoreLookup;
    rawScores?: Float64Array;
    alignedSlots?: Int32Array;
    datafusionVectors?: DataFusionVectorAccess;
    usedDataFusion: boolean;
  }> {
    const cfg = resolveDataFusionRuntimeMode();
    if (cfg.mode === "off" || !ids.length) {
      return { scores: legacy(), usedDataFusion: false };
    }
    const loaded = this.ensureLoaded(db, semantic.indexId, semantic.vector.length, cfg);
    if (!loaded) {
      return { scores: legacy(), usedDataFusion: false };
    }
    if (typeof loaded.projection.engine.resolveSlots !== "function") {
      throw new Error("NMG requires the streaming slot addon. Rebuild nmg-datafusion.");
    }
    const qUnit = normalizeUnitF32(semantic.vector);
    // applyDelta mutates LoadedState while an asynchronous collect is in flight.
    const snapshot = { ...loaded };
    const runDf = () => runDataFusionScoreQuery(snapshot, ids, qUnit, rows);

    if (cfg.mode === "shadow") {
      return this.runShadowScore(loaded, semantic.indexId, ids, legacy, runDf);
    }

    try {
      const t0 = performance.now();
      const dfRes = await runDf();
      trace?.("datafusionVectorMs", performance.now() - t0);
      return {
        scores: dfRes.scores,
        ...(dfRes.whiteScores ? { whiteScores: dfRes.whiteScores } : {}),
        rawScores: dfRes.rawScores,
        alignedSlots: dfRes.alignedSlots,
        datafusionVectors: makeVectorAccess(
          snapshot,
          dfRes.slots,
          dfRes.alignedIds,
          dfRes.alignedSlots,
        ),
        usedDataFusion: true,
      };
    } catch (err) {
      this.onFallback?.({
        reason: err instanceof Error ? err.message : String(err),
        revision: BigInt(loaded.revision),
        queryShape: "primary_score_ids",
      });
      return { scores: legacy(), usedDataFusion: false };
    }
  }

  private async runShadowScore(
    loaded: LoadedState,
    model: string,
    ids: readonly string[],
    legacy: () => Map<string, number>,
    runDf: () => Promise<{ scores: ScoreLookup; whiteScores?: ScoreLookup }>,
  ): Promise<{ scores: Map<string, number>; usedDataFusion: boolean }> {
    const tLeg = performance.now();
    const base = legacy();
    const legMs = performance.now() - tLeg;
    const tDf = performance.now();
    try {
      const dfRes = await runDf();
      const dfMs = performance.now() - tDf;
      const parity = compareTopParity(base, dfRes.scores, ids);
      this.onShadow?.({
        model,
        candidateCount: ids.length,
        ...parity,
        legacyMs: legMs,
        datafusionMs: dfMs,
      });
    } catch (err) {
      this.onFallback?.({
        reason: err instanceof Error ? err.message : String(err),
        revision: BigInt(loaded.revision),
        queryShape: "shadow_score_ids",
      });
    }
    return { scores: base, usedDataFusion: false };
  }

  private ensureLoaded(
    db: DatabaseSync,
    model: string,
    dimensions: number,
    cfg: DataFusionRuntimeConfig,
  ): LoadedState | undefined {
    const stamp = dbStamp(db);
    const cur = this.state;
    if (
      cur &&
      cur.model === model &&
      cur.dimensions === dimensions &&
      cur.db === db &&
      cur.version === stamp.version &&
      cur.changes === stamp.changes
    ) {
      return cur;
    }
    const rej = this.rejectedStamp;
    if (
      rej &&
      rej.model === model &&
      rej.dimensions === dimensions &&
      rej.version === stamp.version &&
      rej.changes === stamp.changes
    ) {
      return undefined;
    }
    const rowCount = countPrimaryVectors(db, this.namespace, model, dimensions);
    if (rowCount < cfg.minRows || hasChunkVectors(db, this.namespace, model)) {
      this.rejectedStamp = { ...stamp, model, dimensions };
      return undefined;
    }
    const projection = tryCreateDataFusionProjection({
      dims: dimensions,
      mrlPrefixDim: cfg.mrlPrefixDim,
      onFallback: (e) => {
        if (e.reason.startsWith("addon_load_failed:")) this.addonMissing = true;
        this.onFallback?.(e);
      },
    });
    if (!projection) {
      this.addonMissing = true;
      return undefined;
    }
    this.loadedReaders.add(db);
    const loaded = loadNormalizedFromSqlite(db, projection, this.namespace, model);
    this.rejectedStamp = undefined;
    this.state = {
      db,
      version: stamp.version,
      changes: stamp.changes,
      model,
      dimensions,
      revision: Number(loaded.revision),
      alignments: new WeakMap(),
      projection,
    };
    return this.state;
  }
}

/**
 * Reuse `loadProjectionFromSqlite` when vectors are already unit-normed; otherwise normalize
 * BLOBs in-flight in the same 4,096-row streaming loop so cosine parity matches SQLite exactly.
 */
function loadNormalizedFromSqlite(
  db: DatabaseSync,
  projection: DataFusionProjection,
  namespace: string,
  model: string,
): { revision: bigint; rowCount: number } {
  const sample = db
    .prepare(
      "SELECT vector FROM nmg_memory_vectors WHERE namespace=? AND model=? AND dimensions=? LIMIT 1",
    )
    .get(namespace, model, projection.dims) as { vector: Uint8Array } | undefined;
  if (sample && isApproxUnitBlob(sample.vector, projection.dims)) {
    const res = loadProjectionFromSqlite(db, projection, namespace, model);
    return { revision: res.revision, rowCount: res.rowCount };
  }
  const revision = readDataFusionRevision(db, namespace) || 1n;
  projection.engine.beginLoad(Number(revision));
  const stmt = db.prepare(
    `SELECT v.id AS id, COALESCE(m.source_session_id, m.session_id, v.id) AS session_id,
            COALESCE(m.event_time, m.created_at, 0) AS ts_ms,
            COALESCE(m.source_actor, '') AS speaker, v.vector AS vector
     FROM nmg_memory_vectors v
     LEFT JOIN nmg_memories m ON m.namespace = v.namespace AND m.id = v.id
     WHERE v.namespace = ? AND v.model = ? AND v.dimensions = ?
     ORDER BY session_id ASC, ts_ms ASC, v.id ASC`,
  );
  const chunk: SqliteVectorRow[] = [];
  let rowCount = 0;
  for (const r of stmt.iterate(namespace, model, projection.dims) as Iterable<{
    id: string;
    session_id: string;
    ts_ms: string | number;
    speaker: string;
    vector: Uint8Array;
  }>) {
    chunk.push({
      id: r.id,
      sessionId: String(r.session_id),
      turnOrd: rowCount,
      tsMs: typeof r.ts_ms === "number" ? r.ts_ms : Date.parse(String(r.ts_ms)) || 0,
      speaker: String(r.speaker ?? ""),
      lex: 0,
      vector: normalizeSqlRowVector(r.vector, projection.dims),
    });
    rowCount += 1;
    if (chunk.length >= 4096) {
      projection.engine.appendLoadChunk(rowsToDfBatchInput(chunk, projection.dims));
      chunk.length = 0;
    }
  }
  if (chunk.length > 0) {
    projection.engine.appendLoadChunk(rowsToDfBatchInput(chunk, projection.dims));
  }
  projection.engine.finishLoad();
  return { revision, rowCount };
}

function isApproxUnitBlob(blob: Uint8Array, dims: number): boolean {
  const bytes = dims * 4;
  if (blob.byteLength < bytes) return false;
  const view =
    blob.byteOffset % 4 === 0
      ? new Float32Array(blob.buffer, blob.byteOffset, dims)
      : new Float32Array(blob.slice(0, bytes).buffer);
  let n2 = 0;
  for (let i = 0; i < dims; i++) n2 += view[i]! * view[i]!;
  return Math.abs(n2 - 1) < 1e-3;
}
