import type { SegmentedVectorSoa, SoaIdLookup } from "../../compute/segmented-vector-soa.ts";
import { dotF32, squaredL2Norm } from "../../compute/vector-kernels.ts";
import { normalize, wordSegments } from "../memory-normalization.ts";
import type { TurnRuns } from "./match-response.ts";
import type { MarginalSelectionOptions } from "./marginal-selection.ts";
import type { RerankCandidate, RerankContext, ScoredRanking } from "./rerank-types.ts";
import { standardizeResponse, standardizeResponseInPlace } from "./response-readout.ts";

export type HypergraphMode = "gap_idf" | "bipartite_bridge" | "gap_bridge" | "sparse_bridge";
export type JointEdgeRelation = "turn" | "session" | "day" | "mixed";
export type SmoothHypergraphMode =
  | "sparse"
  | "semantic"
  | "semantic_entity"
  | "kda_2step"
  | "kda_ortho_2step"
  | "kda_tree"
  | "bidir_tail"
  | "bidir_tail_gated"
  | "bidir_tail_constrained"
  | "bidir_cross"
  | "bidir_cross_margin";

export interface SetHypergraphOptions {
  readonly qWeight?: number;
  readonly bWeight?: number;
  readonly sessPenalty?: number;
  readonly lockTop?: number;
}

export interface SmoothTailOptions {
  readonly freezeTop: number;
  readonly turnWeight: number;
  readonly turnRadius: number;
  readonly lengthWeight: number;
  readonly lengthFloor: number;
}

export interface SmoothHypergraphOptions {
  readonly offset4From3?: boolean;
  readonly speakerPrior?: boolean;
  readonly sessionScatter?: boolean;
  readonly residualModel?: "mlp_v1" | "mlp_v3";
  readonly selection?: MarginalSelectionOptions;
  readonly tail?: SmoothTailOptions;
  readonly lambda: number;
  readonly onsetK: number;
  readonly tau: number;
  readonly mode?: SmoothHypergraphMode;
}

type Edge = readonly number[];

const ASCII_WORD_RE = /^[\x20-\x7f]+$/;
const DIGITS_RE = /^\d+$/;
const MAX_BRIDGE_CANDIDATES = 64;
const MAX_SPARSE_BRIDGE_CANDIDATES = 24;
const TOP_ANCHORS = 5;
const TOP_BRIDGE_EDGES = 12;

export const BRIDGE_STOP_WORDS: ReadonlySet<string> = new Set([
  "about",
  "after",
  "again",
  "against",
  "almost",
  "also",
  "although",
  "always",
  "another",
  "around",
  "asked",
  "away",
  "back",
  "because",
  "been",
  "before",
  "being",
  "below",
  "between",
  "both",
  "came",
  "cant",
  "come",
  "could",
  "days",
  "does",
  "done",
  "dont",
  "down",
  "during",
  "each",
  "else",
  "even",
  "ever",
  "every",
  "find",
  "first",
  "from",
  "gave",
  "give",
  "goes",
  "going",
  "gone",
  "good",
  "great",
  "have",
  "having",
  "here",
  "hers",
  "herself",
  "himself",
  "home",
  "into",
  "itself",
  "just",
  "keep",
  "knew",
  "know",
  "last",
  "later",
  "less",
  "like",
  "little",
  "long",
  "look",
  "looking",
  "made",
  "make",
  "many",
  "maybe",
  "might",
  "more",
  "most",
  "much",
  "must",
  "myself",
  "near",
  "need",
  "never",
  "next",
  "nothing",
  "often",
  "once",
  "only",
  "other",
  "others",
  "ours",
  "over",
  "part",
  "people",
  "place",
  "please",
  "quite",
  "rather",
  "really",
  "right",
  "said",
  "same",
  "says",
  "seen",
  "should",
  "since",
  "some",
  "someone",
  "something",
  "soon",
  "still",
  "such",
  "sure",
  "take",
  "taken",
  "tell",
  "than",
  "that",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "thing",
  "things",
  "think",
  "this",
  "those",
  "though",
  "thought",
  "three",
  "through",
  "time",
  "today",
  "together",
  "told",
  "tomorrow",
  "took",
  "toward",
  "under",
  "until",
  "upon",
  "used",
  "usually",
  "very",
  "want",
  "wanted",
  "week",
  "well",
  "went",
  "were",
  "what",
  "when",
  "where",
  "which",
  "while",
  "whom",
  "whose",
  "will",
  "with",
  "within",
  "without",
  "wont",
  "work",
  "would",
  "year",
  "years",
  "yesterday",
  "your",
  "yours",
]);

function isWordBoundaryChar(ch: string | undefined): boolean {
  if (!ch) return true;
  const code = ch.charCodeAt(0);
  const isAlnum =
    (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
  return !isAlnum && code !== 95;
}

function containsTermFast(normalizedText: string, term: string, isAscii: boolean): boolean {
  let pos = normalizedText.indexOf(term);
  if (pos === -1) return false;
  if (!isAscii) return true;
  while (pos !== -1) {
    const before = pos > 0 ? normalizedText[pos - 1] : undefined;
    const after = normalizedText[pos + term.length];
    if (isWordBoundaryChar(before) && isWordBoundaryChar(after)) return true;
    pos = normalizedText.indexOf(term, pos + term.length);
  }
  return false;
}

function containsTerm(normalizedText: string, term: string): boolean {
  return containsTermFast(normalizedText, term, ASCII_WORD_RE.test(term));
}

const HAN_SINGLE_RE = /^\p{Script=Han}$/u;
const GAP_HARD_BREAK_PARTICLES = new Set(["的", "了", "吗", "呢", "吧", "啊", "呀"]);

function pushUniqueTerm(term: string, seen: Set<string>, out: string[]): void {
  if (seen.has(term)) return;
  seen.add(term);
  out.push(term);
}

function flushOovGapTerms(oovBuf: string, seen: Set<string>, out: string[]): void {
  if (oovBuf.length < 2) return;
  if (oovBuf.length <= 4) pushUniqueTerm(oovBuf, seen, out);
  for (let i = 0; i < oovBuf.length - 1; i++) {
    pushUniqueTerm(oovBuf.slice(i, i + 2), seen, out);
  }
}

/**
 * Segment normalized query text for lexical gap detection while merging
 * adjacent non-particle single-Han OOV segments (e.g., Chinese personal names)
 * into 2-4 char chunks and bigrams.
 */
function extractTermsWithZhOov(normalizedText: string, asciiMinLen: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  let oovBuf = "";
  for (const part of wordSegments(normalizedText)) {
    const seg = part.segment;
    if (part.isWordLike && HAN_SINGLE_RE.test(seg) && !GAP_HARD_BREAK_PARTICLES.has(seg)) {
      oovBuf += seg;
      continue;
    }
    flushOovGapTerms(oovBuf, seen, out);
    oovBuf = "";
    if (!part.isWordLike || DIGITS_RE.test(seg)) continue;
    const minLen = ASCII_WORD_RE.test(seg) ? asciiMinLen : 2;
    if (Array.from(seg).length >= minLen) pushUniqueTerm(seg, seen, out);
  }
  flushOovGapTerms(oovBuf, seen, out);
  return out;
}

function extractTerms(normalizedText: string, asciiMinLen: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of wordSegments(normalizedText)) {
    if (!part.isWordLike) continue;
    const term = part.segment;
    if (DIGITS_RE.test(term)) continue;
    const minLen = ASCII_WORD_RE.test(term) ? asciiMinLen : 2;
    if (Array.from(term).length < minLen || seen.has(term)) continue;
    seen.add(term);
    out.push(term);
  }
  return out;
}

function computeQueryIdf(
  rows: readonly (readonly number[] | undefined)[],
  width: number,
): { idf: Float64Array; zQ: number; activeAxes: number } {
  const n = rows.length;
  const df = new Float64Array(width);
  for (let i = 0; i < n; i++) {
    for (const t of rows[i] ?? []) {
      if (t >= 0 && t < width) df[t] = df[t]! + 1;
    }
  }
  const idf = new Float64Array(width);
  let zQ = 0;
  let activeAxes = 0;
  for (let t = 0; t < width; t++) {
    const freq = df[t]!;
    if (freq <= 0 || freq / n > 0.35) continue;
    const weight = Math.log(1 + (n - freq + 0.5) / (freq + 0.5));
    idf[t] = weight;
    zQ += weight;
    activeAxes++;
  }
  return { idf, zQ, activeAxes };
}

function computeRowIdfCoverage(
  rows: readonly (readonly number[] | undefined)[],
  width: number,
  idf: Float64Array,
  zQ: number,
): { rowIdf: Float64Array; gapGate: number } {
  const n = rows.length;
  const rowIdf = new Float64Array(n);
  let maxCov = 0;
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (const t of rows[i] ?? []) {
      if (t >= 0 && t < width) sum += idf[t]!;
    }
    rowIdf[i] = sum;
    if (sum > maxCov) maxCov = sum;
  }
  return { rowIdf, gapGate: Math.max(0, 1 - maxCov / zQ) };
}

function accumulateGapEdge(
  edge: Edge,
  rows: readonly (readonly number[] | undefined)[],
  width: number,
  idf: Float64Array,
  rowIdf: Float64Array,
  gapGate: number,
  zQ2: number,
  edgeSeen: Uint8Array,
  touched: number[],
  out: Float64Array,
): void {
  if (edge.length < 2) return;
  let edgeTotalIdf = 0;
  for (const i of edge) {
    for (const t of rows[i] ?? []) {
      if (t < 0 || t >= width || idf[t]! <= 0 || edgeSeen[t]) continue;
      edgeSeen[t] = 1;
      touched.push(t);
      edgeTotalIdf += idf[t]!;
    }
  }
  if (touched.length >= 2) {
    for (const i of edge) {
      const own = rowIdf[i]!;
      const comp = Math.max(0, edgeTotalIdf - own);
      if (own <= 0 || comp <= 0) continue;
      const raw = (gapGate * own * comp) / zQ2;
      const score = (4 * raw) / (1 + 4 * raw);
      if (score > out[i]!) out[i] = score;
    }
  }
  for (const t of touched) edgeSeen[t] = 0;
  touched.length = 0;
}

/**
 * Direction A: query-gap-gated IDF hyperedge response.
 * Gates hyperedge contribution by (1 - max single-row coverage) and filters high-df terms.
 */
export function computeGapIdfResponse(
  edges: Iterable<Edge>,
  rows: readonly (readonly number[] | undefined)[],
  width: number,
): Float64Array {
  const n = rows.length;
  const out = new Float64Array(n);
  if (n < 2 || width < 2) return out;
  const { idf, zQ, activeAxes } = computeQueryIdf(rows, width);
  if (activeAxes < 2 || zQ <= 0) return out;
  const { rowIdf, gapGate } = computeRowIdfCoverage(rows, width, idf, zQ);
  if (gapGate <= 1e-6) return out;

  const edgeSeen = new Uint8Array(width);
  const touched: number[] = [];
  const zQ2 = zQ * zQ;
  for (const edge of edges) {
    accumulateGapEdge(edge, rows, width, idf, rowIdf, gapGate, zQ2, edgeSeen, touched, out);
  }
  return out;
}

interface AnchorInfo {
  readonly index: number;
  readonly strength: number;
  readonly rawScore: number;
  readonly sessionId: string | null;
}

