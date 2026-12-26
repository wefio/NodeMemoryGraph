const HOP1_MIN_ROWS = 6;
const HOP1_POOL_LIMIT = 1000;
const HOP1_BOOST_TOP_K = 30;
const HOP1_SEED_K = 5;
const HOP1_RESTART = 0.5;
const HOP1_WEIGHT = 0.25;
const HOP1_COACT_WEIGHT = 0.15;
const HOP1_COACT_GATE_MIN = 0.45;
const HOP1_COACT_MAX_REM_TERMS = 5;
const HOP1_COACT_MIN_REM_IDF = 3.0;
const HOP1_COACT_UNMET_IDF_FLOOR = 0.5;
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
  readonly dfMap: ReadonlyMap<string, number>;
  readonly termToId: ReadonlyMap<string, number>;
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

const MAX_RIVET_TOKEN_CACHE = 16_384;
const MAX_FULL_GRAPH_CACHE = 8;

const RIVET_TOKEN_CACHE = new Map<string, readonly string[]>();

interface CachedFullGraph {
  readonly statements: readonly string[];
  readonly graph: LocalTermGraph | null;
}

const FULL_GRAPH_CACHE: CachedFullGraph[] = [];

function tokenizeRivetTerms(text: string): readonly string[] {
  const cached = RIVET_TOKEN_CACHE.get(text);
  if (cached) return cached;
  const unique = new Set<string>();
  const matches = text.toLowerCase().match(TOKEN_PATTERN);
  if (matches) {
    for (const tok of matches) {
      if (tok.length < 3 || STOPWORDS.has(tok)) continue;
      if (DIGITS_ONLY.test(tok) && tok.length < 4) continue;
      unique.add(tok);
    }
  }
  const tokens = Array.from(unique);
  if (RIVET_TOKEN_CACHE.size >= MAX_RIVET_TOKEN_CACHE) {
    const oldest = RIVET_TOKEN_CACHE.keys().next().value;
    if (oldest !== undefined) RIVET_TOKEN_CACHE.delete(oldest);
  }
  RIVET_TOKEN_CACHE.set(text, tokens);
  return tokens;
}

