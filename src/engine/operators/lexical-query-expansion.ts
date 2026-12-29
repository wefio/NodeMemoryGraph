import { bm25Idf, bm25TfFraction, type Bm25PoolScores } from "./bm25-pool.ts";
import { getRerankCandidateIndex, type RerankCandidate } from "./rerank-types.ts";

export type LexicalMatchKind = "exact" | "prefix" | "substring" | "fuzzy" | "single_char";

export interface LexicalMatchOptions {
  readonly prefix?: boolean;
  readonly substring?: boolean;
  readonly fuzzy?: boolean;
  readonly singleChar?: boolean;
  readonly maxExpansionsPerTerm?: number;
}

export interface ExpandedQueryTerm {
  readonly queryTerm: string;
  readonly matchedTerm: string;
  readonly weight: number;
  readonly kind: LexicalMatchKind;
  readonly distance?: number;
}

const CJK_CHAR_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3005\u30FC\uFF70]/u;
const SINGLE_CJK_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3005\u30FC\uFF70]/gu;
const LATIN_WORD_RE = /[\p{L}\p{N}]+/gu;
const NON_CJK_TOKEN_RE = /[a-z0-9_]+/gu;

const PREFIX_WEIGHT = 0.75;
const SUBSTRING_WEIGHT = 0.55;
const SINGLE_CHAR_EXACT_WEIGHT = 0.75;
const SINGLE_CHAR_CONTAINS_WEIGHT = 0.55;
const FUZZY_D1_WEIGHT = 0.45;
const FUZZY_D2_WEIGHT = 0.25;
const DEFAULT_MAX_EXPANSIONS = 8;
const DEFAULT_MAX_SINGLE_CHAR_EXPANSIONS = 16;

export function isCjkChar(ch: string): boolean {
  return ch.length === 1 && CJK_CHAR_RE.test(ch);
}

/** Allowed OSA edit distance for non-CJK query terms (matching PaperMod thresholds). */
export function allowedOsaDistance(term: string): number {
  if (!term || CJK_CHAR_RE.test(term)) return 0;
  const len = term.length;
  if (len <= 3) return 0;
  if (len <= 7) return 1;
  return 2;
}

function initOsaRow(width: number): [Int32Array, Int32Array, Int32Array] {
  return [new Int32Array(width), new Int32Array(width), new Int32Array(width)];
}

function fillOsaRow(
  a: string,
  b: string,
  i: number,
  prevPrev: Int32Array,
  prev: Int32Array,
  curr: Int32Array,
): number {
  curr[0] = i;
  let rowMin = i;
  const ca = a.charCodeAt(i - 1);
  const canSwapPrev = i > 1;
  const caPrev = canSwapPrev ? a.charCodeAt(i - 2) : -1;
  for (let j = 1; j <= b.length; j += 1) {
    const cb = b.charCodeAt(j - 1);
    const cost = ca === cb ? 0 : 1;
    let val = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    if (canSwapPrev && j > 1 && ca === b.charCodeAt(j - 2) && caPrev === cb) {
      val = Math.min(val, prevPrev[j - 2]! + 1);
    }
    curr[j] = val;
    if (val < rowMin) rowMin = val;
  }
  return rowMin;
}

/** Bounded Optimal String Alignment distance (insert, delete, substitute, adjacent transposition). */
export function osaDistance(a: string, b: string, maxDist: number): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;
  if (m === 0 || n === 0) {
    const len = Math.max(m, n);
    return len <= maxDist ? len : maxDist + 1;
  }
  let [prevPrev, prev, curr] = initOsaRow(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    if (fillOsaRow(a, b, i, prevPrev, prev, curr) > maxDist) return maxDist + 1;
    [prevPrev, prev, curr] = [prev, curr, prevPrev];
  }
  const result = prev[n]!;
  return result <= maxDist ? result : maxDist + 1;
}