function selectTopAnchors(
  candidates: readonly RerankCandidate[],
  zF0: Float64Array,
  topoBTidf: Float64Array,
): AnchorInfo[] {
  const top: Array<{ index: number; score: number }> = [];
  for (let i = 0; i < candidates.length; i++) {
    const z = Number.isFinite(zF0[i]!) ? zF0[i]! : 0;
    const t = Math.max(-4, Math.min(4, Number.isFinite(topoBTidf[i]!) ? topoBTidf[i]! : 0));
    const score = z + 0.15 * t;
    if (z <= 0.5 || score <= 1.0) continue;
    if (top.length < TOP_ANCHORS || score > top.at(-1)!.score) {
      top.push({ index: i, score });
      top.sort((a, b) => b.score - a.score);
      if (top.length > TOP_ANCHORS) top.pop();
    }
  }
  return top.map(({ index, score }) => ({
    index,
    strength: 1 / (1 + Math.exp(-score)),
    rawScore: score,
    sessionId: candidates[index]!.sessionId ?? null,
  }));
}

interface BridgeTermMeta {
  readonly term: string;
  maxStrength: number;
  multiplier: number;
  readonly anchorSessions: Set<string>;
}

const ENTITY_PHRASE_RE = /(?<=[a-z0-9,;:\s])[A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,})*/g;

export function extractEntityPhrases(rawStatement: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of rawStatement.match(ENTITY_PHRASE_RE) ?? []) {
    const norm = match.toLowerCase();
    if (BRIDGE_STOP_WORDS.has(norm) || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

function addBridgeTerm(
  byTerm: Map<string, BridgeTermMeta>,
  term: string,
  anchor: AnchorInfo,
  cap: number,
  multiplier: number,
): void {
  let meta = byTerm.get(term);
  if (!meta) {
    if (byTerm.size >= cap) return;
    meta = { term, maxStrength: anchor.strength, multiplier, anchorSessions: new Set() };
    byTerm.set(term, meta);
  } else {
    if (anchor.strength > meta.maxStrength) meta.maxStrength = anchor.strength;
    if (multiplier > meta.multiplier) meta.multiplier = multiplier;
  }
  if (anchor.sessionId) meta.anchorSessions.add(anchor.sessionId);
}

function collectCandidateBridgeTerms(
  anchors: readonly AnchorInfo[],
  normalizedStatements: readonly string[],
  queryTerms: ReadonlySet<string>,
  filterStopWords = false,
  cap = MAX_BRIDGE_CANDIDATES,
  candidates?: readonly RerankCandidate[],
  includeEntities = false,
): BridgeTermMeta[] {
  const byTerm = new Map<string, BridgeTermMeta>();
  for (const anchor of anchors) {
    if (includeEntities && candidates) {
      for (const phrase of extractEntityPhrases(candidates[anchor.index]!.statement)) {
        if (!queryTerms.has(phrase)) addBridgeTerm(byTerm, phrase, anchor, cap, 1.35);
      }
    }
    const terms = extractTerms(normalizedStatements[anchor.index]!, 4);
    if (filterStopWords) terms.sort((a, b) => b.length - a.length);
    for (const term of terms) {
      if (queryTerms.has(term) || (filterStopWords && BRIDGE_STOP_WORDS.has(term))) continue;
      addBridgeTerm(byTerm, term, anchor, cap, 1);
    }
  }
  return [...byTerm.values()];
}

interface WeightedBridgeEdge {
  readonly weight: number;
  readonly hits: readonly number[];
  readonly anchorSessions: ReadonlySet<string>;
}

function buildScarceBridgeEdges(
  termMetas: readonly BridgeTermMeta[],
  normalizedStatements: readonly string[],
): WeightedBridgeEdge[] {
  const n = normalizedStatements.length;
  const maxDf = Math.max(12, Math.floor(0.03 * n));
  const scored: WeightedBridgeEdge[] = [];
  for (const meta of termMetas) {
    const isAscii = ASCII_WORD_RE.test(meta.term);
    const hits: number[] = [];
    for (let i = 0; i < n; i++) {
      if (!containsTermFast(normalizedStatements[i]!, meta.term, isAscii)) continue;
      hits.push(i);
      if (hits.length > maxDf) break;
    }
    if (hits.length < 2 || hits.length > maxDf) continue;
    const idf = Math.log(1 + (n - hits.length + 0.5) / (hits.length + 0.5));
    scored.push({
      weight: idf * meta.maxStrength * meta.multiplier,
      hits,
      anchorSessions: meta.anchorSessions,
    });
  }
  scored.sort((a, b) => b.weight - a.weight);
  return scored.slice(0, TOP_BRIDGE_EDGES);
}

/**
 * Direction B: bidirectional query-anchor-bridge-memory hypergraph response.
 * Expands the query using scarce non-query terms from first-hop anchors to bridge to second-hop evidence.
 */
export function computeBipartiteBridgeResponse(
  context: RerankContext,
  normalizedStatements: readonly string[],
  queryText: string,
  zF0: Float64Array,
  topoBTidf: Float64Array,
): Float64Array {
  const n = context.candidates.length;
  const out = new Float64Array(n);
  if (n < 3) return out;
  const anchors = selectTopAnchors(context.candidates, zF0, topoBTidf);
  if (anchors.length === 0) return out;
  const queryTerms = new Set(extractTerms(normalize(queryText), 2));
  const termMetas = collectCandidateBridgeTerms(anchors, normalizedStatements, queryTerms);
  if (termMetas.length === 0) return out;
  const edges = buildScarceBridgeEdges(termMetas, normalizedStatements);
  if (edges.length === 0) return out;

  const anchorSet = new Set(anchors.map((a) => a.index));
  let zB = 0;
  for (const edge of edges) zB += edge.weight;
  if (zB <= 0) return out;

  for (const edge of edges) {
    for (const i of edge.hits) {
      if (anchorSet.has(i)) continue;
      const sess = context.candidates[i]!.sessionId;
      const damp = sess && edge.anchorSessions.has(sess) ? 0.5 : 1;
      out[i] = out[i]! + (edge.weight * damp) / zB;
    }
  }
  for (let i = 0; i < n; i++) {
    if (out[i]! > 1) out[i] = 1;
  }
  return out;
}

function accumulateSparseHits(
  edges: readonly WeightedBridgeEdge[],
  candidates: readonly RerankCandidate[],
  anchorSet: ReadonlySet<number>,
  zB: number,
  zVec: Float64Array,
): Float64Array {
  const n = candidates.length;
  const hitCount = new Uint16Array(n);
  const mass = new Float64Array(n);
  for (const edge of edges) {
    for (const i of edge.hits) {
      if (anchorSet.has(i)) continue;
      const sess = candidates[i]!.sessionId;
      const damp = sess && edge.anchorSessions.has(sess) ? 0.5 : 1;
      hitCount[i] = hitCount[i]! + 1;
      mass[i] = mass[i]! + (edge.weight * damp) / zB;
    }
  }
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const hits = hitCount[i]!;
    if (hits >= 2 || (hits === 1 && zVec[i]! > 0.5)) {
      out[i] = Math.min(1, mass[i]!);
    }
  }
  return out;
}

/**
 * Full-corpus sparse collaborative bridge response.
 * Filters stopwords, caps candidate terms, and admits only >=2 scarce bridges or bridge + zVec > 0.5.
 */
export function computeSparseBridgeResponse(
  context: RerankContext,
  normalizedStatements: readonly string[],
  queryText: string,
  zF0: Float64Array,
  zVec: Float64Array,
  topoBTidf: Float64Array,
  includeEntities = false,
): Float64Array {
  const n = context.candidates.length;
  if (n < 3) return new Float64Array(n);
  const anchors = selectTopAnchors(context.candidates, zF0, topoBTidf);
  if (anchors.length === 0) return new Float64Array(n);
  const queryTerms = new Set(extractTerms(normalize(queryText), 2));
  const termMetas = collectCandidateBridgeTerms(
    anchors,
    normalizedStatements,
    queryTerms,
    true,
    MAX_SPARSE_BRIDGE_CANDIDATES,
    context.candidates,
    includeEntities,
  );
  if (termMetas.length === 0) return new Float64Array(n);
  const edges = buildScarceBridgeEdges(termMetas, normalizedStatements);
  if (edges.length === 0) return new Float64Array(n);

  let zB = 0;
  for (const edge of edges) zB += edge.weight;
  if (zB <= 0) return new Float64Array(n);
  const anchorSet = new Set(anchors.map((a) => a.index));
  return accumulateSparseHits(edges, context.candidates, anchorSet, zB, zVec);
}

interface NormalizedVectorPool {
  readonly rows: readonly Float32Array[];
  readonly invNorm: Float64Array;
  readonly mean: Float64Array;
  readonly dimensions: number;
}

function dot1Js(row: Float32Array, u: Float32Array): number {
  const len = row.length;
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  let d = 0;
  for (; d + 3 < len; d += 4) {
    s0 += row[d]! * u[d]!;
    s1 += row[d + 1]! * u[d + 1]!;
    s2 += row[d + 2]! * u[d + 2]!;
    s3 += row[d + 3]! * u[d + 3]!;
  }
  for (; d < len; d++) s0 += row[d]! * u[d]!;
  return s0 + s1 + (s2 + s3);
}

function accumulateScaledRow(row: Float32Array, inv: number, mean: Float64Array): void {
  const len = row.length;
  let d = 0;
  for (; d + 3 < len; d += 4) {
    mean[d] = mean[d]! + row[d]! * inv;
    mean[d + 1] = mean[d + 1]! + row[d + 1]! * inv;
    mean[d + 2] = mean[d + 2]! + row[d + 2]! * inv;
    mean[d + 3] = mean[d + 3]! + row[d + 3]! * inv;
  }
  for (; d < len; d++) mean[d] = mean[d]! + row[d]! * inv;
}

function loadNormalizedVectors(
  candidates: readonly RerankCandidate[],
  vectors: ReadonlyMap<string, Float32Array>,
): NormalizedVectorPool | undefined {
  const n = candidates.length;
  const dimensions = vectors.get(candidates[0]!.id)?.length;
  if (!dimensions) return undefined;
  const rows: Float32Array[] = [];
  const invNorm = new Float64Array(n);
  const mean = new Float64Array(dimensions);
  for (let i = 0; i < n; i++) {
    const row = vectors.get(candidates[i]!.id);
    if (row?.length !== dimensions) return undefined;
    const norm = Math.sqrt(dot1Js(row, row));
    if (!Number.isFinite(norm) || norm === 0) return undefined;
    const inv = 1 / norm;
    rows.push(row);
    invNorm[i] = inv;
    accumulateScaledRow(row, inv, mean);
  }
  for (let d = 0; d < dimensions; d++) mean[d] = mean[d]! / n;
  return { rows, invNorm, mean, dimensions };
}

function normalizeQueryDirection(
  queryVector: Float32Array | undefined,
  dimensions: number,
): Float64Array | undefined {
  if (!queryVector || queryVector.length !== dimensions) return undefined;
  const norm = Math.sqrt(squaredL2Norm(queryVector));
  if (!Number.isFinite(norm) || norm <= 0) return undefined;
  const direction = new Float64Array(dimensions);
  for (let d = 0; d < dimensions; d++) direction[d] = queryVector[d]! / norm;
  return direction;
}

function buildOrthogonalHyperedges(
  anchors: readonly AnchorInfo[],
  pool: NormalizedVectorPool,
  qHat: Float64Array | undefined,
  weightAnchors = false,
): Array<{ readonly u: Float32Array; readonly muDot: number }> {
  const { rows, invNorm, mean, dimensions } = pool;
  const edges: Array<{ readonly u: Float32Array; readonly muDot: number }> = [];
  const v = new Float64Array(dimensions);
  const topScore = anchors[0]?.rawScore ?? 0;
  for (const anchor of anchors) {
    const row = rows[anchor.index]!;
    const inv = invNorm[anchor.index]!;
    for (let d = 0; d < dimensions; d++) v[d] = row[d]! * inv - mean[d]!;
    if (qHat) {
      let proj = 0;
      for (let d = 0; d < dimensions; d++) proj += v[d]! * qHat[d]!;
      for (let d = 0; d < dimensions; d++) v[d] = v[d]! - proj * qHat[d]!;
    }
    let normSq = 0;
    for (let d = 0; d < dimensions; d++) normSq += v[d]! * v[d]!;
    const uNorm = Math.sqrt(normSq);
    if (!Number.isFinite(uNorm) || uNorm <= 1e-8) continue;
    const w = weightAnchors ? Math.exp(-0.5 * Math.max(0, topScore - anchor.rawScore)) : 1;
    const scale = w / uNorm;
    const u = new Float32Array(dimensions);
    for (let d = 0; d < dimensions; d++) u[d] = v[d]! * scale;
    let muDot = 0;
    for (let d = 0; d < dimensions; d++) muDot += mean[d]! * u[d]!;
    edges.push({ u, muDot });
  }
  return edges;
}

interface UnitEdge {
  readonly u: Float32Array;
  readonly muDot: number;
}

function maxDot3Fused(
  row: Float32Array,
  inv: number,
  e0: UnitEdge,
  e1: UnitEdge,
  e2: UnitEdge,
): number {
  const len = row.length;
  const u0 = e0.u;
  const u1 = e1.u;
  const u2 = e2.u;
  let a0 = 0;
  let a1 = 0;
  let a2 = 0;
  let d = 0;
  for (; d + 3 < len; d += 4) {
    const r0 = row[d]!;
    const r1 = row[d + 1]!;
    const r2 = row[d + 2]!;
    const r3 = row[d + 3]!;
    a0 += r0 * u0[d]! + r1 * u0[d + 1]! + r2 * u0[d + 2]! + r3 * u0[d + 3]!;
    a1 += r0 * u1[d]! + r1 * u1[d + 1]! + r2 * u1[d + 2]! + r3 * u1[d + 3]!;
    a2 += r0 * u2[d]! + r1 * u2[d + 1]! + r2 * u2[d + 2]! + r3 * u2[d + 3]!;
  }
  for (; d < len; d++) {
    const r = row[d]!;
    a0 += r * u0[d]!;
    a1 += r * u1[d]!;
    a2 += r * u2[d]!;
  }
  const s0 = a0 * inv - e0.muDot;
  const s1 = a1 * inv - e1.muDot;
  const s2 = a2 * inv - e2.muDot;
  const m = s0 > s1 ? s0 : s1;
  return s2 > m ? s2 : m;
}

function maxDot2Fused(row: Float32Array, inv: number, e0: UnitEdge, e1: UnitEdge): number {
  const len = row.length;
  const u0 = e0.u;
  const u1 = e1.u;
  let a0 = 0;
  let a1 = 0;
  let d = 0;
  for (; d + 3 < len; d += 4) {
    const r0 = row[d]!;
    const r1 = row[d + 1]!;
    const r2 = row[d + 2]!;
    const r3 = row[d + 3]!;
    a0 += r0 * u0[d]! + r1 * u0[d + 1]! + r2 * u0[d + 2]! + r3 * u0[d + 3]!;
    a1 += r0 * u1[d]! + r1 * u1[d + 1]! + r2 * u1[d + 2]! + r3 * u1[d + 3]!;
  }
  for (; d < len; d++) {
    const r = row[d]!;
    a0 += r * u0[d]!;
    a1 += r * u1[d]!;
  }
  const s0 = a0 * inv - e0.muDot;
  const s1 = a1 * inv - e1.muDot;
  return s0 > s1 ? s0 : s1;
}

function computeRawEdgeSimilarity(
  pool: NormalizedVectorPool,
  edges: readonly UnitEdge[],
): Float64Array {
  const n = pool.rows.length;
  const raw = new Float64Array(n);
  if (edges.length === 3) {
    const [e0, e1, e2] = edges as [UnitEdge, UnitEdge, UnitEdge];
    for (let i = 0; i < n; i++) raw[i] = maxDot3Fused(pool.rows[i]!, pool.invNorm[i]!, e0, e1, e2);
    return raw;
  }
  if (edges.length === 2) {
    const [e0, e1] = edges as [UnitEdge, UnitEdge];
    for (let i = 0; i < n; i++) raw[i] = maxDot2Fused(pool.rows[i]!, pool.invNorm[i]!, e0, e1);
    return raw;
  }
  if (edges.length === 1) {
    const { u, muDot } = edges[0]!;
    for (let i = 0; i < n; i++) raw[i] = dot1Js(pool.rows[i]!, u) * pool.invNorm[i]! - muDot;
    return raw;
  }
  for (let i = 0; i < n; i++) {
    let best = -Infinity;
    const row = pool.rows[i]!;
    const inv = pool.invNorm[i]!;
    for (const { u, muDot } of edges) {
      const sim = dot1Js(row, u) * inv - muDot;
      if (sim > best) best = sim;
    }
    raw[i] = best;
  }
  return raw;
}

function finalizeSemanticScores(raw: Float64Array, anchorSet: ReadonlySet<number>): Float64Array {
  const out = standardizeResponseInPlace(raw);
  for (let i = 0; i < raw.length; i++) {
    out[i] = anchorSet.has(i) ? 0 : Math.max(0, Math.min(3, out[i]!)) / 3;
  }
  return out;
}

function scoreSemanticHyperedges(
  pool: NormalizedVectorPool,
  edges: ReadonlyArray<{ readonly u: Float32Array; readonly muDot: number }>,
  anchorSet: ReadonlySet<number>,
): Float64Array {
  return finalizeSemanticScores(computeRawEdgeSimilarity(pool, edges), anchorSet);
}

const TAIL_MEET_DECAY = 0.85;

function buildSessionNeighbors(candidates: readonly RerankCandidate[]): {
  readonly prevIdx: Int32Array;
  readonly nextIdx: Int32Array;
} {
  const n = candidates.length;
  const prevIdx = new Int32Array(n).fill(-1);
  const nextIdx = new Int32Array(n).fill(-1);
  const bySession = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    const sess = candidates[i]!.sessionId;
    if (!sess) continue;
    let list = bySession.get(sess);
    if (!list) {
      list = [];
      bySession.set(sess, list);
    }
    list.push(i);
  }
  for (const list of bySession.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => (candidates[a]!.turnOrdinal ?? a) - (candidates[b]!.turnOrdinal ?? b));
    for (let k = 0; k < list.length; k++) {
      if (k > 0) prevIdx[list[k]!] = list[k - 1]!;
      if (k + 1 < list.length) nextIdx[list[k]!] = list[k + 1]!;
    }
  }
  return { prevIdx, nextIdx };
}

