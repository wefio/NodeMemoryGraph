import { computeSmoothBridgeSignal, type SmoothHypergraphMode } from "./hypergraph-joint.ts";
import { boostJoint, computeJointResponse, type JointMatch } from "./joint-match.ts";
import { normalize } from "../memory-normalization.ts";
import { bm25TfFraction } from "./bm25-pool.ts";
import type { TurnRuns } from "./match-response.ts";
import { contiguousRuns, offsetResponseColumns } from "./offset-response.ts";
import { getRerankCandidateIndex, type RerankContext } from "./rerank-types.ts";
import {
  fitTensorIdfColumn,
  reciprocalRankResponse,
  standardizeResponse,
  tensorIdfResponse,
} from "./response-readout.ts";
import { searchTerms } from "./search-ranking.ts";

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
function propagateArray(values: Float64Array, { runs }: TurnRuns): Float64Array {
  const out = values.slice();
  for (const run of runs) {
    for (let i = 0; i < run.length; i++) {
      const start = Math.max(0, i - 1);
      const end = Math.min(run.length, i + 2);
      let sum = 0;
      for (let k = start; k < end; k++) sum += values[run[k]!.index]!;
      out[run[i]!.index] = sum / (end - start);
    }
  }
  return out;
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

function queryMarginStats(zF0: Float64Array): { gap20: number; headStd: number } {
  const n = zF0.length;
  if (n === 0) return { gap20: 0, headStd: 0 };
  const sorted = Float64Array.from(zF0).sort((a, b) => b - a);
  const gap20 = n > 20 ? sorted[19]! - sorted[20]! : 0;
  const headLen = Math.min(20, n);
  let mean = 0;
  for (let i = 0; i < headLen; i++) mean += sorted[i]!;
  mean /= headLen;
  let sq = 0;
  for (let i = 0; i < headLen; i++) sq += (sorted[i]! - mean) ** 2;
  return { gap20, headStd: Math.sqrt(sq / headLen) };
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
  const logLenRaw = new Float64Array(n);
  const recencyRaw = new Float64Array(n);
  let hasAnyTimestamp = false;
  let hasAnyTurn = false;

  for (let i = 0; i < n; i++) {
    const c = candidates[i]!;
    bm25[i] = c.bm25 ?? 0;
    vec[i] = c.vectorScore ?? 0;
    f0[i] = c.combinedScore;
    logLenRaw[i] = Math.log1p(c.statement.length);
    const ts = index.timestampMs.get(c.id) ?? null;
    if (ts !== null) {
      recencyRaw[i] = ts;
      hasAnyTimestamp = true;
    } else if (typeof c.turnOrdinal === "number" && Number.isFinite(c.turnOrdinal)) {
      recencyRaw[i] = c.turnOrdinal;
      hasAnyTurn = true;
    }
  }
  return { bm25, vec, f0, logLenRaw, recencyRaw, hasAnyTimestamp, hasAnyTurn };
}

function buildTopologyColumns(
  candidates: RerankContext["candidates"],
  bm25: Float64Array,
  vec: Float64Array,
  turns: TurnRuns,
  shareRanks: boolean,
) {
  const offsetCols = offsetResponseColumns(candidates, bm25, vec, turns.runs);
  const frame10 = [bm25, vec, ...offsetCols];
  let firstPair: Float64Array | undefined;
  const topoBRank = reciprocalRankResponse(
    frame10,
    shareRanks
      ? {
          length: 2,
          write: (values) => {
            firstPair = values;
          },
        }
      : undefined,
  );
  return {
    rrf2: firstPair ?? reciprocalRankResponse([bm25, vec]),
    zOffsets: offsetCols.map((col) => standardizeResponse(col)),
    topoBTidf: standardizeResponse(tensorIdfResponse(frame10)),
    topoBRank,
  };
}

function accumulateTermColumns(
  term: string,
  normalizedStatements: readonly string[],
  dlNorm: Float64Array,
  binCol: Float64Array,
  satCol: Float64Array,
  litFracRaw: Float64Array,
  supports?: number[][],
  axis = 0,
): boolean {
  let anyHit = false;
  for (let i = 0; i < normalizedStatements.length; i++) {
    const text = normalizedStatements[i]!;
    const hit = text.includes(term);
    if (hit) {
      litFracRaw[i] = litFracRaw[i]! + 1;
      if (supports) (supports[i] ??= []).push(axis);
    }
    anyHit ||= hit;
    binCol[i] = hit ? 1 : 0;
    satCol[i] = hit ? bm25TfFraction(countOccurrences(text, term), 1.5 * dlNorm[i]!) : 0;
  }
  return anyHit;
}

function accumulateIdf(column: Float64Array, values: Float64Array, normSq: number): number {
  const fit = fitTensorIdfColumn(column);
  if (!fit) return normSq;
  for (let i = 0; i < values.length; i++) values[i] = values[i]! + fit.weight * fit.normalized[i]!;
  return normSq + fit.weight * fit.weight;
}

function normalizeTermAccumulator(values: Float64Array, normSq: number): void {
  if (normSq <= 1e-12) return;
  const inv = 1 / Math.sqrt(normSq);
  for (let i = 0; i < values.length; i++) values[i] = values[i]! * inv;
}

function buildLiteralColumns(
  queryText: string,
  candidates: RerankContext["candidates"],
  normalizedStatements: readonly string[],
  turns: TurnRuns,
  supports?: number[][],
) {
  const n = candidates.length;
  const terms = searchTerms(normalize(queryText));
  const litIdfRaw = new Float64Array(n);
  const litSatRaw = new Float64Array(n);
  const litFracRaw = new Float64Array(n);
  if (terms.length) {
    const avgLen = Math.max(
      1e-6,
      normalizedStatements.reduce((sum, statement) => sum + statement.length, 0) / n,
    );
    const dlNorm = Float64Array.from(
      normalizedStatements,
      (statement) => 0.25 + 0.75 * (statement.length / avgLen),
    );
    const binCol = new Float64Array(n);
    const satCol = new Float64Array(n);
    let binNormSq = 0;
    let satNormSq = 0;
    for (let axis = 0; axis < terms.length; axis++) {
      const term = terms[axis]!;
      if (
        !accumulateTermColumns(
          term,
          normalizedStatements,
          dlNorm,
          binCol,
          satCol,
          litFracRaw,
          supports,
          axis,
        )
      )
        continue;
      binNormSq = accumulateIdf(binCol, litIdfRaw, binNormSq);
      satNormSq = accumulateIdf(satCol, litSatRaw, satNormSq);
    }
    normalizeTermAccumulator(litIdfRaw, binNormSq);
    normalizeTermAccumulator(litSatRaw, satNormSq);
    for (let i = 0; i < n; i++) litFracRaw[i] = litFracRaw[i]! / terms.length;
  }
  return {
    litIdf: standardizeResponse(litIdfRaw),
    litSat: standardizeResponse(litSatRaw),
    litFrac: standardizeResponse(litFracRaw),
    litTurnProp: standardizeResponse(propagateArray(litIdfRaw, turns)),
    litSatTurnProp: standardizeResponse(propagateArray(litSatRaw, turns)),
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
) {
  const c = candidates[i]!;
  data[base] = columns.bm25[i]!;
  data[base + 1] = columns.vec[i]!;
  data[base + 2] = columns.f0[i]!;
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
  data[base + 22] = columns.litSatTurnProp[i]!;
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
  return materializeConverged(evaluateConvergedColumns(context, match, turns, false));
}

export type ConvergedColumns = ReturnType<typeof evaluateConvergedColumns>;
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
    ...(input.sparseBridge ? { sparseBridge: input.sparseBridge } : {}),
  };
}