/** Extract normalized regular terms (len >= 2) plus standalone single CJK or Latin/digit chars. */
export function extractQueryTokensWithSingleChar(queryText: string): {
  regular: string[];
  singleChars: string[];
} {
  const norm = queryText.normalize("NFKC").toLowerCase();
  const regular: string[] = [];
  const singleSet = new Set<string>();
  const matches = norm.match(LATIN_WORD_RE) ?? [];
  for (const token of matches) {
    if (CJK_CHAR_RE.test(token)) {
      const runs = token.match(new RegExp(`${SINGLE_CJK_RE.source}+`, "gu")) ?? [];
      for (const run of runs) {
        if (run.length >= 2) {
          for (let i = 0; i < run.length - 1; i += 1) regular.push(run.slice(i, i + 2));
        } else {
          singleSet.add(run);
        }
      }
      for (const nonCjk of token.match(NON_CJK_TOKEN_RE) ?? []) {
        if (nonCjk.length >= 2) regular.push(nonCjk);
        else singleSet.add(nonCjk);
      }
      continue;
    }
    if (token.length >= 2) regular.push(token);
    else singleSet.add(token);
  }
  return { regular: [...new Set(regular)], singleChars: [...singleSet] };
}

function addSingleCharCjkExpansions(
  q: string,
  vocab: ReadonlySet<string>,
  maxExpansions: number,
  out: ExpandedQueryTerm[],
): void {
  const exact = vocab.has(q);
  if (exact) {
    out.push({
      queryTerm: q,
      matchedTerm: q,
      weight: SINGLE_CHAR_EXACT_WEIGHT,
      kind: "single_char",
    });
  }
  let added = exact ? 1 : 0;
  for (const term of vocab) {
    if (added >= maxExpansions) break;
    if (term === q || !term.includes(q)) continue;
    out.push({
      queryTerm: q,
      matchedTerm: term,
      weight: SINGLE_CHAR_CONTAINS_WEIGHT,
      kind: "single_char",
    });
    added += 1;
  }
}

function collectPrefixMatches(
  q: string,
  vocab: ReadonlySet<string>,
  maxExpansions: number,
): ExpandedQueryTerm[] {
  const hits: ExpandedQueryTerm[] = [];
  for (const term of vocab) {
    if (term === q || !term.startsWith(q)) continue;
    hits.push({
      queryTerm: q,
      matchedTerm: term,
      weight: PREFIX_WEIGHT * (q.length / term.length),
      kind: "prefix",
    });
  }
  return hits
    .sort((a, b) => b.weight - a.weight || a.matchedTerm.localeCompare(b.matchedTerm))
    .slice(0, maxExpansions);
}

function collectSubstringMatches(
  q: string,
  vocab: ReadonlySet<string>,
  maxExpansions: number,
): ExpandedQueryTerm[] {
  const hits: ExpandedQueryTerm[] = [];
  for (const term of vocab) {
    if (term === q || term.startsWith(q) || !term.includes(q)) continue;
    hits.push({
      queryTerm: q,
      matchedTerm: term,
      weight: SUBSTRING_WEIGHT * (q.length / term.length),
      kind: "substring",
    });
  }
  return hits
    .sort((a, b) => b.weight - a.weight || a.matchedTerm.localeCompare(b.matchedTerm))
    .slice(0, maxExpansions);
}

function collectFuzzyMatches(
  q: string,
  vocab: ReadonlySet<string>,
  maxDist: number,
  maxExpansions: number,
): ExpandedQueryTerm[] {
  const hits: Array<ExpandedQueryTerm & { lenDiff: number }> = [];
  for (const term of vocab) {
    if (term === q || CJK_CHAR_RE.test(term)) continue;
    const lenDiff = Math.abs(term.length - q.length);
    if (lenDiff > maxDist) continue;
    const dist = osaDistance(q, term, maxDist);
    if (dist <= 0 || dist > maxDist) continue;
    hits.push({
      queryTerm: q,
      matchedTerm: term,
      weight: dist === 1 ? FUZZY_D1_WEIGHT : FUZZY_D2_WEIGHT,
      kind: "fuzzy",
      distance: dist,
      lenDiff,
    });
  }
  return hits
    .sort(
      (a, b) =>
        a.distance! - b.distance! ||
        a.lenDiff - b.lenDiff ||
        a.matchedTerm.localeCompare(b.matchedTerm),
    )
    .slice(0, maxExpansions)
    .map(({ lenDiff: _lenDiff, ...entry }) => entry);
}

