import type { ComputeGraphSpec, ComputeOperator } from "../../compute/compute-graph.ts";
import {
  chronoSequencePivotOperator,
  computeBm25fPoolScores,
  computeConceptPivotDeltas,
  lineagePivotOperator,
  temporalPivotOperator,
  turnPivotOperator,
} from "./bm25f-neighborhoods.ts";
import { computeIncrementalBm25PoolScores } from "./incremental-bm25.ts";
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
export const DEFAULT_SMOOTH_KSENSITIVE_OPTIONS: Required<Omit<SmoothKSensitiveOptions, "id">> = {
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
export const CONSERVATIVE_SMOOTH_KSENSITIVE_OPTIONS: Required<Omit<SmoothKSensitiveOptions, "id">> =
  {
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

type ResolvedCurveParams = Required<Omit<SmoothKSensitiveOptions, "id">>;

interface FeatureVectors {
  readonly base: Float64Array;
  readonly bm25Qtf: Float64Array;
  readonly bm25f: Float64Array;
  readonly intent: Float64Array;
  readonly coverage: Float64Array;
  readonly proximity: Float64Array;
  readonly recency: Float64Array;
  readonly turn: Float64Array;
  readonly chrono: Float64Array;
  readonly session: Float64Array;
  readonly temporal: Float64Array;
  readonly concept: Float64Array;
  readonly lineage: Float64Array;
}

interface SlotWeights {
  readonly wPrec: number;
  readonly fineDecay: number;
  readonly wRec: number;
  readonly wTurn: number;
  readonly wSess: number;
  readonly wConcept: number;
  readonly wLineage: number;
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
  const fineDecay = Math.exp((-Math.LN2 * (slot - 1)) / Math.max(4, cfg.precDecayK));
  const sTurn = sigmoid((slot - cfg.turnOnsetK) / 2.5);
  const sSess = sigmoid((slot - cfg.sessionOnsetK) / 6);
  return {
    wPrec: cfg.precStart * Math.exp((-Math.LN2 * (slot - 1)) / cfg.precDecayK),
    fineDecay,
    wRec: cfg.recencyStart + (cfg.recencyPeak - cfg.recencyStart) * sigmoid((slot - 6) / 3),
    wTurn: cfg.turnMax * sTurn,
    wSess: cfg.sessionMax * sSess,
    wConcept: cfg.conceptMax * sTurn,
    wLineage: cfg.lineageMax * sSess,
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

function candidateScoreAtSlot(
  i: number,
  f: FeatureVectors,
  w: SlotWeights,
  cfg: ResolvedCurveParams,
): number {
  const precPart = w.wPrec * (f.bm25Qtf[i]! + cfg.intentRatio * f.intent[i]!);
  const finePart =
    w.fineDecay *
    (cfg.bm25fWeight * f.bm25f[i]! +
      cfg.coverageWeight * f.coverage[i]! +
      cfg.proximityWeight * f.proximity[i]!);
  const turnPart = w.wTurn * (f.turn[i]! + 0.35 * f.chrono[i]!);
  const sessPart = w.wSess * (f.session[i]! + 0.5 * f.temporal[i]!);
  return (
    f.base[i]! +
    precPart +
    finePart +
    w.wRec * f.recency[i]! +
    turnPart +
    sessPart +
    w.wConcept * f.concept[i]! +
    w.wLineage * f.lineage[i]!
  );
}

function selectGreedyHeadSlots(
  candidates: readonly RerankCandidate[],
  features: FeatureVectors,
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
      const score = candidateScoreAtSlot(i, features, weights, cfg);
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
  features: FeatureVectors,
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
      remaining.push({ idx: i, score: candidateScoreAtSlot(i, features, tailWeights, cfg) });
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
  deps: {
    readonly intentOp: ComputeOperator<RerankContext>;
    readonly recencyOp: ComputeOperator<RerankContext>;
    readonly sessionOp: ComputeOperator<RerankContext>;
  },
): FeatureVectors {
  const base = baseScored(candidates);
  const idToIdx = new Map(candidates.map((c, idx) => [c.id, idx]));
  const poolIndices =
    candidates.length > 200 ? base.slice(0, 200).map((e) => idToIdx.get(e.id)!) : undefined;
  const useCoverage = cfg.coverageWeight > 0 || cfg.proximityWeight > 0;
  const cov = useCoverage
    ? computeQueryCoverageFeatures(candidates, context.queryText)
    : {
        coverage: new Float64Array(candidates.length),
        proximity: new Float64Array(candidates.length),
      };
  return {
    base: Float64Array.from(candidates, (c) => c.combinedScore),
    bm25Qtf:
      cfg.precStart > 0
        ? computeIncrementalBm25PoolScores(candidates, context.queryText, {
            variant: "bm25_qtf",
            k1: 1.5,
            b: 0.75,
            k3: 8.0,
            poolIndices,
          })
        : new Float64Array(candidates.length),
    bm25f:
      cfg.bm25fWeight > 0
        ? computeBm25fPoolScores(candidates, context.queryText, { poolIndices })
        : new Float64Array(candidates.length),
    intent: measureDelta(
      deps.intentOp,
      cfg.precStart > 0 && cfg.intentRatio > 0,
      candidates,
      base,
      idToIdx,
      context,
      { weight: 1 },
    ),
    coverage: cov.coverage,
    proximity: cov.proximity,
    recency: measureDelta(
      deps.recencyOp,
      cfg.recencyStart > 0 || cfg.recencyPeak > 0,
      candidates,
      base,
      idToIdx,
      context,
      { weight: 1 },
    ),
    turn: measureDelta(turnPivotOperator, cfg.turnMax > 0, candidates, base, idToIdx, context, {
      weight: 1,
      anchorTopK: 5,
      maxRadius: 1,
    }),
    chrono: measureDelta(
      chronoSequencePivotOperator,
      cfg.turnMax > 0,
      candidates,
      base,
      idToIdx,
      context,
      { weight: 1, anchorTopK: 5, maxSteps: 2 },
    ),
    session: measureDelta(deps.sessionOp, cfg.sessionMax > 0, candidates, base, idToIdx, context, {
      weight: 1,
    }),
    temporal: measureDelta(
      temporalPivotOperator,
      cfg.sessionMax > 0,
      candidates,
      base,
      idToIdx,
      context,
      { weight: 1, anchorTopK: 5 },
    ),
    concept:
      cfg.conceptMax > 0
        ? computeConceptPivotDeltas(
            candidates,
            base.slice(0, 5).map((e) => e.id),
            1,
            5,
          )
        : new Float64Array(candidates.length),
    lineage: measureDelta(
      lineagePivotOperator,
      cfg.lineageMax > 0,
      candidates,
      base,
      idToIdx,
      context,
      {
        weight: 1,
        anchorTopK: 5,
      },
    ),
  };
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
    const features = extractFeatures(candidates, context, cfg, deps);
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