function applyMemoryTailMeeting(
  raw: Float64Array,
  prevIdx: Int32Array,
  nextIdx: Int32Array,
): Float64Array {
  const out = new Float64Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    let best = raw[i]!;
    const prev = prevIdx[i]!;
    if (prev >= 0 && TAIL_MEET_DECAY * raw[prev]! > best) best = TAIL_MEET_DECAY * raw[prev]!;
    const next = nextIdx[i]!;
    if (next >= 0 && TAIL_MEET_DECAY * raw[next]! > best) best = TAIL_MEET_DECAY * raw[next]!;
    out[i] = best;
  }
  return out;
}

/**
 * Bidirectional 1-step tail-to-tail semantic meeting:
 * Query tails are orthogonalized anchor residuals; memory tails propagate through immediate ±1 same-session neighbors.
 */
export function computeBidirTailResponse(
  context: RerankContext,
  normalizedStatements: readonly string[],
  queryText: string,
  zF0: Float64Array,
  topoBTidf: Float64Array,
  gated: boolean,
): Float64Array {
  const n = context.candidates.length;
  if (!context.feedbackVectors || n < 8 || context.feedbackVectors.size < n) {
    return new Float64Array(n);
  }
  const anchors = selectTopAnchors(context.candidates, zF0, topoBTidf).slice(0, 3);
  if (anchors.length === 0) return new Float64Array(n);
  if (gated) {
    const { allTerms, unmetTerms } = collectQueryGapTerms(
      queryText,
      normalizedStatements[anchors[0]!.index] ?? "",
    );
    if (isClearSingleHop(anchors, zF0, allTerms, unmetTerms)) return new Float64Array(n);
  }
  const pool = loadNormalizedVectors(context.candidates, context.feedbackVectors);
  if (!pool) return new Float64Array(n);
  const qHat = normalizeQueryDirection(context.queryVector, pool.dimensions);
  const edges = buildOrthogonalHyperedges(anchors, pool, qHat);
  if (edges.length === 0) return new Float64Array(n);
  const raw = computeRawEdgeSimilarity(pool, edges);
  const { prevIdx, nextIdx } = buildSessionNeighbors(context.candidates);
  const tailRaw = applyMemoryTailMeeting(raw, prevIdx, nextIdx);
  return finalizeSemanticScores(tailRaw, new Set(anchors.map((a) => a.index)));
}

const CONSTRAINED_TAIL_DECAY = 0.75;
const MARGIN_TAIL_DECAY = 0.8;
const COHERENCE_COS_MIN = 0.25;
const STRONG_TAIL_Z = 1.8;
const CROSS_BRIDGE_LIMIT = 3;
const CROSS_TAIL_DECAY = 0.65;

function shouldPropagateTail(
  pool: NormalizedVectorPool,
  idx: number,
  nbrIdx: number,
  zNbr: number,
  statement: string,
  unmetTerms: QueryGapTerms["unmetTerms"],
): boolean {
  if (zNbr >= STRONG_TAIL_Z) return true;
  if (scoreClosurePath(statement, unmetTerms, zNbr) > 0) return true;
  const cos =
    dotF32(pool.rows[idx]!, pool.rows[nbrIdx]!) * pool.invNorm[idx]! * pool.invNorm[nbrIdx]!;
  return cos >= COHERENCE_COS_MIN;
}

function pickNeighborTail(
  pool: NormalizedVectorPool,
  raw: Float64Array,
  zRaw: Float64Array,
  idx: number,
  nbrIdx: number,
  normalizedStatements: readonly string[],
  unmetTerms: QueryGapTerms["unmetTerms"],
  tailDecay: number,
  currentBest: number,
): number {
  if (nbrIdx < 0) return currentBest;
  const candidate = tailDecay * raw[nbrIdx]!;
  if (candidate <= currentBest) return currentBest;
  const ok = shouldPropagateTail(
    pool,
    idx,
    nbrIdx,
    zRaw[nbrIdx]!,
    normalizedStatements[idx]!,
    unmetTerms,
  );
  return ok ? candidate : currentBest;
}