function appendOovExpansions(
  q: string,
  vocab: ReadonlySet<string>,
  options: LexicalMatchOptions,
  maxExp: number,
  out: ExpandedQueryTerm[],
): void {
  if (options.substring === true || (q.length >= 3 && !isCjkChar(q))) {
    if (q.length >= 2) out.push(...collectSubstringMatches(q, vocab, maxExp));
  }
  const maxDist = options.fuzzy === false ? 0 : allowedOsaDistance(q);
  if (maxDist > 0) out.push(...collectFuzzyMatches(q, vocab, maxDist, maxExp));
}

function expandSingleTerm(
  rawQuery: string,
  vocab: ReadonlySet<string>,
  options: LexicalMatchOptions,
): ExpandedQueryTerm[] {
  const q = rawQuery.normalize("NFKC").toLowerCase();
  if (!q) return [];
  const maxExp = options.maxExpansionsPerTerm ?? DEFAULT_MAX_EXPANSIONS;
  const out: ExpandedQueryTerm[] = [];

  if (q.length === 1 && isCjkChar(q)) {
    addSingleCharCjkExpansions(q, vocab, Math.max(maxExp, DEFAULT_MAX_SINGLE_CHAR_EXPANSIONS), out);
    return out;
  }

  const hasExact = vocab.has(q);
  if (hasExact) out.push({ queryTerm: q, matchedTerm: q, weight: 1.0, kind: "exact" });

  const prefixes = options.prefix === true ? collectPrefixMatches(q, vocab, maxExp) : [];
  if (prefixes.length) out.push(...prefixes);

  if (options.substring === true && (hasExact || prefixes.length) && q.length >= 2) {
    out.push(...collectSubstringMatches(q, vocab, maxExp));
  }
  if (!hasExact && !prefixes.length) {
    appendOovExpansions(q, vocab, options, maxExp, out);
  }
  return out;
}

