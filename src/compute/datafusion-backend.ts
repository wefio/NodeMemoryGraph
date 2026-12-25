import { createRequire } from "node:module";
import { cpus } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

/** Structured telemetry emitted whenever DataFusion falls back to the legacy path. */
export interface DataFusionFallbackEvent {
  readonly reason: string;
  readonly revision: bigint;
  readonly queryShape: string;
}

export type DataFusionFallbackObserver = (event: DataFusionFallbackEvent) => void;

export interface LexicalSnapshot {
  readonly revision: bigint;
  readonly ftsTable: "nmg_memory_fts";
  /** Sparse parallel arrays of non-zero lexical hits (e.g. 12 hits = 96 bytes). */
  readonly slots?: Int32Array;
  readonly scores?: Float32Array;
  readonly hitCount: number;
}

export interface VectorSnapshot {
  readonly revision: bigint;
  readonly dims: number;
  readonly mrlPrefixDim?: number;
  readonly partitionCount: number;
  readonly rowCount: number;
}

/** First-class snapshot binding both SQLite FTS5 lexical reads and Arrow vector reads. */
export interface SearchSnapshot {
  readonly revision: bigint;
  readonly projectionId: bigint;
  readonly lexical: LexicalSnapshot;
  readonly vectors: VectorSnapshot;
}

export interface DfTimingBreakdown {
  readonly tsBuildMs: number;
  readonly planBuildMs: number;
  readonly optimizeMs: number;
  readonly physicalPlanMs: number;
  readonly executeMs: number;
}

export interface DfExplainOutput {
  readonly operators: string[];
  readonly hasSortExec: boolean;
  readonly hasRepartitionExec: boolean;
  readonly formatted: string;
}

export interface DfExtraF64Column {
  readonly name: string;
  readonly values: Float64Array;
}

export interface DfBatchScoresColumn {
  readonly name: string;
  readonly queryCount: number;
  readonly values: Float64Array;
}

export interface DfCollectResult {
  readonly rowCount: number;
  readonly slot?: Int32Array;
  readonly id?: string[];
  readonly sessionId?: string[];
  readonly turnOrd?: Int32Array;
  readonly tsMs?: number[];
  readonly extraF64: DfExtraF64Column[];
  readonly batchScores: DfBatchScoresColumn[];
  readonly timing: DfTimingBreakdown;
}

export interface DfWindowSpec {
  readonly func: "lag" | "lead" | "max" | "min" | "sum" | "avg";
  readonly offset?: number;
  readonly partitionBy: string[];
  readonly orderBy: string[];
  readonly orderDesc?: boolean[];
  readonly frameUnits?: "rows" | "range";
  readonly frameStart?: number | null;
  readonly frameEnd?: number | null;
}

export interface DfExprHandle {
  add(other: DfExprHandle): DfExprHandle;
  sub(other: DfExprHandle): DfExprHandle;
  mul(other: DfExprHandle): DfExprHandle;
  div(other: DfExprHandle): DfExprHandle;
  neg(): DfExprHandle;
  pow(exponent: DfExprHandle): DfExprHandle;
  eq(other: DfExprHandle): DfExprHandle;
  ne(other: DfExprHandle): DfExprHandle;
  gt(other: DfExprHandle): DfExprHandle;
  ge(other: DfExprHandle): DfExprHandle;
  lt(other: DfExprHandle): DfExprHandle;
  le(other: DfExprHandle): DfExprHandle;
  and(other: DfExprHandle): DfExprHandle;
  or(other: DfExprHandle): DfExprHandle;
  not(): DfExprHandle;
  exp(): DfExprHandle;
  log(): DfExprHandle;
  sqrt(): DfExprHandle;
  abs(): DfExprHandle;
  fillNull(fallback: DfExprHandle): DfExprHandle;
  cast(targetType: "f64" | "f32" | "i64" | "i32" | "bool" | "utf8"): DfExprHandle;
  clip(lo: number, hi: number): DfExprHandle;
  alias(name: string): DfExprHandle;
}

export interface DfSlotScores {
  raw: Float64Array;
  white?: Float64Array;
}

