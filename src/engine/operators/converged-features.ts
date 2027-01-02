import { computeSmoothBridgeSignal, type SmoothHypergraphMode } from "./hypergraph-joint.ts";
import { boostJoint, computeJointResponse, type JointMatch } from "./joint-match.ts";
import { activeHostExecutionThresholds } from "../../config/parameter-config.ts";
import { getNativeTopologyColumns } from "../../compute/datafusion-backend.ts";
import { normalize } from "../memory-normalization.ts";
import { bm25TfFraction } from "./bm25-pool.ts";
import type { TurnRuns } from "./match-response.ts";
import {
  contiguousRuns,
  offsetResponseColumns,
  standardizedOffsetColumns,
  visitTurnWindows,
} from "./offset-response.ts";
import { candidatePositions, getRerankCandidateIndex, type RerankContext } from "./rerank-types.ts";
import {
  RankScratch,
  reciprocalRankResponse,
  responseScale,
  standardizeResponse,
  standardizeResponseInPlace,
  tensorIdfResponse,
} from "./response-readout.ts";
import { CJK_RUN_PATTERN, searchTerms } from "./search-ranking.ts";
import { captureRareTerm, type RareTerm } from "./marginal-selection.ts";

const DATE_QUERY_RE =
  /\b(?:when|what date|what day|which day|what year|what month|how long)\b|哪一天|哪天|什么时候|啥时候|几号|哪年|哪个月|多久/i;
const DATE_CAND_RE =
  /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|monday|tuesday|wednesday|thursday|friday|saturday|sunday|yesterday|today|tomorrow|last\s+(?:week|month|year)|next\s+(?:week|month|year))\b|\b(?:19|20)\d{2}\b|\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}\s*月\s*\d{1,2}\s*[日号]|(?:上|下|这|本)周[一二三四五六日天]|昨天|今天|明天|元旦|春节/i;
const NUM_QUERY_RE = /\b(?:how many|how much)\b|多少|几个|几岁|几元|多少钱|几次/i;
const NUM_CAND_RE = /\d|[一二三四五六七八九十百千万亿两]+(?:个|次|天|年|月|元|块|岁|小时|分钟)/u;
const YEAR_RE = /(?<![0-9])(?:19|20)[0-9]{2}(?![0-9])/gu;

export const CONVERGED_FEATURE_NAMES: readonly string[] = [
  "bm25",
  "vectorScore",
  "combinedScore",
  "zBm25",
  "zVector",
  "zF0",
  "rrf2",
  "isHybrid",
  "offset0",
  "offset1",
  "offset2",
  "offset3",
  "offset4",
  "offset5",
  "offset6",
  "offset7",
  "topoBTidf",
  "topoBRank",
  "litIdf",
  "litSatTfIdf",
  "litFrac",
  "litTurnProp",
  "litSatTurnProp",
  "yearMatch",
  "dateCueMatch",
  "numCueMatch",
  "linkDense",
  "recencyNorm",
  "logLen",
  "qGap20",
  "qHeadStd",
  "qNumTerms",
];

export const CONVERGED_FEATURE_DIM = CONVERGED_FEATURE_NAMES.length;

export interface ConvergedFeatureMatrix {
  readonly numCandidates: number;
  readonly numFeatures: number;
  readonly featureNames: readonly string[];
  /** Row-major flat Float64Array of shape [numCandidates, numFeatures]. */
  readonly data: Float64Array;
  readonly jointBonus?: Float64Array;
  readonly sparseBridge?: Float64Array;
  readonly rareTerms?: readonly RareTerm[];
  readonly smoothResidual?: (index: number) => number;
}

function countOccurrences(text: string, term: string): number {
  let count = 0;
  let pos = text.indexOf(term);
  const step = Math.max(1, term.length);
  while (pos !== -1) {
    count += 1;
    pos = text.indexOf(term, pos + step);
  }
  return count;
}

