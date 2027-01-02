import { SegmentedVectorSoa } from "../../compute/segmented-vector-soa.ts";
import type { MemoryMarker } from "../types.ts";
import {
  candidatePositions,
  type RerankCandidate,
  type ScoredRanking,
  type WhiteningFrame,
} from "./rerank-types.ts";

export type { WhiteningFrame };

const FLAG_TAIL_PICK = 1;
const FLAG_HAS_BM25 = 2;
const FLAG_HAS_VECTOR_SCORE = 4;
const FLAG_HAS_TURN_ORDINAL = 8;
const FLAG_TURN_ORDINAL_NULL = 16;

export interface CandidateSparseExtra {
  readonly matchedTerms?: readonly string[];
  readonly evidenceId?: string;
  readonly stateKey?: string | null;
  readonly predicateKey?: string | null;
  readonly supersedesId?: string | null;
  readonly relatedMemoryIds?: readonly string[];
}

export interface CandidateFrame {
  readonly count: number;
  readonly ids: readonly string[];
  readonly statements: readonly string[];
  readonly nodeIds: readonly string[];
  readonly normalizedStatements?: readonly (string | undefined)[];
  readonly scoresBuf: Float64Array;
  readonly flags: Uint8Array;
  readonly sessionDict: readonly string[];
  readonly sessionCodes: Int32Array;
  readonly eventTimeDict: readonly string[];
  readonly eventTimeCodes: Int32Array;
  readonly createdAtDict: readonly string[];
  readonly createdAtCodes: Int32Array;
  readonly markerRows?: Int32Array;
  readonly markerLists?: readonly (readonly MemoryMarker[])[];
  readonly sparseExtras?: readonly (readonly [number, CandidateSparseExtra])[];
  readonly queryVector?: Float32Array;
  readonly hasVectorSoa?: boolean;
  readonly vectorDim?: number;
  readonly vectorData?: Float32Array;
  readonly vectorMask?: Uint8Array;
  readonly exactSoaMean?: Float64Array;
  readonly precomputedWhiteScores?: Float64Array;
  readonly whiteningFrame?: WhiteningFrame;
}

export interface PackCandidateFrameOptions {
  readonly queryVector?: Float32Array;
  readonly vectorSoa?: SegmentedVectorSoa;
  readonly feedbackVectors?: ReadonlyMap<string, Float32Array>;
  readonly precomputedWhiteScores?: Pick<ReadonlyMap<string, number>, "get">;
  readonly whiteningSnapshot?: {
    readonly frame: WhiteningFrame;
    readonly transferables: ArrayBuffer[];
  };
}

export interface PackedCandidateFrame {
  readonly frame: CandidateFrame;
  readonly transferables: ArrayBuffer[];
}

export interface UnpackedCandidateFrame {
  readonly candidates: RerankCandidate[];
  readonly queryVector?: Float32Array;
  readonly vectorSoa?: SegmentedVectorSoa;
  readonly feedbackVectors?: ReadonlyMap<string, Float32Array>;
  readonly precomputedWhiteScores?: ReadonlyMap<string, number>;
  readonly whiteningFrame?: WhiteningFrame;
}

export interface CandidateFrameRanking {
  readonly orderIndices: Int32Array;
  readonly scores: Float64Array;
  readonly tailFlags: Uint8Array;
}

class StringDictEncoder {
  readonly dict: string[] = [];
  private readonly index = new Map<string, number>();

  encode(value: string | null | undefined): number {
    if (value == null) return -1;
    const existing = this.index.get(value);
    if (existing !== undefined) return existing;
    const code = this.dict.length;
    this.dict.push(value);
    this.index.set(value, code);
    return code;
  }
}