export interface DfPlanHandle {
  collectSlotScores(whiteBias?: number): Promise<DfSlotScores>;
  filter(predicate: DfExprHandle): DfPlanHandle;
  withColumn(name: string, expr: DfExprHandle): DfPlanHandle;
  withWhiteInvNorm(name: string): DfPlanHandle;
  select(exprs: DfExprHandle[]): DfPlanHandle;
  join(
    right: DfPlanHandle,
    leftKeys: string[],
    rightKeys: string[],
    joinType: "inner" | "left" | "right" | "semi" | "anti",
  ): DfPlanHandle;
  groupBy(keys: DfExprHandle[], aggs: DfExprHandle[]): DfPlanHandle;
  sort(exprs: DfExprHandle[], desc: boolean[]): DfPlanHandle;
  limit(n: number): DfPlanHandle;
  explain(): Promise<DfExplainOutput>;
  releaseSnapshot(): void;
  collect(): Promise<DfCollectResult>;
}

export interface DfCancelHandle {
  cancel(): void;
  isCancelled(): boolean;
}

export interface DfRowBatchInput {
  readonly ids: string[];
  readonly sessionIds: string[];
  readonly turnOrds: Int32Array;
  readonly tsMs: Float64Array;
  readonly speakers: string[];
  readonly lex: Float64Array;
  readonly vectors: Float32Array;
}

export interface DfEngineStats {
  readonly latestRevision: number;
  readonly totalRows: number;
  readonly deletedRows: number;
  readonly partitionCount: number;
  readonly growingRows: number;
  readonly isSplitMrl: boolean;
  readonly dims: number;
  readonly mrlPrefixDim?: number;
  readonly retainedRevisions: number;
}

export interface DfCompactResult {
  readonly compactedPartitions: number[];
  readonly newRevision: number;
  readonly reclaimedTombstones: number;
}

export interface DfBatchQueryTopK {
  readonly ids: string[];
  readonly slots: Int32Array;
  readonly scores: Float64Array;
}

export interface DfWhiteningQueryResult {
  readonly qWhite: Float32Array;
  readonly qWhiteDotMu: number;
}

export interface DfEngineHandle {
  beginLoad(revision?: number): void;
  appendLoadChunk(input: DfRowBatchInput): number;
  finishLoad(): number;
  loadSealed(input: DfRowBatchInput, revision?: number): number;
  applyDelta(input: DfRowBatchInput, revision?: number): number;
  deleteIds(ids: string[], addToForgetFence: boolean, revision?: number): number;
  compact(force?: boolean, revision?: number, maxPartitions?: number): DfCompactResult;
  batchVectorTopK(
    queryMatrix: Float32Array,
    queryCount: number,
    topK: number,
    options?: { exactRevision?: number; minRevision?: number },
    cancelHandle?: DfCancelHandle,
  ): Promise<DfBatchQueryTopK[]>;
  snapshot(
    options?: { exactRevision?: number; minRevision?: number },
    cancelHandle?: DfCancelHandle,
  ): DfPlanHandle;
  whitenQuery(
    query: Float32Array,
    options?: { exactRevision?: number; minRevision?: number },
  ): DfWhiteningQueryResult | null;
  getVectorsByIds(
    ids: string[],
    options?: { exactRevision?: number; minRevision?: number },
  ): Array<Float32Array | null>;
  scoreQueryForIds(
    query: Float32Array,
    ids: string[],
    options?: { exactRevision?: number; minRevision?: number },
    normalizeRows?: boolean,
  ): Float64Array;
  scoreQueryForSlots(query: Float32Array, slots: Int32Array, revision: number): Float64Array;
  feedbackMean(
    slots: Int32Array,
    next: Int32Array,
    threshold: number,
    bits: Uint8Array,
    revision: number,
  ): Float64Array | null;
  feedbackMax(
    slots: Int32Array,
    queries: Float32Array,
    offsets: Float64Array,
    sessions: Uint32Array,
    out: Float64Array,
    revision: number,
    rocchio?: Float32Array,
  ): boolean;
  resolveSlots(ids: readonly string[], revision: number): Int32Array;
  residentVectorBytes(): number;
  releaseResident(): void;
  stats(): DfEngineStats;
}