/** Expand normalized query terms against a vocabulary with exact > prefix > substring > fuzzy weights. */
export function expandQueryTermsAgainstVocab(
  queryTerms: readonly string[],
  vocab: ReadonlySet<string>,
  options: LexicalMatchOptions = {},
): ExpandedQueryTerm[] {
  const out: ExpandedQueryTerm[] = [];
  const seen = new Set<string>();
  for (const raw of queryTerms) {
    for (const item of expandSingleTerm(raw, vocab, options)) {
      const key = `${item.queryTerm}\0${item.matchedTerm}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

function docFieldTerms(tokens: readonly string[]): string[] {
  const out: string[] = [];
  for (const token of tokens) {
    if (CJK_CHAR_RE.test(token)) {
      const runs = token.match(new RegExp(`${SINGLE_CJK_RE.source}+`, "gu")) ?? [];
      for (const run of runs) {
        if (run.length >= 2) {
          for (let i = 0; i < run.length - 1; i += 1) out.push(run.slice(i, i + 2));
        } else {
          out.push(run);
        }
      }
      for (const nonCjk of token.match(NON_CJK_TOKEN_RE) ?? []) out.push(nonCjk);
      continue;
    }
    out.push(token);
  }
  return out;
}

function addSingleCharDirectCounts(
  singleCjk: readonly string[],
  normStatement: string,
  normTrigger: string,
  tfByTerm: Map<string, number>,
): number {
  let hits = 0;
  for (const ch of singleCjk) {
    if (normStatement.includes(ch) || normTrigger.includes(ch)) {
      tfByTerm.set(ch, (tfByTerm.get(ch) ?? 0) + 1);
      hits += 1;
    }
  }
  return hits;
}

function buildBestTermWeights(expanded: readonly ExpandedQueryTerm[]): Map<string, number> {
  const best = new Map<string, number>();
  for (const item of expanded) {
    const prev = best.get(item.matchedTerm);
    if (prev === undefined || item.weight > prev) {
      best.set(item.matchedTerm, item.weight);
    }
  }
  return best;
}

function buildPoolDocTerms(
  candidates: readonly RerankCandidate[],
  poolIndices: readonly number[] | undefined,
): {
  docs: Array<{ tf: Map<string, number>; dl: number; stmt: string; trig: string }>;
  vocab: Set<string>;
  df: Map<string, number>;
  avgDl: number;
} {
  const index = getRerankCandidateIndex(candidates);
  const n = poolIndices ? poolIndices.length : candidates.length;
  const stmtTokens = index.statementWordTokens();
  const trigTokens = index.triggerWordTokens();
  const normStmts = index.normalizedStatements();
  const normTrigs = index.normalizedTriggers();
  const docs: Array<{ tf: Map<string, number>; dl: number; stmt: string; trig: string }> = [];
  const vocab = new Set<string>();
  const df = new Map<string, number>();
  let totalDl = 0;

  for (let p = 0; p < n; p += 1) {
    const idx = poolIndices ? poolIndices[p]! : p;
    const tf = new Map<string, number>();
    const terms = docFieldTerms(stmtTokens[idx]!);
    const trigTerms = docFieldTerms(trigTokens[idx]!);
    for (const term of terms) {
      tf.set(term, (tf.get(term) ?? 0) + 1);
      vocab.add(term);
    }
    for (const term of trigTerms) {
      tf.set(term, (tf.get(term) ?? 0) + 1.5);
      vocab.add(term);
    }
    for (const term of tf.keys()) df.set(term, (df.get(term) ?? 0) + 1);
    const dl = terms.length + trigTerms.length;
    totalDl += dl;
    docs.push({ tf, dl, stmt: normStmts[idx]!, trig: normTrigs[idx]! });
  }
  return { docs, vocab, df, avgDl: Math.max(1, totalDl / Math.max(1, n)) };
}

function scoreExpandedDoc(
  doc: { tf: Map<string, number>; dl: number; stmt: string; trig: string },
  docCount: number,
  avgDl: number,
  df: ReadonlyMap<string, number>,
  termWeights: ReadonlyMap<string, number>,
  singleCjk: readonly string[],
): number {
  const scaledK1 = 1.2 * (1 - 0.75 + 0.75 * (doc.dl / avgDl));
  let score = 0;
  for (const [term, w] of termWeights) {
    const tf = doc.tf.get(term);
    if (!tf) continue;
    score += w * bm25Idf(docCount, df.get(term) ?? 0) * bm25TfFraction(tf, scaledK1);
  }
  if (singleCjk.length) {
    const hits = addSingleCharDirectCounts(singleCjk, doc.stmt, doc.trig, new Map());
    if (hits > 0) score += SINGLE_CHAR_CONTAINS_WEIGHT * hits;
  }
  return score;
}

/** Score a candidate pool using Query-to-Term expansion (prefix, substring, single-char, OOV OSA) and BM25. */
export function scoreExpandedLexicalPool(
  candidates: readonly RerankCandidate[],
  queryText: string,
  options: LexicalMatchOptions & { readonly poolIndices?: readonly number[] } = {},
): Bm25PoolScores | undefined {
  if (!candidates.length) return undefined;
  const { regular, singleChars } = extractQueryTokensWithSingleChar(queryText);
  const queryTerms =
    options.singleChar || regular.length === 0
      ? [...new Set([...regular, ...singleChars])]
      : regular;
  if (!queryTerms.length) return undefined;

  const { docs, vocab, df, avgDl } = buildPoolDocTerms(candidates, options.poolIndices);
  const termWeights = buildBestTermWeights(
    expandQueryTermsAgainstVocab(queryTerms, vocab, options),
  );
  const singleCjk = queryTerms.filter((q) => q.length === 1 && isCjkChar(q));
  if (!termWeights.size && !singleCjk.length) return undefined;

  const scores = new Float64Array(docs.length);
  let maxScore = 0;
  for (let p = 0; p < docs.length; p += 1) {
    const score = scoreExpandedDoc(docs[p]!, docs.length, avgDl, df, termWeights, singleCjk);
    scores[p] = score;
    if (score > maxScore) maxScore = score;
  }
  return maxScore > 0 ? { scores, maxScore } : undefined;
}