function collectSparseExtra(candidate: RerankCandidate): CandidateSparseExtra | undefined {
  const hasExtra =
    candidate.matchedTerms !== undefined ||
    candidate.evidenceId !== undefined ||
    candidate.stateKey != null ||
    candidate.predicateKey != null ||
    candidate.supersedesId != null ||
    candidate.relatedMemoryIds !== undefined;
  if (!hasExtra) return undefined;
  const extra: {
    matchedTerms?: readonly string[];
    evidenceId?: string;
    stateKey?: string | null;
    predicateKey?: string | null;
    supersedesId?: string | null;
    relatedMemoryIds?: readonly string[];
  } = {};
  if (candidate.matchedTerms !== undefined) extra.matchedTerms = candidate.matchedTerms;
  if (candidate.evidenceId !== undefined) extra.evidenceId = candidate.evidenceId;
  if (candidate.stateKey !== undefined) extra.stateKey = candidate.stateKey;
  if (candidate.predicateKey !== undefined) extra.predicateKey = candidate.predicateKey;
  if (candidate.supersedesId !== undefined) extra.supersedesId = candidate.supersedesId;
  if (candidate.relatedMemoryIds !== undefined) extra.relatedMemoryIds = candidate.relatedMemoryIds;
  return extra;
}

function resolveFeedbackDim(
  queryVector: Float32Array | undefined,
  feedbackVectors: ReadonlyMap<string, Float32Array>,
): number {
  if (queryVector?.length) return queryVector.length;
  for (const vec of feedbackVectors.values()) {
    if (vec.length > 0) return vec.length;
  }
  return 0;
}

function packVectors(
  candidates: readonly RerankCandidate[],
  options: PackCandidateFrameOptions,
  transferables: ArrayBuffer[],
): Pick<
  CandidateFrame,
  "hasVectorSoa" | "vectorDim" | "vectorData" | "vectorMask" | "exactSoaMean"
> {
  const count = candidates.length;
  if (options.vectorSoa) {
    const dim = options.vectorSoa.dimensions;
    const vectorData = new Float32Array(count * dim);
    const vectorMask = new Uint8Array(count);
    let present = 0;
    for (let i = 0; i < count; i++) {
      const vec = options.vectorSoa.getNormalizedRow(candidates[i]!.id);
      if (!vec || vec.length !== dim) continue;
      vectorData.set(vec, i * dim);
      vectorMask[i] = 1;
      present += 1;
    }
    transferables.push(vectorData.buffer, vectorMask.buffer);
    let exactSoaMean: Float64Array<ArrayBuffer> | undefined;
    if (options.vectorSoa.aliveCount === count && present === count) {
      const meanSrc = options.vectorSoa.computeMean();
      exactSoaMean = new Float64Array(meanSrc.length);
      exactSoaMean.set(meanSrc);
      transferables.push(exactSoaMean.buffer);
    }
    return {
      hasVectorSoa: true,
      vectorDim: dim,
      vectorData,
      vectorMask,
      ...(exactSoaMean ? { exactSoaMean } : {}),
    };
  }
  if (!options.feedbackVectors || options.feedbackVectors.size === 0) return {};
  const dim = resolveFeedbackDim(options.queryVector, options.feedbackVectors);
  if (dim <= 0) return {};
  const vectorData = new Float32Array(count * dim);
  const vectorMask = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const vec = options.feedbackVectors.get(candidates[i]!.id);
    if (!vec || vec.length !== dim) continue;
    vectorData.set(vec, i * dim);
    vectorMask[i] = 1;
  }
  transferables.push(vectorData.buffer, vectorMask.buffer);
  return { hasVectorSoa: false, vectorDim: dim, vectorData, vectorMask };
}

function packScalarFlags(candidate: RerankCandidate, out: Float64Array, base: number): number {
  let flag = candidate.tailPick ? FLAG_TAIL_PICK : 0;
  out[base] = candidate.combinedScore;
  if (candidate.bm25 !== undefined) {
    flag |= FLAG_HAS_BM25;
    out[base + 1] = candidate.bm25;
  }
  if (candidate.vectorScore !== undefined) {
    flag |= FLAG_HAS_VECTOR_SCORE;
    out[base + 2] = candidate.vectorScore;
  }
  if (candidate.turnOrdinal !== undefined) {
    flag |= FLAG_HAS_TURN_ORDINAL;
    if (candidate.turnOrdinal === null) flag |= FLAG_TURN_ORDINAL_NULL;
    else out[base + 3] = candidate.turnOrdinal;
  }
  return flag;
}