function statementsEqual(left: readonly string[], right: readonly string[]): boolean {
  const len = left.length;
  if (len !== right.length) return false;
  if (len > 0 && (left[0] !== right[0] || left[len - 1] !== right[len - 1])) return false;
  for (let i = 1; i < len - 1; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function findCachedFullGraph(
  statements: readonly string[],
): { hit: true; graph: LocalTermGraph | null } | { hit: false } {
  for (let i = FULL_GRAPH_CACHE.length - 1; i >= 0; i--) {
    const entry = FULL_GRAPH_CACHE[i]!;
    if (!statementsEqual(entry.statements, statements)) continue;
    if (i !== FULL_GRAPH_CACHE.length - 1) {
      FULL_GRAPH_CACHE.splice(i, 1);
      FULL_GRAPH_CACHE.push(entry);
    }
    return { hit: true, graph: entry.graph };
  }
  return { hit: false };
}

function rememberFullGraph(statements: readonly string[], graph: LocalTermGraph | null): void {
  FULL_GRAPH_CACHE.push({ statements, graph });
  if (FULL_GRAPH_CACHE.length > MAX_FULL_GRAPH_CACHE) {
    FULL_GRAPH_CACHE.shift();
  }
}

function buildLocalTermGraph(
  pool: Int32Array,
  statementAt: (index: number) => string,
): LocalTermGraph | null {
  const size = pool.length;
  const maxDf = Math.max(HOP1_MAX_DF_FLOOR, Math.floor(HOP1_MAX_DF_RATIO * size));
  const rawTerms: (readonly string[])[] = new Array(size);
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
    dfMap: df,
    termToId,
    termIdf: Float64Array.from(idfList),
    termDocs,
    docTerms,
    docIdfSum,
  };
}

function resolveFullPoolGraph(
  pool: Int32Array,
  statements: readonly string[],
): LocalTermGraph | null {
  const cached = findCachedFullGraph(statements);
  if (cached.hit) return cached.graph;
  const graph = buildLocalTermGraph(pool, (idx) => statements[idx]!);
  rememberFullGraph(statements, graph);
  return graph;
}

interface SeedSoftmaxResult {
  readonly seed: Float64Array;
  readonly top1PoolPos: number;
  readonly margin: number;
}

function computeSeedSoftmax(scores: Float64Array, pool: Int32Array): SeedSoftmaxResult {
  const size = pool.length;
  const seed = new Float64Array(size);
  const top = selectTopKPositions(scores, pool, HOP1_SEED_K);
  if (top.length === 0) return { seed, top1PoolPos: -1, margin: 0 };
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
  const margin = top.length >= 2 ? scores[pool[top[0]!]!]! - scores[pool[top[1]!]!]! : 0;
  return { seed, top1PoolPos: top[0]!, margin };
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

interface SharpResidualIntent {
  readonly gate: number;
  readonly remTerms: readonly { readonly tid: number; readonly idf: number }[];
  readonly remIdfSum: number;
}

function computeMoEGate(unmetRatio: number, margin: number): number {
  const z = 2.4 * (unmetRatio - 0.35) - Math.max(0, margin - 0.5);
  return 1 / (1 + Math.exp(-z));
}

function extractSharpResidualIntent(
  queryText: string,
  top1Stmt: string,
  graph: LocalTermGraph,
  margin: number,
): SharpResidualIntent | null {
  const anchorToks = new Set(tokenizeRivetTerms(top1Stmt));
  const qToks = tokenizeRivetTerms(queryText);
  let totalQIdf = 0;
  let unmetQIdf = 0;
  let maxRemIdf = 0;
  let remIdfSum = 0;
  const remTerms: { tid: number; idf: number }[] = [];
  for (const tok of qToks) {
    const df = graph.dfMap.get(tok) ?? 0;
    const idf =
      df > 0 ? Math.max(0, Math.log((graph.size + 1) / (df + 1))) : Math.log(graph.size + 1);
    totalQIdf += idf;
    if (anchorToks.has(tok) || !(idf > HOP1_COACT_UNMET_IDF_FLOOR)) continue;
    unmetQIdf += idf;
    if (idf > maxRemIdf) maxRemIdf = idf;
    const tid = graph.termToId.get(tok);
    if (tid !== undefined) {
      remTerms.push({ tid, idf });
      remIdfSum += idf;
    }
  }
  if (
    remTerms.length < 1 ||
    remTerms.length > HOP1_COACT_MAX_REM_TERMS ||
    maxRemIdf < HOP1_COACT_MIN_REM_IDF
  ) {
    return null;
  }
  const unmetRatio = totalQIdf > 1e-6 ? unmetQIdf / totalQIdf : 0;
  const gate = computeMoEGate(unmetRatio, margin);
  if (gate < HOP1_COACT_GATE_MIN) return null;
  return { gate, remTerms, remIdfSum };
}

function applyTopKBoost(
  scores: Float64Array,
  pool: Int32Array,
  signal: Float64Array,
  weight: number,
): void {
  const boostZ = normalizePositiveLogZ(signal, pool.length);
  const topBoosted = selectPoolIndices(signal, HOP1_BOOST_TOP_K);
  for (let i = 0; i < topBoosted.length; i++) {
    const p = topBoosted[i]!;
    const z = boostZ[p]!;
    if (z > 0) scores[pool[p]!] = scores[pool[p]!]! + weight * z;
  }
}

function applyCoactivationBoost(
  scores: Float64Array,
  pool: Int32Array,
  graph: LocalTermGraph,
  spread: Float64Array,
  top1Stmt: string,
  margin: number,
  queryText: string,
): void {
  const intent = extractSharpResidualIntent(queryText, top1Stmt, graph, margin);
  if (!intent || !(intent.remIdfSum > 0)) return;
  const pIntent1 = new Float64Array(pool.length);
  for (const { tid, idf } of intent.remTerms) {
    const docs = graph.termDocs[tid]!;
    const share = idf / intent.remIdfSum / docs.length;
    for (const d of docs) pIntent1[d] = pIntent1[d]! + share;
  }
  const pIntentSpread = propagateOneHop(graph, pIntent1);
  const coact = new Float64Array(pool.length);
  for (let p = 0; p < pool.length; p++) {
    const pIntent2 = HOP1_RESTART * pIntent1[p]! + (1 - HOP1_RESTART) * pIntentSpread[p]!;
    const prod = spread[p]! * pIntent2;
    coact[p] = prod > 0 ? Math.sqrt(prod) : 0;
  }
  applyTopKBoost(scores, pool, coact, HOP1_COACT_WEIGHT * intent.gate);
}

/**
 * In-place 1-hop restart propagation (HOP1-R):
 *   p1 = 0.5 * s + 0.5 * sT,  score[i] += 0.25 * clip(z(log1p(P * p1[i])), 0, 4)
 * Runs strictly on the Stage-1 Top-1,000 local pool with zero extra embeddings or tables.
 * Score boosts are applied only to the Top-30 pool positions ranked by `p1` (while z-score
 * normalization stays over all positive pool entries) to avoid lifting mid-tail distractors.
 * When `queryText` is provided and the query has a sharp uncovered rare intent
 * (1..5 remaining terms, max IDF >= 3.0, MoE gate >= 0.45), also adds a sparse Top-30
 * dual-source co-activation boost `0.15 * gate * z(sqrt(sT * p_intent2))`.
 */
export function applyHop1RivetBoost(
  scores: Float64Array,
  statementAt: (index: number) => string,
  queryText?: string,
): void {
  if (scores.length < HOP1_MIN_ROWS || !hasScoreVariance(scores)) return;
  const pool = selectPoolIndices(scores, HOP1_POOL_LIMIT);
  const fullPool = pool.length === scores.length;
  const statements = fullPool
    ? Array.from({ length: pool.length }, (_, i) => statementAt(i))
    : undefined;
  const graph = statements
    ? resolveFullPoolGraph(pool, statements)
    : buildLocalTermGraph(pool, statementAt);
  if (!graph) return;
  const { seed, top1PoolPos, margin } = computeSeedSoftmax(scores, pool);
  const spread = propagateOneHop(graph, seed);
  const restarted = new Float64Array(pool.length);
  for (let p = 0; p < pool.length; p++) {
    restarted[p] = HOP1_RESTART * seed[p]! + (1 - HOP1_RESTART) * spread[p]!;
  }
  applyTopKBoost(scores, pool, restarted, HOP1_WEIGHT);
  if (queryText && top1PoolPos >= 0) {
    const top1Stmt = statements ? statements[top1PoolPos]! : statementAt(pool[top1PoolPos]!);
    applyCoactivationBoost(scores, pool, graph, spread, top1Stmt, margin, queryText);
  }
}
