const HOP1_MIN_ROWS = 6;
const HOP1_POOL_LIMIT = 1000;
const HOP1_BOOST_TOP_K = 30;
const HOP1_SEED_K = 5;
const HOP1_RESTART = 0.5;
const HOP1_WEIGHT = 0.25;
const HOP1_MAX_Z = 4;
const HOP1_MIN_DF = 2;
const HOP1_MAX_DF_FLOOR = 25;
const HOP1_MAX_DF_RATIO = 0.1;
const HOP1_MASS_EPS = 1e-12;

const TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;
const DIGITS_ONLY = /^\d+$/;

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "that",
  "this",
  "with",
  "you",
  "your",
  "are",
  "was",
  "were",
  "have",
  "has",
  "had",
  "not",
  "but",
  "from",
  "they",
  "their",
  "them",
  "she",
  "her",
  "him",
  "his",
  "also",
  "just",
  "only",
  "very",
  "more",
  "most",
  "some",
  "any",
  "all",
  "both",
  "each",
  "few",
  "other",
  "such",
  "own",
  "same",
  "too",
  "out",
  "off",
  "down",
  "did",
  "does",
  "done",
  "been",
  "being",
  "its",
  "our",
  "ours",
  "yours",
  "here",
  "there",
  "now",
  "like",
  "know",
  "think",
  "want",
  "said",
  "told",
  "asked",
  "mentioned",
  "user",
  "assistant",
  "yes",
  "yeah",
  "well",
  "really",
  "got",
  "get",
  "going",
  "went",
  "make",
  "made",
  "take",
  "took",
  "good",
  "great",
  "nice",
  "new",
  "much",
  "many",
  "lot",
  "lots",
  "thing",
  "things",
  "way",
  "still",
  "even",
  "back",
  "because",
  "while",
  "during",
  "through",
  "since",
  "until",
  "around",
  "please",
  "thank",
  "thanks",
  "sure",
  "okay",
  "right",
  "always",
  "never",
  "sometimes",
  "often",
  "maybe",
  "actually",
  "probably",
]);

interface LocalTermGraph {
  readonly size: number;
  readonly termIdf: Float64Array;
  readonly termDocs: readonly (readonly number[])[];
  readonly docTerms: readonly (readonly number[])[];
  readonly docIdfSum: Float64Array;
}

function hasScoreVariance(scores: Float64Array): boolean {
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < scores.length; i++) {
    const v = scores[i]!;
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return max > min;
}

function isWorseIndex(scoreA: number, idxA: number, scoreB: number, idxB: number): boolean {
  return scoreA < scoreB || (scoreA === scoreB && idxA > idxB);
}

function siftUpPool(hScores: Float64Array, hIdx: Int32Array, start: number): void {
  let i = start;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (!isWorseIndex(hScores[i]!, hIdx[i]!, hScores[parent]!, hIdx[parent]!)) break;
    const ts = hScores[parent]!;
    hScores[parent] = hScores[i]!;
    hScores[i] = ts;
    const ti = hIdx[parent]!;
    hIdx[parent] = hIdx[i]!;
    hIdx[i] = ti;
    i = parent;
  }
}

function siftDownPool(hScores: Float64Array, hIdx: Int32Array, size: number): void {
  let i = 0;
  while (true) {
    const left = (i << 1) + 1;
    const right = left + 1;
    let worst = i;
    if (left < size && isWorseIndex(hScores[left]!, hIdx[left]!, hScores[worst]!, hIdx[worst]!)) {
      worst = left;
    }
    if (
      right < size &&
      isWorseIndex(hScores[right]!, hIdx[right]!, hScores[worst]!, hIdx[worst]!)
    ) {
      worst = right;
    }
    if (worst === i) break;
    const ts = hScores[i]!;
    hScores[i] = hScores[worst]!;
    hScores[worst] = ts;
    const ti = hIdx[i]!;
    hIdx[i] = hIdx[worst]!;
    hIdx[worst] = ti;
    i = worst;
  }
}