function packCandidateColumns(candidates: readonly RerankCandidate[]) {
  const count = candidates.length;
  const ids = new Array<string>(count);
  const statements = new Array<string>(count);
  const nodeIds = new Array<string>(count);
  const scoresBuf = new Float64Array(count * 4);
  const flags = new Uint8Array(count);
  const sessionEnc = new StringDictEncoder();
  const eventEnc = new StringDictEncoder();
  const createdEnc = new StringDictEncoder();
  const sessionCodes = new Int32Array(count);
  const eventTimeCodes = new Int32Array(count);
  const createdAtCodes = new Int32Array(count);
  let normalizedStatements: (string | undefined)[] | undefined;
  let markerRowArr: number[] | undefined;
  let markerLists: (readonly MemoryMarker[])[] | undefined;
  let sparseExtras: Array<[number, CandidateSparseExtra]> | undefined;

  for (let i = 0; i < count; i++) {
    const c = candidates[i]!;
    ids[i] = c.id;
    statements[i] = c.statement;
    nodeIds[i] = c.nodeId;
    flags[i] = packScalarFlags(c, scoresBuf, i * 4);
    sessionCodes[i] = sessionEnc.encode(c.sessionId);
    eventTimeCodes[i] = eventEnc.encode(c.eventTime);
    createdAtCodes[i] = createdEnc.encode(c.createdAt);
    if (c.normalizedStatement !== undefined) {
      normalizedStatements ??= new Array<string | undefined>(count);
      normalizedStatements[i] = c.normalizedStatement;
    }
    if (c.markers !== undefined) {
      markerRowArr ??= [];
      markerLists ??= [];
      markerRowArr.push(i);
      markerLists.push(c.markers);
    }
    const extra = collectSparseExtra(c);
    if (extra) {
      sparseExtras ??= [];
      sparseExtras.push([i, extra]);
    }
  }

  const transferables: ArrayBuffer[] = [
    scoresBuf.buffer,
    flags.buffer,
    sessionCodes.buffer,
    eventTimeCodes.buffer,
    createdAtCodes.buffer,
  ];
  let markerRows: Int32Array<ArrayBuffer> | undefined;
  if (markerRowArr) {
    markerRows = new Int32Array(markerRowArr.length);
    markerRows.set(markerRowArr);
    transferables.push(markerRows.buffer);
  }
  return {
    columns: {
      count,
      ids,
      statements,
      nodeIds,
      ...(normalizedStatements ? { normalizedStatements } : {}),
      scoresBuf,
      flags,
      sessionDict: sessionEnc.dict,
      sessionCodes,
      eventTimeDict: eventEnc.dict,
      eventTimeCodes,
      createdAtDict: createdEnc.dict,
      createdAtCodes,
      ...(markerRows && markerLists ? { markerRows, markerLists } : {}),
      ...(sparseExtras ? { sparseExtras } : {}),
    },
    transferables,
  };
}