// Missing, duplicate and isolated turns retain their own response. Walk
// the sorted runs in the same order as the explicit PPR neighborhood.
// Both term responses use the same three-turn window. Isolated rows keep
// their own value, and the two inputs stay raw until propagation finishes.
function propagateTerms(
  idf: Float64Array,
  sat: Float64Array,
  { runs }: TurnRuns,
  skipSatProp = false,
) {
  const litTurnProp = idf.slice();
  const litSatTurnProp = skipSatProp ? new Float64Array(0) : sat.slice();
  for (const run of runs) {
    visitTurnWindows(run, 1, (target, start, end) => {
      let binary = 0;
      let saturated = 0;
      for (let k = start; k < end; k++) {
        const index = run[k]!.index;
        binary += idf[index]!;
        if (!skipSatProp) saturated += sat[index]!;
      }
      litTurnProp[target] = binary / (end - start);
      if (!skipSatProp) litSatTurnProp[target] = saturated / (end - start);
    });
  }
  return {
    litTurnProp: standardizeResponseInPlace(litTurnProp),
    litSatTurnProp: skipSatProp ? litSatTurnProp : standardizeResponseInPlace(litSatTurnProp),
  };
}

function relatedDense(candidates: RerankContext["candidates"], zVec: Float64Array) {
  // Only a requested row with links needs the lookup. Targets still span
  // the full candidate domain, including rows outside the final prefix.
  let byId: Map<string, number> | undefined;
  return (i: number) => {
    const { relatedMemoryIds, supersedesId } = candidates[i]!;
    if (!relatedMemoryIds?.length && !supersedesId) return 0;
    if (!byId) {
      byId = new Map();
      for (let j = 0; j < candidates.length; j++) byId.set(candidates[j]!.id, j);
    }
    const seen = new Set<string>(relatedMemoryIds);
    if (supersedesId) seen.add(supersedesId);
    let sum = 0;
    let matched = 0;
    for (const id of seen) {
      const j = byId.get(id);
      if (j === undefined || j === i) continue;
      sum += zVec[j]!;
      matched++;
    }
    return matched > 0 ? sum / matched : 0;
  };
}

// Keep one challenger beyond the first 20. Equal scores retain input order.
function marginHead(values: Float64Array) {
  const head = new Float64Array(Math.min(values.length, 21));
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!;
    // NaN makes the original comparator non-transitive. Preserve its sort behavior.
    if (Number.isNaN(value)) return values.slice().sort((a, b) => b - a);
    if (i >= head.length && value <= head[head.length - 1]!) continue;
    let j = Math.min(i, head.length - 1);
    while (j > 0 && value > head[j - 1]!) {
      head[j] = head[j - 1]!;
      j--;
    }
    head[j] = value;
  }
  return head;
}

function queryMarginStats(zF0: Float64Array) {
  const head = marginHead(zF0);
  const gap20 = head.length > 20 ? head[19]! - head[20]! : 0;
  return { gap20, headStd: responseScale(head.subarray(0, 20)).std };
}

/**
 * Compute shared O(N) retrieval features over the full eligible candidate snapshot
 * without dataset category metadata or heavy grouped BM25F/QTF 25-slot passes.
 */
function createCandidateColumns(
  candidates: RerankContext["candidates"],
  index: ReturnType<typeof getRerankCandidateIndex>,
) {
  const n = candidates.length;
  const bm25 = new Float64Array(n);
  const vec = new Float64Array(n);
  const f0 = new Float64Array(n);
  const logLen = new Float64Array(n);
  const recencyNorm = new Float64Array(n);
  const unique = candidatePositions(candidates).size === n;

  for (let i = 0; i < n; i++) {
    const c = candidates[i]!;
    bm25[i] = c.bm25 ?? 0;
    vec[i] = c.vectorScore ?? 0;
    f0[i] = c.combinedScore;
    logLen[i] = Math.log1p(c.statement.length);
    const ts = unique ? index.timestampAt(i) : (index.timestampMs.get(c.id) ?? null);
    if (ts !== null) {
      recencyNorm[i] = ts;
    } else if (typeof c.turnOrdinal === "number" && Number.isFinite(c.turnOrdinal)) {
      recencyNorm[i] = c.turnOrdinal;
    }
  }
  // Normalize before publishing the shared match. Repeated readouts must
  // never modify these columns. An entirely missing recency column stays zero.
  standardizeResponseInPlace(logLen);
  standardizeResponseInPlace(recencyNorm);
  return { bm25, vec, f0, logLen, recencyNorm };
}

