import type { Bm25PoolScores } from "./bm25-pool.ts";
import { computeBm25fRawPoolScores } from "./bm25f-neighborhoods.ts";
import { computeIncrementalBm25RawPoolScores } from "./incremental-bm25.ts";
import type { RerankCandidate } from "./rerank-types.ts";

const EMPTY_LANE = { scores: new Float64Array(0), coefficient: 0 };

function weightLane(raw: Bm25PoolScores | undefined, weight: number) {
  if (!raw || raw.maxScore <= 0) return EMPTY_LANE;
  // Each lane contributes weight * (raw score / its own maximum).
  // Share weight / maximum across candidates in this pool.
  const coefficient = weight / raw.maxScore;
  if (Number.isFinite(coefficient)) return { scores: raw.scores, coefficient };
  // Normalize first when hoisting the division would overflow.
  return { scores: raw.scores.map((score) => score / raw.maxScore), coefficient: weight };
}

/** Combine the two BM25 scores after normalizing each against its own pool maximum. */
export function fusedBm25(
  candidates: readonly RerankCandidate[],
  queryText: string,
  options: {
    readonly bm25fWeight: number;
    readonly qtfWeight: number;
    readonly poolIndices?: readonly number[];
  },
): Float64Array {
  const { bm25fWeight, qtfWeight, poolIndices } = options;
  const out = new Float64Array(candidates.length);
  const field = weightLane(
    bm25fWeight ? computeBm25fRawPoolScores(candidates, queryText, { poolIndices }) : undefined,
    bm25fWeight,
  );
  const qtf = weightLane(
    qtfWeight
      ? computeIncrementalBm25RawPoolScores(candidates, queryText, {
          variant: "bm25_qtf",
          poolIndices,
        })
      : undefined,
    qtfWeight,
  );
  if (!field.coefficient && !qtf.coefficient) return out;
  const size = poolIndices?.length ?? candidates.length;
  for (let i = 0; i < size; i += 1) {
    out[poolIndices?.[i] ?? i] =
      field.coefficient * (field.scores[i] ?? 0) + qtf.coefficient * (qtf.scores[i] ?? 0);
  }
  return out;
}
