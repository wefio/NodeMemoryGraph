import type { ComputeGraphSpec, ComputeOperator } from "../../compute/compute-graph.ts";
import {
  chronoSequencePivotOperator,
  computeConceptPivotDeltas,
  lineagePivotOperator,
  temporalPivotOperator,
  turnPivotOperator,
} from "./bm25f-neighborhoods.ts";
import { fusedBm25 } from "./fused-bm25.ts";
import { computeQueryCoverageFeatures } from "./query-coverage.ts";
import {
  baseScored,
  numParam,
  type RerankCandidate,
  type RerankContext,
  type ScoredCandidateId,
} from "./rerank-types.ts";

export interface SmoothKSensitiveOptions {
  readonly id?: string;
  readonly fullCandidateTermPool?: boolean;
  readonly selection?: "mean-curve";
  readonly precStart?: number;
  readonly precDecayK?: number;
  readonly intentRatio?: number;
  readonly bm25fWeight?: number;
  readonly coverageWeight?: number;
  readonly proximityWeight?: number;
  readonly recencyStart?: number;
  readonly recencyPeak?: number;
  readonly turnMax?: number;
  readonly turnOnsetK?: number;
  readonly sessionMax?: number;
  readonly sessionOnsetK?: number;
  readonly conceptMax?: number;
  readonly lineageMax?: number;
  readonly maxSlots?: number;
}

/** Pareto-balanced smooth k-sensitive configuration (#21 from 5-benchmark split discovery). */
export const DEFAULT_SMOOTH_KSENSITIVE_OPTIONS: Required<
  Omit<SmoothKSensitiveOptions, "id" | "selection" | "fullCandidateTermPool">
> = {
  precStart: 0,
  precDecayK: 5.452,
  intentRatio: 1.693,
  bm25fWeight: 0.465,
  coverageWeight: 0.54,
  proximityWeight: 0.15,
  recencyStart: 0.051,
  recencyPeak: 0.018,
  turnMax: 1.163,
  turnOnsetK: 6.425,
  sessionMax: 0.642,
  sessionOnsetK: 12.2,
  conceptMax: 0.254,
  lineageMax: 0.395,
  maxSlots: 100,
};

/** Conservative smooth k-sensitive configuration (#19: protects top-5 precision on single-session corpora). */
export const CONSERVATIVE_SMOOTH_KSENSITIVE_OPTIONS: Required<
  Omit<SmoothKSensitiveOptions, "id" | "selection" | "fullCandidateTermPool">
> = {
  precStart: 0.125,
  precDecayK: 9.117,
  intentRatio: 1.8,
  bm25fWeight: 0.186,
  coverageWeight: 0.54,
  proximityWeight: 0.079,
  recencyStart: 0.243,
  recencyPeak: 0.26,
  turnMax: 1.096,
  turnOnsetK: 9.17,
  sessionMax: 0.452,
  sessionOnsetK: 58.358,
  conceptMax: 0.335,
  lineageMax: 0.208,
  maxSlots: 100,
};

type ResolvedCurveParams = Required<
  Omit<SmoothKSensitiveOptions, "id" | "selection" | "fullCandidateTermPool">
>;

// Each array holds the coefficient of one slot curve for every candidate.
// See docs/decisions/implemented/2026-12-04-fused-bm25-rerank.md for the original terms.
interface GroupedFeatures {
  readonly base: Float64Array;
  readonly fine: Float64Array;
  readonly precision?: Float64Array;
  readonly recency: Float64Array;
  readonly turn: Float64Array;
  readonly session: Float64Array;
}

interface SlotWeights {
  readonly precision: number;
  readonly fine: number;
  readonly recency: number;
  readonly turn: number;
  readonly session: number;
}

function sigmoid(x: number): number {
  return x >= 0 ? 1 / (1 + Math.exp(-x)) : Math.exp(x) / (1 + Math.exp(x));
}

