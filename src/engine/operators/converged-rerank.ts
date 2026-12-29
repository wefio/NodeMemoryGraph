/**
 * Converged retrieval rerank operator and compute graph (`converged-retrieval-v1`).
 *
 * Match, address and evaluate the eligible pool. The learned readout uses
 * feature rows on demand. Simple readouts consume a score column directly.
 */

import {
  sharedConstrainedBridge,
  constrainedBridge,
  rerankSetHypergraph,
  type SetHypergraphOptions,
  type SmoothHypergraphMode,
  type SmoothHypergraphOptions,
  type SmoothTailOptions,
} from "./hypergraph-joint.ts";
import { jointParams, type JointMatch } from "./joint-match.ts";
import { feedbackPrefix, fullFeedback } from "./feedback-prefix.ts";
import type { ComputeGraphSpec, ComputeOperator } from "../../compute/compute-graph.ts";
import {
  CONVERGED_FEATURE_DIM,
  matchAnchor,
  matchConvergedResponses,
  addressConvergedResponses,
  evaluateConvergedResponses,
  extractConvergedFeatureMatrix,
  type ConvergedFeatureMatrix,
  type ConvergedInput,
  type ConvergedMatchResponses,
  evaluateConvergedColumns,
  materializeConverged,
} from "./converged-features.ts";
import {
  anchorColumn,
  convergedBounds,
  scoreConvergedCandidates,
  scoreConvergedPrefix,
  scoreSmoothHypergraphPrefix,
  prepareOrdinaryPrefix,
} from "./converged-scorer.ts";
import { createMlpV3Residual, prepareRocchioProbe } from "./dual-view-rerank.ts";
import { standardizeResponse } from "./response-readout.ts";
import { qkvOperators, qkvGraph } from "./qkv.ts";
import { positiveReadout } from "./bounded-readout.ts";
import { resolveSelection } from "./marginal-selection.ts";
import type { RerankContext, ScoredRanking } from "./rerank-types.ts";

export interface ConvergedRerankGraphOptions {
  readonly id?: string;
  readonly execution?: "bounded" | "floor";
  readonly columnar?: boolean;
  readonly feedback?: boolean;
  readonly linear?: "anchor" | "base";
  readonly joint?: JointMatch;
  readonly setHypergraph?: boolean | SetHypergraphOptions;
  readonly smoothHypergraph?: SmoothHypergraphOptions;
  readonly fusion?: "rrf" | "residual";
}

const TINY_POOL_THRESHOLD = 5;
const Z_BM25_INDEX = 3;
const Z_F0_INDEX = 5;
const LIT_IDF_INDEX = 18;

function fullScores(matrix: ConvergedFeatureMatrix, residualScale: number) {
  const n = matrix.numCandidates;
  const rawScores = new Float64Array(n);
  if (n < TINY_POOL_THRESHOLD) {
    const { data, jointBonus } = matrix;
    for (let i = 0; i < n; i++) {
      const base = i * CONVERGED_FEATURE_DIM;
      const bonus = jointBonus ? jointBonus[i]! : 0;
      rawScores[i] =
        data[base + Z_F0_INDEX]! +
        0.25 * data[base + Z_BM25_INDEX]! +
        0.25 * data[base + LIT_IDF_INDEX]! +
        (Number.isFinite(bonus) ? bonus : 0);
    }
  } else {
    const mlpScores = scoreConvergedCandidates(matrix, residualScale);
    rawScores.set(mlpScores);
  }

  return rawScores;
}

function terminalScores(
  context: RerankContext,
  matrix: ConvergedInput,
  residualScale: number,
  execution: unknown,
  limitOverride?: number,
): ScoredRanking | undefined {
  const { candidates } = context;
  const n = candidates.length;
  const count = context.trace?.count;
  const effectiveLimit =
    limitOverride !== undefined ? Math.min(n, limitOverride) : context.terminalLimit;
  if (
    effectiveLimit !== undefined &&
    matrix.numCandidates === n &&
    (execution === "bounded" || execution === "floor")
  ) {
    const prefix = scoreConvergedPrefix(
      matrix,
      effectiveLimit,
      residualScale,
      execution === "bounded",
    );
    if (prefix) {
      count?.("featureRows", "data" in matrix ? n : prefix.evaluated);
      count?.("minimum", prefix.minimumRows);
      count?.("mlp", prefix.evaluated);
      return {
        scores: prefix.rows.map(({ index, score }) => ({ id: candidates[index]!.id, score })),
      };
    }
  }
  return undefined;
}

