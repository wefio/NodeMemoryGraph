const VECTOR_WEIGHT = 0.75;

interface ChannelScores {
  id: string;
  vectorScore: number;
  bm25: number;
}

// Both channels reuse the same scratch. Only scalar statistics escape this pass.
function calibrate(
  scores: readonly ChannelScores[],
  channel: "vectorScore" | "bm25",
  scratch: Float64Array,
): (score: number) => number {
  let count = 0;
  for (let i = 0; i < scores.length; i++) {
    const value = scores[i]![channel];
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

/** Fuse raw scores from the authorized candidate union using a fixed 3:1 vector preference. */
export function rankLocalLogOdds<T>(
  candidates: readonly T[],
  scoresOf: (candidate: T) => ChannelScores,
): Array<{ candidate: T; score: number }> {
  const scores = candidates.map(scoresOf);
  if (!scores.some((row) => row.vectorScore > 0)) {
    return scores
      .map(({ id, bm25 }, index) => ({
        candidate: candidates[index]!,
        id,
        score: bm25 > 0 ? Math.log1p(bm25) : 0,
      }))
      .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : Number(a.id > b.id)));
  }
  const scratch = new Float64Array(scores.length);
  const vectorEvidence = calibrate(scores, "vectorScore", scratch);
  const lexicalEvidence = calibrate(scores, "bm25", scratch);
  const ranked = scores.map(({ id, vectorScore, bm25 }, index) => {
    const vector = vectorEvidence(vectorScore);
    const score =
      bm25 > 0
        ? Math.SQRT2 * (VECTOR_WEIGHT * vector + (1 - VECTOR_WEIGHT) * lexicalEvidence(bm25))
        : vector;
    return { candidate: candidates[index]!, id, score };
  });
  return ranked.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : Number(a.id > b.id)));
}