function buildTopologyColumns(
  bm25: Float64Array,
  vec: Float64Array,
  offsetCols: Float64Array[],
  scratch?: RankScratch,
) {
  const frame10 = [bm25, vec, ...offsetCols];
  const nativeTopology =
    bm25.length >= activeHostExecutionThresholds().nativeTopologyMinRows
      ? getNativeTopologyColumns()
      : undefined;
  if (nativeTopology) {
    const out = nativeTopology(frame10, 2);
    return {
      rrf2: out.rrf2,
      zOffsets: offsetCols,
      topoBTidf: out.topoBTidf,
      topoBRank: out.topoBRank,
    };
  }
  // The first two columns are always BM25 and vector, even when constant.
  let rrf2!: Float64Array;
  const topoBRank = reciprocalRankResponse(
    frame10,
    {
      length: 2,
      write: (prefix) => {
        rrf2 = prefix;
      },
    },
    scratch,
  );
  // Both readouts need raw offsets. Reuse their storage only after pooling.
  const topoBTidf = standardizeResponseInPlace(tensorIdfResponse(frame10));
  for (const col of offsetCols) standardizeResponseInPlace(col);
  return {
    rrf2,
    zOffsets: offsetCols,
    topoBTidf,
    topoBRank,
  };
}

const EMPTY_INT32 = new Int32Array(0);

interface SparseHitAccumulator {
  readonly hitIdx: Int32Array;
  readonly hitSat: Float64Array;
  hitCount: number;
  maxSat: number;
  minSat: number;
}

function recordTermHit(
  acc: SparseHitAccumulator,
  candIdx: number,
  text: string,
  term: string,
  avgLen: number,
  litFracRaw: Float64Array,
  supports?: number[][],
  axis = 0,
): void {
  litFracRaw[candIdx] = litFracRaw[candIdx]! + 1;
  if (supports) (supports[candIdx] ??= []).push(axis);
  const lengthNorm = 0.25 + 0.75 * (text.length / avgLen);
  const sat = bm25TfFraction(countOccurrences(text, term), 1.5 * lengthNorm);
  const h = acc.hitCount++;
  acc.hitIdx[h] = candIdx;
  acc.hitSat[h] = sat;
  if (sat > acc.maxSat) acc.maxSat = sat;
  if (sat < acc.minSat) acc.minSat = sat;
}

function scanTermHitsFull(
  acc: SparseHitAccumulator,
  term: string,
  normalizedStatements: readonly string[],
  avgLen: number,
  litFracRaw: Float64Array,
  supports?: number[][],
  axis = 0,
): void {
  for (let i = 0; i < normalizedStatements.length; i++) {
    const text = normalizedStatements[i]!;
    if (text.includes(term)) {
      recordTermHit(acc, i, text, term, avgLen, litFracRaw, supports, axis);
    }
  }
}

function scanTermHitsViaPostings(
  acc: SparseHitAccumulator,
  term: string,
  normalizedStatements: readonly string[],
  avgLen: number,
  picked: { readonly exactBigram: boolean; readonly list: Int32Array },
  candIdxOfProjRow: Int32Array,
  litFracRaw: Float64Array,
  supports?: number[][],
  axis = 0,
): void {
  const { list, exactBigram } = picked;
  let count = 0;
  let ordered = true;
  for (let j = 0; j < list.length; j++) {
    const i = candIdxOfProjRow[list[j]!]!;
    if (i < 0) continue;
    if (!exactBigram && !normalizedStatements[i]!.includes(term)) continue;
    if (count && i < acc.hitIdx[count - 1]!) ordered = false;
    acc.hitIdx[count++] = i;
  }
  // Accumulate fractional document frequency in the same order as a full scan.
  // recordTermHit writes back to the same slot in the scratch prefix.
  if (!ordered) acc.hitIdx.subarray(0, count).sort();
  for (let h = 0; h < count; h++) {
    const i = acc.hitIdx[h]!;
    recordTermHit(acc, i, normalizedStatements[i]!, term, avgLen, litFracRaw, supports, axis);
  }
}

function pickShortestCjkPostings(
  term: string,
  postings: ReadonlyMap<string, Int32Array>,
): { readonly exactBigram: boolean; readonly list: Int32Array } | undefined {
  let best: Int32Array | undefined;
  let gramCount = 0;
  for (const match of term.matchAll(CJK_RUN_PATTERN)) {
    const run = match[0];
    for (let k = 0; k < run.length - 1; k++) {
      gramCount++;
      const list = postings.get(run.slice(k, k + 2));
      if (!list) return { exactBigram: false, list: EMPTY_INT32 };
      if (!best || list.length < best.length) best = list;
    }
  }
  if (!best) return undefined;
  return { exactBigram: gramCount === 1 && term.length === 2, list: best };
}