function applyConstrainedMemoryTail(
  pool: NormalizedVectorPool,
  raw: Float64Array,
  zRaw: Float64Array,
  prevIdx: Int32Array,
  nextIdx: Int32Array,
  normalizedStatements: readonly string[],
  unmetTerms: QueryGapTerms["unmetTerms"],
  tailDecay: number,
): Float64Array {
  const out = new Float64Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    let best = pickNeighborTail(
      pool,
      raw,
      zRaw,
      i,
      prevIdx[i]!,
      normalizedStatements,
      unmetTerms,
      tailDecay,
      raw[i]!,
    );
    best = pickNeighborTail(
      pool,
      raw,
      zRaw,
      i,
      nextIdx[i]!,
      normalizedStatements,
      unmetTerms,
      tailDecay,
      best,
    );
    out[i] = best;
  }
  return out;
}

function computeSoftSingleHopScale(
  anchors: readonly AnchorInfo[],
  zF0: Float64Array,
  allTerms: QueryGapTerms["allTerms"],
  unmetTerms: QueryGapTerms["unmetTerms"],
  marginDampened: boolean,
): number {
  if (marginDampened) {
    const margin = anchors.length >= 2 ? zF0[anchors[0]!.index]! - zF0[anchors[1]!.index]! : 2.0;
    return 1 / (1 + Math.max(0, margin - 1.5) * 0.5);
  }
  if (anchors.length === 0) return 1.0;
  const margin = anchors.length >= 2 ? zF0[anchors[0]!.index]! - zF0[anchors[1]!.index]! : 2.0;
  const gapRatio = allTerms.length === 0 ? 1.0 : unmetTerms.length / allTerms.length;
  const marginFactor = 1 / (1 + Math.max(0, margin - 1.2) * 0.45);
  const coverage = 1 - gapRatio;
  return Math.max(0.25, Math.min(1.0, 1 - coverage * coverage * (1 - marginFactor)));
}

interface CrossBridgeEdge {
  readonly u: Float32Array;
  readonly muDot: number;
  readonly sessionId: string | null;
}

function pickCrossBridgeIndices(
  candidates: readonly RerankCandidate[],
  zRaw: Float64Array,
  anchorSet: ReadonlySet<number>,
): number[] {
  const anchorSessions = new Set<string>();
  for (const idx of anchorSet) {
    const sess = candidates[idx]?.sessionId;
    if (sess) anchorSessions.add(sess);
  }
  const eligible: number[] = [];
  for (let i = 0; i < zRaw.length; i++) {
    if (!anchorSet.has(i) && zRaw[i]! >= 1.5) eligible.push(i);
  }
  eligible.sort((a, b) => zRaw[b]! - zRaw[a]!);
  const picked: number[] = [];
  const usedSess = new Set<string>(anchorSessions);
  for (const idx of eligible) {
    if (picked.length >= CROSS_BRIDGE_LIMIT) return picked;
    const sess = candidates[idx]!.sessionId;
    if (sess && !usedSess.has(sess)) {
      usedSess.add(sess);
      picked.push(idx);
    }
  }
  const pickedSet = new Set(picked);
  for (const idx of eligible) {
    if (picked.length >= CROSS_BRIDGE_LIMIT) break;
    if (!pickedSet.has(idx)) picked.push(idx);
  }
  return picked;
}

function buildCrossSessionBridgeEdges(
  pool: NormalizedVectorPool,
  candidates: readonly RerankCandidate[],
  zRaw: Float64Array,
  anchorSet: ReadonlySet<number>,
  qHat: Float64Array | undefined,
): CrossBridgeEdge[] {
  const indices = pickCrossBridgeIndices(candidates, zRaw, anchorSet);
  const orthoRefs = qHat ? [qHat] : undefined;
  const edges: CrossBridgeEdge[] = [];
  for (const idx of indices) {
    const u64 = buildCenteredUnitVector(pool.rows[idx]!, pool.invNorm[idx]!, pool.mean, orthoRefs);
    if (!u64) continue;
    let muDot = 0;
    const u = new Float32Array(pool.dimensions);
    for (let d = 0; d < pool.dimensions; d++) {
      u[d] = u64[d]!;
      muDot += pool.mean[d]! * u[d]!;
    }
    edges.push({ u, muDot, sessionId: candidates[idx]!.sessionId ?? null });
  }
  return edges;
}

function fillCrossMissingMean(crossRaw: Float64Array, hasCross: Uint8Array): void {
  let sum = 0;
  let count = 0;
  for (let i = 0; i < crossRaw.length; i++) {
    if (hasCross[i]) {
      sum += crossRaw[i]!;
      count++;
    }
  }
  const fill = count > 0 ? sum / count : 0;
  for (let i = 0; i < crossRaw.length; i++) {
    if (!hasCross[i]) crossRaw[i] = fill;
  }
}

function crossEdgeBestScalar(
  row: Float32Array,
  inv: number,
  candSess: string | null,
  crossEdges: readonly CrossBridgeEdge[],
): number {
  let best = -Infinity;
  for (const edge of crossEdges) {
    if (edge.sessionId && candSess && edge.sessionId === candSess) continue;
    const sim = dot1Js(row, edge.u) * inv - edge.muDot;
    if (sim > best) best = sim;
  }
  return best;
}

function canFuseAll3Cross(
  candSess: string | null,
  e0: CrossBridgeEdge,
  e1: CrossBridgeEdge,
  e2: CrossBridgeEdge,
): boolean {
  if (!candSess) return true;
  return candSess !== e0.sessionId && candSess !== e1.sessionId && candSess !== e2.sessionId;
}

function computeCrossSessionRaw(
  pool: NormalizedVectorPool,
  candidates: readonly RerankCandidate[],
  crossEdges: readonly CrossBridgeEdge[],
): { readonly crossRaw: Float64Array; readonly hasCross: Uint8Array } {
  const n = pool.rows.length;
  const crossRaw = new Float64Array(n);
  const hasCross = new Uint8Array(n);
  const has3 = crossEdges.length === 3;
  const [e0, e1, e2] = has3
    ? (crossEdges as [CrossBridgeEdge, CrossBridgeEdge, CrossBridgeEdge])
    : [undefined, undefined, undefined];
  for (let i = 0; i < n; i++) {
    const row = pool.rows[i]!;
    const inv = pool.invNorm[i]!;
    const candSess = candidates[i]!.sessionId ?? null;
    const best =
      has3 && canFuseAll3Cross(candSess, e0!, e1!, e2!)
        ? maxDot3Fused(row, inv, e0!, e1!, e2!)
        : crossEdgeBestScalar(row, inv, candSess, crossEdges);
    if (Number.isFinite(best)) {
      crossRaw[i] = best;
      hasCross[i] = 1;
    }
  }
  fillCrossMissingMean(crossRaw, hasCross);
  return { crossRaw, hasCross };
}

function mergeTailWithCrossRaw(
  tailRaw: Float64Array,
  crossRaw: Float64Array,
  hasCross: Uint8Array,
  anchorSet: ReadonlySet<number>,
  softScale: number,
): Float64Array {
  // Both tail buffers are local to this evaluation and have no raw readers left.
  const out = standardizeResponseInPlace(tailRaw);
  const zCross = standardizeResponseInPlace(crossRaw);
  for (let i = 0; i < out.length; i++) {
    if (anchorSet.has(i)) {
      out[i] = 0;
      continue;
    }
    const crossContrib = hasCross[i] ? CROSS_TAIL_DECAY * zCross[i]! : -Infinity;
    const zVal = Math.max(out[i]!, crossContrib);
    out[i] = (softScale * Math.max(0, Math.min(3, zVal))) / 3;
  }
  return out;
}

function applyCrossSessionTailMeeting(
  pool: NormalizedVectorPool,
  candidates: readonly RerankCandidate[],
  baseTailRaw: Float64Array,
  crossEdges: readonly CrossBridgeEdge[],
  anchorSet: ReadonlySet<number>,
  softScale: number,
): Float64Array {
  const { crossRaw, hasCross } = computeCrossSessionRaw(pool, candidates, crossEdges);
  return mergeTailWithCrossRaw(baseTailRaw, crossRaw, hasCross, anchorSet, softScale);
}

function buildOrthoUnitEdge(
  row: Float32Array,
  v: Float64Array,
  mean: Float64Array,
  qHat: Float64Array | undefined,
  weight: number,
  rawRow: boolean,
): UnitEdge | undefined {
  const dims = mean.length;
  const inv = rawRow ? 1 / Math.sqrt(dot1Js(row, row)) : 1;
  for (let d = 0; d < dims; d++) v[d] = row[d]! * inv - mean[d]!;
  if (qHat) {
    let proj = 0;
    for (let d = 0; d < dims; d++) proj += v[d]! * qHat[d]!;
    for (let d = 0; d < dims; d++) v[d] = v[d]! - proj * qHat[d]!;
  }
  let normSq = 0;
  for (let d = 0; d < dims; d++) normSq += v[d]! * v[d]!;
  const uNorm = Math.sqrt(normSq);
  if (!Number.isFinite(uNorm) || uNorm <= 1e-8) return undefined;
  const u = new Float32Array(dims);
  let muDot = 0;
  if (rawRow) {
    // Match buildOrthogonalHyperedges on the original map path.
    const scale = weight / uNorm;
    for (let d = 0; d < dims; d++) {
      u[d] = v[d]! * scale;
      muDot += mean[d]! * u[d]!;
    }
    return { u, muDot };
  }
  // Round the unit direction to Float32 before computing either weighted output.
  for (let d = 0; d < dims; d++) {
    u[d] = v[d]! / uNorm;
    muDot += mean[d]! * u[d]!;
  }
  if (weight < 1 - 1e-12) {
    for (let d = 0; d < dims; d++) u[d] = u[d]! * weight;
    muDot *= weight;
  }
  return { u, muDot };
}