function packOptionalVectorAndScoreColumns(
  candidates: readonly RerankCandidate[],
  ids: readonly string[],
  options: PackCandidateFrameOptions,
  transferables: ArrayBuffer[],
) {
  let queryVector: Float32Array<ArrayBuffer> | undefined;
  if (options.queryVector) {
    // Always copy caller-owned query vectors so cached buffers stay attached.
    queryVector = new Float32Array(options.queryVector.length);
    queryVector.set(options.queryVector);
    transferables.push(queryVector.buffer);
  }
  let precomputedWhiteScores: Float64Array<ArrayBuffer> | undefined;
  if (options.precomputedWhiteScores) {
    precomputedWhiteScores = new Float64Array(ids.length);
    for (let i = 0; i < ids.length; i++) {
      const value = options.precomputedWhiteScores.get(ids[i]!);
      precomputedWhiteScores[i] = value === undefined ? Number.NaN : value;
    }
    transferables.push(precomputedWhiteScores.buffer);
  }
  const vecCols = packVectors(candidates, options, transferables);
  let whiteningFrame: WhiteningFrame | undefined;
  if (options.whiteningSnapshot) {
    whiteningFrame = options.whiteningSnapshot.frame;
    transferables.push(...options.whiteningSnapshot.transferables);
  }
  return {
    ...(queryVector ? { queryVector } : {}),
    ...vecCols,
    ...(precomputedWhiteScores ? { precomputedWhiteScores } : {}),
    ...(whiteningFrame ? { whiteningFrame } : {}),
  };
}

/** Pack candidate rows and optional vectors/whitening basis into a transferable columnar frame. */
export function packCandidateFrame(
  candidates: readonly RerankCandidate[],
  options: PackCandidateFrameOptions = {},
): PackedCandidateFrame {
  const { columns, transferables } = packCandidateColumns(candidates);
  const optional = packOptionalVectorAndScoreColumns(
    candidates,
    columns.ids,
    options,
    transferables,
  );
  return { frame: { ...columns, ...optional }, transferables };
}

function unpackCandidateRow(
  frame: CandidateFrame,
  i: number,
  markers: readonly MemoryMarker[] | undefined,
  extra: CandidateSparseExtra | undefined,
): RerankCandidate {
  const flag = frame.flags[i]!;
  const base = i * 4;
  const sessionCode = frame.sessionCodes[i]!;
  const eventCode = frame.eventTimeCodes[i]!;
  const createdCode = frame.createdAtCodes[i]!;
  const row: {
    -readonly [K in keyof RerankCandidate]: RerankCandidate[K];
  } = {
    id: frame.ids[i]!,
    statement: frame.statements[i]!,
    combinedScore: frame.scoresBuf[base]!,
    eventTime: eventCode >= 0 ? frame.eventTimeDict[eventCode]! : null,
    sessionId: sessionCode >= 0 ? frame.sessionDict[sessionCode]! : null,
    nodeId: frame.nodeIds[i]!,
  };
  if (flag & FLAG_TAIL_PICK) row.tailPick = true;
  if (flag & FLAG_HAS_BM25) row.bm25 = frame.scoresBuf[base + 1]!;
  if (flag & FLAG_HAS_VECTOR_SCORE) row.vectorScore = frame.scoresBuf[base + 2]!;
  if (flag & FLAG_HAS_TURN_ORDINAL) {
    row.turnOrdinal = flag & FLAG_TURN_ORDINAL_NULL ? null : frame.scoresBuf[base + 3]!;
  }
  if (createdCode >= 0) row.createdAt = frame.createdAtDict[createdCode]!;
  const norm = frame.normalizedStatements?.[i];
  if (norm !== undefined) row.normalizedStatement = norm;
  if (markers !== undefined) row.markers = markers;
  if (extra) Object.assign(row, extra);
  return row;
}

function unpackVectors(frame: CandidateFrame): {
  vectorSoa?: SegmentedVectorSoa;
  feedbackVectors?: ReadonlyMap<string, Float32Array>;
} {
  if (!frame.vectorData || !frame.vectorMask || !frame.vectorDim) return {};
  const dim = frame.vectorDim;
  if (frame.hasVectorSoa) {
    return {
      vectorSoa: SegmentedVectorSoa.fromNormalizedFlat(
        frame.ids,
        frame.vectorData,
        frame.vectorMask,
        dim,
        frame.exactSoaMean,
      ),
    };
  }
  const map = new Map<string, Float32Array>();
  for (let i = 0; i < frame.count; i++) {
    if (!frame.vectorMask[i]) continue;
    map.set(frame.ids[i]!, frame.vectorData.subarray(i * dim, (i + 1) * dim));
  }
  return { feedbackVectors: map };
}