export interface DataFusionNativeModule {
  dfCol(name: string): DfExprHandle;
  dfLitF64(value: number): DfExprHandle;
  dfLitI64(value: number): DfExprHandle;
  dfLitI32(value: number): DfExprHandle;
  dfLitStr(value: string): DfExprHandle;
  dfLitBool(value: boolean): DfExprHandle;
  dfWhen(cond: DfExprHandle, thenExpr: DfExprHandle, elseExpr: DfExprHandle): DfExprHandle;
  dfCoalesce(exprs: DfExprHandle[]): DfExprHandle;
  dfAgg(kind: "max" | "min" | "sum" | "avg" | "count", expr: DfExprHandle): DfExprHandle;
  dfWindow(expr: DfExprHandle, spec: DfWindowSpec): DfExprHandle;
  dfVecDot(query: Float32Array, isSplitMrl: boolean): DfExprHandle;
  dfVecDotBatch(queryMatrix: Float32Array, queryCount: number, isSplitMrl: boolean): DfExprHandle;
  dfFtsScatter(slots: Int32Array, scores: Float32Array): DfExprHandle;
  computeTopologyColumns?(
    columns: Float64Array[],
    prefixLen: number,
  ): { rrf2: Float64Array; topoBRank: Float64Array; topoBTidf: Float64Array };
  NmgEngine: new (config: {
    dims: number;
    mrlPrefixDim?: number;
    partitionCount: number;
    memoryLimitMb?: number;
    spillDir?: string;
    maxRetainedRevisions?: number;
  }) => DfEngineHandle;
  DfCancelHandle: new () => DfCancelHandle;
}

let cachedNative: DataFusionNativeModule | null | undefined;

function defaultAddonCandidates(): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  const nativeDir = resolve(here, "../../native/nmg-datafusion");
  const candidates: string[] = [];
  const envPath = process.env.NMG_DATAFUSION_ADDON_PATH;
  if (envPath) candidates.push(envPath);
  candidates.push(resolve(nativeDir, `nmg-datafusion.${process.platform}-${process.arch}.node`));
  candidates.push(resolve(nativeDir, "nmg_datafusion.node"));
  return candidates;
}

/**
 * Lazily load the optional `nmg-datafusion` native addon.
 * Checks `NMG_DATAFUSION_ADDON_PATH`, platform-suffixed prebuilt `.node`, and local dev `.node`.
 * Returns `null` when unavailable so callers can cleanly fall back whole-stage.
 */
export function loadDataFusionNative(
  options: {
    addonPath?: string;
    forceReload?: boolean;
    observer?: DataFusionFallbackObserver;
  } = {},
): DataFusionNativeModule | null {
  if (!options.forceReload && !options.addonPath && cachedNative !== undefined) {
    return cachedNative;
  }
  const req = createRequire(import.meta.url);
  const targets = options.addonPath ? [options.addonPath] : defaultAddonCandidates();
  let lastError: unknown;
  for (const target of targets) {
    try {
      const mod = req(target) as DataFusionNativeModule;
      if (!options.addonPath) cachedNative = mod;
      return mod;
    } catch (err) {
      lastError = err;
    }
  }
  const reason = lastError instanceof Error ? lastError.message : String(lastError);
  options.observer?.({ reason: `addon_load_failed:${reason}`, revision: 0n, queryShape: "init" });
  if (!options.addonPath) cachedNative = null;
  return null;
}

/** Return the native parallel topology kernel when the addon is available. */
export function getNativeTopologyColumns(): DataFusionNativeModule["computeTopologyColumns"] {
  const mod = cachedNative !== undefined ? cachedNative : loadDataFusionNative();
  return mod?.computeTopologyColumns;
}

/** Resolve fixed physical partition count decoupled from runtime admission concurrency. */
export function resolvePhysicalPartitionCount(requested?: number): number {
  if (requested !== undefined && Number.isInteger(requested) && requested > 0) {
    return requested;
  }
  const detected = cpus().length || 4;
  return Math.max(1, Math.min(detected, 8));
}

/** Resolve normalized MRL prefix dimension solely from adapter capability metadata. */
export function resolveMrlPrefixDim(dims: number, mrlPrefixDim?: number): number | undefined {
  if (mrlPrefixDim === undefined || !Number.isInteger(mrlPrefixDim)) return undefined;
  return mrlPrefixDim > 0 && mrlPrefixDim < dims ? mrlPrefixDim : undefined;
}