// Keep one candidate order through both stages. Only local SoA lookups can
// participate in SharedScan across concurrent requests.
interface BridgeRows {
  shared?: { soa: SegmentedVectorSoa; lookup: SoaIdLookup };
  mean: Float64Array;
  anchors(indices: readonly number[]): (i: number) => Float32Array | undefined;
  coherent(i: number, j: number): boolean;
  score(edges: UnitEdge[], out: Float64Array): boolean;
  cross(
    edges: CrossBridgeEdge[],
    sessions: (string | null)[],
    out: Float64Array,
    has: Uint8Array,
  ): boolean;
}
function resolveBridgeRows(context: RerankContext, next: Int32Array): BridgeRows | undefined {
  const ids = context.candidates.map((c) => c.id);
  const soa = context.vectorSoa;
  if (soa) {
    const lookup = soa.resolveIds(ids);
    if (!lookup.allPresent) return;
    return {
      shared: { soa, lookup },
      mean: soa.aliveCount === ids.length ? soa.computeMean() : soa.computeMeanResolved(lookup),
      anchors: () => (i) => soa.getNormalizedRow(ids[i]!),
      coherent: (i, j) => soa.cosineBetweenResolved(lookup, i, j) >= COHERENCE_COS_MIN,
      score(edges, out) {
        soa.scoreEdgesMaxResolved(edges, lookup, out);
        return true;
      },
      cross(edges, sessions, out, has) {
        soa.scoreCrossSessionEdgesMaxResolved(edges, lookup, sessions, out, has);
        return true;
      },
    };
  }
  const access = context.datafusionVectors;
  if (!access || context.feedbackVectors) return;
  const slots = access.resolveSlots(ids);
  const bits = new Uint8Array(Math.ceil(ids.length / 8));
  const mean = access.feedbackMean(slots, next, COHERENCE_COS_MIN, bits);
  if (!mean) return;
  const d = mean.length;
  // Synchronous reductions consume their input before the next edge group.
  let matrix = new Float32Array(0),
    offsets = new Float64Array(0);
  const reduce = (
    edges: readonly (UnitEdge & { sessionId?: string | null })[],
    out: Float64Array,
    sessions?: readonly (string | null)[],
    has?: Uint8Array,
  ) => {
    if (edges.length > offsets.length) {
      matrix = new Float32Array(edges.length * d);
      offsets = new Float64Array(edges.length);
    }
    const codes = new Uint32Array(sessions ? edges.length + ids.length : 0);
    const groups = new Map<string, number>();
    edges.forEach((e, i) => {
      matrix.set(e.u, i * d);
      offsets[i] = e.muDot;
      if (sessions && e.sessionId) {
        const code = groups.get(e.sessionId) ?? groups.size + 1;
        groups.set(e.sessionId, code);
        codes[i] = code;
      }
    });
    sessions?.forEach((session, i) => {
      codes[edges.length + i] = session ? (groups.get(session) ?? 0) : 0;
    });
    const probe = sessions ? undefined : context.rocchioProbe;
    // The first reduction owns a packed [max, Rocchio] buffer. Cross edges use only max.
    const output = probe ? new Float64Array(out.buffer, out.byteOffset, 2 * out.length) : out;
    if (
      !access.feedbackMax(
        slots,
        matrix.subarray(0, edges.length * d),
        offsets.subarray(0, edges.length),
        codes,
        output,
        probe?.query,
      )
    )
      return false;
    if (probe) probe.scores = output.subarray(out.length);
    for (let i = 0; i < out.length; i++) {
      if (!Number.isFinite(out[i])) out[i] = 0;
      else if (has) has[i] = 1;
    }
    if (has) fillCrossMissingMean(out, has);
    return true;
  };
  return {
    mean,
    anchors(indices) {
      const vectors = access.getVectorsByIds(indices.map((i) => ids[i]!));
      return (i) => vectors.get(ids[i]!);
    },
    coherent: (i, j) => {
      const k = next[i] === j ? i : j;
      return Boolean(bits[k >> 3]! & (1 << (k & 7)));
    },
    score: reduce,
    cross: (edges, sessions, out, has) => reduce(edges, out, sessions, has),
  };
}

function pickNeighborTailResolved(
  rows: BridgeRows,
  raw: Float64Array,
  zRaw: Float64Array,
  idx: number,
  nbrIdx: number,
  normalizedStatements: readonly string[],
  unmetTerms: QueryGapTerms["unmetTerms"],
  tailDecay: number,
  currentBest: number,
): number {
  if (nbrIdx < 0) return currentBest;
  const candidate = tailDecay * raw[nbrIdx]!;
  if (candidate <= currentBest) return currentBest;
  const zNbr = zRaw[nbrIdx]!;
  const ok =
    zNbr >= STRONG_TAIL_Z ||
    scoreClosurePath(normalizedStatements[idx]!, unmetTerms, zNbr) > 0 ||
    rows.coherent(idx, nbrIdx);
  return ok ? candidate : currentBest;
}

function applyConstrainedMemoryTailResolved(
  rows: BridgeRows,
  raw: Float64Array,
  zRaw: Float64Array,
  prevIdx: Int32Array,
  nextIdx: Int32Array,
  normalizedStatements: readonly string[],
  unmetTerms: QueryGapTerms["unmetTerms"],
  tailDecay: number,
): Float64Array {
  const out = new Float64Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    let best = pickNeighborTailResolved(
      rows,
      raw,
      zRaw,
      i,
      prevIdx[i]!,
      normalizedStatements,
      unmetTerms,
      tailDecay,
      raw[i]!,
    );
    best = pickNeighborTailResolved(
      rows,
      raw,
      zRaw,
      i,
      nextIdx[i]!,
      normalizedStatements,
      unmetTerms,
      tailDecay,
      best,
    );
    out[i] = best;
  }
  return out;
}

function buildCrossBridgeEdgesFromRows(
  rows: BridgeRows,
  candidates: readonly RerankCandidate[],
  zRaw: Float64Array,
  anchorSet: ReadonlySet<number>,
  mean: Float64Array,
  qHat: Float64Array | undefined,
): CrossBridgeEdge[] {
  const indices = pickCrossBridgeIndices(candidates, zRaw, anchorSet);
  const edges: CrossBridgeEdge[] = [];
  const scratch = new Float64Array(mean.length);
  const get = rows.anchors(indices);
  for (const idx of indices) {
    const row = get(idx);
    if (!row) continue;
    const edge = buildOrthoUnitEdge(row, scratch, mean, qHat, 1, !rows.shared);
    if (edge) edges.push({ ...edge, sessionId: candidates[idx]!.sessionId ?? null });
  }
  return edges;
}

function buildAnchorEdgesFromRows(
  anchors: readonly AnchorInfo[],
  rows: BridgeRows,
  mean: Float64Array,
  qHat: Float64Array | undefined,
): UnitEdge[] {
  const edges: UnitEdge[] = [];
  const topScore = anchors[0]?.rawScore ?? 0;
  const scratch = new Float64Array(mean.length);
  const get = rows.anchors(anchors.map((a) => a.index));
  for (const anchor of anchors) {
    const row = get(anchor.index);
    if (!row) continue;
    const w = Math.exp(-0.5 * Math.max(0, topScore - anchor.rawScore));
    const edge = buildOrthoUnitEdge(row, scratch, mean, qHat, w, !rows.shared);
    if (edge) edges.push(edge);
  }
  return edges;
}

function buildAnchorGapText(
  anchors: readonly AnchorInfo[],
  zF0: Float64Array,
  normalizedStatements: readonly string[],
): string {
  const first = normalizedStatements[anchors[0]!.index] ?? "";
  if (anchors.length >= 2 && zF0[anchors[0]!.index]! - zF0[anchors[1]!.index]! < 0.8) {
    return `${first}\n${normalizedStatements[anchors[1]!.index] ?? ""}`;
  }
  return first;
}

function prepareConstrainedBidirTailResolved(
  context: RerankContext,
  anchors: readonly AnchorInfo[],
  normalizedStatements: readonly string[],
  queryText: string,
  zF0: Float64Array,
  crossSession: boolean,
  marginDampened: boolean,
) {
  const n = context.candidates.length;
  const { prevIdx, nextIdx } = buildSessionNeighbors(context.candidates);
  const rows = resolveBridgeRows(context, nextIdx);
  if (!rows) return undefined;
  const { mean } = rows;
  const qHat = normalizeQueryDirection(context.queryVector, mean.length);
  const edges = buildAnchorEdgesFromRows(anchors, rows, mean, qHat);
  if (edges.length === 0) return 0;

  const { allTerms, unmetTerms } = collectQueryGapTerms(
    queryText,
    buildAnchorGapText(anchors, zF0, normalizedStatements),
  );
  const softScale = computeSoftSingleHopScale(anchors, zF0, allTerms, unmetTerms, marginDampened);
  const tailDecay = marginDampened ? MARGIN_TAIL_DECAY : CONSTRAINED_TAIL_DECAY;
  const raw = context.rocchioProbe ? new Float64Array(2 * n).subarray(0, n) : new Float64Array(n);
  return {
    rows,
    queries: edges,
    out: raw,
    finish: () => {
      const zRaw = standardizeResponse(raw);

      const tailRaw = applyConstrainedMemoryTailResolved(
        rows,
        raw,
        zRaw,
        prevIdx,
        nextIdx,
        normalizedStatements,
        unmetTerms,
        tailDecay,
      );
      const anchorSet = new Set(anchors.map((a) => a.index));
      if (crossSession) {
        const crossEdges = buildCrossBridgeEdgesFromRows(
          rows,
          context.candidates,
          zRaw,
          anchorSet,
          mean,
          qHat,
        );
        if (crossEdges.length > 0) {
          const crossRaw = new Float64Array(n);
          const hasCross = new Uint8Array(n);
          const sessionIds = context.candidates.map((c) => c.sessionId ?? null);
          if (!rows.cross(crossEdges, sessionIds, crossRaw, hasCross)) return 0 as const;
          return mergeTailWithCrossRaw(tailRaw, crossRaw, hasCross, anchorSet, softScale);
        }
      }
      const out = finalizeSemanticScores(tailRaw, anchorSet);
      if (softScale < 1) {
        for (let i = 0; i < out.length; i++) out[i] = out[i]! * softScale;
      }
      return out;
    },
  };
}

function computeConstrainedBidirTailPool(
  context: RerankContext,
  anchors: readonly AnchorInfo[],
  normalizedStatements: readonly string[],
  queryText: string,
  zF0: Float64Array,
  crossSession: boolean,
  marginDampened: boolean,
): Float64Array | 0 {
  const n = context.candidates.length;
  if (!context.feedbackVectors || context.feedbackVectors.size < n) {
    return 0;
  }
  const pool = loadNormalizedVectors(context.candidates, context.feedbackVectors);
  if (!pool) return 0;
  const qHat = normalizeQueryDirection(context.queryVector, pool.dimensions);
  const edges = buildOrthogonalHyperedges(anchors, pool, qHat, true);
  if (edges.length === 0) return 0;

  const { allTerms, unmetTerms } = collectQueryGapTerms(
    queryText,
    buildAnchorGapText(anchors, zF0, normalizedStatements),
  );
  const softScale = computeSoftSingleHopScale(anchors, zF0, allTerms, unmetTerms, marginDampened);
  const tailDecay = marginDampened ? MARGIN_TAIL_DECAY : CONSTRAINED_TAIL_DECAY;
  const raw = computeRawEdgeSimilarity(pool, edges);
  const zRaw = standardizeResponse(raw);
  const { prevIdx, nextIdx } = buildSessionNeighbors(context.candidates);
  const tailRaw = applyConstrainedMemoryTail(
    pool,
    raw,
    zRaw,
    prevIdx,
    nextIdx,
    normalizedStatements,
    unmetTerms,
    tailDecay,
  );
  const anchorSet = new Set(anchors.map((a) => a.index));
  if (crossSession) {
    const crossEdges = buildCrossSessionBridgeEdges(
      pool,
      context.candidates,
      zRaw,
      anchorSet,
      qHat,
    );
    if (crossEdges.length > 0) {
      return applyCrossSessionTailMeeting(
        pool,
        context.candidates,
        tailRaw,
        crossEdges,
        anchorSet,
        softScale,
      );
    }
  }
  const out = finalizeSemanticScores(tailRaw, anchorSet);
  if (softScale < 1) {
    for (let i = 0; i < out.length; i++) out[i] = out[i]! * softScale;
  }
  return out;
}

/**
 * Constrained bidirectional tail-to-tail meeting with semantic/lexical propagation checks
 * and optional cross-session second-stage tail bridging (`crossSession = true`).
 * Zero keeps smooth selection active even when the bridge has no signal.
 * An undefined result requests fallback to the vector pool.
 */