function resolveCurveParams(params: Readonly<Record<string, unknown>>): ResolvedCurveParams {
  const d = DEFAULT_SMOOTH_KSENSITIVE_OPTIONS;
  return {
    precStart: numParam(params, "precStart", d.precStart),
    precDecayK: Math.max(0.5, numParam(params, "precDecayK", d.precDecayK)),
    intentRatio: numParam(params, "intentRatio", d.intentRatio),
    bm25fWeight: numParam(params, "bm25fWeight", d.bm25fWeight),
    coverageWeight: numParam(params, "coverageWeight", d.coverageWeight),
    proximityWeight: numParam(params, "proximityWeight", d.proximityWeight),
    recencyStart: numParam(params, "recencyStart", d.recencyStart),
    recencyPeak: numParam(params, "recencyPeak", d.recencyPeak),
    turnMax: numParam(params, "turnMax", d.turnMax),
    turnOnsetK: numParam(params, "turnOnsetK", d.turnOnsetK),
    sessionMax: numParam(params, "sessionMax", d.sessionMax),
    sessionOnsetK: numParam(params, "sessionOnsetK", d.sessionOnsetK),
    conceptMax: numParam(params, "conceptMax", d.conceptMax),
    lineageMax: numParam(params, "lineageMax", d.lineageMax),
    maxSlots: Math.max(1, Math.floor(numParam(params, "maxSlots", d.maxSlots))),
  };
}

function slotWeights(slot: number, cfg: ResolvedCurveParams): SlotWeights {
  const exponent = -Math.LN2 * (slot - 1);
  return {
    precision: cfg.precDecayK < 4 ? Math.exp(exponent / cfg.precDecayK) : 0,
    fine: Math.exp(exponent / Math.max(4, cfg.precDecayK)),
    recency: sigmoid((slot - 6) / 3),
    turn: sigmoid((slot - cfg.turnOnsetK) / 2.5),
    session: sigmoid((slot - cfg.sessionOnsetK) / 6),
  };
}

function measureDelta(
  op: ComputeOperator<RerankContext> | undefined,
  enabled: boolean,
  candidates: readonly RerankCandidate[],
  base: readonly ScoredCandidateId[],
  idToIdx: ReadonlyMap<string, number>,
  context: RerankContext,
  params: Readonly<Record<string, unknown>>,
): Float64Array {
  const out = new Float64Array(candidates.length);
  if (!enabled || !op) return out;
  const scored = op({ default: base }, context, params) as readonly ScoredCandidateId[];
  for (const entry of scored) {
    const idx = idToIdx.get(entry.id);
    if (idx !== undefined) out[idx] = entry.score - candidates[idx]!.combinedScore;
  }
  return out;
}

function candidateScoreAtSlot(i: number, f: GroupedFeatures, w: SlotWeights): number {
  return (
    f.base[i]! +
    (f.precision ? w.precision * f.precision[i]! : 0) +
    w.fine * f.fine[i]! +
    w.recency * f.recency[i]! +
    w.turn * f.turn[i]! +
    w.session * f.session[i]!
  );
}

/** Compare the fixed curve from the 25 head positions and the tail slot (#223). */
function meanCurveOrder(
  candidates: readonly RerankCandidate[],
  features: GroupedFeatures,
  cfg: ResolvedCurveParams,
): string[] {
  const slots = [
    ...Array.from({ length: 25 }, (_, i) => slotWeights(i + 1, cfg)),
    slotWeights(60, cfg),
  ];
  const mean = (key: keyof SlotWeights) =>
    slots.reduce((sum, slot) => sum + slot[key], 0) / slots.length;
  const weights = {
    precision: mean("precision"),
    fine: mean("fine"),
    recency: mean("recency"),
    turn: mean("turn"),
    session: mean("session"),
  };
  return candidates
    .map(({ id }, index) => ({ id, index, score: candidateScoreAtSlot(index, features, weights) }))
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map(({ id }) => id);
}