/**
 * Admission concurrency semaphore keeping heavy DataFusion queries bounded
 * without changing fixed physical partition count.
 */
export class DataFusionAdmissionGate {
  private active = 0;
  private readonly maxConcurrent: number;
  private readonly waiters: Array<() => void> = [];

  constructor(maxConcurrent = 16) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
  }

  get inFlight(): number {
    return this.active;
  }

  get queued(): number {
    return this.waiters.length;
  }

  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.acquire(signal);
    try {
      return await task();
    } finally {
      this.release();
    }
  }

  private acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new Error("query aborted before admission"));
    }
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.waiters.indexOf(grant);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(signal!.reason ?? new Error("query aborted while queued"));
      };
      const grant = () => {
        signal?.removeEventListener("abort", onAbort);
        this.active += 1;
        resolve();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(grant);
    });
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiters.shift();
    if (next) next();
  }
}

export interface DataFusionProjectionOptions {
  readonly dims: number;
  readonly mrlPrefixDim?: number;
  readonly partitionCount?: number;
  readonly memoryLimitMb?: number;
  readonly spillDir?: string;
  readonly maxRetainedRevisions?: number;
  readonly maxConcurrent?: number;
  readonly native?: DataFusionNativeModule;
  readonly onFallback?: DataFusionFallbackObserver;
}

/**
 * High-level TS wrapper around `NmgEngine` providing direct `LogicalPlanBuilder` / `Expr`
 * composition, MVCC snapshot handles, admission control, AbortSignal cancellation,
 * and telemetry-instrumented whole-stage fallback.
 */
export class DataFusionProjection {
  readonly native: DataFusionNativeModule;
  readonly engine: DfEngineHandle;
  readonly dims: number;
  readonly mrlPrefixDim?: number;
  readonly isSplitMrl: boolean;
  readonly partitionCount: number;
  readonly admission: DataFusionAdmissionGate;
  readonly onFallback?: DataFusionFallbackObserver;
  readonly projectionId: bigint;
  private static nextProjectionId = 1n;

  constructor(options: DataFusionProjectionOptions) {
    const mod = options.native ?? loadDataFusionNative({ observer: options.onFallback });
    if (!mod) {
      throw new Error("nmg-datafusion native addon is unavailable");
    }
    this.native = mod;
    this.dims = options.dims;
    this.mrlPrefixDim = resolveMrlPrefixDim(options.dims, options.mrlPrefixDim);
    this.isSplitMrl = this.mrlPrefixDim !== undefined;
    this.partitionCount = resolvePhysicalPartitionCount(options.partitionCount);
    this.admission = new DataFusionAdmissionGate(options.maxConcurrent ?? 16);
    this.onFallback = options.onFallback;
    this.projectionId = DataFusionProjection.nextProjectionId++;
    this.engine = new mod.NmgEngine({
      dims: this.dims,
      mrlPrefixDim: this.mrlPrefixDim,
      partitionCount: this.partitionCount,
      memoryLimitMb: options.memoryLimitMb,
      spillDir: options.spillDir,
      maxRetainedRevisions: options.maxRetainedRevisions,
    });
  }

  /** Build a `vecDot` expression automatically respecting this projection's `mrlPrefixDim` layout. */
  vecDot(query: Float32Array): DfExprHandle {
    return this.native.dfVecDot(query, this.isSplitMrl);
  }

  /** Build a GEMM-style batched `vecDotBatch` expression for `SharedScan`. */
  vecDotBatch(queryMatrix: Float32Array, queryCount: number): DfExprHandle {
    return this.native.dfVecDotBatch(queryMatrix, queryCount, this.isSplitMrl);
  }

  /** Build a sparse BM25 scatter expression from parallel `(slots, scores)` hit arrays. */
  ftsScatter(slots: Int32Array, scores: Float32Array): DfExprHandle {
    return this.native.dfFtsScatter(slots, scores);
  }