function terminalFeedback(
  context: RerankContext,
  matrix: ConvergedInput,
  scale: number,
  execution: unknown,
) {
  const k = context.terminalLimit;
  if (
    !context.feedbackVectors ||
    execution !== "bounded" ||
    k === undefined ||
    matrix.numCandidates !== context.candidates.length
  )
    return;
  const local = convergedBounds(matrix, k, scale);
  if (local) return feedbackPrefix(context, local, k);
}

function resolveSetHypergraph(raw: unknown): SetHypergraphOptions | undefined {
  if (raw === true) return {};
  if (raw && typeof raw === "object") return raw as SetHypergraphOptions;
  return undefined;
}

const VALID_SMOOTH_MODES = new Set<string>([
  "sparse",
  "semantic",
  "semantic_entity",
  "kda_2step",
  "kda_ortho_2step",
  "kda_tree",
  "bidir_tail",
  "bidir_tail_gated",
  "bidir_tail_constrained",
  "bidir_cross",
  "bidir_cross_margin",
]);

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isFiniteAtLeast(value: unknown, min: number): value is number {
  return isFiniteNumber(value) && value >= min;
}

function isSafeIntAtLeast(value: unknown, min: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}

function resolveSmoothTail(raw: unknown): SmoothTailOptions | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { freezeTop, turnWeight, turnRadius, lengthWeight, lengthFloor } = raw as Record<
    string,
    unknown
  >;
  if (
    !isSafeIntAtLeast(freezeTop, 1) ||
    !isFiniteAtLeast(turnWeight, 0) ||
    !isSafeIntAtLeast(turnRadius, 0) ||
    !isFiniteAtLeast(lengthWeight, 0) ||
    !isFiniteNumber(lengthFloor) ||
    lengthFloor <= 0
  ) {
    return undefined;
  }
  return { freezeTop, turnWeight, turnRadius, lengthWeight, lengthFloor };
}

function resolveSmoothHypergraph(raw: unknown): SmoothHypergraphOptions | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const {
    lambda,
    onsetK,
    tau,
    mode,
    selection,
    offset4From3,
    speakerPrior,
    sessionScatter,
    residualModel,
    tail: rawTail,
  } = raw as Record<string, unknown>;
  if (!isFiniteNumber(lambda) || !isFiniteNumber(onsetK) || !isFiniteNumber(tau)) return undefined;
  const validMode =
    typeof mode === "string" && VALID_SMOOTH_MODES.has(mode)
      ? (mode as SmoothHypergraphMode)
      : undefined;
  const validResidual =
    residualModel === "mlp_v3" || residualModel === "mlp_v1" ? residualModel : undefined;
  const tail = resolveSmoothTail(rawTail);
  return {
    lambda,
    onsetK,
    tau,
    mode: validMode ?? "sparse",
    selection: resolveSelection(selection),
    offset4From3: offset4From3 === true,
    speakerPrior: speakerPrior === true,
    sessionScatter: sessionScatter === true,
    ...(validResidual ? { residualModel: validResidual } : {}),
    ...(tail ? { tail } : {}),
  };
}

