const VECTOR_WEIGHT = 0.75;
const LEXICAL_VARIANCE_FLOOR = 1e-4;
const MAX_SELECTIVITY_PRIOR = 4;
const BASE_SELECTIVITY_WEIGHT = 0.25;
const SINGLETON_SELECTIVITY_WEIGHT = 0.75;

interface ChannelScores {
  id: string;
  vectorScore: number;
  bm25: number;
}

/** Positive scores only. M2 is the sum of squared deviations from the mean. */
export interface Moments {
  readonly count: number;
  readonly mean: number;
  readonly m2: number;
}

export function positiveMoments(scores: Float64Array): Moments {
  let count = 0;
  let mean = 0;
  let m2 = 0;
  for (let i = 0; i < scores.length; i++) {
    const value = scores[i]!;
    if (!(value > 0)) continue;
    const delta = value - mean;
    const step = delta / (count + 1);
    m2 += delta * step * count;
    mean += step;
    count++;
  }
  return { count, mean, m2 };
}

/** Combine disjoint segments of the same channel before fitting a global scorer. */
export function mergeMoments(a: Moments, b: Moments): Moments {
  if (!a.count) return b;
  if (!b.count) return a;
  const count = a.count + b.count;
  const delta = b.mean - a.mean;
  return {
    count,
    mean: a.mean + delta * (b.count / count),
    m2: a.m2 + b.m2 + delta * delta * ((a.count * b.count) / count),
  };
}

function calibrate({ count, mean, m2 }: Moments) {
  if (!count) return (score: number) => score;
  const deviation = Math.sqrt(m2 / count) || 1;
  return (score: number) => (score - mean) / deviation;
}

function calibrateLexical(lexical: Moments, populationCount: number) {
  if (!lexical.count) return (score: number) => score;
  const deviation = Math.sqrt(lexical.m2 / lexical.count + LEXICAL_VARIANCE_FLOOR);
  const rarity =
    populationCount > lexical.count
      ? Math.min(MAX_SELECTIVITY_PRIOR, Math.log((populationCount + 1) / (lexical.count + 1)))
      : 0;
  const prior = (BASE_SELECTIVITY_WEIGHT + SINGLETON_SELECTIVITY_WEIGHT / lexical.count) * rarity;
  return (score: number) => (score - lexical.mean) / deviation + prior;
}

function lexicalOnly(_vector: number, bm25: number) {
  return bm25 > 0 ? Math.log1p(bm25) : 0;
}

export function fitLocalLogOdds(
  vector: Float64Array,
  lexical: Float64Array,
  globalVectorMoments?: Moments,
  globalLexicalMoments?: Moments,
) {
  const v =
    globalVectorMoments && globalVectorMoments.count > 0
      ? globalVectorMoments
      : positiveMoments(vector);
  if (!v.count) return lexicalOnly;
  const l =
    globalLexicalMoments && globalLexicalMoments.count > 0
      ? globalLexicalMoments
      : positiveMoments(lexical);
  return fitLocalLogOddsFromMoments(v, l);
}

export function fitLocalLogOddsFromMoments(vector: Moments, lexical: Moments) {
  if (!vector.count) return lexicalOnly;
  const vectorEvidence = calibrate(vector);
  const lexicalEvidence = calibrateLexical(lexical, vector.count);
  return (raw: number, bm25: number) => {
    const v = vectorEvidence(raw);
    return bm25 > 0
      ? Math.SQRT2 * (VECTOR_WEIGHT * v + (1 - VECTOR_WEIGHT) * lexicalEvidence(bm25))
      : v;
  };
}

export function fuseLocalLogOdds(
  vector: Float64Array,
  lexical: Float64Array,
  globalVectorMoments?: Moments,
  globalLexicalMoments?: Moments,
) {
  const score = fitLocalLogOdds(vector, lexical, globalVectorMoments, globalLexicalMoments);
  for (let i = 0; i < vector.length; i++) vector[i] = score(vector[i]!, lexical[i]!);
}

/** Fuse raw scores from the authorized candidate union using a fixed 3:1 vector preference. */
export function rankLocalLogOdds<T>(
  candidates: readonly T[],
  scoresOf: (candidate: T) => ChannelScores,
  globalVectorMoments?: Moments,
  globalLexicalMoments?: Moments,
): Array<{ candidate: T; score: number }> {
  const scores = candidates.map(scoresOf);
  const vector = new Float64Array(scores.length);
  const lexical = new Float64Array(scores.length);
  for (let i = 0; i < scores.length; i++) {
    vector[i] = scores[i]!.vectorScore;
    lexical[i] = scores[i]!.bm25;
  }
  fuseLocalLogOdds(vector, lexical, globalVectorMoments, globalLexicalMoments);
  const ranked = scores.map(({ id }, i) => ({ candidate: candidates[i]!, id, score: vector[i]! }));
  return ranked.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : Number(a.id > b.id)));
}
