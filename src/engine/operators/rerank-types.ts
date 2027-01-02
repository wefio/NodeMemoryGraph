import type { RetrievalVocabulary } from "./retrieval-vocabulary.ts";
import type { EvaluationTrace } from "../../compute/evaluation-timing.ts";
import { eventDateIndexText, normalize } from "../memory-normalization.ts";
import { recallTriggersFromStoredMarkers } from "../../recall/recall-triggers.ts";
import type { MemoryMarker } from "../types.ts";

export interface RerankCandidate {
  readonly tailPick?: true;
  readonly id: string;
  readonly statement: string;
  readonly normalizedStatement?: string;
  readonly combinedScore: number;
  readonly bm25?: number;
  readonly vectorScore?: number;
  readonly matchedTerms?: readonly string[];
  readonly eventTime: string | null;
  readonly createdAt?: string;
  readonly sessionId: string | null;
  readonly nodeId: string;
  readonly evidenceId?: string;
  readonly turnOrdinal?: number | null;
  readonly markers?: readonly MemoryMarker[];
  readonly stateKey?: string | null;
  readonly predicateKey?: string | null;
  readonly supersedesId?: string | null;
  readonly relatedMemoryIds?: readonly string[];
}

export interface ScoredCandidateId {
  readonly tailPick?: true;
  readonly id: string;
  readonly score: number;
}

/** Explicit score readout for ranking graphs whose score gaps drive budget selection. */
export interface ScoredRanking {
  readonly scores: readonly ScoredCandidateId[];
}

export interface CjkBigramPostings {
  readonly recordCount: number;
  readonly idToProjRow: ReadonlyMap<string, number>;
  readonly postings: ReadonlyMap<string, Int32Array>;
}

export interface DataFusionVectorAccess {
  resolveSlots(ids: readonly string[]): Int32Array;
  feedbackMean(
    slots: Int32Array,
    next: Int32Array,
    threshold: number,
    bits: Uint8Array,
  ): Float64Array | null;
  /** Session codes are [edge codes, candidate codes]. Zero never excludes a row. */
  feedbackMax(
    slots: Int32Array,
    queries: Float32Array,
    offsets: Float64Array,
    sessions: Uint32Array,
    out: Float64Array,
    /** When present, out holds N bridge maxima followed by N Rocchio scores. */
    rocchio?: Float32Array,
  ): boolean;
  getVectorsByIds(ids: readonly string[]): Map<string, Float32Array>;
  scoreQueryForIds(query: Float32Array, ids: readonly string[]): Float64Array;
}

export interface WhiteningFrame {
  readonly dim: number;
  readonly pcCount: number;
  readonly mu: Float32Array;
  readonly pcsFlat: Float32Array;
  readonly muPcDots: Float64Array;
  readonly invNorms: Float64Array;
}

export interface RerankContext {
  readonly rocchioProbe?: { readonly query: Float32Array; scores?: Float64Array };
  readonly sharedScan?: import("../../compute/shared-scan.ts").SharedScan;
  readonly feedbackVectors?: ReadonlyMap<string, Float32Array>;
  readonly vectorSoa?: import("../../compute/segmented-vector-soa.ts").SegmentedVectorSoa;
  readonly whiteningSoa?: import("../../compute/segmented-vector-soa.ts").SegmentedVectorSoa;
  readonly whiteningFrame?: WhiteningFrame;
  readonly precomputedWhiteScores?: Pick<ReadonlyMap<string, number>, "get">;
  readonly datafusionVectors?: DataFusionVectorAccess;
  readonly cjkPostings?: CjkBigramPostings;
  readonly queryVector?: Float32Array;
  readonly terminalLimit?: number;
  readonly queryNeeds?: import("./query-coverage.ts").QueryNeeds;
  readonly queryText: string;
  readonly trace?: EvaluationTrace;
  readonly vocabulary?: RetrievalVocabulary;
  readonly packedLexical?: boolean;
  readonly candidates: readonly RerankCandidate[];
  readonly sessionKeyOf?: (candidate: RerankCandidate) => string;
}

// The ranking input is immutable for the graph lifetime. Map insertion order
// and last occurrence reproduce the duplicate-ID semantics of candidatesById.
const positionsByInput = new WeakMap<readonly RerankCandidate[], ReadonlyMap<string, number>>();
export function candidatePositions(
  candidates: readonly RerankCandidate[],
): ReadonlyMap<string, number> {
  const cached = positionsByInput.get(candidates);
  if (cached) return cached;
  const positions = new Map<string, number>();
  for (let i = 0; i < candidates.length; i++) positions.set(candidates[i]!.id, i);
  positionsByInput.set(candidates, positions);
  return positions;
}

export function candidatesById<T extends RerankCandidate>(candidates: readonly T[]) {
  const byId = new Map<string, T>();
  for (const candidate of candidates) byId.set(candidate.id, candidate);
  return byId;
}

export interface RerankCandidateIndex {
  readonly byId: ReadonlyMap<string, RerankCandidate>;
  readonly vocabulary?: RetrievalVocabulary;
  readonly packedLexical?: boolean;
  readonly timestampMs: ReadonlyMap<string, number | null>;
  timestampAt(row: number): number | null;
  readonly maxTimestampMs: number;
  readonly maxTurnOrdinal: number;
  eventDays(): ReadonlyMap<string, string | null>;
  normalizedStatements(): readonly string[];
  normalizedTriggers(): readonly string[];
  normalizedEventDates(): readonly string[];
  statementWordTokens(): readonly (readonly string[])[];
  triggerWordTokens(): readonly (readonly string[])[];
  eventDateWordTokens(): readonly (readonly string[])[];
}