/** Reconstruct RerankCandidate[] and optional vector/whitening context from a CandidateFrame. */
export function unpackCandidateFrame(frame: CandidateFrame): UnpackedCandidateFrame {
  const markersByRow = new Map<number, readonly MemoryMarker[]>();
  if (frame.markerRows && frame.markerLists) {
    for (let k = 0; k < frame.markerRows.length; k++) {
      markersByRow.set(frame.markerRows[k]!, frame.markerLists[k]!);
    }
  }
  const extrasByRow = frame.sparseExtras ? new Map(frame.sparseExtras) : undefined;
  const candidates = new Array<RerankCandidate>(frame.count);
  for (let i = 0; i < frame.count; i++) {
    candidates[i] = unpackCandidateRow(frame, i, markersByRow.get(i), extrasByRow?.get(i));
  }
  let precomputedWhiteScores: Map<string, number> | undefined;
  if (frame.precomputedWhiteScores) {
    precomputedWhiteScores = new Map<string, number>();
    for (let i = 0; i < frame.count; i++) {
      const value = frame.precomputedWhiteScores[i]!;
      if (!Number.isNaN(value)) precomputedWhiteScores.set(frame.ids[i]!, value);
    }
  }
  return {
    candidates,
    ...(frame.queryVector ? { queryVector: frame.queryVector } : {}),
    ...unpackVectors(frame),
    ...(precomputedWhiteScores ? { precomputedWhiteScores } : {}),
    ...(frame.whiteningFrame ? { whiteningFrame: frame.whiteningFrame } : {}),
  };
}

/** Encode a ScoredRanking into compact transferable typed arrays relative to `candidates`. */
export function packScoredRankingToFrame(
  candidates: readonly RerankCandidate[],
  ranking: ScoredRanking,
): { readonly frameRanking: CandidateFrameRanking; readonly transferables: ArrayBuffer[] } {
  const positions = candidatePositions(candidates);
  const used = new Uint8Array(candidates.length);
  const rows: number[] = [];
  const scoreList: number[] = [];
  const tailList: number[] = [];
  for (const { id, score, tailPick } of ranking.scores) {
    const row = positions.get(id);
    if (row === undefined || used[row] || !Number.isFinite(score)) continue;
    used[row] = 1;
    rows.push(row);
    scoreList.push(score);
    tailList.push(tailPick ? 1 : 0);
  }
  const orderIndices = Int32Array.from(rows);
  const scores = Float64Array.from(scoreList);
  const tailFlags = Uint8Array.from(tailList);
  return {
    frameRanking: { orderIndices, scores, tailFlags },
    transferables: [orderIndices.buffer, scores.buffer, tailFlags.buffer],
  };
}

/** Materialize an ordered candidate slice from a CandidateFrameRanking matching applyScoredRanking. */
export function applyCandidateFrameRanking<T extends RerankCandidate>(
  candidates: readonly T[],
  frameRanking: CandidateFrameRanking,
  limit?: number,
): T[] {
  const positions = candidatePositions(candidates);
  const used = new Uint8Array(candidates.length);
  const ordered: T[] = [];
  const { orderIndices, scores, tailFlags } = frameRanking;
  for (let i = 0; i < orderIndices.length; i++) {
    const row = orderIndices[i]!;
    const score = scores[i]!;
    if (row < 0 || row >= candidates.length || used[row] || !Number.isFinite(score)) continue;
    ordered.push({
      ...candidates[row]!,
      combinedScore: score,
      ...(tailFlags[i] ? { tailPick: true as const } : {}),
    });
    if (ordered.length === limit) return ordered;
    used[row] = 1;
  }
  for (const row of positions.values()) {
    if (!used[row]) ordered.push(candidates[row]!);
  }
  return limit === undefined || ordered.length === limit ? ordered : ordered.slice(0, limit);
}