function buildCandIdxOfProjRow(
  candidates: RerankContext["candidates"],
  cjkPostings: RerankContext["cjkPostings"],
): Int32Array | undefined {
  if (!cjkPostings || candidates.length === 0) return undefined;
  const map = new Int32Array(cjkPostings.recordCount).fill(-1);
  for (let i = 0; i < candidates.length; i++) {
    const projRow = cjkPostings.idToProjRow.get(candidates[i]!.id);
    if (projRow === undefined) return undefined;
    map[projRow] = i;
  }
  return map;
}

function addSparseSatIdf(
  acc: SparseHitAccumulator,
  minVal: number,
  span: number,
  n: number,
  litSatRaw: Float64Array,
): number {
  if (span <= 1e-12) return 0;
  const { hitIdx, hitSat, hitCount } = acc;
  let df = 0;
  for (let h = 0; h < hitCount; h++) df += (hitSat[h]! - minVal) / span;
  const w = Math.log((n + 1) / (df + 1));
  for (let h = 0; h < hitCount; h++) {
    const idx = hitIdx[h]!;
    litSatRaw[idx] = litSatRaw[idx]! + w * ((hitSat[h]! - minVal) / span);
  }
  return w * w;
}

function accumulateSparseTermIdf(
  acc: SparseHitAccumulator,
  n: number,
  litIdfRaw: Float64Array,
  litSatRaw: Float64Array,
  norms: { binNormSq: number; satNormSq: number },
): void {
  const { hitCount, hitIdx } = acc;
  if (hitCount === 0) return;
  if (hitCount < n) {
    const wBin = Math.log((n + 1) / (hitCount + 1));
    for (let h = 0; h < hitCount; h++) {
      const idx = hitIdx[h]!;
      litIdfRaw[idx] = litIdfRaw[idx]! + wBin;
    }
    norms.binNormSq += wBin * wBin;
    norms.satNormSq += addSparseSatIdf(acc, 0, acc.maxSat, n, litSatRaw);
    return;
  }
  norms.satNormSq += addSparseSatIdf(acc, acc.minSat, acc.maxSat - acc.minSat, n, litSatRaw);
}

function normalizeTermAccumulator(values: Float64Array, normSq: number): void {
  if (normSq <= 1e-12) return;
  const inv = 1 / Math.sqrt(normSq);
  for (let i = 0; i < values.length; i++) values[i] = values[i]! * inv;
}

function averageStatementLength(normalizedStatements: readonly string[]): number {
  let totalLen = 0;
  for (const text of normalizedStatements) totalLen += text.length;
  return Math.max(1e-6, totalLen / normalizedStatements.length);
}

export interface SelectionContext extends Pick<RerankContext, "candidates" | "cjkPostings"> {
  readonly query?: string;
  readonly queryText?: string;
  readonly normalizedStatements?: readonly string[];
}

/** Direct callers can supply a matrix produced without the optional sparse hits. */
export function readoutRareTerms(context: SelectionContext) {
  const { candidates, cjkPostings } = context;
  const terms: RareTerm[] = [];
  const query = context.queryText ?? context.query;
  if (query) {
    buildLiteralColumns(
      query,
      candidates,
      context.normalizedStatements ?? getRerankCandidateIndex(candidates).normalizedStatements(),
      { length: candidates.length, runs: [] },
      cjkPostings,
      undefined,
      terms,
    );
  }
  return terms;
}

const MAX_LITERAL_SCRATCH = 524_288;
let sharedHitIdx = new Int32Array(0);
let sharedHitSat = new Float64Array(0);

function borrowLiteralScratch(size: number): { hitIdx: Int32Array; hitSat: Float64Array } {
  if (size <= sharedHitIdx.length && size <= sharedHitSat.length) {
    return { hitIdx: sharedHitIdx, hitSat: sharedHitSat };
  }
  const hitIdx = size <= sharedHitIdx.length ? sharedHitIdx : new Int32Array(size);
  const hitSat = size <= sharedHitSat.length ? sharedHitSat : new Float64Array(size);
  if (size <= MAX_LITERAL_SCRATCH) {
    sharedHitIdx = hitIdx;
    sharedHitSat = hitSat;
  }
  return { hitIdx, hitSat };
}