function selectGreedyHeadSlots(
  candidates: readonly RerankCandidate[],
  features: GroupedFeatures,
  cfg: ResolvedCurveParams,
  used: Uint8Array,
  order: string[],
  slotLimit: number,
): void {
  for (let slot = 1; slot <= slotLimit; slot += 1) {
    const weights = slotWeights(slot, cfg);
    let bestIdx = -1;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < candidates.length; i += 1) {
      if (used[i]) continue;
      const score = candidateScoreAtSlot(i, features, weights);
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    used[bestIdx] = 1;
    order.push(candidates[bestIdx]!.id);
  }
}

function appendTailSlots(
  candidates: readonly RerankCandidate[],
  features: GroupedFeatures,
  cfg: ResolvedCurveParams,
  used: Uint8Array,
  order: string[],
  target: number,
): void {
  if (order.length >= target) return;
  const tailWeights = slotWeights(60, cfg);
  const remaining: Array<{ idx: number; score: number }> = [];
  for (let i = 0; i < candidates.length; i += 1) {
    if (!used[i]) {
      remaining.push({ idx: i, score: candidateScoreAtSlot(i, features, tailWeights) });
    }
  }
  remaining.sort((a, b) => b.score - a.score || a.idx - b.idx);
  for (const item of remaining) {
    if (order.length >= target) break;
    used[item.idx] = 1;
    order.push(candidates[item.idx]!.id);
  }
}

function extractFeatures(
  candidates: readonly RerankCandidate[],
  context: RerankContext,
  cfg: ResolvedCurveParams,
  termPoolLimit: number,
  deps: {
    readonly intentOp: ComputeOperator<RerankContext>;
    readonly recencyOp: ComputeOperator<RerankContext>;
    readonly sessionOp: ComputeOperator<RerankContext>;
  },
): GroupedFeatures {
  const ranked = baseScored(candidates);
  const idToIdx = new Map(candidates.map((c, idx) => [c.id, idx]));
  const poolIndices =
    candidates.length > termPoolLimit
      ? ranked.slice(0, termPoolLimit).map((e) => idToIdx.get(e.id)!)
      : undefined;
  // BM25F, coverage and proximity use a half-life of at least 4. QTF and intent
  // can use a shorter half-life, so they share the fine group only at 4 or above.
  const separatePrecision = cfg.precDecayK < 4;
  const qtfWeight = Math.max(0, cfg.precStart);
  const fine = fusedBm25(candidates, context.queryText, {
    bm25fWeight: Math.max(0, cfg.bm25fWeight),
    qtfWeight: separatePrecision ? 0 : qtfWeight,
    poolIndices,
  });
  const precision = separatePrecision
    ? fusedBm25(candidates, context.queryText, { bm25fWeight: 0, qtfWeight, poolIndices })
    : undefined;
  const cov =
    cfg.coverageWeight > 0 || cfg.proximityWeight > 0
      ? computeQueryCoverageFeatures(candidates, context.queryText)
      : undefined;
  const delta = (
    op: ComputeOperator<RerankContext>,
    enabled: boolean,
    params: Readonly<Record<string, unknown>> = {},
  ) => measureDelta(op, enabled, candidates, ranked, idToIdx, context, { weight: 1, ...params });
  const intent = delta(deps.intentOp, cfg.precStart > 0 && cfg.intentRatio > 0);
  const recency = delta(deps.recencyOp, cfg.recencyStart > 0 || cfg.recencyPeak > 0);
  const turn = delta(turnPivotOperator, cfg.turnMax > 0, { anchorTopK: 5, maxRadius: 1 });
  const chrono = delta(chronoSequencePivotOperator, cfg.turnMax > 0, {
    anchorTopK: 5,
    maxSteps: 2,
  });
  const session = delta(deps.sessionOp, cfg.sessionMax > 0);
  const temporal = delta(temporalPivotOperator, cfg.sessionMax > 0, { anchorTopK: 5 });
  const concept =
    cfg.conceptMax > 0
      ? computeConceptPivotDeltas(
          candidates,
          ranked.slice(0, 5).map((e) => e.id),
          1,
          5,
        )
      : new Float64Array(candidates.length);
  const lineage = delta(lineagePivotOperator, cfg.lineageMax > 0, { anchorTopK: 5 });
  const precisionTarget = precision ?? fine;
  const base = new Float64Array(candidates.length);
  for (let i = 0; i < candidates.length; i += 1) {
    // Expand recency * (start + (peak - start) * sigmoid) into a base term and a sigmoid term.
    base[i] = candidates[i]!.combinedScore + cfg.recencyStart * recency[i]!;
    recency[i] = (cfg.recencyPeak - cfg.recencyStart) * recency[i]!;
    precisionTarget[i] = precisionTarget[i]! + cfg.precStart * (cfg.intentRatio * intent[i]!);
    fine[i] =
      fine[i]! +
      cfg.coverageWeight * (cov?.coverage[i] ?? 0) +
      cfg.proximityWeight * (cov?.proximity[i] ?? 0);
    // These sums share their group's sigmoid. Weight them once here for all slots.
    turn[i] = cfg.turnMax * (turn[i]! + 0.35 * chrono[i]!) + cfg.conceptMax * concept[i]!;
    session[i] = cfg.sessionMax * (session[i]! + 0.5 * temporal[i]!) + cfg.lineageMax * lineage[i]!;
  }
  return { base, fine, precision, recency, turn, session };
}