  /**
   * Run a single-pass parallel GEMM-style batched vector search with Rust-side per-query
   * Top-K heaps so only `queryCount * topK` rows cross N-API.
   */
  async batchVectorTopK(
    queryMatrix: Float32Array,
    queryCount: number,
    topK: number,
    snapshotOpts?: { exactRevision?: number; minRevision?: number },
    signal?: AbortSignal,
  ): Promise<DfBatchQueryTopK[]> {
    return this.admission.run(async () => {
      const cancelHandle = new this.native.DfCancelHandle();
      const onAbort = () => cancelHandle.cancel();
      if (signal?.aborted) {
        cancelHandle.cancel();
        throw signal.reason ?? new Error("query cancelled");
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        return await this.engine.batchVectorTopK(
          queryMatrix,
          queryCount,
          topK,
          snapshotOpts,
          cancelHandle,
        );
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    }, signal);
  }

  /**
   * Execute a plan built with `LogicalPlanBuilder` under admission control and
   * cooperative `AbortSignal` cancellation. Plans derived from the supplied root
   * expire on return. Use engine.snapshot() for an independently owned plan.
   */
  async execute<T>(
    snapshotOpts: { exactRevision?: number; minRevision?: number } | undefined,
    build: (
      plan: DfPlanHandle,
      df: DataFusionNativeModule,
      proj: DataFusionProjection,
    ) => DfPlanHandle,
    signal?: AbortSignal,
    mapResult?: (res: DfCollectResult) => T,
  ): Promise<T | DfCollectResult> {
    return this.withPlan(
      snapshotOpts,
      build,
      async (plan) => {
        const res = await plan.collect();
        return mapResult ? mapResult(res) : res;
      },
      signal,
    );
  }

  async withPlan<T>(
    snapshotOpts: { exactRevision?: number; minRevision?: number } | undefined,
    build: (
      plan: DfPlanHandle,
      df: DataFusionNativeModule,
      proj: DataFusionProjection,
    ) => DfPlanHandle,
    consume: (plan: DfPlanHandle) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.admission.run(async () => {
      const cancelHandle = new this.native.DfCancelHandle();
      const onAbort = () => cancelHandle.cancel();
      if (signal?.aborted) {
        cancelHandle.cancel();
        throw signal.reason ?? new Error("query cancelled");
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const root = this.engine.snapshot(snapshotOpts, cancelHandle);
        try {
          const plan = build(root, this.native, this);
          return await consume(plan);
        } finally {
          root.releaseSnapshot();
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    }, signal);
  }

  /**
   * Run a DataFusion query with whole-stage fallback and structured telemetry.
   */
  async executeWithFallback<T>(
    queryShape: string,
    revision: bigint,
    primary: () => Promise<T>,
    fallback: () => Promise<T>,
  ): Promise<{ value: T; usedFallback: boolean }> {
    try {
      return { value: await primary(), usedFallback: false };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.onFallback?.({ reason, revision, queryShape });
      return { value: await fallback(), usedFallback: true };
    }
  }
}

/**
 * Convenience helper to try constructing a DataFusionProjection.
 * Returns `null` (and emits telemetry) when the native addon is unavailable.
 */
export function tryCreateDataFusionProjection(
  options: DataFusionProjectionOptions,
): DataFusionProjection | null {
  const native = options.native ?? loadDataFusionNative({ observer: options.onFallback });
  if (!native) return null;
  try {
    return new DataFusionProjection({ ...options, native });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    options.onFallback?.({ reason: `init_failed:${reason}`, revision: 0n, queryShape: "init" });
    return null;
  }
}

/**
 * Select the highest-scoring Top-K rows per query from a flat `vecDotBatch` result matrix.
 * Preserves deterministic `id ASC` tie-breaking.
 */
export function extractTopKPerQuery(
  ids: readonly string[],
  flatScores: Float64Array,
  queryCount: number,
  k: number,
): Array<Array<{ id: string; score: number }>> {
  const rows = ids.length;
  const limit = Math.min(k, rows);
  const out: Array<Array<{ id: string; score: number }>> = Array.from(
    { length: queryCount },
    () => [],
  );
  for (let q = 0; q < queryCount; q++) {
    const scored: Array<{ id: string; score: number }> = new Array(rows);
    for (let r = 0; r < rows; r++) {
      scored[r] = { id: ids[r]!, score: flatScores[r * queryCount + q]! };
    }
    scored.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    out[q] = scored.slice(0, limit);
  }
  return out;
}