function buildLiteralColumns(
  queryText: string,
  candidates: RerankContext["candidates"],
  normalizedStatements: readonly string[],
  turns: TurnRuns,
  cjkPostings?: RerankContext["cjkPostings"],
  supports?: number[][],
  rareTerms?: RareTerm[],
  scratch?: RankScratch,
  skipSatProp = false,
) {
  const n = candidates.length;
  const terms = searchTerms(normalize(queryText));
  const litIdfRaw = new Float64Array(n);
  const litSatRaw = new Float64Array(n);
  const litFracRaw = new Float64Array(n);
  if (terms.length) {
    const avgLen = averageStatementLength(normalizedStatements);
    // RegExp.test would advance the shared global pattern used by matchAll.
    const hasCjk = Boolean(cjkPostings) && terms.some((t) => t.search(CJK_RUN_PATTERN) !== -1);
    const candIdxOfProjRow = hasCjk ? buildCandIdxOfProjRow(candidates, cjkPostings) : undefined;
    const hitBuf = scratch
      ? { hitIdx: scratch.order, hitSat: scratch.maxima }
      : borrowLiteralScratch(n);
    const acc: SparseHitAccumulator = {
      // Only the written prefix [0, hitCount) is consumed for each term.
      hitIdx: hitBuf.hitIdx,
      hitSat: hitBuf.hitSat,
      hitCount: 0,
      maxSat: 0,
      minSat: Infinity,
    };
    const norms = { binNormSq: 0, satNormSq: 0 };
    for (let axis = 0; axis < terms.length; axis++) {
      const term = terms[axis]!;
      acc.hitCount = 0;
      acc.maxSat = 0;
      acc.minSat = Infinity;
      const picked =
        candIdxOfProjRow && cjkPostings
          ? pickShortestCjkPostings(term, cjkPostings.postings)
          : undefined;
      if (picked && candIdxOfProjRow) {
        scanTermHitsViaPostings(
          acc,
          term,
          normalizedStatements,
          avgLen,
          picked,
          candIdxOfProjRow,
          litFracRaw,
          supports,
          axis,
        );
      } else {
        scanTermHitsFull(acc, term, normalizedStatements, avgLen, litFracRaw, supports, axis);
      }
      if (rareTerms) captureRareTerm(rareTerms, term, n, acc.hitIdx, acc.hitCount);
      accumulateSparseTermIdf(acc, n, litIdfRaw, litSatRaw, norms);
    }
    normalizeTermAccumulator(litIdfRaw, norms.binNormSq);
    normalizeTermAccumulator(litSatRaw, norms.satNormSq);
    for (let i = 0; i < n; i++) litFracRaw[i] = litFracRaw[i]! / terms.length;
  }
  const propagated = propagateTerms(litIdfRaw, litSatRaw, turns, skipSatProp);
  return {
    litIdf: standardizeResponseInPlace(litIdfRaw),
    litSat: standardizeResponseInPlace(litSatRaw),
    litFrac: standardizeResponseInPlace(litFracRaw),
    ...propagated,
    terms,
  };
}