function runMatrixReadout(
  matrix: ConvergedInput,
  context: RerankContext,
  residualScale: number,
  execution: unknown,
  feedback: boolean,
  setOptions: SetHypergraphOptions | undefined,
  smoothOptions: SmoothHypergraphOptions | undefined,
): ScoredRanking {
  if (
    smoothOptions &&
    matrix.sparseBridge !== undefined &&
    context.candidates.length >= TINY_POOL_THRESHOLD
  ) {
    const scoredMatrix =
      smoothOptions.residualModel === "mlp_v3" && !matrix.smoothResidual
        ? { ...matrix, smoothResidual: createMlpV3Residual(matrix, context) }
        : matrix;
    return scoreSmoothHypergraphPrefix(
      scoredMatrix,
      matrix.sparseBridge,
      context.candidates,
      context.terminalLimit,
      residualScale,
      smoothOptions,
      context.trace?.count,
      context,
    );
  }
  const poolLimit =
    setOptions && context.terminalLimit !== undefined
      ? Math.max(context.terminalLimit * 2, 40)
      : context.terminalLimit;
  const prefix = feedback
    ? terminalFeedback(context, matrix, residualScale, execution)
    : terminalScores(context, matrix, residualScale, execution, poolLimit);
  const ranking = prefix ?? completeReadout(context, matrix, residualScale, feedback);
  return setOptions
    ? rerankSetHypergraph(context, ranking, context.terminalLimit, setOptions)
    : ranking;
}

/** Apply the requested readout and preserve stable candidate order on ties. */
export const convergedRerankOperator: ComputeOperator<RerankContext> = (
  inputs,
  context,
  params,
): ScoredRanking => {
  const n = context.candidates.length;
  if (n === 0) return { scores: [] };
  const count = context.trace?.count;
  count?.("responses", n);
  const {
    feedback: rawFeedback,
    execution,
    residualScale: scale,
    setHypergraph: rawSet,
    smoothHypergraph,
  } = params ?? {};
  const feedback = rawFeedback === true;
  const setOptions = resolveSetHypergraph(rawSet);
  const smoothOptions = resolveSmoothHypergraph(smoothHypergraph);
  const residualScale = typeof scale === "number" && Number.isFinite(scale) ? scale : 1;
  if (inputs.default instanceof Float64Array) {
    count?.("mlp", 0);
    count?.("featureRows", 0);
    const ranked = readScores(context, inputs.default, feedback);
    return setOptions
      ? rerankSetHypergraph(context, ranked, context.terminalLimit, setOptions)
      : ranked;
  }
  const matrix =
    (inputs.default as ConvergedInput | undefined) ?? extractConvergedFeatureMatrix(context);
  return runMatrixReadout(
    matrix,
    context,
    residualScale,
    execution,
    feedback,
    setOptions,
    smoothOptions,
  );
};

function completeReadout(
  context: RerankContext,
  matrix: ConvergedInput,
  residualScale: number,
  feedback: boolean,
) {
  const n = context.candidates.length;
  const count = context.trace?.count;
  count?.("mlp", n < TINY_POOL_THRESHOLD ? 0 : n);
  count?.("featureRows", n);
  const rawScores = fullScores(materializeConverged(matrix), residualScale);
  return readScores(context, rawScores, feedback);
}
function readScores(context: RerankContext, rawScores: Float64Array, feedback: boolean) {
  const { candidates } = context;
  const n = candidates.length;
  if (rawScores.length !== n) throw new RangeError("Candidate score count mismatch");
  const { rows } = positiveReadout(
    {
      evaluate: (i) =>
        Number.isFinite(rawScores[i]!) ? rawScores[i]! : candidates[i]!.combinedScore,
    },
    n,
  );
  if (feedback) {
    const result = fullFeedback(context, rows);
    if (result) return result;
  }
  return { scores: rows.map(({ index, score }) => ({ id: candidates[index]!.id, score })) };
}

function maybePrepareRocchioProbe(
  context: RerankContext,
  smoothOpt: SmoothHypergraphOptions | undefined,
): RerankContext["rocchioProbe"] {
  if (context.candidates.length < TINY_POOL_THRESHOLD) return undefined;
  if (smoothOpt?.mode !== "bidir_cross" || smoothOpt.residualModel !== "mlp_v3") return undefined;
  return prepareRocchioProbe(context);
}