/**
 * Create the smooth k-sensitive ranking ComputeOperator over precomputed precision,
 * neighborhood, and session/lineage feature deltas.
 */
export function createSmoothKSensitiveRankOperator(deps: {
  readonly intentOp: ComputeOperator<RerankContext>;
  readonly recencyOp: ComputeOperator<RerankContext>;
  readonly sessionOp: ComputeOperator<RerankContext>;
}): ComputeOperator<RerankContext> {
  return (_inputs, context, params) => {
    const candidates = context.candidates;
    if (candidates.length < 2) return candidates.map((c) => c.id);
    const cfg = resolveCurveParams(params);
    const termPoolLimit = params.fullCandidateTermPool === true ? Infinity : 200;
    const features = extractFeatures(candidates, context, cfg, termPoolLimit, deps);
    if (params.selection === "mean-curve") return meanCurveOrder(candidates, features, cfg);
    const target = Math.min(cfg.maxSlots, candidates.length);
    const used = new Uint8Array(candidates.length);
    const order: string[] = [];
    selectGreedyHeadSlots(candidates, features, cfg, used, order, Math.min(25, target));
    appendTailSlots(candidates, features, cfg, used, order, target);
    for (let i = 0; i < candidates.length; i += 1) {
      if (!used[i]) order.push(candidates[i]!.id);
    }
    return order;
  };
}

/** Build a smooth k-sensitive candidate rerank ComputeGraphSpec. */
export function createSmoothKSensitiveRerankGraph(
  options: SmoothKSensitiveOptions = {},
): ComputeGraphSpec {
  const { id = "smooth-ksensitive-rerank", ...overrides } = options;
  return {
    id,
    nodes: [
      {
        id: "smooth_rank",
        op: "smooth_ksensitive_rank",
        params: { ...DEFAULT_SMOOTH_KSENSITIVE_OPTIONS, ...overrides },
      },
    ],
    edges: [],
    output: "smooth_rank",
  };
}

export const DEFAULT_SMOOTH_KSENSITIVE_RERANK_GRAPH: ComputeGraphSpec =
  createSmoothKSensitiveRerankGraph({ id: "smooth-ksensitive-v1" });

export const CONSERVATIVE_SMOOTH_KSENSITIVE_RERANK_GRAPH: ComputeGraphSpec =
  createSmoothKSensitiveRerankGraph({
    id: "smooth-ksensitive-conservative",
    ...CONSERVATIVE_SMOOTH_KSENSITIVE_OPTIONS,
  });

export const STATIC_MEAN_CURVE_RERANK_GRAPH: ComputeGraphSpec = createSmoothKSensitiveRerankGraph({
  ...CONSERVATIVE_SMOOTH_KSENSITIVE_OPTIONS,
  id: "smooth-static-mean-curve-v1",
  selection: "mean-curve",
});
