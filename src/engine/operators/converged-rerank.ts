/**
 * Converged retrieval rerank operator and compute graph (`converged-retrieval-v1`).
 *
 * Extracts the 32 shared O(N) live features from the eligible candidate pool and
 * scores all candidates with the exported store-grouped CV bounded residual MLP.
 */

import type { ComputeGraphSpec, ComputeOperator } from "../../compute/compute-graph.ts";
import { CONVERGED_FEATURE_DIM, extractConvergedFeatureMatrix } from "./converged-features.ts";
import { scoreConvergedCandidates } from "./converged-scorer.ts";
import type { RerankContext, ScoredCandidateId, ScoredRanking } from "./rerank-types.ts";

export interface ConvergedRerankGraphOptions {
  readonly id?: string;
}

const TINY_POOL_THRESHOLD = 5;
const Z_BM25_INDEX = 3;
const Z_F0_INDEX = 5;
const LIT_IDF_INDEX = 18;

/** Score and deterministically rank all eligible candidates with the converged MLP scorer. */
export const convergedRerankOperator: ComputeOperator<RerankContext> = (
  _inputs,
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
  const matrix = extractConvergedFeatureMatrix(context);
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

/** Build a converged retrieval rerank ComputeGraphSpec. */
export function createConvergedRerankGraph(
  options: ConvergedRerankGraphOptions = {},
): ComputeGraphSpec {
  const { id = "converged-retrieval-v1" } = options;
  return {
    id,
    nodes: [{ id: "converged_rank", op: "converged_rerank" }],
    edges: [],
    output: "converged_rank",
  };
}

export const CONVERGED_RERANK_GRAPH: ComputeGraphSpec = createConvergedRerankGraph({
  id: "converged-retrieval-v1",
});
