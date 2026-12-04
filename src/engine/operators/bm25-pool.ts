export interface Bm25PoolScores {
  readonly scores: Float64Array;
  readonly maxScore: number;
}

export function bm25Idf(size: number, documentFrequency: number): number {
  return documentFrequency > 0 ? Math.log((size + 1) / (documentFrequency + 0.5)) : 0;
}

/** The common k1 + 1 factor cancels when the lane is divided by its maximum. */
export function bm25TfFraction(tf: number, scaledK1: number): number {
  return tf / (tf + scaledK1);
}

export function normalizeBm25PoolScores(
  raw: Bm25PoolScores | undefined,
  size: number,
  poolIndices?: readonly number[],
): Float64Array {
  const out = new Float64Array(size);
  if (!raw || raw.maxScore <= 0) return out;
  for (let i = 0; i < raw.scores.length; i += 1) {
    out[poolIndices?.[i] ?? i] = raw.scores[i]! / raw.maxScore;
  }
  return out;
}