function prepareConstrainedBridge(
  context: RerankContext,
  normalizedStatements: readonly string[],
  queryText: string,
  zF0: Float64Array,
  topoBTidf: Float64Array,
  crossSession: boolean,
  marginDampened = false,
) {
  const n = context.candidates.length;
  if (n < 8) return 0 as const;
  const anchors = selectTopAnchors(context.candidates, zF0, topoBTidf);
  if (anchors.length === 0) return 0;
  if (context.vectorSoa || context.datafusionVectors) {
    const resolvedTail = prepareConstrainedBidirTailResolved(
      context,
      anchors,
      normalizedStatements,
      queryText,
      zF0,
      crossSession,
      marginDampened,
    );
    if (resolvedTail !== undefined) return resolvedTail;
  }
  return computeConstrainedBidirTailPool(
    context,
    anchors,
    normalizedStatements,
    queryText,
    zF0,
    crossSession,
    marginDampened,
  );
}

export function constrainedBridge(
  ...args: Parameters<typeof prepareConstrainedBridge>
): Float64Array | 0 {
  const job = prepareConstrainedBridge(...args);
  if (job === 0 || job instanceof Float64Array) return job;
  if (!job.rows.score(job.queries, job.out)) return 0;
  return job.finish();
}

export async function sharedConstrainedBridge(
  scan: import("../../compute/shared-scan.ts").SharedScan,
  ...args: Parameters<typeof prepareConstrainedBridge>
) {
  const job = prepareConstrainedBridge(...args);
  if (job === 0 || job instanceof Float64Array) return job;
  if (job.rows.shared && job.queries.length === 5 && job.rows.shared.soa.dimensions % 4 === 0) {
    const width = await scan.anchors({ ...job.rows.shared, queries: job.queries, out: job.out });
    args[0].trace?.count?.("sharedAnchorWidth", width);
  } else if (!job.rows.score(job.queries, job.out)) return 0;
  return job.finish();
}

export function computeConstrainedBidirTailResponse(
  ...args: Parameters<typeof constrainedBridge>
): Float64Array {
  const signal = constrainedBridge(...args);
  return signal === 0 ? new Float64Array(args[0].candidates.length) : signal;
}

/**
 * Orthogonal residual multi-semantic hyperedges from top-3 anchors.
 * Subtracts corpus centroid and projects out query direction to capture second-hop semantic bridges.
 */
export function computeSemanticHyperedgeResponse(
  context: RerankContext,
  zF0: Float64Array,
  topoBTidf: Float64Array,
): Float64Array {
  const n = context.candidates.length;
  if (!context.feedbackVectors || n < 8 || context.feedbackVectors.size < n) {
    return new Float64Array(n);
  }
  const anchors = selectTopAnchors(context.candidates, zF0, topoBTidf).slice(0, 3);
  if (anchors.length === 0) return new Float64Array(n);
  const pool = loadNormalizedVectors(context.candidates, context.feedbackVectors);
  if (!pool) return new Float64Array(n);
  const qHat = normalizeQueryDirection(context.queryVector, pool.dimensions);
  const edges = buildOrthogonalHyperedges(anchors, pool, qHat);
  if (edges.length === 0) return new Float64Array(n);
  return scoreSemanticHyperedges(pool, edges, new Set(anchors.map((a) => a.index)));
}

const KDA_DECAY_A = 0.65;
const KDA_RETENTION_BETA = 0.75;
const KDA_HOP2_SCALE = 0.75;
const KDA_ANCHOR_LIMIT = 3;

function kdaSigmoid(x: number): number {
  return x >= 0 ? 1 / (1 + Math.exp(-x)) : Math.exp(x) / (1 + Math.exp(x));
}

function buildCenteredUnitVector(
  row: Float32Array,
  invNormVal: number,
  mean: Float64Array,
  orthoRefs?: readonly Float64Array[],
): Float64Array | undefined {
  const dims = mean.length;
  const v = new Float64Array(dims);
  for (let d = 0; d < dims; d++) v[d] = row[d]! * invNormVal - mean[d]!;
  if (orthoRefs) {
    for (const ref of orthoRefs) {
      let proj = 0;
      for (let d = 0; d < dims; d++) proj += v[d]! * ref[d]!;
      for (let d = 0; d < dims; d++) v[d] = v[d]! - proj * ref[d]!;
    }
  }
  let normSq = 0;
  for (let d = 0; d < dims; d++) normSq += v[d]! * v[d]!;
  const norm = Math.sqrt(normSq);
  if (!Number.isFinite(norm) || norm <= 1e-8) return undefined;
  for (let d = 0; d < dims; d++) v[d] = v[d]! / norm;
  return v;
}

interface KdaState {
  readonly q: Float64Array;
  readonly q32: Float32Array;
  readonly muDot: number;
}

function kdaAdvanceState(
  qPrev: Float64Array,
  q0: Float64Array,
  u: Float64Array,
  gate: number,
  mean: Float64Array,
): KdaState | undefined {
  const dims = mean.length;
  const qNext = new Float64Array(dims);
  const oneMinusBeta = 1 - KDA_RETENTION_BETA;
  let normSq = 0;
  for (let d = 0; d < dims; d++) {
    const qTmp = KDA_DECAY_A * qPrev[d]! + gate * u[d]!;
    const val = KDA_RETENTION_BETA * qTmp + oneMinusBeta * q0[d]!;
    qNext[d] = val;
    normSq += val * val;
  }
  const norm = Math.sqrt(normSq);
  if (!Number.isFinite(norm) || norm <= 1e-8) return undefined;
  let muDot = 0;
  const q32 = new Float32Array(dims);
  for (let d = 0; d < dims; d++) {
    const unit = qNext[d]! / norm;
    qNext[d] = unit;
    q32[d] = unit;
    muDot += mean[d]! * unit;
  }
  return { q: qNext, q32, muDot };
}

function scorePoolWithState(pool: NormalizedVectorPool, state: KdaState): Float64Array {
  const n = pool.rows.length;
  const raw = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    raw[i] = dotF32(pool.rows[i]!, state.q32) * pool.invNorm[i]! - state.muDot;
  }
  return standardizeResponseInPlace(raw);
}

function pickKdaBridgeNode(
  candidates: readonly RerankCandidate[],
  z1: Float64Array,
  anchorSet: ReadonlySet<number>,
  anchorSessionId: string | null | undefined,
): number {
  let crossIdx = -1;
  let crossBest = -Infinity;
  let anyIdx = -1;
  let anyBest = -Infinity;
  for (let i = 0; i < z1.length; i++) {
    if (anchorSet.has(i)) continue;
    const score = z1[i]!;
    if (score > anyBest) {
      anyBest = score;
      anyIdx = i;
    }
    const sess = candidates[i]!.sessionId;
    if (sess && sess !== anchorSessionId && score > crossBest) {
      crossBest = score;
      crossIdx = i;
    }
  }
  if (crossIdx >= 0 && crossBest >= 1.5) return crossIdx;
  return anyBest > 0.5 ? anyIdx : -1;
}

function runKdaAnchorBranch(
  pool: NormalizedVectorPool,
  candidates: readonly RerankCandidate[],
  q0: Float64Array,
  anchor: AnchorInfo,
  anchorSet: ReadonlySet<number>,
  zF0: Float64Array,
  orthogonal: boolean,
): { readonly z1: Float64Array; readonly z2?: Float64Array } | undefined {
  const u1 = buildCenteredUnitVector(
    pool.rows[anchor.index]!,
    pool.invNorm[anchor.index]!,
    pool.mean,
    orthogonal ? [q0] : undefined,
  );
  if (!u1) return undefined;
  const g1 = kdaSigmoid(zF0[anchor.index]! - 1.0);
  const s1 = kdaAdvanceState(q0, q0, u1, g1, pool.mean);
  if (!s1) return undefined;
  const z1 = scorePoolWithState(pool, s1);
  const bridgeIdx = pickKdaBridgeNode(
    candidates,
    z1,
    anchorSet,
    candidates[anchor.index]!.sessionId,
  );
  if (bridgeIdx < 0) return { z1 };
  const u2 = buildCenteredUnitVector(
    pool.rows[bridgeIdx]!,
    pool.invNorm[bridgeIdx]!,
    pool.mean,
    orthogonal ? [q0, s1.q] : undefined,
  );
  if (!u2) return { z1 };
  const g2 = kdaSigmoid(z1[bridgeIdx]! - 1.0);
  const s2 = kdaAdvanceState(s1.q, q0, u2, g2, pool.mean);
  return s2 ? { z1, z2: scorePoolWithState(pool, s2) } : { z1 };
}

function initKdaQueryState(
  queryVector: Float32Array | undefined,
  pool: NormalizedVectorPool,
  firstAnchorIdx: number,
): Float64Array | undefined {
  if (queryVector && queryVector.length === pool.dimensions) {
    const qNorm = Math.sqrt(squaredL2Norm(queryVector));
    if (Number.isFinite(qNorm) && qNorm > 0) {
      const centered = buildCenteredUnitVector(queryVector, 1 / qNorm, pool.mean);
      if (centered) return centered;
    }
  }
  return buildCenteredUnitVector(
    pool.rows[firstAnchorIdx]!,
    pool.invNorm[firstAnchorIdx]!,
    pool.mean,
  );
}

function mergeKdaBranchScores(
  best: Float64Array,
  branch: { readonly z1: Float64Array; readonly z2?: Float64Array },
): void {
  for (let i = 0; i < best.length; i++) {
    const h1 = branch.z1[i]!;
    const h2 = branch.z2 ? KDA_HOP2_SCALE * branch.z2[i]! : -Infinity;
    const candidate = h1 > h2 ? h1 : h2;
    if (candidate > best[i]!) best[i] = candidate;
  }
}

function normalizeKdaOutput(best: Float64Array, anchorSet: ReadonlySet<number>): Float64Array {
  const out = new Float64Array(best.length);
  for (let i = 0; i < best.length; i++) {
    if (!anchorSet.has(i) && Number.isFinite(best[i]!)) {
      out[i] = Math.max(0, Math.min(3, best[i]!)) / 3;
    }
  }
  return out;
}

const TREE_BEAM_WIDTH = 3;
const TREE_ANCHOR_LIMIT = 3;
const TREE_BRIDGE_MIN_Z = 1.5;
const TREE_CONVERGE_MIN_Z = 1.8;

interface QueryGapTerms {
  readonly allTerms: readonly { readonly term: string; readonly isAscii: boolean }[];
  readonly unmetTerms: readonly { readonly term: string; readonly isAscii: boolean }[];
}

function collectQueryGapTerms(queryText: string, anchorStatement: string): QueryGapTerms {
  const rawTerms = extractTermsWithZhOov(normalize(queryText), 3).filter(
    (t) => !BRIDGE_STOP_WORDS.has(t),
  );
  const allTerms = rawTerms.map((term) => ({ term, isAscii: ASCII_WORD_RE.test(term) }));
  const unmetTerms = allTerms.filter(
    ({ term, isAscii }) => !containsTermFast(anchorStatement, term, isAscii),
  );
  return { allTerms, unmetTerms };
}

function isClearSingleHop(
  anchors: readonly AnchorInfo[],
  zF0: Float64Array,
  allTerms: QueryGapTerms["allTerms"],
  unmetTerms: QueryGapTerms["unmetTerms"],
): boolean {
  if (anchors.length === 0 || allTerms.length === 0 || unmetTerms.length > 0) return false;
  if (anchors.length === 1) return true;
  return zF0[anchors[0]!.index]! - zF0[anchors[1]!.index]! >= 1.2;
}