function evaluateBridgeColumns(
  context: RerankContext,
  match: ConvergedMatchResponses,
  turns: ReturnType<typeof addressConvergedResponses>,
  joint: JointMatch | undefined,
  smoothOpt: SmoothHypergraphOptions | undefined,
) {
  const probe = maybePrepareRocchioProbe(context, smoothOpt);
  if (probe) context = { ...context, rocchioProbe: probe };
  const scan = smoothOpt?.mode === "bidir_cross" ? context.sharedScan : undefined;
  const columns = evaluateConvergedColumns(
    context,
    match,
    turns,
    joint,
    scan || probe ? undefined : smoothOpt?.mode,
    Boolean(smoothOpt?.selection?.unmetTailSlots),
    smoothOpt?.residualModel === "mlp_v3",
  );
  if (!scan && !probe) return columns;
  const ordinaryPrefix =
    probe && smoothOpt
      ? prepareOrdinaryPrefix(columns, context, smoothOpt, context.terminalLimit)
      : undefined;
  const args = [
    context,
    match.normalizedStatements,
    match.queryText,
    columns.zF0,
    columns.topoBTidf,
    true,
  ] as const;
  const finish = (sparseBridge: Float64Array | 0) => {
    const result = { ...columns, sparseBridge, ordinaryPrefix };
    return probe ? { ...result, smoothResidual: createMlpV3Residual(result, context) } : result;
  };
  return scan
    ? sharedConstrainedBridge(scan, ...args).then(finish)
    : finish(constrainedBridge(...args));
}

export const {
  match: convergedMatchOperator,
  address: convergedAddressOperator,
  kernel: convergedResponsesOperator,
} = qkvOperators<
  ConvergedMatchResponses,
  ConvergedInput | Float64Array | Promise<ConvergedInput>,
  ReturnType<typeof addressConvergedResponses>
>({
  match: matchConvergedResponses,
  address: addressConvergedResponses,
  evaluate: (context, match, turns, params) => {
    const joint = jointParams(params);
    const smoothOpt = resolveSmoothHypergraph(params.smoothHypergraph);
    if (
      params.linear === "base" ||
      (params.linear === "anchor" && context.candidates.length >= TINY_POOL_THRESHOLD)
    ) {
      const { z, topology } = matchAnchor(context, match, turns, joint, params.linear === "anchor");
      return topology ? anchorColumn(z, topology) : z;
    }
    if (joint || smoothOpt) return evaluateBridgeColumns(context, match, turns, joint, smoothOpt);
    return params?.columnar &&
      context.terminalLimit !== undefined &&
      context.candidates.length >= 128 &&
      context.terminalLimit * 2 <= context.candidates.length
      ? evaluateConvergedColumns(context, match, turns)
      : evaluateConvergedResponses(context, match, turns);
  },
});

export const reciprocalRankFusionOperator: ComputeOperator<RerankContext> = (
  inputs,
  { candidates },
  params,
) => {
  const { scores } = inputs.default as ScoredRanking;
  const byId = new Map(scores.map(({ id }, i) => [id, 1 / (61 + i)]));
  addReciprocalRanks(candidates, byId, "bm25");
  addReciprocalRanks(candidates, byId, "vectorScore");
  if (params?.residual) {
    // Bound the rank vote in the raw Converged score units.
    const votes = standardizeResponse(scores.map(({ id }) => byId.get(id)!));
    return {
      scores: scores
        .map(({ id, score }, i) => ({ id, score: score + 0.15 * Math.tanh(votes[i]!) }))
        .sort((a, b) => b.score - a.score),
    };
  }
  return {
    scores: scores
      .map(({ id }) => ({ id, score: byId.get(id)! }))
      .sort((a, b) => b.score - a.score),
  } satisfies ScoredRanking;
};

function addReciprocalRanks(
  candidates: RerankContext["candidates"],
  scores: Map<string, number>,
  channel: "bm25" | "vectorScore",
) {
  const observed = candidates
    .filter((candidate) => (candidate[channel] ?? 0) > 0)
    .sort((a, b) => b[channel]! - a[channel]!);
  if (
    !observed.length ||
    (observed.length === candidates.length && observed[0]![channel] === observed.at(-1)![channel])
  )
    return;
  let rank = 0;
  for (const [i, candidate] of observed.entries()) {
    if (i === 0 || candidate[channel] !== observed[i - 1]![channel]) rank = i;
    scores.set(candidate.id, (scores.get(candidate.id) ?? 0) + 1 / (61 + rank));
  }
}