/** Keep population statistics and propagation on all rows. Only the
 * terminal readout knows which local coordinates need materialization. */
export function evaluateConvergedColumns(
  context: RerankContext,
  { channels: base, normalizedStatements, queryText }: ConvergedMatchResponses,
  turns: ReturnType<typeof addressConvergedResponses>,
  shareRanks = true,
  joint?: JointMatch,
  smoothMode?: SmoothHypergraphMode,
) {
  const { candidates } = context;
  const { bm25, vec, f0 } = base;
  const zBm25 = standardizeResponse(bm25);
  const zVec = standardizeResponse(vec);
  const zF0 = standardizeResponse(f0);
  const topology = buildTopologyColumns(candidates, bm25, vec, turns, shareRanks);
  const supports = joint ? new Array<number[]>(candidates.length) : undefined;
  const literal = buildLiteralColumns(queryText, candidates, normalizedStatements, turns, supports);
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
    recencyNorm:
      base.hasAnyTimestamp || base.hasAnyTurn
        ? standardizeResponse(base.recencyRaw)
        : new Float64Array(candidates.length),
    logLen: standardizeResponse(base.logLenRaw),
    ...queryMarginStats(zF0),
    qNumTerms: Math.log1p(literal.terms.length),
  };
  return {
    numCandidates: candidates.length,
    numFeatures: CONVERGED_FEATURE_DIM,
    zF0,
    topoBTidf: topology.topoBTidf,
    ...(jointBonus ? { jointBonus } : {}),
    ...(sparseBridge ? { sparseBridge } : {}),
    write: (index: number, data: Float64Array, base: number) =>
      writeFeatureRow(data, base, index, candidates, columns),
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
  return { z, topology: standardizeResponse(tensorIdfResponse([bm25, vec, ...offsets])) };
}