function writeFeatureRow(
  data: Float64Array,
  base: number,
  i: number,
  candidates: RerankContext["candidates"],
  columns: {
    bm25: Float64Array;
    vec: Float64Array;
    f0: Float64Array;
    zBm25: Float64Array;
    zVec: Float64Array;
    zF0: Float64Array;
    rrf2: Float64Array;
    zOffsets: Float64Array[];
    topoBTidf: Float64Array;
    topoBRank: Float64Array;
    litIdf: Float64Array;
    litSat: Float64Array;
    litFrac: Float64Array;
    litTurnProp: Float64Array;
    litSatTurnProp: Float64Array;
    years: Set<string>;
    isDateQ: boolean;
    isNumQ: boolean;
    linkDense: (index: number) => number;
    recencyNorm: Float64Array;
    logLen: Float64Array;
    gap20: number;
    headStd: number;
    qNumTerms: number;
  },
  skipRaw: boolean,
) {
  const c = candidates[i]!;
  if (!skipRaw) {
    data[base] = columns.bm25[i]!;
    data[base + 1] = columns.vec[i]!;
    data[base + 2] = columns.f0[i]!;
  }
  data[base + 3] = columns.zBm25[i]!;
  data[base + 4] = columns.zVec[i]!;
  data[base + 5] = columns.zF0[i]!;
  data[base + 6] = columns.rrf2[i]!;
  data[base + 7] = columns.bm25[i]! > 0 && columns.vec[i]! > 0 ? 1 : 0;
  for (let k = 0; k < 8; k++) data[base + 8 + k] = columns.zOffsets[k]![i]!;
  data[base + 16] = columns.topoBTidf[i]!;
  data[base + 17] = columns.topoBRank[i]!;
  data[base + 18] = columns.litIdf[i]!;
  data[base + 19] = columns.litSat[i]!;
  data[base + 20] = columns.litFrac[i]!;
  data[base + 21] = columns.litTurnProp[i]!;
  data[base + 22] = columns.litSatTurnProp[i] ?? 0;
  data[base + 23] =
    columns.years.size > 0 && columns.years.has(c.eventTime?.slice(0, 4) ?? "") ? 1 : 0;
  data[base + 24] = columns.isDateQ && DATE_CAND_RE.test(c.statement) ? 1 : 0;
  data[base + 25] = columns.isNumQ && NUM_CAND_RE.test(c.statement) ? 1 : 0;
  data[base + 26] = columns.linkDense(i);
  data[base + 27] = columns.recencyNorm[i]!;
  data[base + 28] = columns.logLen[i]!;
  data[base + 29] = columns.gap20;
  data[base + 30] = columns.headStd;
  data[base + 31] = columns.qNumTerms;
}

export function matchConvergedResponses({
  candidates,
  queryText,
  vocabulary,
  trace,
}: RerankContext) {
  const index = getRerankCandidateIndex(candidates);
  return {
    channels: createCandidateColumns(candidates, index),
    normalizedStatements: vocabulary
      ? vocabulary.normalizedText.map(candidates, (row) => row.statement, trace)
      : index.normalizedStatements(),
    queryText,
  };
}

export type ConvergedMatchResponses = ReturnType<typeof matchConvergedResponses>;

export function addressConvergedResponses({ candidates }: RerankContext) {
  return { length: candidates.length, runs: contiguousRuns(candidates) };
}

export function extractConvergedFeatureMatrix(context: RerankContext): ConvergedFeatureMatrix {
  return evaluateConvergedResponses(
    context,
    matchConvergedResponses(context),
    addressConvergedResponses(context),
  );
}

export function evaluateConvergedResponses(
  context: RerankContext,
  match: ConvergedMatchResponses,
  turns: ReturnType<typeof addressConvergedResponses>,
): ConvergedFeatureMatrix {
  if (!context.candidates.length)
    return {
      numCandidates: 0,
      numFeatures: CONVERGED_FEATURE_DIM,
      featureNames: CONVERGED_FEATURE_NAMES,
      data: new Float64Array(),
    };
  return materializeConverged(evaluateConvergedColumns(context, match, turns));
}

export type ConvergedColumns = ReturnType<typeof evaluateConvergedColumns> & {
  readonly ordinaryPrefix?: {
    readonly base: Float64Array;
    readonly order: Uint32Array;
    readonly limit: number;
    readonly maxWeight: number;
  };
  /** Optional candidate-local correction for the bounded smooth readout. */
  readonly smoothResidual?: (index: number) => number;
};
export type ConvergedInput = ConvergedColumns | ConvergedFeatureMatrix;

export function materializeConverged(input: ConvergedInput): ConvergedFeatureMatrix {
  if ("data" in input) return input;
  const data = new Float64Array(input.numCandidates * CONVERGED_FEATURE_DIM);
  for (let i = 0; i < input.numCandidates; i++) input.write(i, data, i * CONVERGED_FEATURE_DIM);
  return {
    numCandidates: input.numCandidates,
    numFeatures: CONVERGED_FEATURE_DIM,
    featureNames: CONVERGED_FEATURE_NAMES,
    data,
    ...(input.jointBonus ? { jointBonus: input.jointBonus } : {}),
    ...(input.sparseBridge !== undefined
      ? {
          sparseBridge:
            input.sparseBridge === 0 ? new Float64Array(input.numCandidates) : input.sparseBridge,
        }
      : {}),
    ...(input.rareTerms ? { rareTerms: input.rareTerms } : {}),
    ...(input.smoothResidual ? { smoothResidual: input.smoothResidual } : {}),
  };
}

