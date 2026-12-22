import type { DataFusionFallbackObserver, DataFusionProjection } from "./datafusion-backend.ts";

export type DataFusionTrackMode = "off" | "shadow" | "primary";

export interface RankedVectorHit {
  readonly id: string;
  readonly score: number;
}

export interface DualTrackShadowTelemetry {
  readonly queryShape: string;
  readonly revision: bigint;
  readonly parityRatio: number;
  readonly maxScoreDiff: number;
  readonly legacyMs: number;
  readonly datafusionMs: number;
  readonly usedFallback: boolean;
}

export type DualTrackShadowObserver = (event: DualTrackShadowTelemetry) => void;

export interface DataFusionDualTrackOptions {
  readonly mode?: DataFusionTrackMode;
  readonly projection?: DataFusionProjection | null;
  readonly batchThreshold?: number;
  readonly onShadowTelemetry?: DualTrackShadowObserver;
  readonly onFallback?: DataFusionFallbackObserver;
}

function compareTopKParity(
  baseline: readonly RankedVectorHit[],
  candidate: readonly RankedVectorHit[],
): { parityRatio: number; maxScoreDiff: number } {
  const k = Math.max(baseline.length, candidate.length);
  if (k === 0) return { parityRatio: 1, maxScoreDiff: 0 };
  const baseMap = new Map<string, number>();
  for (const hit of baseline) baseMap.set(hit.id, hit.score);
  let overlap = 0;
  let maxScoreDiff = 0;
  for (const hit of candidate) {
    const baseScore = baseMap.get(hit.id);
    if (baseScore === undefined) continue;
    overlap += 1;
    const diff = Math.abs(hit.score - baseScore);
    if (diff > maxScoreDiff) maxScoreDiff = diff;
  }
  return { parityRatio: overlap / k, maxScoreDiff };
}

function packQueryMatrix(queries: readonly Float32Array[]): Float32Array {
  const dims = queries[0]!.length;
  const mat = new Float32Array(queries.length * dims);
  for (let i = 0; i < queries.length; i++) mat.set(queries[i]!, i * dims);
  return mat;
}

function mapCollectHits(res: {
  id?: string[];
  extraF64: Array<{ name: string; values: Float64Array }>;
}): RankedVectorHit[] {
  const ids = res.id ?? [];
  const simCol = res.extraF64.find((c) => c.name === "sim")?.values;
  const hits: RankedVectorHit[] = new Array(ids.length);
  for (let i = 0; i < ids.length; i++) {
    hits[i] = { id: ids[i]!, score: simCol?.[i] ?? 0 };
  }
  return hits;
}

function averageParity(
  baselineBatch: readonly (readonly RankedVectorHit[])[],
  candidateBatch: readonly (readonly RankedVectorHit[])[],
): { parityRatio: number; maxScoreDiff: number } {
  const count = baselineBatch.length;
  if (count === 0) return { parityRatio: 1, maxScoreDiff: 0 };
  let sumRatio = 0;
  let maxDiff = 0;
  for (let i = 0; i < count; i++) {
    const p = compareTopKParity(baselineBatch[i]!, candidateBatch[i] ?? []);
    sumRatio += p.parityRatio;
    if (p.maxScoreDiff > maxDiff) maxDiff = p.maxScoreDiff;
  }
  return { parityRatio: sumRatio / count, maxScoreDiff: maxDiff };
}

/**
 * Opt-in dual-track bridge decoupling callers from DataFusion availability and rollout mode.
 * - `off` (default): always runs the legacy path untouched.
 * - `shadow`: runs legacy authoritatively and compares DataFusion parity/latency without failing.
 * - `primary`: runs DataFusion and falls back whole-stage to legacy with structured telemetry.
 */
export class DataFusionDualTrackBridge {
  readonly mode: DataFusionTrackMode;
  readonly projection: DataFusionProjection | null;
  readonly batchThreshold: number;
  private readonly onShadowTelemetry?: DualTrackShadowObserver;
  private readonly onFallback?: DataFusionFallbackObserver;

  constructor(options: DataFusionDualTrackOptions = {}) {
    this.mode = options.mode ?? "off";
    this.projection = options.projection ?? null;
    this.batchThreshold = Math.max(1, options.batchThreshold ?? 4);
    this.onShadowTelemetry = options.onShadowTelemetry;
    this.onFallback = options.onFallback;
  }