function buildKernelParams(options: ConvergedRerankGraphOptions) {
  if (options.linear) return { linear: options.linear, ...options.joint };
  if (options.smoothHypergraph) {
    return { ...(options.joint ?? {}), smoothHypergraph: options.smoothHypergraph };
  }
  return options.joint ?? (options.columnar ? { columnar: true } : undefined);
}

function buildReadoutParams(options: ConvergedRerankGraphOptions) {
  const readout: Record<string, unknown> = {};
  if (options.feedback) readout.feedback = true;
  if (options.execution) readout.execution = options.execution;
  if (options.setHypergraph) readout.setHypergraph = options.setHypergraph;
  if (options.smoothHypergraph) readout.smoothHypergraph = options.smoothHypergraph;
  return Object.keys(readout).length > 0 ? readout : undefined;
}

/** Build a converged retrieval rerank ComputeGraphSpec. */
export function createConvergedRerankGraph(
  options: ConvergedRerankGraphOptions = {},
): ComputeGraphSpec {
  const { id = "converged-retrieval-v1", fusion } = options;
  const base = qkvGraph(
    id,
    {
      match: "converged_match",
      address: "converged_address",
      kernel: "converged_responses",
      readout: "converged_rerank",
    },
    {
      output: "converged_rank",
      kernel: buildKernelParams(options),
      readout: buildReadoutParams(options),
    },
  );
  if (!fusion) return base;
  return {
    ...base,
    nodes: [
      ...base.nodes,
      { id: "fusion", op: "retrieval_rrf", params: { residual: fusion === "residual" } },
    ],
    edges: [...base.edges, { from: base.output!, to: "fusion" }],
    output: "fusion",
  };
}

export const CONVERGED_RERANK_GRAPH: ComputeGraphSpec = createConvergedRerankGraph({
  id: "converged-retrieval-v1",
});

function bidirectionalGraph(
  id: string,
  offset4From3: boolean,
  speakerPrior = false,
  sessionScatter = false,
  residualModel?: "mlp_v1" | "mlp_v3",
  tail?: SmoothTailOptions,
): ComputeGraphSpec {
  return createConvergedRerankGraph({
    id,
    execution: "bounded",
    smoothHypergraph: {
      lambda: 1.5,
      onsetK: 6,
      tau: 2.0,
      mode: "bidir_cross",
      offset4From3,
      ...(speakerPrior ? { speakerPrior: true } : {}),
      ...(sessionScatter ? { sessionScatter: true } : {}),
      ...(residualModel ? { residualModel } : {}),
      ...(tail ? { tail } : {}),
      selection: { sessionDecay: 0.04, unmetTailSlots: 1, neighborTailSlots: 1 },
    },
  });
}
export const CONVERGED_BIDIR_CROSS_RERANK_GRAPH = bidirectionalGraph(
  "converged-bidir-cross-v1",
  false,
);
export const CONVERGED_BIDIR_CROSS_V2_GRAPH = bidirectionalGraph(
  "converged-bidir-cross-v2",
  true,
  true,
  true,
);
export const CONVERGED_BIDIR_CROSS_V3_GRAPH = createConvergedRerankGraph({
  id: "converged-bidir-cross-v3",
  execution: "bounded",
  smoothHypergraph: {
    lambda: 0.8,
    onsetK: 4,
    tau: 1.5,
    mode: "bidir_cross",
    offset4From3: false,
    speakerPrior: true,
    sessionScatter: true,
    residualModel: "mlp_v3",
    selection: { sessionDecay: 0.02, unmetTailSlots: 0, neighborTailSlots: 0 },
    tail: {
      freezeTop: 20,
      turnWeight: 1.5,
      turnRadius: 5,
      lengthWeight: 0.6,
      lengthFloor: 1000,
    },
  },
});
