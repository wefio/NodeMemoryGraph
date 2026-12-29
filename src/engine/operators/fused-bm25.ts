import type { Bm25PoolScores } from "./bm25-pool.ts";
import { computeBm25fRawPoolScores } from "./bm25f-neighborhoods.ts";
import { computeIncrementalBm25RawPoolScores } from "./incremental-bm25.ts";
import { scoreExpandedLexicalPool, type LexicalMatchOptions } from "./lexical-query-expansion.ts";
import type { RerankCandidate } from "./rerank-types.ts";

type WeightedLane = { readonly scores: Float64Array; readonly coefficient: number };

const EMPTY_LANE: WeightedLane = { scores: new Float64Array(0), coefficient: 0 };

function weightLane(raw: Bm25PoolScores | undefined, weight: number): WeightedLane {
  if (!raw || raw.maxScore <= 0) return EMPTY_LANE;
  // Each lane contributes weight * (raw score / its own maximum).
  // Share weight / maximum across candidates in this pool.
  const coefficient = weight / raw.maxScore;
  if (Number.isFinite(coefficient)) return { scores: raw.scores, coefficient };
  // Normalize first when hoisting the division would overflow.
  return { scores: raw.scores.map((score) => score / raw.maxScore), coefficient: weight };
}

function laneValue(lane: WeightedLane, index: number): number {
  return lane.coefficient * (lane.scores[index] ?? 0);
}

function fillSingleLane(
  out: Float64Array,
  lane: WeightedLane,
  size: number,
  poolIndices: readonly number[] | undefined,
): Float64Array {
  if (!lane.coefficient) return out;
  for (let i = 0; i < size; i += 1) out[poolIndices?.[i] ?? i] = laneValue(lane, i);
  return out;
}

function fillExactAndExpanded(
  out: Float64Array,
  field: WeightedLane,
  qtf: WeightedLane,
  expanded: WeightedLane,
  size: number,
  poolIndices: readonly number[] | undefined,
  exactScale: number,
): Float64Array {
  for (let i = 0; i < size; i += 1) {
    const idx = poolIndices?.[i] ?? i;
    out[idx] = laneValue(field, i) + laneValue(qtf, i) + exactScale * laneValue(expanded, i);
  }
  return out;
}

function applyExpandedLane(
  out: Float64Array,
  candidates: readonly RerankCandidate[],
  queryText: string,
  field: WeightedLane,
  qtf: WeightedLane,
  size: number,
  poolIndices: readonly number[] | undefined,
  bm25fWeight: number,
  qtfWeight: number,
  lexicalMatch: LexicalMatchOptions,
): Float64Array {
  const peak = Math.max(bm25fWeight, qtfWeight, 1);
  const expanded = weightLane(
    scoreExpandedLexicalPool(candidates, queryText, { ...lexicalMatch, poolIndices }),
    peak,
  );
  const hasExact = field.coefficient > 0 || qtf.coefficient > 0;
  if (!hasExact) return fillSingleLane(out, expanded, size, poolIndices);
  if (!expanded.coefficient) {
    return fillExactAndExpanded(out, field, qtf, EMPTY_LANE, size, poolIndices, 0);
  }
  const totalWeight = bm25fWeight + qtfWeight;
  const exactScale = totalWeight > 0 ? 0.35 * (totalWeight / peak) : 0.35;
  return fillExactAndExpanded(out, field, qtf, expanded, size, poolIndices, exactScale);
}

/** Combine the two BM25 scores after normalizing each against its own pool maximum. */
export function fusedBm25(
  candidates: readonly RerankCandidate[],
  queryText: string,
  options: {
    readonly bm25fWeight: number;
    readonly qtfWeight: number;
    readonly poolIndices?: readonly number[];
    readonly lexicalMatch?: LexicalMatchOptions;
  },
): Float64Array {
  const { bm25fWeight, qtfWeight, poolIndices, lexicalMatch } = options;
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
  const size = poolIndices?.length ?? candidates.length;
  if (lexicalMatch) {
    return applyExpandedLane(
      out,
      candidates,
      queryText,
      field,
      qtf,
      size,
      poolIndices,
      bm25fWeight,
      qtfWeight,
      lexicalMatch,
    );
  }
  if (!field.coefficient && !qtf.coefficient) {
    const rescue = weightLane(
      scoreExpandedLexicalPool(candidates, queryText, {
        poolIndices,
        prefix: false,
        substring: false,
        fuzzy: true,
        singleChar: true,
      }),
      Math.max(bm25fWeight + qtfWeight, 1),
    );
    return fillSingleLane(out, rescue, size, poolIndices);
  }
  return fillExactAndExpanded(out, field, qtf, EMPTY_LANE, size, poolIndices, 0);
}