function allocateTopologyScratch(rowCount: number): RankScratch | undefined {
  const useNative =
    rowCount >= activeHostExecutionThresholds().nativeTopologyMinRows &&
    Boolean(getNativeTopologyColumns());
  return useNative ? undefined : new RankScratch(rowCount);
}

/** Keep population statistics and propagation on all rows. Only the
 * terminal readout knows which local coordinates need materialization. */
export function evaluateConvergedColumns(
  context: RerankContext,
  { channels: base, normalizedStatements, queryText }: ConvergedMatchResponses,
  turns: ReturnType<typeof addressConvergedResponses>,
  joint?: JointMatch,
  smoothMode?: SmoothHypergraphMode,
  collectRare = false,
  v3Compact = false,
) {
  const { candidates } = context;
  const { bm25, vec, f0 } = base;
  const zBm25 = standardizeResponse(bm25);
  const zVec = standardizeResponse(vec);
  const zF0 = standardizeResponse(f0);
  const offsets = standardizedOffsetColumns(zBm25, zVec, turns.runs);
  // Skip RankScratch allocation when native Rust handles topology columns.
  const scratch = allocateTopologyScratch(bm25.length);
  const topology = buildTopologyColumns(bm25, vec, offsets, scratch);
  const supports = joint ? new Array<number[]>(candidates.length) : undefined;
  const rareTerms: RareTerm[] | undefined = collectRare ? [] : undefined;
  const literal = buildLiteralColumns(
    queryText,
    candidates,
    normalizedStatements,
    turns,
    context.cjkPostings,
    supports,
    rareTerms,
    scratch,
    v3Compact,
  );
  let jointBonus: Float64Array | undefined;
  if (joint && supports) {
    if (joint.placement === "readout") {
      jointBonus = computeJointResponse(
        context,
        turns,
        joint,
        supports,
        literal.terms.length,
        zVec,
        {
          normalizedStatements,
          queryText,
          zF0,
          topoBTidf: topology.topoBTidf,
        },
      );
    } else {
      boostJoint(context, turns, joint, supports, literal.terms.length, zVec, zF0);
    }
  }
  const sparseBridge = smoothMode
    ? computeSmoothBridgeSignal(
        smoothMode,
        context,
        normalizedStatements,
        queryText,
        zF0,
        zVec,
        topology.topoBTidf,
      )
    : undefined;
  const years = new Set(queryText.match(YEAR_RE) ?? []);
  const columns = {
    ...base,
    zBm25,
    zVec,
    zF0,
    ...topology,
    ...literal,
    years,
    isDateQ: DATE_QUERY_RE.test(queryText),
    isNumQ: NUM_QUERY_RE.test(queryText),
    linkDense: relatedDense(candidates, zVec),
    ...(v3Compact ? { gap20: 0, headStd: 0 } : queryMarginStats(zF0)),
    qNumTerms: Math.log1p(literal.terms.length),
  };
  return {
    numCandidates: candidates.length,
    numFeatures: CONVERGED_FEATURE_DIM,
    zF0,
    topoBTidf: topology.topoBTidf,
    ...(jointBonus ? { jointBonus } : {}),
    ...(sparseBridge !== undefined ? { sparseBridge } : {}),
    ...(rareTerms ? { rareTerms } : {}),
    write: (index: number, data: Float64Array, base: number, skipRaw = false) =>
      writeFeatureRow(data, base, index, candidates, columns, skipRaw),
  };
}

// A readout without learned features can skip rank columns, saturated term
// frequencies, feature packing and the learned residual altogether.
export function matchAnchor(
  context: RerankContext,
  match: ConvergedMatchResponses,
  turns: TurnRuns,
  joint: JointMatch | undefined,
  structure: boolean,
) {
  const { bm25, vec, f0 } = match.channels;
  const z = standardizeResponse(f0);
  if (joint) {
    const terms = searchTerms(normalize(match.queryText));
    const supports = new Array<number[]>(z.length);
    for (let b = 0; b < terms.length; b++) {
      for (let i = 0; i < z.length; i++)
        if (match.normalizedStatements[i]!.includes(terms[b]!)) (supports[i] ??= []).push(b);
    }
    boostJoint(context, turns, joint, supports, terms.length, standardizeResponse(vec), z);
  }
  if (!structure) return { z };
  const offsets = offsetResponseColumns(context.candidates, bm25, vec, turns.runs);
  return { z, topology: standardizeResponseInPlace(tensorIdfResponse([bm25, vec, ...offsets])) };
}
