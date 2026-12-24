const VECTOR_WEIGHT = 0.75;

interface ChannelScores {
  id: string;
  vectorScore: number;
  bm25: number;
}

// Both channels reuse the same scratch. Only scalar statistics escape this pass.
function calibrate(scores: Float64Array, scratch: Float64Array): (score: number) => number {
  let count = 0;
  for (let i = 0; i < scores.length; i++) {
    const value = scores[i]!;
    if (value > 0) scratch[count++] = value;
  }
  if (!count) return (score) => score;
  const positive = scratch.subarray(0, count).sort();
  const middle = Math.floor(count / 2);
  const median = count % 2 ? positive[middle]! : (positive[middle - 1]! + positive[middle]!) / 2;
  if (positive[0] === positive[count - 1]) return (score) => score - median;
  let sum = 0;
  for (let i = 0; i < count; i++) sum += positive[i]!;
  const mean = sum / count;
  let squared = 0;
  for (let i = 0; i < count; i++) squared += (positive[i]! - mean) ** 2;
  const deviation = Math.sqrt(squared / count) || 1;
  return (score) => (score - median) / deviation;
}

// Calibrate once over all eligible rows. A downstream consumer can compute
// the final score as it projects each row, without storing a third column.
export function fitLocalLogOdds(vector: Float64Array, lexical: Float64Array) {
  if (!vector.some((value) => value > 0))
    return (_vector: number, bm25: number) => (bm25 > 0 ? Math.log1p(bm25) : 0);
  const scratch = new Float64Array(vector.length);
  const vectorEvidence = calibrate(vector, scratch);
  const lexicalEvidence = calibrate(lexical, scratch);
  return (raw: number, bm25: number) => {
    const v = vectorEvidence(raw);
    return bm25 > 0
      ? Math.SQRT2 * (VECTOR_WEIGHT * v + (1 - VECTOR_WEIGHT) * lexicalEvidence(bm25))
      : v;
  };
}

export function fuseLocalLogOdds(vector: Float64Array, lexical: Float64Array) {
  const score = fitLocalLogOdds(vector, lexical);
  for (let i = 0; i < vector.length; i++) vector[i] = score(vector[i]!, lexical[i]!);
}

/** Fuse raw scores from the authorized candidate union using a fixed 3:1 vector preference. */
export function rankLocalLogOdds<T>(
  candidates: readonly T[],
  scoresOf: (candidate: T) => ChannelScores,
): Array<{ candidate: T; score: number }> {
  const scores = candidates.map(scoresOf);
  const vector = new Float64Array(scores.length);
  const lexical = new Float64Array(scores.length);
  for (let i = 0; i < scores.length; i++) {
    vector[i] = scores[i]!.vectorScore;
    lexical[i] = scores[i]!.bm25;
  }
  fuseLocalLogOdds(vector, lexical);
  const ranked = scores.map(({ id }, i) => ({ candidate: candidates[i]!, id, score: vector[i]! }));
  return ranked.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : Number(a.id > b.id)));
}