function selectPoolIndices(scores: Float64Array, limit: number): Int32Array {
  const n = scores.length;
  if (n <= limit) {
    const all = new Int32Array(n);
    for (let i = 0; i < n; i++) all[i] = i;
    return all;
  }
  const hScores = new Float64Array(limit);
  const hIdx = new Int32Array(limit);
  let len = 0;
  for (let i = 0; i < n; i++) {
    const s = scores[i]!;
    if (!Number.isFinite(s)) continue;
    if (len < limit) {
      hScores[len] = s;
      hIdx[len] = i;
      siftUpPool(hScores, hIdx, len);
      len += 1;
    } else if (isWorseIndex(hScores[0]!, hIdx[0]!, s, i)) {
      hScores[0] = s;
      hIdx[0] = i;
      siftDownPool(hScores, hIdx, len);
    }
  }
  return len === limit ? hIdx : hIdx.subarray(0, len);
}

function tokenizeRivetTerms(text: string): Set<string> {
  const unique = new Set<string>();
  const matches = text.toLowerCase().match(TOKEN_PATTERN);
  if (!matches) return unique;
  for (const tok of matches) {
    if (tok.length < 3 || STOPWORDS.has(tok)) continue;
    if (DIGITS_ONLY.test(tok) && tok.length < 4) continue;
    unique.add(tok);
  }
  return unique;
}

function buildLocalTermGraph(
  pool: Int32Array,
  statementAt: (index: number) => string,
): LocalTermGraph | null {
  const size = pool.length;
  const maxDf = Math.max(HOP1_MAX_DF_FLOOR, Math.floor(HOP1_MAX_DF_RATIO * size));
  const rawTerms: Set<string>[] = new Array(size);
  const df = new Map<string, number>();
  for (let p = 0; p < size; p++) {
    const terms = tokenizeRivetTerms(statementAt(pool[p]!));
    rawTerms[p] = terms;
    for (const term of terms) df.set(term, (df.get(term) ?? 0) + 1);
  }
  const termToId = new Map<string, number>();
  const idfList: number[] = [];
  const termDocs: number[][] = [];
  for (const [term, count] of df) {
    if (count < HOP1_MIN_DF || count > maxDf) continue;
    termToId.set(term, idfList.length);
    idfList.push(Math.log((size + 1) / (count + 1)));
    termDocs.push([]);
  }
  if (idfList.length === 0) return null;
  const docTerms: number[][] = Array.from({ length: size }, () => []);
  const docIdfSum = new Float64Array(size);
  for (let p = 0; p < size; p++) {
    let sum = 0;
    for (const term of rawTerms[p]!) {
      const tid = termToId.get(term);
      if (tid === undefined) continue;
      termDocs[tid]!.push(p);
      docTerms[p]!.push(tid);
      sum += idfList[tid]!;
    }
    docIdfSum[p] = sum;
  }
  return {
    size,
    termIdf: Float64Array.from(idfList),
    termDocs,
    docTerms,
    docIdfSum,
  };
}

function computeSeedSoftmax(scores: Float64Array, pool: Int32Array): Float64Array {
  const size = pool.length;
  const seed = new Float64Array(size);
  const top = selectTopKPositions(scores, pool, HOP1_SEED_K);
  if (top.length === 0) return seed;
  let maxScore = -Infinity;
  for (const p of top) {
    const s = scores[pool[p]!]!;
    if (s > maxScore) maxScore = s;
  }
  let sum = 0;
  for (const p of top) {
    const w = Math.exp(scores[pool[p]!]! - maxScore);
    seed[p] = w;
    sum += w;
  }
  if (sum > 0) {
    for (const p of top) seed[p] = seed[p]! / sum;
  }
  return seed;
}

