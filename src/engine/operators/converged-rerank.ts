/**
 * Converged retrieval rerank operator and compute graph (`converged-retrieval-v1`).
 *
 * Extracts the 32 shared O(N) live features from the eligible candidate pool and
 * scores all candidates with the exported store-grouped CV bounded residual MLP.
 */

import type { ComputeGraphSpec, ComputeOperator } from "../../compute/compute-graph.ts";
import {
  CONVERGED_FEATURE_DIM,
  matchConvergedResponses,
  addressConvergedResponses,
  evaluateConvergedResponses,
  extractConvergedFeatureMatrix,
  type ConvergedFeatureMatrix,
} from "./converged-features.ts";
import { scoreConvergedCandidates } from "./converged-scorer.ts";
import type { RerankContext, ScoredCandidateId, ScoredRanking } from "./rerank-types.ts";

export interface ConvergedRerankGraphOptions {
  readonly id?: string;
  readonly fusion?: "rrf";
}

const TINY_POOL_THRESHOLD = 5;
const Z_BM25_INDEX = 3;
const Z_F0_INDEX = 5;
const LIT_IDF_INDEX = 18;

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
    (inputs.default as ConvergedFeatureMatrix | undefined) ??
    extractConvergedFeatureMatrix(context);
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

  let minScore = Number.POSITIVE_INFINITY;
  for (let i = 0; i < n; i++) {
    const val = rawScores[i]!;
    const resolved = Number.isFinite(val) ? val : candidates[i]!.combinedScore;
    rawScores[i] = resolved;
    if (resolved < minScore) minScore = resolved;
  }
  const shift = minScore < 1 ? 1 - minScore : 0;

  const ranked: Array<{ id: string; index: number; score: number }> = new Array(n);
  for (let i = 0; i < n; i++) {
    ranked[i] = {
      id: candidates[i]!.id,
      index: i,
      score: rawScores[i]! + shift,
    };
  }
  ranked.sort((left, right) => right.score - left.score || left.index - right.index);
  const scores: ScoredCandidateId[] = ranked.map(({ id, score }) => ({ id, score }));
  return { scores };
};

export const convergedMatchOperator: ComputeOperator<RerankContext> = (_inputs, context) =>
  matchConvergedResponses(context);

export const convergedAddressOperator: ComputeOperator<RerankContext> = (_inputs, context) =>
  addressConvergedResponses(context);

export const convergedResponsesOperator: ComputeOperator<RerankContext> = (inputs, context) =>
  evaluateConvergedResponses(
    context,
    inputs.match as ReturnType<typeof matchConvergedResponses>,
    inputs.address as ReturnType<typeof addressConvergedResponses>,
  );

export const reciprocalRankFusionOperator: ComputeOperator<RerankContext> = (
  inputs,
  { candidates },
) => {
  const { scores } = inputs.default as ScoredRanking;
  const byId = new Map(scores.map(({ id }, i) => [id, 1 / (61 + i)]));
  addReciprocalRanks(candidates, byId, "bm25");
  addReciprocalRanks(candidates, byId, "vectorScore");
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
  return {
    id,
    nodes: [
      { id: "match", op: "converged_match" },
      { id: "address", op: "converged_address" },
      { id: "responses", op: "converged_responses" },
      { id: "converged_rank", op: "converged_rerank" },
      ...(fusion ? [{ id: "fusion", op: "retrieval_rrf" }] : []),
    ],
    edges: [
      { from: "match", to: "responses", port: "match" },
      { from: "address", to: "responses", port: "address" },
      { from: "responses", to: "converged_rank" },
      ...(fusion ? [{ from: "converged_rank", to: "fusion" }] : []),
    ],
    output: fusion ? "fusion" : "converged_rank",
  };
}

export const CONVERGED_RERANK_GRAPH: ComputeGraphSpec = createConvergedRerankGraph({
  id: "converged-retrieval-v1",
});
