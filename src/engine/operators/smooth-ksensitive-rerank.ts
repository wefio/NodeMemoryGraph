import { measureEvaluation } from "../../compute/evaluation-timing.ts";
import {
  INPUT_NODE_ID,
  type ComputeGraphSpec,
  type ComputeOperator,
} from "../../compute/compute-graph.ts";
import {
  chronoSequencePivotOperator,
  computeConceptPivotDeltas,
  lineagePivotOperator,
  temporalPivotOperator,
  turnPivotOperator,
} from "./bm25f-neighborhoods.ts";
import {
  reciprocalRankResponse,
  responseScale,
  standardizeResponse,
  tensorIdfResponse,
} from "./response-readout.ts";
import { offsetResponseOperator } from "./offset-response.ts";
import { fusedBm25 } from "./fused-bm25.ts";
import { computeQueryCoverageFeatures } from "./query-coverage.ts";
import {
  baseScored,
  getRerankCandidateIndex,
  numParam,
  type RerankCandidate,
  type RerankContext,
  type ScoredCandidateId,
} from "./rerank-types.ts";

export interface SmoothKSensitiveOptions {
  readonly id?: string;
  readonly fullCandidateTermPool?: boolean;
  readonly packedLexical?: boolean;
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
  Omit<SmoothKSensitiveOptions, "id" | "selection" | "fullCandidateTermPool" | "packedLexical">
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
  Omit<SmoothKSensitiveOptions, "id" | "selection" | "fullCandidateTermPool" | "packedLexical">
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
  Omit<SmoothKSensitiveOptions, "id" | "selection" | "fullCandidateTermPool" | "packedLexical">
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
function meanCurveWeights(cfg: ResolvedCurveParams): SlotWeights {
  const slots = [
    ...Array.from({ length: 25 }, (_, i) => slotWeights(i + 1, cfg)),
    slotWeights(60, cfg),
  ];
  const mean = (key: keyof SlotWeights) =>
    slots.reduce((sum, slot) => sum + slot[key], 0) / slots.length;
  return {
    precision: mean("precision"),
    fine: mean("fine"),
    recency: mean("recency"),
    turn: mean("turn"),
    session: mean("session"),
  };
}

function meanCurveOrder(
  candidates: readonly RerankCandidate[],
  features: GroupedFeatures,
  cfg: ResolvedCurveParams,
): string[] {
  const weights = meanCurveWeights(cfg);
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
  getRerankCandidateIndex(candidates, context.vocabulary, context.packedLexical === true);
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
  const fine = measureEvaluation(context.trace, "bm25fAndQtf", () =>
    fusedBm25(candidates, context.queryText, {
      bm25fWeight: Math.max(0, cfg.bm25fWeight),
      qtfWeight: separatePrecision ? 0 : qtfWeight,
      poolIndices,
    }),
  );
  const precision = separatePrecision
    ? fusedBm25(candidates, context.queryText, { bm25fWeight: 0, qtfWeight, poolIndices })
    : undefined;
  const cov =
    cfg.coverageWeight > 0 || cfg.proximityWeight > 0
      ? measureEvaluation(context.trace, "coverageAndProximity", () =>
          computeQueryCoverageFeatures(candidates, context.queryText),
        )
      : undefined;
  const delta = (
    phase: string,
    op: ComputeOperator<RerankContext>,
    enabled: boolean,
    params: Readonly<Record<string, unknown>> = {},
  ) =>
    measureEvaluation(enabled ? context.trace : undefined, phase, () =>
      measureDelta(op, enabled, candidates, ranked, idToIdx, context, { weight: 1, ...params }),
    );
  const intent = delta("intent", deps.intentOp, cfg.precStart > 0 && cfg.intentRatio > 0);
  const recency = delta("recency", deps.recencyOp, cfg.recencyStart > 0 || cfg.recencyPeak > 0);
  const turn = delta("turnPivot", turnPivotOperator, cfg.turnMax > 0, {
    anchorTopK: 5,
    maxRadius: 1,
  });
  const chrono = delta("chronologicalPivot", chronoSequencePivotOperator, cfg.turnMax > 0, {
    anchorTopK: 5,
    maxSteps: 2,
  });
  const session = delta("sessionPivot", deps.sessionOp, cfg.sessionMax > 0);
  const temporal = delta("temporalPivot", temporalPivotOperator, cfg.sessionMax > 0, {
    anchorTopK: 5,
  });
  const concept =
    cfg.conceptMax > 0
      ? measureEvaluation(context.trace, "conceptPivot", () =>
          computeConceptPivotDeltas(
            candidates,
            ranked.slice(0, 5).map((e) => e.id),
            1,
            5,
          ),
        )
      : new Float64Array(candidates.length);
  const lineage = delta("lineagePivot", lineagePivotOperator, cfg.lineageMax > 0, {
    anchorTopK: 5,
  });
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

type FeatureDependencies = {
  readonly intentOp: ComputeOperator<RerankContext>;
  readonly recencyOp: ComputeOperator<RerankContext>;
  readonly sessionOp: ComputeOperator<RerankContext>;
};

interface FeatureFrame {
  readonly features: GroupedFeatures;
  readonly cfg: ResolvedCurveParams;
}

function scoreFrame(
  candidates: readonly RerankCandidate[],
  frame: FeatureFrame,
  meanCurve: boolean,
): string[] {
  const { features, cfg } = frame;
  if (meanCurve) return meanCurveOrder(candidates, features, cfg);
  const target = Math.min(cfg.maxSlots, candidates.length);
  const used = new Uint8Array(candidates.length);
  const order: string[] = [];
  selectGreedyHeadSlots(candidates, features, cfg, used, order, Math.min(25, target));
  appendTailSlots(candidates, features, cfg, used, order, target);
  for (let i = 0; i < candidates.length; i += 1) {
    if (!used[i]) order.push(candidates[i]!.id);
  }
  return order;
}

export function createGroupedRetrievalFeatures(
  deps: FeatureDependencies,
): ComputeOperator<RerankContext> {
  return (_inputs, context, params): FeatureFrame => {
    const cfg = resolveCurveParams(params);
    const termPoolLimit = params.fullCandidateTermPool === true ? Infinity : 200;
    return {
      cfg,
      features: measureEvaluation(context.trace, "groupedFeatures", () =>
        extractFeatures(
          context.candidates,
          params.packedLexical === true ? { ...context, packedLexical: true } : context,
          cfg,
          termPoolLimit,
          deps,
        ),
      ),
    };
  };
}

export function createSmoothKSensitiveRankOperator(
  deps: FeatureDependencies,
): ComputeOperator<RerankContext> {
  const makeFrame = createGroupedRetrievalFeatures(deps);
  return (inputs, context, params) => {
    if (context.candidates.length < 2) return context.candidates.map((candidate) => candidate.id);
    const frame = makeFrame(inputs, context, params) as FeatureFrame;
    return measureEvaluation(context.trace, "rankSelection", () =>
      scoreFrame(context.candidates, frame, params.selection === "mean-curve"),
    );
  };
}

/** The nine nearest multiplier profiles average to (1,1,1,1). Subtract the slot-1 readout. */
export const profileMixResidualOperator: ComputeOperator<RerankContext> = (inputs) => {
  const { features, cfg } = inputs.default as FeatureFrame;
  if (features.precision) throw new Error("Profile residual requires the shared precision curve");
  const first = slotWeights(1, cfg);
  return standardizeResponse(
    features.fine.map(
      (fine, i) =>
        (1 - first.fine) * fine +
        (1 - first.recency) * features.recency[i]! +
        (1 - first.turn) * features.turn[i]! +
        (1 - first.session) * features.session[i]!,
    ),
  );
};

function groupedResponseColumns({ features }: FeatureFrame): Float64Array[] {
  const columns = [features.base, features.fine, features.recency, features.turn, features.session];
  if (features.precision) columns.push(features.precision);
  return columns;
}

export const groupedRankNormOperator: ComputeOperator<RerankContext> = (inputs) =>
  reciprocalRankResponse(groupedResponseColumns(inputs.default as FeatureFrame));

export const tensorIdfOperator: ComputeOperator<RerankContext> = (inputs) =>
  standardizeResponse(tensorIdfResponse(groupedResponseColumns(inputs.default as FeatureFrame)));

function positionAnchorScores(
  candidates: readonly RerankCandidate[],
  frame: FeatureFrame,
  order: readonly string[],
): Float64Array {
  const byId = new Map(candidates.map(({ id }, index) => [id, index]));
  const slots = [
    ...Array.from({ length: 25 }, (_, i) => slotWeights(i + 1, frame.cfg)),
    slotWeights(60, frame.cfg),
  ];
  const ordered = order.map((id, i) =>
    candidateScoreAtSlot(byId.get(id)!, frame.features, slots[Math.min(i, 25)]!),
  );
  const span =
    ordered.reduce((max, x) => Math.max(max, x), -Infinity) -
    ordered.reduce((min, x) => Math.min(min, x), Infinity);
  const eps = Math.max(1e-6, span) * 1e-7;
  const aligned = new Float64Array(candidates.length);
  for (let i = ordered.length - 1; i >= 0; i--) {
    if (i + 1 < ordered.length && ordered[i]! <= ordered[i + 1]!)
      ordered[i] = ordered[i + 1]! + eps;
    aligned[byId.get(order[i]!)!] = ordered[i]!;
  }
  return aligned;
}

export const residualReadoutOperator: ComputeOperator<RerankContext> = (
  inputs,
  context,
  params,
) => {
  const frame = inputs.features as FeatureFrame;
  const residuals = Object.entries(inputs)
    .filter(([port]) => port !== "features")
    .map(([, value]) => value as Float64Array);
  const useMean = params.selection === "mean-curve";
  const candidates = context.candidates;
  const strength = numParam(params, "strength", 0);
  if (!strength || !residuals.length || candidates.length < 2)
    return scoreFrame(candidates, frame, useMean);
  const mean = useMean ? meanCurveWeights(frame.cfg) : undefined;
  const anchor = mean
    ? frame.features.base.map((_, i) => candidateScoreAtSlot(i, frame.features, mean))
    : positionAnchorScores(candidates, frame, scoreFrame(candidates, frame, false));
  const delta = standardizeResponse(
    anchor.map((_, i) => residuals.reduce((sum, col) => sum + col[i]!, 0) / residuals.length),
  );
  const amplitude = strength * Math.max(1e-6, responseScale(anchor).std);
  const base = frame.features.base.map((value, i) => value + amplitude * delta[i]!);
  return scoreFrame(candidates, { ...frame, features: { ...frame.features, base } }, useMean);
};

const residualOps = {
  "profile-mix": "profile_mix_residual",
  "grouped-rank": "grouped_rank_norm",
  "source-offset": "source_offset_response",
  "tensor-idf": "grouped_tensor_idf",
} as const;

export type RetrievalResidual = keyof typeof residualOps;
export { offsetResponseOperator };

export function createResidualRetrievalGraph(
  id: string,
  residuals: readonly RetrievalResidual[],
  strength: number,
  selection?: "mean-curve",
): ComputeGraphSpec {
  if (!Number.isFinite(strength) || strength < 0) {
    throw new RangeError("Residual strength must be finite and nonnegative");
  }
  const selected = strength ? [...new Set(residuals)] : [];
  const params = { ...CONSERVATIVE_SMOOTH_KSENSITIVE_OPTIONS, fullCandidateTermPool: true };
  return {
    id,
    nodes: [
      { id: "features", op: "grouped_retrieval_features", params },
      ...selected.map((name) => ({ id: name, op: residualOps[name] })),
      { id: "order", op: "residual_retrieval_readout", params: { strength, selection } },
    ],
    edges: [
      { from: "features", to: "order", port: "features" },
      ...selected.flatMap((name) => [
        { from: name === "source-offset" ? INPUT_NODE_ID : "features", to: name },
        { from: name, to: "order", port: name },
      ]),
    ],
    output: "order",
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

/** Same conservative curves and features with lossless packed lexical keys. */
export const PACKED_SMOOTH_KSENSITIVE_RERANK_GRAPH: ComputeGraphSpec =
  createSmoothKSensitiveRerankGraph({
    ...CONSERVATIVE_SMOOTH_KSENSITIVE_OPTIONS,
    id: "smooth-packed-lexical-v1",
    packedLexical: true,
  });
