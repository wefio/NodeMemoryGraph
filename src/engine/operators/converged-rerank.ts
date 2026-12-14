/**
 * Converged retrieval rerank operator and compute graph (`converged-retrieval-v1`).
 *
 * Extracts the 32 shared O(N) live features from the eligible candidate pool and
 * applies the exported residual MLP where the readout needs exact values.
 */

import { feedbackPrefix, fullFeedback } from "./feedback-prefix.ts";
import type { ComputeGraphSpec, ComputeOperator } from "../../compute/compute-graph.ts";
import {
  CONVERGED_FEATURE_DIM,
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
  convergedBounds,
  scoreConvergedCandidates,
  scoreConvergedPrefix,
} from "./converged-scorer.ts";
import { standardizeResponse } from "./response-readout.ts";
import { qkvOperators, qkvGraph } from "./qkv.ts";
import { positiveReadout } from "./bounded-readout.ts";
import type { RerankContext, ScoredRanking } from "./rerank-types.ts";

export interface ConvergedRerankGraphOptions {
  readonly id?: string;
  readonly execution?: "bounded" | "floor";
  readonly columnar?: boolean;
  readonly feedback?: boolean;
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
    const { data } = matrix;
    for (let i = 0; i < n; i++) {
      const base = i * CONVERGED_FEATURE_DIM;
      rawScores[i] =
        data[base + Z_F0_INDEX]! +
        0.25 * data[base + Z_BM25_INDEX]! +
        0.25 * data[base + LIT_IDF_INDEX]!;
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
): ScoredRanking | undefined {
  const { candidates } = context;
  const n = candidates.length;
  const count = context.trace?.count;
  if (
    context.terminalLimit !== undefined &&
    matrix.numCandidates === n &&
    (execution === "bounded" || execution === "floor")
  ) {
    const prefix = scoreConvergedPrefix(
      matrix,
      context.terminalLimit,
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

/** Score and deterministically rank all eligible candidates with the converged MLP scorer. */
export const convergedRerankOperator: ComputeOperator<RerankContext> = (
  inputs,
  context,
  params,
): ScoredRanking => {
  const { candidates } = context;
  const n = candidates.length;
  if (n === 0) return { scores: [] };
  const residualScale =
    typeof params?.residualScale === "number" && Number.isFinite(params.residualScale)
      ? params.residualScale
      : 1;
  const matrix =
    (inputs.default as ConvergedInput | undefined) ?? extractConvergedFeatureMatrix(context);
  const count = context.trace?.count;
  count?.("responses", n);
  const prefix =
    params?.feedback === true
      ? terminalFeedback(context, matrix, residualScale, params.execution)
      : terminalScores(context, matrix, residualScale, params?.execution);
  if (prefix) return prefix;
  return completeReadout(context, matrix, residualScale, params?.feedback === true);
};

function completeReadout(
  context: RerankContext,
  matrix: ConvergedInput,
  residualScale: number,
  feedback: boolean,
) {
  const { candidates } = context;
  const n = candidates.length;
  const count = context.trace?.count;
  count?.("mlp", n < TINY_POOL_THRESHOLD ? 0 : n);
  count?.("featureRows", n);
  const rawScores = fullScores(materializeConverged(matrix), residualScale);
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

export const {
  match: convergedMatchOperator,
  address: convergedAddressOperator,
  kernel: convergedResponsesOperator,
} = qkvOperators<
  ConvergedMatchResponses,
  ConvergedInput,
  ReturnType<typeof addressConvergedResponses>
>({
  match: matchConvergedResponses,
  address: addressConvergedResponses,
  evaluate: (context, match, turns, params) =>
    params?.columnar &&
    context.terminalLimit !== undefined &&
    context.candidates.length >= 128 &&
    context.terminalLimit * 2 <= context.candidates.length
      ? evaluateConvergedColumns(context, match, turns)
      : evaluateConvergedResponses(context, match, turns),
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
      kernel: options.columnar ? { columnar: true } : undefined,
      readout: options.feedback
        ? { feedback: true, ...(options.execution ? { execution: options.execution } : {}) }
        : options.execution
          ? { execution: options.execution }
          : undefined,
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