const RERANK_INDEX_CACHE = new WeakMap<readonly RerankCandidate[], RerankCandidateIndex>();

export function compareScored(left: ScoredCandidateId, right: ScoredCandidateId): number {
  return right.score - left.score || (left.id < right.id ? -1 : Number(left.id > right.id));
}

export function baseScored(candidates: readonly RerankCandidate[]): ScoredCandidateId[] {
  return candidates
    .map((candidate) => ({ id: candidate.id, score: candidate.combinedScore }))
    .sort(compareScored);
}

export function inputScored(
  inputs: Readonly<Record<string, unknown>>,
  candidates: readonly RerankCandidate[],
): ScoredCandidateId[] {
  const raw = inputs.default;
  if (Array.isArray(raw)) return raw as ScoredCandidateId[];
  return baseScored(candidates);
}

export function numParam(
  params: Readonly<Record<string, unknown>>,
  key: string,
  fallback: number,
): number {
  const value = params[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function parseCandidateTimestampMs(candidate: RerankCandidate): number | null {
  const raw = candidate.eventTime ?? candidate.createdAt;
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

const WORD_TOKEN_RE = /[\p{L}\p{N}_+.#-]+/gu;

function buildEventDays(candidates: readonly RerankCandidate[]): Map<string, string | null> {
  const dayMap = new Map<string, string | null>();
  for (const candidate of candidates) {
    if (!candidate.eventTime) {
      dayMap.set(candidate.id, null);
      continue;
    }
    const parsed = Date.parse(candidate.eventTime);
    dayMap.set(
      candidate.id,
      Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : null,
    );
  }
  return dayMap;
}

/**
 * Lazily build and memoize a shared index over `context.candidates` (WeakMap by array identity)
 * so multi-operator rerank DAGs parse timestamps and build `byId` lookup tables once.
 */
function matchesLexicalExecution(
  index: RerankCandidateIndex,
  vocabulary: RetrievalVocabulary | undefined,
  packedLexical: boolean | undefined,
): boolean {
  if (vocabulary === undefined && packedLexical === undefined) return true;
  return index.vocabulary === vocabulary && index.packedLexical === packedLexical;
}

export function getRerankCandidateIndex(
  candidates: readonly RerankCandidate[],
  vocabulary?: RetrievalVocabulary,
  packedLexical?: boolean,
): RerankCandidateIndex {
  const cached = RERANK_INDEX_CACHE.get(candidates);
  if (cached && matchesLexicalExecution(cached, vocabulary, packedLexical)) return cached;

  let byId: Map<string, RerankCandidate> | undefined;
  let timestampMs: Map<string, number | null> | undefined;
  const times = new Float64Array(candidates.length);
  let maxMs = 0;
  let maxOrd = 0;

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    const ms = parseCandidateTimestampMs(candidate);
    times[i] = ms ?? NaN;
    if (ms !== null && ms > maxMs) maxMs = ms;
    if (
      typeof candidate.turnOrdinal === "number" &&
      Number.isFinite(candidate.turnOrdinal) &&
      candidate.turnOrdinal > maxOrd
    ) {
      maxOrd = candidate.turnOrdinal;
    }
  }

  let dayMap: Map<string, string | null> | undefined;
  let normStmts: readonly string[] | undefined;
  let normTrigs: readonly string[] | undefined;
  let normDates: readonly string[] | undefined;
  let stmtTokens: readonly (readonly string[])[] | undefined;
  let triggerTokens: readonly (readonly string[])[] | undefined;
  let dateTokens: readonly (readonly string[])[] | undefined;

  const normalizedStatements = (): readonly string[] => {
    normStmts ??= candidates.map(
      (candidate) => candidate.normalizedStatement ?? normalize(candidate.statement),
    );
    return normStmts;
  };

  const index: RerankCandidateIndex = {
    get byId() {
      return (byId ??= candidatesById(candidates));
    },
    vocabulary,
    packedLexical,
    get timestampMs() {
      if (!timestampMs) {
        timestampMs = new Map();
        for (let i = 0; i < times.length; i++)
          timestampMs.set(candidates[i]!.id, Number.isNaN(times[i]) ? null : times[i]!);
      }
      return timestampMs;
    },
    timestampAt(row) {
      const value = times[row]!;
      return Number.isNaN(value) ? null : value;
    },
    maxTimestampMs: maxMs,
    maxTurnOrdinal: maxOrd,
    eventDays: () => {
      dayMap ??= buildEventDays(candidates);
      return dayMap;
    },
    normalizedStatements,
    normalizedTriggers: () => {
      normTrigs ??= candidates.map((candidate) =>
        normalize(recallTriggersFromStoredMarkers(candidate.markers ?? []).join(" ")),
      );
      return normTrigs;
    },
    normalizedEventDates: () => {
      normDates ??= candidates.map((candidate) =>
        normalize(eventDateIndexText(candidate.eventTime)),
      );
      return normDates;
    },
    statementWordTokens: () => {
      stmtTokens ??= normalizedStatements().map((stmt) => stmt.match(WORD_TOKEN_RE) ?? []);
      return stmtTokens;
    },
    triggerWordTokens: () => {
      triggerTokens ??= index.normalizedTriggers().map((text) => text.match(WORD_TOKEN_RE) ?? []);
      return triggerTokens;
    },
    eventDateWordTokens: () => {
      dateTokens ??= index.normalizedEventDates().map((text) => text.match(WORD_TOKEN_RE) ?? []);
      return dateTokens;
    },
  };
  RERANK_INDEX_CACHE.set(candidates, index);
  return index;
}