  /**
   * Search a batch of vector queries. When DataFusion runs and `queries.length >= batchThreshold`
   * (default 4), routes through Rust-side `batchVectorTopK` (`SharedScan` GEMM path).
   */
  async searchBatchVectors(
    queries: readonly Float32Array[],
    topK: number,
    legacy: () => Promise<RankedVectorHit[][]>,
    options: { exactRevision?: number; minRevision?: number; signal?: AbortSignal } = {},
  ): Promise<RankedVectorHit[][]> {
    if (queries.length === 0) return [];
    if (this.mode === "off" || !this.projection) return legacy();
    const rev = BigInt(options.exactRevision ?? options.minRevision ?? 0);
    const shape = queries.length >= this.batchThreshold ? "batch_vector_topk" : "single_vec_dot";
    if (this.mode === "primary") {
      return this.runPrimary(queries, topK, legacy, rev, shape, options);
    }
    return this.runShadow(queries, topK, legacy, rev, shape, options);
  }

  private async runDataFusionBatch(
    queries: readonly Float32Array[],
    topK: number,
    options: { exactRevision?: number; minRevision?: number; signal?: AbortSignal },
  ): Promise<RankedVectorHit[][]> {
    const proj = this.projection!;
    const snapOpts = { exactRevision: options.exactRevision, minRevision: options.minRevision };
    if (queries.length >= this.batchThreshold) {
      const mat = packQueryMatrix(queries);
      const batch = await proj.batchVectorTopK(mat, queries.length, topK, snapOpts, options.signal);
      return batch.map((entry) =>
        entry.ids.map((id, idx) => ({ id, score: entry.scores[idx] ?? 0 })),
      );
    }
    const results: RankedVectorHit[][] = [];
    for (const q of queries) {
      const collected = (await proj.execute(
        snapOpts,
        (root, df, p) =>
          root
            .withColumn("sim", p.vecDot(q))
            .select([df.dfCol("id"), df.dfCol("sim")])
            .sort([df.dfCol("sim"), df.dfCol("id")], [true, false])
            .limit(topK),
        options.signal,
      )) as { id?: string[]; extraF64: Array<{ name: string; values: Float64Array }> };
      results.push(mapCollectHits(collected));
    }
    return results;
  }

  private async runPrimary(
    queries: readonly Float32Array[],
    topK: number,
    legacy: () => Promise<RankedVectorHit[][]>,
    revision: bigint,
    queryShape: string,
    options: { exactRevision?: number; minRevision?: number; signal?: AbortSignal },
  ): Promise<RankedVectorHit[][]> {
    try {
      return await this.runDataFusionBatch(queries, topK, options);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.onFallback?.({ reason, revision, queryShape });
      this.projection?.onFallback?.({ reason, revision, queryShape });
      return legacy();
    }
  }

  private async runShadow(
    queries: readonly Float32Array[],
    topK: number,
    legacy: () => Promise<RankedVectorHit[][]>,
    revision: bigint,
    queryShape: string,
    options: { exactRevision?: number; minRevision?: number; signal?: AbortSignal },
  ): Promise<RankedVectorHit[][]> {
    const tLeg = performance.now();
    const legPromise = legacy().then((value) => ({
      value,
      ms: performance.now() - tLeg,
    }));
    const tDf = performance.now();
    const dfPromise = this.runDataFusionBatch(queries, topK, options)
      .then((value) => ({ ok: true as const, value, ms: performance.now() - tDf }))
      .catch(() => ({
        ok: false as const,
        value: [] as RankedVectorHit[][],
        ms: performance.now() - tDf,
      }));
    const [legRes, dfRes] = await Promise.all([legPromise, dfPromise]);
    const parity = dfRes.ok
      ? averageParity(legRes.value, dfRes.value)
      : { parityRatio: 0, maxScoreDiff: 0 };
    this.onShadowTelemetry?.({
      queryShape,
      revision,
      parityRatio: parity.parityRatio,
      maxScoreDiff: parity.maxScoreDiff,
      legacyMs: legRes.ms,
      datafusionMs: dfRes.ms,
      usedFallback: !dfRes.ok,
    });
    return legRes.value;
  }
}