function selectTopKPositions(scores: Float64Array, pool: Int32Array, k: number): number[] {
  const best: number[] = [];
  for (let p = 0; p < pool.length; p++) {
    const s = scores[pool[p]!]!;
    if (!Number.isFinite(s)) continue;
    let insertAt = best.length;
    while (insertAt > 0) {
      const prev = best[insertAt - 1]!;
      const prevScore = scores[pool[prev]!]!;
      if (!isWorseIndex(prevScore, pool[prev]!, s, pool[p]!)) break;
      insertAt -= 1;
    }
    if (insertAt < k) {
      best.splice(insertAt, 0, p);
      if (best.length > k) best.pop();
    }
  }
  return best;
}

function propagateOneHop(graph: LocalTermGraph, seed: Float64Array): Float64Array {
  const termMass = new Float64Array(graph.termIdf.length);
  for (let d = 0; d < graph.size; d++) {
    const mass = seed[d]!;
    if (mass <= HOP1_MASS_EPS) continue;
    const idfSum = graph.docIdfSum[d]!;
    if (!(idfSum > 0)) continue;
    const factor = mass / idfSum;
    for (const tid of graph.docTerms[d]!) {
      termMass[tid] = termMass[tid]! + factor * graph.termIdf[tid]!;
    }
  }
  const spread = new Float64Array(graph.size);
  for (let tid = 0; tid < termMass.length; tid++) {
    const mass = termMass[tid]!;
    if (mass <= HOP1_MASS_EPS) continue;
    const docs = graph.termDocs[tid]!;
    const share = mass / docs.length;
    for (const d of docs) spread[d] = spread[d]! + share;
  }
  return spread;
}

function normalizePositiveLogZ(raw: Float64Array, poolSize: number): Float64Array {
  const logged = new Float64Array(raw.length);
  let count = 0;
  let mean = 0;
  let m2 = 0;
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i]!;
    if (v <= HOP1_MASS_EPS) continue;
    const lv = Math.log1p(poolSize * v);
    logged[i] = lv;
    count += 1;
    const delta = lv - mean;
    mean += delta / count;
    m2 += delta * (lv - mean);
  }
  if (count === 0) return logged;
  const sd = Math.sqrt(m2 / count) || 1;
  for (let i = 0; i < logged.length; i++) {
    if (logged[i]! > 0) {
      logged[i] = Math.max(0, Math.min(HOP1_MAX_Z, (logged[i]! - mean) / sd));
    }
  }
  return logged;
}

/**
 * In-place 1-hop restart propagation (HOP1-R):
 *   p1 = 0.5 * s + 0.5 * sT,  score[i] += 0.25 * clip(z(log1p(P * p1[i])), 0, 4)
 * Runs strictly on the Stage-1 Top-1,000 local pool with zero extra embeddings or tables.
 * Score boosts are applied only to the Top-30 pool positions ranked by `p1` (while z-score
 * normalization stays over all positive pool entries) to avoid lifting mid-tail distractors.
 */
export function applyHop1RivetBoost(
  scores: Float64Array,
  statementAt: (index: number) => string,
): void {
  if (scores.length < HOP1_MIN_ROWS || !hasScoreVariance(scores)) return;
  const pool = selectPoolIndices(scores, HOP1_POOL_LIMIT);
  const graph = buildLocalTermGraph(pool, statementAt);
  if (!graph) return;
  const seed = computeSeedSoftmax(scores, pool);
  const spread = propagateOneHop(graph, seed);
  const restarted = new Float64Array(pool.length);
  for (let p = 0; p < pool.length; p++) {
    restarted[p] = HOP1_RESTART * seed[p]! + (1 - HOP1_RESTART) * spread[p]!;
  }
  const boostZ = normalizePositiveLogZ(restarted, pool.length);
  const topBoosted = selectPoolIndices(restarted, HOP1_BOOST_TOP_K);
  for (let i = 0; i < topBoosted.length; i++) {
    const p = topBoosted[i]!;
    const z = boostZ[p]!;
    if (z > 0) scores[pool[p]!] = scores[pool[p]!]! + HOP1_WEIGHT * z;
  }
}