function pickTopKdaBridges(
  candidates: readonly RerankCandidate[],
  z1: Float64Array,
  anchorSet: ReadonlySet<number>,
  anchorSessionId: string | null | undefined,
  beamWidth: number,
): number[] {
  const eligible: number[] = [];
  for (let i = 0; i < z1.length; i++) {
    if (!anchorSet.has(i) && z1[i]! >= TREE_BRIDGE_MIN_Z) eligible.push(i);
  }
  eligible.sort((a, b) => z1[b]! - z1[a]!);
  const picked: number[] = [];
  const usedSessions = new Set<string>();
  if (anchorSessionId) usedSessions.add(anchorSessionId);
  for (const idx of eligible) {
    if (picked.length >= beamWidth) return picked;
    const sess = candidates[idx]!.sessionId;
    if (sess && !usedSessions.has(sess)) {
      usedSessions.add(sess);
      picked.push(idx);
    }
  }
  const pickedSet = new Set(picked);
  for (const idx of eligible) {
    if (picked.length >= beamWidth) break;
    if (!pickedSet.has(idx)) picked.push(idx);
  }
  return picked;
}

function scoreClosurePath(
  statement: string,
  unmetTerms: QueryGapTerms["unmetTerms"],
  zStep: number,
): number {
  if (unmetTerms.length === 0) return 0;
  let hits = 0;
  for (const { term, isAscii } of unmetTerms) {
    if (containsTermFast(statement, term, isAscii)) hits++;
  }
  if (hits === 0) return 0;
  const gapFrac = hits / unmetTerms.length;
  return gapFrac * Math.min(1, Math.max(0, zStep) / 3);
}

function recordStep1Signals(
  z1: Float64Array,
  normalizedStatements: readonly string[],
  anchorSet: ReadonlySet<number>,
  unmetTerms: QueryGapTerms["unmetTerms"],
  branchHits: Uint8Array,
  convergeBest: Float64Array,
  treeBonus: Float64Array,
): void {
  for (let i = 0; i < z1.length; i++) {
    if (anchorSet.has(i)) continue;
    const score = z1[i]!;
    if (score >= TREE_CONVERGE_MIN_Z) {
      branchHits[i] = branchHits[i]! + 1;
      if (score > convergeBest[i]!) convergeBest[i] = score;
    }
    if (score >= TREE_BRIDGE_MIN_Z) {
      const closure = scoreClosurePath(normalizedStatements[i]!, unmetTerms, score);
      if (closure > 0) {
        const val = 0.7 * closure;
        if (val > treeBonus[i]!) treeBonus[i] = val;
      }
    }
  }
}

function findBestLeafForBridge(
  candidates: readonly RerankCandidate[],
  normalizedStatements: readonly string[],
  z2: Float64Array,
  anchorSet: ReadonlySet<number>,
  bridgeIdx: number,
  anchorSessionId: string | null | undefined,
  unmetTerms: QueryGapTerms["unmetTerms"],
): { readonly leafIdx: number; readonly closure: number } {
  let bestIdx = -1;
  let bestClosure = 0;
  const bridgeSess = candidates[bridgeIdx]!.sessionId;
  for (let c = 0; c < z2.length; c++) {
    if (anchorSet.has(c) || c === bridgeIdx) continue;
    const zVal = z2[c]!;
    if (zVal < TREE_BRIDGE_MIN_Z) continue;
    let closure = scoreClosurePath(normalizedStatements[c]!, unmetTerms, zVal);
    if (unmetTerms.length === 0 && zVal >= 2.2) {
      const cSess = candidates[c]!.sessionId;
      if (cSess && cSess !== anchorSessionId && cSess !== bridgeSess) closure = 0.35;
    }
    if (closure > bestClosure) {
      bestClosure = closure;
      bestIdx = c;
    }
  }
  return { leafIdx: bestIdx, closure: bestClosure };
}

function expandKdaTreeBranch(
  pool: NormalizedVectorPool,
  candidates: readonly RerankCandidate[],
  normalizedStatements: readonly string[],
  q0: Float64Array,
  anchor: AnchorInfo,
  anchorSet: ReadonlySet<number>,
  zF0: Float64Array,
  unmetTerms: QueryGapTerms["unmetTerms"],
  branchHits: Uint8Array,
  convergeBest: Float64Array,
  treeBonus: Float64Array,
): void {
  const aIdx = anchor.index;
  const u1 = buildCenteredUnitVector(pool.rows[aIdx]!, pool.invNorm[aIdx]!, pool.mean, [q0]);
  if (!u1) return;
  const s1 = kdaAdvanceState(q0, q0, u1, kdaSigmoid(zF0[aIdx]! - 1.0), pool.mean);
  if (!s1) return;
  const z1 = scorePoolWithState(pool, s1);
  recordStep1Signals(
    z1,
    normalizedStatements,
    anchorSet,
    unmetTerms,
    branchHits,
    convergeBest,
    treeBonus,
  );
  const anchorSess = candidates[aIdx]!.sessionId;
  const bridges = pickTopKdaBridges(candidates, z1, anchorSet, anchorSess, TREE_BEAM_WIDTH);
  for (const bIdx of bridges) {
    const u2 = buildCenteredUnitVector(pool.rows[bIdx]!, pool.invNorm[bIdx]!, pool.mean);
    if (!u2) continue;
    const s2 = kdaAdvanceState(s1.q, q0, u2, kdaSigmoid(z1[bIdx]! - 1.0), pool.mean);
    if (!s2) continue;
    const z2 = scorePoolWithState(pool, s2);
    const { leafIdx, closure } = findBestLeafForBridge(
      candidates,
      normalizedStatements,
      z2,
      anchorSet,
      bIdx,
      anchorSess,
      unmetTerms,
    );
    if (leafIdx < 0 || closure <= 0) continue;
    if (closure > treeBonus[leafIdx]!) treeBonus[leafIdx] = closure;
    const bridgeShare = 0.65 * closure;
    if (bridgeShare > treeBonus[bIdx]!) treeBonus[bIdx] = bridgeShare;
  }
}

function finalizeTreeBonus(
  treeBonus: Float64Array,
  branchHits: Uint8Array,
  convergeBest: Float64Array,
  anchorSet: ReadonlySet<number>,
): Float64Array {
  for (let i = 0; i < treeBonus.length; i++) {
    if (anchorSet.has(i)) {
      treeBonus[i] = 0;
      continue;
    }
    if (branchHits[i]! >= 2) {
      const meet = Math.min(1, 0.45 * (convergeBest[i]! / 3));
      if (meet > treeBonus[i]!) treeBonus[i] = meet;
    }
    treeBonus[i] = Math.max(0, Math.min(1, treeBonus[i]!));
  }
  return treeBonus;
}

/**
 * Conservative, closure-gated shallow Beam Search Tree over KDA 2-step state transitions.
 * Suppresses clear single-hop queries and prunes unclosed paths so bonus flows only to verified multi-hop bridges/leaves.
 */
export function computeKdaTreeResponse(
  context: RerankContext,
  normalizedStatements: readonly string[],
  queryText: string,
  zF0: Float64Array,
  topoBTidf: Float64Array,
): Float64Array {
  const n = context.candidates.length;
  if (!context.feedbackVectors || n < 8 || context.feedbackVectors.size < n) {
    return new Float64Array(n);
  }
  const anchors = selectTopAnchors(context.candidates, zF0, topoBTidf).slice(0, TREE_ANCHOR_LIMIT);
  if (anchors.length === 0) return new Float64Array(n);
  const { allTerms, unmetTerms } = collectQueryGapTerms(
    queryText,
    normalizedStatements[anchors[0]!.index] ?? "",
  );
  if (isClearSingleHop(anchors, zF0, allTerms, unmetTerms)) return new Float64Array(n);

  const pool = loadNormalizedVectors(context.candidates, context.feedbackVectors);
  if (!pool) return new Float64Array(n);
  const q0 = initKdaQueryState(context.queryVector, pool, anchors[0]!.index);
  if (!q0) return new Float64Array(n);

  const anchorSet = new Set(anchors.map((a) => a.index));
  const branchHits = new Uint8Array(n);
  const convergeBest = new Float64Array(n).fill(-Infinity);
  const treeBonus = new Float64Array(n);
  for (const anchor of anchors) {
    expandKdaTreeBranch(
      pool,
      context.candidates,
      normalizedStatements,
      q0,
      anchor,
      anchorSet,
      zF0,
      unmetTerms,
      branchHits,
      convergeBest,
      treeBonus,
    );
  }
  return finalizeTreeBonus(treeBonus, branchHits, convergeBest, anchorSet);
}

/**
 * Zero-training 2-step KDA state-transition hypergraph response (derived from MemoryGraphReasoner).
 * Advances a damped state vector through top anchors and a step-1 cross-session bridge node.
 */
export function computeKdaMultiStepResponse(
  context: RerankContext,
  zF0: Float64Array,
  topoBTidf: Float64Array,
  orthogonal: boolean,
): Float64Array {
  const n = context.candidates.length;
  if (!context.feedbackVectors || n < 8 || context.feedbackVectors.size < n) {
    return new Float64Array(n);
  }
  const anchors = selectTopAnchors(context.candidates, zF0, topoBTidf).slice(0, KDA_ANCHOR_LIMIT);
  if (anchors.length === 0) return new Float64Array(n);
  const pool = loadNormalizedVectors(context.candidates, context.feedbackVectors);
  if (!pool) return new Float64Array(n);
  const q0 = initKdaQueryState(context.queryVector, pool, anchors[0]!.index);
  if (!q0) return new Float64Array(n);

  const anchorSet = new Set(anchors.map((a) => a.index));
  const best = new Float64Array(n).fill(-Infinity);
  for (const anchor of anchors) {
    const branch = runKdaAnchorBranch(
      pool,
      context.candidates,
      q0,
      anchor,
      anchorSet,
      zF0,
      orthogonal,
    );
    if (branch) mergeKdaBranchScores(best, branch);
  }
  return normalizeKdaOutput(best, anchorSet);
}

export function computeSmoothBridgeSignal(
  mode: SmoothHypergraphMode,
  context: RerankContext,
  normalizedStatements: readonly string[],
  queryText: string,
  zF0: Float64Array,
  zVec: Float64Array,
  topoBTidf: Float64Array,
): Float64Array | 0 {
  if (mode === "sparse") {
    return computeSparseBridgeResponse(
      context,
      normalizedStatements,
      queryText,
      zF0,
      zVec,
      topoBTidf,
      false,
    );
  }
  if (mode === "kda_tree") {
    return computeKdaTreeResponse(context, normalizedStatements, queryText, zF0, topoBTidf);
  }
  if (mode === "bidir_tail" || mode === "bidir_tail_gated") {
    return computeBidirTailResponse(
      context,
      normalizedStatements,
      queryText,
      zF0,
      topoBTidf,
      mode === "bidir_tail_gated",
    );
  }
  if (
    mode === "bidir_tail_constrained" ||
    mode === "bidir_cross" ||
    mode === "bidir_cross_margin"
  ) {
    return constrainedBridge(
      context,
      normalizedStatements,
      queryText,
      zF0,
      topoBTidf,
      mode !== "bidir_tail_constrained",
      mode === "bidir_cross_margin",
    );
  }
  if (mode === "kda_2step" || mode === "kda_ortho_2step") {
    return computeKdaMultiStepResponse(context, zF0, topoBTidf, mode === "kda_ortho_2step");
  }
  const sem = computeSemanticHyperedgeResponse(context, zF0, topoBTidf);
  if (mode === "semantic") return sem;
  const ent = computeSparseBridgeResponse(
    context,
    normalizedStatements,
    queryText,
    zF0,
    zVec,
    topoBTidf,
    true,
  );
  const out = new Float64Array(context.candidates.length);
  for (let i = 0; i < out.length; i++) out[i] = Math.min(1, 0.7 * sem[i]! + 0.5 * ent[i]!);
  return out;
}

export function computeHypergraphBonus(
  mode: HypergraphMode,
  context: RerankContext,
  edges: Iterable<Edge>,
  rows: readonly (readonly number[] | undefined)[],
  width: number,
  normalizedStatements: readonly string[],
  queryText: string,
  zF0: Float64Array,
  zVec: Float64Array,
  topoBTidf: Float64Array,
  weight: number,
): Float64Array {
  const n = context.candidates.length;
  let raw: Float64Array;
  if (mode === "gap_idf") {
    raw = computeGapIdfResponse(edges, rows, width);
  } else if (mode === "bipartite_bridge") {
    raw = computeBipartiteBridgeResponse(context, normalizedStatements, queryText, zF0, topoBTidf);
  } else if (mode === "sparse_bridge") {
    raw = computeSparseBridgeResponse(
      context,
      normalizedStatements,
      queryText,
      zF0,
      zVec,
      topoBTidf,
    );
  } else {
    const gap = computeGapIdfResponse(edges, rows, width);
    const bridge = computeBipartiteBridgeResponse(
      context,
      normalizedStatements,
      queryText,
      zF0,
      topoBTidf,
    );
    raw = new Float64Array(n);
    for (let i = 0; i < n; i++) raw[i] = 0.5 * gap[i]! + 0.5 * bridge[i]!;
  }
  let lifted = 0;
  for (let i = 0; i < n; i++) {
    const val = raw[i]! * weight;
    raw[i] = val;
    if (val > 0) lifted++;
  }
  context.trace?.count?.("jointLifted", lifted);
  return raw;
}

interface WindowItem {
  readonly id: string;
  readonly baseScore: number;
  readonly sessionId: string | null;
  readonly qHits: readonly number[];
  readonly bHits: readonly number[];
}

function buildWindowNeeds(
  queryText: string,
  normWindow: readonly string[],
): { qTerms: string[]; unmet: Float64Array } {
  const qTerms = extractTerms(normalize(queryText), 2);
  const w = normWindow.length;
  const unmet = new Float64Array(qTerms.length);
  let total = 0;
  for (let t = 0; t < qTerms.length; t++) {
    const isAscii = ASCII_WORD_RE.test(qTerms[t]!);
    let df = 0;
    for (let i = 0; i < w; i++) if (containsTermFast(normWindow[i]!, qTerms[t]!, isAscii)) df++;
    if (df <= 0 || df / w > 0.6) continue;
    const idf = Math.log(1 + (w - df + 0.5) / (df + 0.5));
    unmet[t] = idf;
    total += idf;
  }
  if (total > 0) for (let t = 0; t < qTerms.length; t++) unmet[t] = unmet[t]! / total;
  return { qTerms, unmet };
}

function buildAnchorBridges(
  anchorNorms: readonly string[],
  normWindow: readonly string[],
  qSet: ReadonlySet<string>,
): { bTerms: string[]; bridgeUnmet: Float64Array } {
  const bTerms: string[] = [];
  const seen = new Set<string>();
  const w = normWindow.length;
  const maxDf = Math.max(6, Math.floor(0.2 * w));
  for (const anchorNorm of anchorNorms) {
    for (const term of extractTerms(anchorNorm, 4)) {
      if (qSet.has(term) || seen.has(term) || bTerms.length >= 24) continue;
      seen.add(term);
      const isAscii = ASCII_WORD_RE.test(term);
      let df = 0;
      for (let i = 0; i < w; i++) if (containsTermFast(normWindow[i]!, term, isAscii)) df++;
      if (df >= 2 && df <= maxDf) bTerms.push(term);
    }
  }
  const bridgeUnmet = new Float64Array(bTerms.length);
  if (bTerms.length > 0) bridgeUnmet.fill(1 / bTerms.length);
  return { bTerms, bridgeUnmet };
}

function matchIndices(norm: string, terms: readonly string[]): number[] {
  const hits: number[] = [];
  for (let i = 0; i < terms.length; i++) if (containsTerm(norm, terms[i]!)) hits.push(i);
  return hits;
}

function decayUnmet(unmet: Float64Array, hits: readonly number[], factor: number): void {
  for (const idx of hits) unmet[idx] = unmet[idx]! * factor;
}

function candidateGain(
  item: WindowItem,
  unmet: Float64Array,
  bridgeUnmet: Float64Array,
  sessionCounts: ReadonlyMap<string, number>,
  qWeight: number,
  bWeight: number,
  sessPenalty: number,
): number {
  let qSum = 0;
  for (const t of item.qHits) qSum += unmet[t]!;
  let bSum = 0;
  for (const b of item.bHits) bSum += bridgeUnmet[b]!;
  const sessDup = item.sessionId ? Math.max(0, (sessionCounts.get(item.sessionId) ?? 0) - 1) : 0;
  return qWeight * qSum + bWeight * bSum - sessPenalty * sessDup;
}

function seedLockedItems(
  items: readonly WindowItem[],
  initialCount: number,
  used: Uint8Array,
  unmet: Float64Array,
  bridgeUnmet: Float64Array,
  sessionCounts: Map<string, number>,
): string[] {
  const selectedIds: string[] = [];
  for (let k = 0; k < initialCount; k++) {
    used[k] = 1;
    selectedIds.push(items[k]!.id);
    decayUnmet(unmet, items[k]!.qHits, 0.25);
    if (k > 0) decayUnmet(bridgeUnmet, items[k]!.bHits, 0.25);
    const sess = items[k]!.sessionId;
    if (sess) sessionCounts.set(sess, (sessionCounts.get(sess) ?? 0) + 1);
  }
  return selectedIds;
}

function selectNextWindowItem(
  items: readonly WindowItem[],
  lockTop: number,
  windowSize: number,
  used: Uint8Array,
  unmet: Float64Array,
  bridgeUnmet: Float64Array,
  sessionCounts: ReadonlyMap<string, number>,
  qWeight: number,
  bWeight: number,
  sessPenalty: number,
): number {
  let bestIdx = -1;
  let bestVal = -Infinity;
  for (let i = lockTop; i < windowSize; i++) {
    if (used[i]) continue;
    const val =
      items[i]!.baseScore +
      candidateGain(items[i]!, unmet, bridgeUnmet, sessionCounts, qWeight, bWeight, sessPenalty);
    if (val > bestVal) {
      bestVal = val;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function prepareWindowItems(
  context: RerankContext,
  scores: readonly { readonly id: string; readonly score: number }[],
  windowSize: number,
  lockTop: number,
): { items: WindowItem[]; unmet: Float64Array; bridgeUnmet: Float64Array } {
  const byId = new Map(context.candidates.map((c) => [c.id, c]));
  const normWindow = scores
    .slice(0, windowSize)
    .map(({ id }) => normalize(byId.get(id)?.statement ?? ""));
  const { qTerms, unmet } = buildWindowNeeds(context.queryText, normWindow);
  const { bTerms, bridgeUnmet } = buildAnchorBridges(
    normWindow.slice(0, lockTop),
    normWindow,
    new Set(qTerms),
  );
  const items: WindowItem[] = scores.slice(0, windowSize).map(({ id, score }, idx) => ({
    id,
    baseScore: score,
    sessionId: byId.get(id)?.sessionId ?? null,
    qHits: matchIndices(normWindow[idx]!, qTerms),
    bHits: matchIndices(normWindow[idx]!, bTerms),
  }));
  return { items, unmet, bridgeUnmet };
}

function fillSetSlots(
  items: readonly WindowItem[],
  lockTop: number,
  windowSize: number,
  pickCount: number,
  used: Uint8Array,
  selectedIds: string[],
  unmet: Float64Array,
  bridgeUnmet: Float64Array,
  sessionCounts: Map<string, number>,
  options: SetHypergraphOptions | undefined,
): void {
  const qWeight = options?.qWeight ?? 0.2;
  const bWeight = options?.bWeight ?? 0.15;
  const sessPenalty = options?.sessPenalty ?? 0.04;
  while (selectedIds.length < pickCount) {
    const bestIdx = selectNextWindowItem(
      items,
      lockTop,
      windowSize,
      used,
      unmet,
      bridgeUnmet,
      sessionCounts,
      qWeight,
      bWeight,
      sessPenalty,
    );
    if (bestIdx === -1) break;
    used[bestIdx] = 1;
    const chosen = items[bestIdx]!;
    selectedIds.push(chosen.id);
    decayUnmet(unmet, chosen.qHits, 0.25);
    decayUnmet(bridgeUnmet, chosen.bHits, 0.25);
    if (chosen.sessionId) {
      sessionCounts.set(chosen.sessionId, (sessionCounts.get(chosen.sessionId) ?? 0) + 1);
    }
  }
}

/**
 * Direction C: greedy set-level hypergraph gap-filling selector over top candidates.
 * Locks top-`lockTop` rows, tracks unmet query/bridge needs, and promotes complementary evidence.
 */
export function rerankSetHypergraph(
  context: RerankContext,
  ranking: ScoredRanking,
  limit?: number,
  options?: SetHypergraphOptions,
): ScoredRanking {
  const { scores } = ranking;
  const targetK = limit !== undefined ? Math.min(scores.length, limit) : scores.length;
  if (scores.length <= 2 || targetK <= 1) {
    return limit !== undefined ? { scores: scores.slice(0, targetK) } : ranking;
  }
  const windowSize = Math.min(scores.length, Math.max(targetK * 2, 40));
  const lockTop = Math.min(windowSize, Math.max(1, options?.lockTop ?? 1));
  const { items, unmet, bridgeUnmet } = prepareWindowItems(context, scores, windowSize, lockTop);

  const used = new Uint8Array(windowSize);
  const sessionCounts = new Map<string, number>();
  const selectedIds = seedLockedItems(
    items,
    Math.min(lockTop, targetK),
    used,
    unmet,
    bridgeUnmet,
    sessionCounts,
  );
  fillSetSlots(
    items,
    lockTop,
    windowSize,
    Math.min(windowSize, targetK),
    used,
    selectedIds,
    unmet,
    bridgeUnmet,
    sessionCounts,
    options,
  );

  const outScores = selectedIds.map((id, slot) => ({ id, score: scores[slot]!.score }));
  for (let i = windowSize; i < targetK; i++) outScores.push(scores[i]!);
  return { scores: outScores };
}

export function smoothSlotWeight(slot1Based: number, opt: SmoothHypergraphOptions): number {
  const x = (slot1Based - opt.onsetK) / Math.max(1e-6, opt.tau);
  const sig = x >= 0 ? 1 / (1 + Math.exp(-x)) : Math.exp(x) / (1 + Math.exp(x));
  return opt.lambda * sig;
}

export type { TurnRuns };
