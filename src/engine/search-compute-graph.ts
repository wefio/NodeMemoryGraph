import { activeHostExecutionThresholds } from "../config/parameter-config.ts";
import { DEFAULT_SEGMENT_CAPACITY } from "../compute/segmented-vector-soa.ts";
import { candidatePositions, type RerankCandidate } from "./operators/rerank-types.ts";
import {
  ComputeRegistry,
  INPUT_NODE_ID,
  executeComputeGraph,
  type ComputeGraphSpec,
  type ComputeMemoCache,
  type PhysicalPlanOptions,
} from "../compute/compute-graph.ts";
import { traceGraphExecution } from "../compute/evaluation-timing.ts";
import { dotF32 } from "../compute/vector-kernels.ts";
import { calendarDay, eventWindowEnd, eventWindowStart, futureDueDays } from "./event-time.ts";
import { normalize } from "./memory-normalization.ts";
import { recallTriggersFromStoredMarkers } from "../recall/recall-triggers.ts";
import { hostTimeZone, queryEventWindow, referenceTimeZone } from "./advanced-query.ts";
import { hybridScore, lexicalTextScore, searchTerms } from "./operators/search-ranking.ts";
import type {
  MemoryContext,
  MemoryRecord,
  MemorySearchResult,
  NodeRelation,
  TesseraHit,
} from "./types.ts";
import type {
  HybridCandidateColumns,
  MemoryEntity,
  MemoryEntityQuery,
  MemoryHybridPage,
  MemoryResponseChannels,
  SnapshotResponseExecution,
  MemoryVectorQuery,
  SourceNeighbor,
} from "../backends/backend.ts";
import { evidenceShortlist } from "./evidence-ranking.ts";
import {
  MAX_LEAF_CONTEXT_RESULTS,
  appendLeafPeers,
  attachedTesserae,
  boundedGraphHops,
  expandNodeHops,
  hydrateCandidates,
  inEventWindow,
  projectResultChains,
  searchLimit,
  searchNodeIds,
  type MemoryQueryOptions,
  type MemorySnapshotPort,
  type SearchCandidate,
} from "./hydration.ts";
import { matchQueryNeeds, type QueryNeeds } from "./operators/query-coverage.ts";
import { selectExpectedCoverage, selectMmr } from "./operators/expected-coverage.ts";
import { lengthAwareSelection } from "./operators/response-readout.ts";
import { fitLocalLogOdds, rankLocalLogOdds } from "./operators/local-log-odds.ts";
import { applyHop1RivetBoost } from "./operators/hop1-rivet.ts";
import { applyCalendarWindowBoost } from "./operators/calendar-window-boost.ts";
import { searchableMemory } from "./model.ts";
import {
  capSupplementalTailScores,
  isAdjacentTurnResult,
  toRerankCandidateFromRecord,
} from "./operators/page-stitch-operators.ts";
import { CONVERGED_DEFAULT_LENGTH_EXPONENT } from "./operators/converged-scorer.ts";
import { CONVERGED_BIDIR_CROSS_V3_GRAPH } from "./operators/converged-rerank.ts";
import { rankCandidatesForSearch } from "./operators/piecewise-rerank.ts";
import { expandTierThreeAssociativeCues } from "./operators/tiered-associative-cues.ts";
import { spliceFollowUpCandidates } from "./follow-up-edges.ts";
import {
  registerAssociativeSearchOperators,
  type ExpandedAssociativeState,
} from "./operators/associative-activation.ts";
import type { AssociativeActivationSummary, AssociativeCueItem } from "./types.ts";

export interface EngineSearchInput {
  readonly text: string;
  readonly options: MemoryQueryOptions;
  readonly callerNow?: string;
  readonly semantic?: MemoryVectorQuery;
  readonly exact?: RegExp;
}

export interface AnalyzedSearchQuery {
  readonly text: string;
  readonly limit: number;
  readonly options: MemoryQueryOptions;
  readonly callerNow: string;
  readonly semantic?: MemoryVectorQuery;
  readonly exact?: RegExp;
  readonly temporalWindow?: { from?: string; to?: string };
  readonly baseQuery: MemoryEntityQuery;
}

export interface SearchBatchState {
  readonly results: MemorySearchResult[];
  readonly exactMiss: boolean;
}

export interface ExpandedSearchState {
  readonly results: MemorySearchResult[];
  readonly relations: NodeRelation[];
  readonly exactMiss: boolean;
  readonly associative?: AssociativeActivationSummary;
  readonly associativeCues?: readonly AssociativeCueItem[];
}

async function lexicalRecall(
  port: MemorySnapshotPort,
  text: string,
  query: MemoryEntityQuery,
  options: MemoryQueryOptions,
  limit: number,
  exact?: RegExp,
): Promise<MemorySearchResult[]> {
  const entities = await port.scan({ ...query, text });
  const matches = exact
    ? entities.filter(
        (entity) => entity.kind === "memory" && exact.test(normalize(entity.value.statement)),
      )
    : entities;
  return hydrateCandidates(port, matches, options, false, (candidates) =>
    candidates.slice(0, limit),
  );
}

interface ResponseBudget {
  readonly characters: number;
  readonly exponent?: number;
  readonly objective?: SearchResponsePlan["setObjective"];
  readonly penalty: number;
  readonly backfill: boolean;
}

function selectBudgetedResponse(
  ordered: readonly import("./operators/rerank-types.ts").RerankCandidate[],
  text: string,
  budget: ResponseBudget,
  limit: number,
  matches?: QueryNeeds,
) {
  if (budget.objective === "mmr")
    return selectMmr(ordered, text, budget.characters, limit, budget.exponent, matches);
  if (budget.objective === "expected-coverage") {
    return selectExpectedCoverage(ordered, text, budget.characters, limit, {
      matches,
      alpha: 1,
      penalty: budget.penalty,
      backfill: budget.backfill,
      lengthExponent: budget.exponent,
    });
  }
  return lengthAwareSelection(
    ordered,
    (row) => row.combinedScore,
    (row) => row.statement.length,
    budget.characters,
    budget.exponent ?? 0,
    limit,
  );
}

// Readout and source expansion share the tail. Keep the marker local to
// this graph, across evidence hydration, without adding a wire field.
const tailPick = Symbol("tailPick");
type TailSelection = { readonly [tailPick]?: true };
type RankableMemory = Pick<SearchCandidate, "memory" | "combinedScore">;
type HybridSignals = Pick<ReadonlyMap<string, HybridCandidateRow>, "get" | "keys">;

export const ADJACENT_ROLE_SWITCH_VECTOR_WEIGHT = 0.25;

type HybridCandidateRow = MemoryHybridPage["candidates"][number];

function unitCosine(a: Float32Array, b: Float32Array): number | undefined {
  if (a.length !== b.length || a.length === 0) return undefined;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA * normB);
  return denom > 1e-12 ? dot / denom : undefined;
}

function adjacentUnitCosine(
  prevId: string,
  curId: string,
  vectorSoa: MemoryHybridPage["vectorSoa"],
  primaryVectors: MemoryHybridPage["primaryVectors"],
): number {
  if (vectorSoa?.has(prevId) && vectorSoa.has(curId)) {
    const prevRow = vectorSoa.getNormalizedRow(prevId);
    const curRow = vectorSoa.getNormalizedRow(curId);
    if (prevRow && curRow && prevRow.length === curRow.length) return dotF32(curRow, prevRow);
  }
  const prevVec = primaryVectors?.get(prevId);
  const curVec = primaryVectors?.get(curId);
  return prevVec && curVec ? (unitCosine(curVec, prevVec) ?? 0.5) : 0.5;
}

function groupSessionTurns(page: MemoryHybridPage): Map<string, HybridCandidateRow[]> {
  const bySession = new Map<string, HybridCandidateRow[]>();
  for (const row of page.candidates) {
    if (row.vectorObserved === false || typeof row.turnOrdinal !== "number") continue;
    const sid =
      row.entity.value.sourceSessionId ?? row.entity.value.sessionId ?? row.sourceSessionId;
    if (!sid || !row.entity.value.sourceActor) continue;
    const list = bySession.get(sid);
    if (list) list.push(row);
    else bySession.set(sid, [row]);
  }
  return bySession;
}

function blendSessionRow(
  prev: HybridCandidateRow,
  cur: HybridCandidateRow,
  weight: number,
  page: MemoryHybridPage,
): number | undefined {
  if (prev.turnOrdinal! >= cur.turnOrdinal!) return undefined;
  if (prev.entity.value.sourceActor === cur.entity.value.sourceActor) return undefined;
  const cos = adjacentUnitCosine(
    prev.entity.value.id,
    cur.entity.value.id,
    page.vectorSoa,
    page.primaryVectors,
  );
  const keep = 1 - weight;
  const denom = Math.sqrt(keep * keep + weight * weight + 2 * keep * weight * cos);
  if (!(denom > 1e-6)) return undefined;
  return (keep * cur.recordScore + weight * prev.recordScore) / denom;
}

/**
 * Retrieval-side 1-step spherical interpolation across consecutive same-session
 * turns whose speaker role switched. Operates purely on already-computed dot
 * products and normalized vectors with zero extra write-time encoding.
 */
export function blendAdjacentRoleSwitchSignals(
  page: MemoryHybridPage,
  signals: HybridSignals,
  weight = ADJACENT_ROLE_SWITCH_VECTOR_WEIGHT,
): HybridSignals {
  if (
    weight <= 0 ||
    weight >= 1 ||
    !page.exhaustive ||
    page.independentMatch ||
    page.candidates.length < 2
  ) {
    return signals;
  }
  let updates: Map<string, HybridCandidateRow> | undefined;
  for (const list of groupSessionTurns(page).values()) {
    if (list.length < 2) continue;
    list.sort(
      (a, b) => a.turnOrdinal! - b.turnOrdinal! || (a.entity.value.id < b.entity.value.id ? -1 : 1),
    );
    for (let i = 1; i < list.length; i++) {
      const blended = blendSessionRow(list[i - 1]!, list[i]!, weight, page);
      if (blended === undefined) continue;
      if (!updates) updates = new Map();
      const cur = list[i]!;
      updates.set(cur.entity.value.id, { ...cur, recordScore: blended });
    }
  }
  if (!updates) return signals;
  const changed = updates;
  return { keys: () => signals.keys(), get: (id) => changed.get(id) ?? signals.get(id) };
}

function indexHybridSignals(page: MemoryHybridPage): HybridSignals {
  const rows = page.cjkPostings?.idToProjRow;
  if (
    rows &&
    rows.size === page.candidates.length &&
    page.candidates.every((row, i) => rows.get(row.entity.value.id) === i)
  ) {
    return {
      keys: () => rows.keys(),
      get(id) {
        const row = rows.get(id);
        return row === undefined ? undefined : page.candidates[row];
      },
    };
  }
  const signals = new Map<string, MemoryHybridPage["candidates"][number]>();
  for (const row of page.candidates) signals.set(row.entity.value.id, row);
  return signals;
}

function alignNeeds(
  shared: ReturnType<typeof matchQueryNeeds> | undefined,
  candidates: readonly { id: string }[],
  ordered: readonly { id: string }[],
) {
  const byRow = shared ? new Map(candidates.map(({ id }, i) => [id, shared.needs[i]!])) : undefined;
  const aligned =
    shared && byRow
      ? { count: shared.count, needs: ordered.map(({ id }) => byRow.get(id)!) }
      : undefined;
  return aligned;
}

function indexChosenRows<T>(
  ranked: readonly T[],
  chosen: readonly { id: string }[],
  idOf: (row: T) => string,
) {
  const wanted = new Set(chosen.map((row) => row.id));
  const selected = new Map<string, T>();
  for (let i = 0; i < ranked.length; i++) {
    const row = ranked[i]!;
    const id = idOf(row);
    if (wanted.has(id)) selected.set(id, row);
  }
  return selected;
}

function sharedQueryNeeds(
  candidates: readonly { statement: string }[],
  text: string,
  budget: ResponseBudget | undefined,
  graph: ComputeGraphSpec | false | undefined,
  uniqueCount?: number,
) {
  if (!budget?.objective || !graph || uniqueCount !== candidates.length) return;
  if (graph.nodes.some((node) => node.op === "query_need_match"))
    return matchQueryNeeds(
      candidates.map((row) => row.statement),
      text,
    );
}

function projectRerankRow(
  memory: RankableMemory["memory"],
  score: number,
  meta: HybridCandidateRow | undefined,
  normalizedStatement?: string,
) {
  return toRerankCandidateFromRecord(memory, score, {
    normalizedStatement,
    sessionId: memory.sourceSessionId ?? memory.sessionId ?? meta?.sourceSessionId ?? null,
    turnOrdinal: meta?.turnOrdinal ?? null,
    bm25: meta?.bm25,
    vectorScore: meta?.vectorObserved === false ? undefined : meta?.recordScore,
    matchedTerms: meta?.matchedTerms,
  });
}

async function chooseHybrid(
  candidates: RerankCandidate[],
  text: string,
  limit: number,
  rerankGraph: ComputeGraphSpec | false | undefined,
  budget?: ResponseBudget,
  trace?: SnapshotResponseExecution["trace"],
  vocabulary?: MemorySnapshotPort["retrievalVocabulary"],
  queryVector?: Float32Array,
  page?: MemoryHybridPage,
  feedbackVectors?: ReadonlyMap<string, Float32Array>,
  vectorSoa?: MemoryHybridPage["vectorSoa"],
) {
  const {
    cjkPostings,
    whiteScores: precomputedWhiteScores,
    datafusionVectors,
    whiteningSoa,
  } = page ?? {};
  // A shared Q has two consumers. Preserve source alignment during ranking
  // and gather its sparse rows in ranked order only at the selection boundary.
  const shared = sharedQueryNeeds(
    candidates,
    text,
    budget,
    rerankGraph,
    budget?.objective ? candidatePositions(candidates).size : undefined,
  );
  const ordered =
    rerankGraph === false
      ? candidates
      : await rankCandidatesForSearch(
          candidates,
          text,
          rerankGraph,
          trace,
          vocabulary,
          budget ? undefined : limit,
          shared,
          feedbackVectors,
          queryVector,
          vectorSoa,
          cjkPostings,
          precomputedWhiteScores,
          datafusionVectors,
          whiteningSoa,
        );
  const aligned = alignNeeds(shared, candidates, ordered);
  if (aligned) trace?.count?.("reusedNeedRows", aligned.needs.length);
  return budget
    ? selectBudgetedResponse(ordered, text, budget, limit, aligned)
    : ordered.slice(0, limit);
}

function selectedScore(row: RerankCandidate, budget?: ResponseBudget) {
  return {
    combinedScore: row.combinedScore,
    ...(!budget && row.tailPick ? { [tailPick]: true as const } : {}),
  };
}

async function selectStandardHybrid<T extends RankableMemory>(
  ranked: readonly T[],
  text: string,
  limit: number,
  rerankGraph: ComputeGraphSpec | false | undefined,
  signals: HybridSignals,
  budget?: ResponseBudget,
  trace?: SnapshotResponseExecution["trace"],
  vocabulary?: MemorySnapshotPort["retrievalVocabulary"],
  queryVector?: Float32Array,
): Promise<(T & TailSelection)[]> {
  if (rerankGraph === false && !budget) return ranked.slice(0, limit);
  const candidates = ranked.map((row) =>
    projectRerankRow(row.memory, row.combinedScore, signals.get(row.memory.id)),
  );
  const chosen = await chooseHybrid(
    candidates,
    text,
    limit,
    rerankGraph,
    budget,
    trace,
    vocabulary,
    queryVector,
  );
  const byId = indexChosenRows(ranked, chosen, (row) => row.memory.id);
  return chosen.map((row) => ({ ...byId.get(row.id)!, ...selectedScore(row, budget) }));
}

function fullCandidateRerankGraph(
  graph: ComputeGraphSpec | false = CONVERGED_BIDIR_CROSS_V3_GRAPH,
): ComputeGraphSpec | false {
  if (graph === false) return false;
  return {
    ...graph,
    nodes: graph.nodes.map((node) =>
      node.op === "smooth_ksensitive_rank" || node.op === "grouped_retrieval_features"
        ? { ...node, params: { ...node.params, fullCandidateTermPool: true } }
        : node,
    ),
  };
}

function rankHybridResponses<T extends RankableMemory>(
  candidates: readonly T[],
  byId: HybridSignals,
  globalVectorMoments?: MemoryHybridPage["globalVectorMoments"],
  globalLexicalMoments?: MemoryHybridPage["globalLexicalMoments"],
): T[] {
  const score = hybridScorer(
    candidates,
    byId,
    (row) => row.memory.id,
    globalVectorMoments,
    globalLexicalMoments,
  );
  const ranked = candidates.map((candidate, i) => ({ ...candidate, combinedScore: score(i) }));
  return ranked.sort(compareHybrid);
}

function hybridScorer<T>(
  candidates: readonly T[],
  byId: HybridSignals,
  id: (row: T) => string,
  globalVectorMoments?: MemoryHybridPage["globalVectorMoments"],
  globalLexicalMoments?: MemoryHybridPage["globalLexicalMoments"],
) {
  const vector = new Float64Array(candidates.length);
  const lexical = new Float64Array(candidates.length);
  for (let i = 0; i < candidates.length; i++) {
    const signal = byId.get(id(candidates[i]!))!;
    vector[i] = signal.recordScore;
    lexical[i] = signal.bm25;
  }
  const score = fitLocalLogOdds(vector, lexical, globalVectorMoments, globalLexicalMoments);
  return (i: number) => score(vector[i]!, lexical[i]!);
}

function compareHybrid(a: RankableMemory, b: RankableMemory) {
  const diff = b.combinedScore - a.combinedScore;
  if (diff) return diff > 0 ? 1 : -1;
  return a.memory.id < b.memory.id ? -1 : Number(a.memory.id > b.memory.id);
}

function loadHydratedMemoryMap(
  page: MemoryHybridPage,
  ids: readonly string[],
): Map<string, MemoryRecord> | undefined {
  if (!page.hydrateSelectedMemories || ids.length === 0) return undefined;
  return new Map(page.hydrateSelectedMemories(ids).map((memory) => [memory.id, memory]));
}

function attachHybridScores(
  selected: readonly SearchCandidate[],
  byId: HybridSignals,
  text: string,
): SearchCandidate[] {
  const query = normalize(text);
  const terms = searchTerms(query);
  return selected.map((candidate) => {
    const { memory, node } = candidate;
    const { recordScore, bm25 } = byId.get(memory.id)!;
    const triggers = recallTriggersFromStoredMarkers(memory.markers).join(" ");
    const lexicalScore = lexicalTextScore(
      query,
      `${memory.statement} ${node.canonicalName} ${node.summary} ${triggers}`,
      terms,
    );
    const recallReason =
      recordScore > 0
        ? bm25 > 0 || lexicalScore > 0
          ? "hybrid_match"
          : "vector_match"
        : "lexical_match";
    return { ...candidate, lexicalScore, vectorScore: recordScore, recallReason };
  });
}

function lexicalSessionId(
  memory: RankableMemory["memory"],
  meta: HybridCandidateRow | undefined,
): string | undefined {
  return (memory.sourceSessionId ?? memory.sessionId ?? meta?.sourceSessionId) || undefined;
}

function filterLexicalUnmatched<T extends RankableMemory>(
  selected: readonly T[],
  signals: HybridSignals,
  pool: readonly RankableMemory["memory"][],
): T[] {
  if (pool.length < 5) {
    return selected.filter((row) => (signals.get(row.memory.id)?.bm25 ?? 0) > 0);
  }
  const matchedSessions = new Set<string>();
  for (const memory of pool) {
    const meta = signals.get(memory.id);
    if ((meta?.bm25 ?? 0) <= 0) continue;
    const session = lexicalSessionId(memory, meta);
    if (session) matchedSessions.add(session);
  }
  return selected.filter((row) => {
    const meta = signals.get(row.memory.id);
    if ((meta?.bm25 ?? 0) > 0) return true;
    const session = lexicalSessionId(row.memory, meta);
    return Boolean(session && matchedSessions.has(session));
  });
}

function unrerankedRows(
  eligible: readonly RankableMemory["memory"][],
  page: MemoryHybridPage,
  signals: HybridSignals,
  limit: number,
) {
  if (page.independentMatch)
    return eligible.slice(0, limit).map((memory) => ({ memory, combinedScore: 0 }));
  const score = hybridScorer(
    eligible,
    signals,
    (row) => row.id,
    page.globalVectorMoments,
    page.globalLexicalMoments,
  );
  const rows = eligible.map((memory, i) => ({ memory, combinedScore: score(i) }));
  return rows.sort(compareHybrid).slice(0, limit);
}

function preservesPhysicalOrder(
  graph: ComputeGraphSpec | false | undefined,
  candidateCount: number,
): boolean {
  if (!graph || candidateCount < activeHostExecutionThresholds().physicalOrderMinRows) {
    return false;
  }
  const outputNode = graph.nodes.find((node) => node.id === graph.output);
  return outputNode?.op === "converged_rerank";
}

function deferredRerankRows(
  eligible: readonly RankableMemory["memory"][],
  page: MemoryHybridPage,
  signals: HybridSignals,
  sortByScore = true,
  queryText?: string,
) {
  const score = page.independentMatch
    ? undefined
    : hybridScorer(
        eligible,
        signals,
        (row) => row.id,
        page.globalVectorMoments,
        page.globalLexicalMoments,
      );
  const candidates = new Array<RerankCandidate>(eligible.length);
  const combinedScores = score ? new Float64Array(eligible.length) : undefined;
  if (score && combinedScores) {
    for (let i = 0; i < eligible.length; i++) combinedScores[i] = score(i);
    applyHop1RivetBoost(
      combinedScores,
      (i) => page.normalizedStatements?.get(eligible[i]!.id) ?? eligible[i]!.statement,
      queryText,
    );
    applyCalendarWindowBoost(combinedScores, queryText, (i) => eligible[i]!);
  }
  // Fit once across eligible rows, then score and project in one pass.
  for (let start = 0; start < eligible.length; start += DEFAULT_SEGMENT_CAPACITY) {
    const end = Math.min(start + DEFAULT_SEGMENT_CAPACITY, eligible.length);
    for (let i = start; i < end; i++) {
      const memory = eligible[i]!;
      candidates[i] = projectRerankRow(
        memory,
        combinedScores ? combinedScores[i]! : 0,
        signals.get(memory.id),
        page.normalizedStatements?.get(memory.id),
      );
    }
  }
  if (score && sortByScore)
    candidates.sort((a, b) => {
      const diff = b.combinedScore - a.combinedScore;
      if (diff) return diff > 0 ? 1 : -1;
      return a.id < b.id ? -1 : Number(a.id > b.id);
    });
  return candidates;
}

function canUseColumnarDeferred(
  page: MemoryHybridPage,
  options: MemoryQueryOptions,
  budget: ResponseBudget | undefined,
  lexicalOnly: boolean,
  params: Readonly<Record<string, unknown>>,
): page is MemoryHybridPage & { readonly columns: HybridCandidateColumns } {
  return Boolean(
    page.exhaustive &&
    params.deferredNodes === true &&
    !lexicalOnly &&
    !page.independentMatch &&
    !page.vectorSoa &&
    !page.primaryVectors &&
    page.columns &&
    !(options.rerankGraph === false && !budget),
  );
}

function buildSelectedColumnSignals(
  columns: HybridCandidateColumns,
  selected: readonly (RankableMemory & TailSelection)[],
  idxById: ReadonlyMap<string, number>,
): HybridSignals {
  const map = new Map<string, HybridCandidateRow>();
  const { memories, bm25, vectorRaw, vectorSlots, sourceSessionId, turnOrdinal } = columns;
  for (const { memory } of selected) {
    const idx = idxById.get(memory.id);
    if (idx === undefined) continue;
    const slot = vectorSlots?.[idx] ?? -1;
    const rawVec = slot >= 0 && vectorRaw ? vectorRaw[slot]! : 0;
    const recordScore = Number.isFinite(rawVec) ? rawVec : 0;
    const ord = turnOrdinal ? turnOrdinal[idx]! : -1;
    map.set(memory.id, {
      entity: { kind: "memory", value: memories[idx]! },
      bm25: bm25 ? bm25[idx]! : 0,
      recordScore,
      sourceSessionId: sourceSessionId?.[idx] ?? null,
      turnOrdinal: ord >= 0 ? ord : null,
    });
  }
  return map;
}

function sortRerankCandidates(candidates: RerankCandidate[]): void {
  candidates.sort((a, b) => {
    const diff = b.combinedScore - a.combinedScore;
    if (diff) return diff > 0 ? 1 : -1;
    return a.id < b.id ? -1 : Number(a.id > b.id);
  });
}

function resolveColumnarFeedbackIds(
  page: MemoryHybridPage & { readonly columns: HybridCandidateColumns },
  options: MemoryQueryOptions,
  semantic: MemoryVectorQuery | undefined,
): string[] {
  if (!semantic || !usesFeedback(options)) return [];
  if (page.datafusionVectors && page.whiteScores && !usesMapFeedback(options)) return [];
  return page.columns.memories.map((m) => m.id);
}

function readColumnarChannels(columns: HybridCandidateColumns, eligibleIdx: Int32Array) {
  const m = eligibleIdx.length;
  const { bm25, vectorRaw, vectorSlots } = columns;
  const vector = new Float64Array(m);
  const lexical = new Float64Array(m);
  for (let i = 0; i < m; i++) {
    const idx = eligibleIdx[i]!;
    lexical[i] = bm25 ? bm25[idx]! : 0;
    const slot = vectorSlots?.[idx] ?? -1;
    const raw = slot >= 0 && vectorRaw ? vectorRaw[slot]! : 0;
    vector[i] = Number.isFinite(raw) ? raw : 0;
  }
  return { vector, lexical };
}

function buildColumnarRerankCandidates(
  columns: HybridCandidateColumns,
  eligible: readonly RankableMemory["memory"][],
  eligibleIdx: Int32Array,
  sortByScore: boolean,
  globalVectorMoments?: MemoryHybridPage["globalVectorMoments"],
  globalLexicalMoments?: MemoryHybridPage["globalLexicalMoments"],
  queryText?: string,
): RerankCandidate[] {
  const m = eligible.length;
  const { sourceSessionId, turnOrdinal, normalizedStatements } = columns;
  const { vector, lexical } = readColumnarChannels(columns, eligibleIdx);
  const score = fitLocalLogOdds(vector, lexical, globalVectorMoments, globalLexicalMoments);
  const combinedScores = new Float64Array(m);
  for (let i = 0; i < m; i++) combinedScores[i] = score(vector[i]!, lexical[i]!);
  applyHop1RivetBoost(
    combinedScores,
    (i) => normalizedStatements?.[eligibleIdx[i]!] ?? eligible[i]!.statement,
    queryText,
  );
  applyCalendarWindowBoost(combinedScores, queryText, (i) => eligible[i]!);
  const candidates = new Array<RerankCandidate>(m);
  for (let i = 0; i < m; i++) {
    const idx = eligibleIdx[i]!;
    const memory = eligible[i]!;
    const ord = turnOrdinal ? turnOrdinal[idx]! : -1;
    const sessionId = memory.sourceSessionId ?? memory.sessionId ?? sourceSessionId?.[idx] ?? null;
    candidates[i] = toRerankCandidateFromRecord(memory, combinedScores[i]!, {
      normalizedStatement: normalizedStatements?.[idx],
      sessionId,
      turnOrdinal: ord >= 0 ? ord : null,
      bm25: lexical[i],
      vectorScore: vector[i],
    });
  }
  if (sortByScore) sortRerankCandidates(candidates);
  return candidates;
}

async function evaluateDeferredColumnar(
  port: MemorySnapshotPort,
  page: MemoryHybridPage & { readonly columns: HybridCandidateColumns },
  text: string,
  options: MemoryQueryOptions,
  limit: number,
  budget?: ResponseBudget,
  vocabulary?: MemorySnapshotPort["retrievalVocabulary"],
  feedbackVectors?: ReadonlyMap<string, Float32Array>,
  queryVector?: Float32Array,
): Promise<MemorySearchResult[]> {
  const { columns } = page;
  const maxTier = options.maxTier ?? 3;
  const eligible: RankableMemory["memory"][] = [];
  const eligibleIdx = new Int32Array(columns.memories.length);
  for (let i = 0; i < columns.memories.length; i++) {
    const memory = columns.memories[i]!;
    if (
      searchableMemory(memory, options, port.now) &&
      inEventWindow(memory, options) &&
      memory.tier <= maxTier
    ) {
      eligibleIdx[eligible.length] = i;
      eligible.push(memory);
    }
  }
  const rerankGraph = fullCandidateRerankGraph(options.rerankGraph);
  const candidates = buildColumnarRerankCandidates(
    columns,
    eligible,
    eligibleIdx.subarray(0, eligible.length),
    !preservesPhysicalOrder(rerankGraph, eligible.length),
    page.globalVectorMoments,
    page.globalLexicalMoments,
    text,
  );
  const chosen = await chooseHybrid(
    candidates,
    text,
    limit,
    rerankGraph,
    budget,
    options.evaluationTrace,
    vocabulary,
    queryVector,
    page,
    feedbackVectors,
    page.vectorSoa,
  );
  const selectedById = indexChosenRows(eligible, chosen, (row) => row.id);
  const rawSelected = chosen.map((row) => ({
    memory: selectedById.get(row.id)!,
    ...selectedScore(row, budget),
  }));
  const chosenIds = new Set(rawSelected.map((row) => row.memory.id));
  const idxById = new Map<string, number>();
  for (let i = 0; i < eligible.length; i++) {
    const id = eligible[i]!.id;
    if (chosenIds.has(id)) idxById.set(id, eligibleIdx[i]!);
  }
  const selectedSignals = buildSelectedColumnSignals(columns, rawSelected, idxById);
  const hydrated = loadHydratedMemoryMap(
    page,
    rawSelected.map((row) => row.memory.id),
  );
  const scores = new Map(rawSelected.map((row) => [row.memory.id, row]));
  return hydrateCandidates(
    port,
    rawSelected.map(({ memory }) => ({
      kind: "memory",
      value: hydrated?.get(memory.id) ?? memory,
    })),
    options,
    false,
    (rows) =>
      attachHybridScores(
        rows.map((row) => ({ ...row, ...scores.get(row.memory.id)!, memory: row.memory })),
        selectedSignals,
        text,
      ),
    hydrated ? undefined : eligible,
  );
}

async function evaluateDeferredNodes(
  port: MemorySnapshotPort,
  page: MemoryHybridPage,
  signals: HybridSignals,
  text: string,
  options: MemoryQueryOptions,
  limit: number,
  budget?: ResponseBudget,
  vocabulary?: MemorySnapshotPort["retrievalVocabulary"],
  feedbackVectors?: ReadonlyMap<string, Float32Array>,
  queryVector?: Float32Array,
  vectorSoa?: MemoryHybridPage["vectorSoa"],
  lexicalOnly = false,
): Promise<MemorySearchResult[]> {
  const eligible: RankableMemory["memory"][] = [];
  for (const {
    entity: { value: memory },
  } of page.candidates) {
    if (
      searchableMemory(memory, options, port.now) &&
      inEventWindow(memory, options) &&
      memory.tier <= (options.maxTier ?? 3)
    ) {
      eligible.push(memory);
    }
  }
  // Keep eligibility in evidence order. Skip score sorting for order-independent converged graphs.
  let rawSelected: (RankableMemory & TailSelection)[];
  if (options.rerankGraph === false && !budget) {
    rawSelected = unrerankedRows(eligible, page, signals, limit);
  } else {
    const rerankGraph = fullCandidateRerankGraph(options.rerankGraph);
    const candidates = deferredRerankRows(
      eligible,
      page,
      signals,
      !preservesPhysicalOrder(rerankGraph, eligible.length),
      text,
    );
    const chosen = await chooseHybrid(
      candidates,
      text,
      limit,
      rerankGraph,
      budget,
      options.evaluationTrace,
      vocabulary,
      queryVector,
      page,
      feedbackVectors,
      vectorSoa,
    );
    const selectedById = indexChosenRows(eligible, chosen, (row) => row.id);
    rawSelected = chosen.map((row) => ({
      memory: selectedById.get(row.id)!,
      ...selectedScore(row, budget),
    }));
  }
  const selected = lexicalOnly
    ? filterLexicalUnmatched(rawSelected, signals, eligible)
    : rawSelected;
  const hydrated = loadHydratedMemoryMap(
    page,
    selected.map((row) => row.memory.id),
  );
  const scores = new Map(selected.map((row) => [row.memory.id, row]));
  return hydrateCandidates(
    port,
    selected.map(({ memory }) => ({
      kind: "memory",
      value: hydrated?.get(memory.id) ?? memory,
    })),
    options,
    false,
    (rows) =>
      attachHybridScores(
        rows.map((row) => ({ ...row, ...scores.get(row.memory.id)!, memory: row.memory })),
        signals,
        text,
      ),
    hydrated ? undefined : eligible,
  );
}

function isSemanticHypergraphNode(node: ComputeGraphSpec["nodes"][number]): boolean {
  const raw = node.params?.smoothHypergraph;
  if (!raw || typeof raw !== "object") return false;
  const mode = (raw as { mode?: unknown }).mode;
  return (
    mode === "semantic" ||
    mode === "semantic_entity" ||
    mode === "kda_2step" ||
    mode === "kda_ortho_2step" ||
    mode === "kda_tree" ||
    mode === "bidir_tail" ||
    mode === "bidir_tail_gated" ||
    mode === "bidir_tail_constrained" ||
    mode === "bidir_cross" ||
    mode === "bidir_cross_margin"
  );
}

function isMapRequiredSemanticNode(node: ComputeGraphSpec["nodes"][number]): boolean {
  const raw = node.params?.smoothHypergraph;
  if (!raw || typeof raw !== "object") return false;
  const mode = (raw as { mode?: unknown }).mode;
  return (
    mode === "semantic" ||
    mode === "semantic_entity" ||
    mode === "kda_2step" ||
    mode === "kda_ortho_2step" ||
    mode === "kda_tree" ||
    mode === "bidir_tail" ||
    mode === "bidir_tail_gated"
  );
}

function usesMapFeedback(options: MemoryQueryOptions): boolean {
  if (!options.rerankGraph) return false;
  return options.rerankGraph.nodes.some(
    (n) =>
      n.op === "feedback_direction" ||
      (n.op === "converged_rerank" && n.params?.feedback === true) ||
      ((n.op === "converged_rerank" || n.op === "converged_responses") &&
        isMapRequiredSemanticNode(n)),
  );
}

function usesFeedback(options: MemoryQueryOptions) {
  return (
    options.rerankGraph &&
    options.rerankGraph.nodes.some(
      (n) =>
        n.op === "feedback_direction" ||
        (n.op === "converged_rerank" && n.params?.feedback === true) ||
        ((n.op === "converged_rerank" || n.op === "converged_responses") &&
          isSemanticHypergraphNode(n)),
    )
  );
}

function readFeedbackVectors(
  port: MemorySnapshotPort,
  page: MemoryHybridPage,
  options: MemoryQueryOptions,
  semantic: MemoryVectorQuery | undefined,
  ids: Iterable<string>,
) {
  if (!semantic || !usesFeedback(options)) return;
  if ((page.vectorSoa || (page.datafusionVectors && page.whiteScores)) && !usesMapFeedback(options))
    return;
  const vectors = page.datafusionVectors
    ? page.datafusionVectors.getVectorsByIds([...ids])
    : (page.primaryVectors ??
      port.vectorEmbeddings?.([...ids], semantic.indexId, semantic.vector.length));
  if (vectors) options.evaluationTrace?.count?.("feedbackVectorRows", vectors.size);
  return vectors;
}

function evaluateHybridPage(
  port: MemorySnapshotPort,
  page: MemoryHybridPage,
  text: string,
  options: MemoryQueryOptions,
  limit: number,
  params: Readonly<Record<string, unknown>> = {},
  semantic?: MemoryVectorQuery,
): Promise<MemorySearchResult[]> {
  const lexicalOnly = !semantic && !page.independentMatch;
  if (lexicalOnly && !page.candidates.some((candidate) => candidate.bm25 > 0)) {
    return Promise.resolve([]);
  }
  const budget: ResponseBudget | undefined =
    typeof params.characterBudget === "number"
      ? {
          characters: params.characterBudget,
          exponent: lengthExponent(params),
          objective:
            params.setObjective === "mmr" || params.setObjective === "expected-coverage"
              ? params.setObjective
              : undefined,
          penalty: typeof params.budgetPenalty === "number" ? params.budgetPenalty : 0,
          backfill: params.budgetBackfill === true,
        }
      : undefined;
  const vocabulary = params.cacheVocabulary === true ? port.retrievalVocabulary : undefined;
  const queryVector = semantic?.vector ? Float32Array.from(semantic.vector) : undefined;
  if (canUseColumnarDeferred(page, options, budget, lexicalOnly, params)) {
    const feedbackIds = resolveColumnarFeedbackIds(page, options, semantic);
    const feedbackVectors = readFeedbackVectors(port, page, options, semantic, feedbackIds);
    return evaluateDeferredColumnar(
      port,
      page,
      text,
      options,
      limit,
      budget,
      vocabulary,
      feedbackVectors,
      queryVector,
    );
  }
  const signals = blendAdjacentRoleSwitchSignals(page, indexHybridSignals(page));
  if (page.exhaustive && params.deferredNodes === true) {
    const feedbackVectors = readFeedbackVectors(port, page, options, semantic, signals.keys());
    return evaluateDeferredNodes(
      port,
      page,
      signals,
      text,
      options,
      limit,
      budget,
      vocabulary,
      feedbackVectors,
      queryVector,
      page.vectorSoa,
      lexicalOnly,
    );
  }
  return hydrateCandidates(
    port,
    page.candidates.map(({ entity }) => entity),
    options,
    false,
    async (candidates) => {
      const ranked = rankHybridResponses(
        candidates,
        signals,
        page.globalVectorMoments,
        page.globalLexicalMoments,
      );
      const rawSelected =
        options.evidenceShortlist && !budget
          ? evidenceShortlist(ranked, page.vectorIds, page.lexicalIds, limit)
          : await selectStandardHybrid(
              ranked,
              text,
              limit,
              page.exhaustive ? fullCandidateRerankGraph(options.rerankGraph) : options.rerankGraph,
              signals,
              budget,
              options.evaluationTrace,
              vocabulary,
              queryVector,
            );
      const selected = lexicalOnly
        ? filterLexicalUnmatched(
            rawSelected,
            signals,
            ranked.map((row) => row.memory),
          )
        : rawSelected;
      const hydrated = loadHydratedMemoryMap(
        page,
        selected.map((row) => row.memory.id),
      );
      const restored = hydrated
        ? selected.map((row) => ({ ...row, memory: hydrated.get(row.memory.id) ?? row.memory }))
        : selected;
      return attachHybridScores(restored, signals, text);
    },
  );
}

export interface SearchResponsePlan {
  readonly channels?: MemoryResponseChannels;
  readonly termPostings?: boolean;
  readonly rawScores?: boolean;
  readonly characterBudget?: number;
  readonly lengthExponent?: number;
  readonly deferredNodes?: boolean;
  readonly cacheVocabulary?: boolean;
  readonly vectorRead?: SnapshotResponseExecution["vectorRead"];
  readonly setObjective?: "expected-coverage" | "mmr";
  readonly budgetPenalty?: number;
  readonly budgetBackfill?: boolean;
}

function readSnapshotExecution(
  params: Readonly<Record<string, unknown>>,
  trace: SnapshotResponseExecution["trace"],
): SnapshotResponseExecution {
  return {
    borrowFrozenRecords: true,
    vectorRead:
      params.vectorRead === "eligible-scan" || params.vectorRead === "cached-exact"
        ? params.vectorRead
        : undefined,
    ...(params.termPostings === true ? { termPostings: true } : {}),
    trace,
  };
}

function isIndependentChannel(value: unknown): value is Exclude<MemoryResponseChannels, "hybrid"> {
  return value === "bm25" || value === "embedding" || value === "match" || value === "match-dense";
}

function needsDense(channels: MemoryResponseChannels) {
  return channels === "embedding" || channels === "match-dense";
}

function hybridPageReader(port: MemorySnapshotPort) {
  return port.allHybridCandidatesAsync ?? port.allHybridCandidates;
}

function readSnapshotHybridPage(
  port: MemorySnapshotPort,
  baseQuery: AnalyzedSearchQuery["baseQuery"],
  text: string,
  semantic: MemoryVectorQuery | undefined,
  exact: RegExp | undefined,
  params: Readonly<Record<string, unknown>>,
  options: MemoryQueryOptions,
  execution: SnapshotResponseExecution,
) {
  const reader = hybridPageReader(port);
  if (!reader) return undefined;
  if (!semantic) {
    return exact ? undefined : reader({ ...baseQuery, text }, undefined, "bm25", execution);
  }
  const feedback = params.deferredNodes === true && usesFeedback(options);
  const exec = feedback ? { ...execution, retainPrimaryVectors: true } : execution;
  return reader({ ...baseQuery, text }, semantic, undefined, exec);
}

function readHybridPage(
  port: MemorySnapshotPort,
  analysis: AnalyzedSearchQuery,
  params: Readonly<Record<string, unknown>>,
): MemoryHybridPage | Promise<MemoryHybridPage> | undefined {
  const { semantic, options, text, baseQuery, exact } = analysis;
  const { channels } = params;
  const execution = readSnapshotExecution(params, options.evaluationTrace);
  if (isIndependentChannel(channels) && !exact) {
    if (!port.allHybridCandidates || (needsDense(channels) && !semantic)) {
      throw new Error(
        "The selected response plan requires an eligible SQLite snapshot and its configured channels",
      );
    }
    return port.allHybridCandidates({ ...baseQuery, text }, semantic, channels, execution);
  }
  if (semantic && semantic.mode !== "hybrid") return undefined;
  if (params.extent === "snapshot" && !options.evidenceShortlist) {
    const page = readSnapshotHybridPage(
      port,
      baseQuery,
      text,
      semantic,
      exact,
      params,
      options,
      execution,
    );
    if (page || !semantic) return page;
  }
  if (!semantic) return undefined;
  const limit = typeof params.shortlistLimit === "number" ? params.shortlistLimit : 100;
  return port.hybridCandidates?.({ ...baseQuery, text, limit }, semantic);
}

function rawRecallReason(
  bm25: number,
  vectorScore: number,
): NonNullable<SearchCandidate["recallReason"]> {
  if (vectorScore <= 0) return "lexical_match";
  return bm25 > 0 ? "hybrid_match" : "vector_match";
}

function evaluateRawResponses(
  port: MemorySnapshotPort,
  page: MemoryHybridPage,
  { options, limit }: AnalyzedSearchQuery,
  params: Readonly<Record<string, unknown>>,
): Promise<MemorySearchResult[]> {
  const signals = indexHybridSignals(page);
  return hydrateCandidates(
    port,
    page.candidates.map(({ entity }) => entity),
    options,
    false,
    (rows) => {
      const lexical = params.channels === "bm25";
      const semantic = params.channels === "embedding";
      const scores =
        lexical || semantic
          ? rows
              .map((candidate) => {
                const signal = signals.get(candidate.memory.id)!;
                return { candidate, score: lexical ? signal.bm25 : signal.recordScore };
              })
              .sort((left, right) => right.score - left.score)
          : rankLocalLogOdds(
              rows,
              ({ memory }) => {
                const { bm25, recordScore } = signals.get(memory.id)!;
                return { id: memory.id, bm25, vectorScore: recordScore };
              },
              page.globalVectorMoments,
              page.globalLexicalMoments,
            );
      const chosen =
        typeof params.characterBudget === "number"
          ? lengthAwareSelection(
              scores,
              ({ score }) => score,
              ({ candidate }) => candidate.memory.statement.length,
              params.characterBudget,
              lengthExponent(params),
              limit,
            )
          : scores.slice(0, limit);
      return chosen.map(({ candidate, score }) => {
        const { bm25, recordScore } = signals.get(candidate.memory.id)!;
        return {
          ...candidate,
          combinedScore: score,
          lexicalScore: bm25,
          vectorScore: recordScore,
          recallReason: rawRecallReason(bm25, recordScore),
        };
      });
    },
  );
}

async function semanticRecall(
  port: MemorySnapshotPort,
  text: string,
  query: MemoryEntityQuery,
  options: MemoryQueryOptions,
  semantic: MemoryVectorQuery,
  limit: number,
): Promise<MemorySearchResult[]> {
  if (!port.hasVectorIndex || !port.vectorCandidates) {
    throw new Error("This memory backend has no vector index");
  }
  if (semantic.mode === "hybrid" && port.hybridCandidates) {
    const page = port.hybridCandidates({ ...query, text, limit: 100 }, semantic);
    return evaluateHybridPage(port, page, text, options, limit);
  }
  const semanticLimit = semantic.mode === "vector" ? 512 : 256;
  const vectors = port.vectorCandidates({ ...query, limit: semanticLimit }, semantic);
  const lexical = semantic.mode === "vector" ? [] : await port.scan({ ...query, text, limit: 256 });
  const candidates = new Map(
    [...lexical, ...vectors.map((item) => item.entity)].map((entity) => [entity.value.id, entity]),
  );
  const scores = new Map(vectors.map((item) => [item.entity.value.id, item]));
  const queryText = normalize(text);
  const terms = searchTerms(queryText);
  return hydrateCandidates(port, [...candidates.values()], options, false, (projected) => {
    const ranked = projected
      .map((result): SearchCandidate => {
        const score = scores.get(result.memory.id);
        const vectorScore = score?.recordScore ?? 0;
        const triggers = recallTriggersFromStoredMarkers(result.memory.markers).join(" ");
        const lexicalScore = lexicalTextScore(
          queryText,
          `${result.memory.statement} ${result.node.canonicalName} ${result.node.summary} ${triggers}`,
          terms,
        );
        const combinedScore =
          semantic.mode === "vector" ? vectorScore : hybridScore(lexicalScore, vectorScore, 0);
        const recallReason = score
          ? lexicalScore
            ? "hybrid_match"
            : "vector_match"
          : "lexical_match";
        return { ...result, lexicalScore, vectorScore, combinedScore, recallReason };
      })
      .sort((left, right) => right.combinedScore - left.combinedScore);
    if (semantic.mode !== "hybrid" || !options.evidenceShortlist) return ranked.slice(0, limit);
    return evidenceShortlist(
      ranked,
      vectors.map((item) => item.entity.value.id),
      lexical.flatMap((item) => (item.kind === "memory" ? [item.value.id] : [])),
      limit,
    );
  });
}

function executeChannelRecall(
  port: MemorySnapshotPort,
  text: string,
  query: MemoryEntityQuery,
  options: MemoryQueryOptions,
  limit: number,
  useLexicalPushdown: boolean,
  semantic?: MemoryVectorQuery,
  exact?: RegExp,
  params: Readonly<Record<string, unknown>> = {},
): Promise<MemorySearchResult[]> {
  const selection = responseSelectionParams(options, params);
  const candidateLimit =
    typeof selection.characterBudget === "number" || options.deferResultLimit
      ? Number.MAX_SAFE_INTEGER
      : limit;
  const recall = semantic
    ? semanticRecall(port, text, query, options, semantic, candidateLimit)
    : useLexicalPushdown && !exact && port.lexicalSearchPage
      ? Promise.resolve(
          port.lexicalSearchPage({
            text,
            baseQuery: query,
            includeHistorical: options.includeHistorical,
            sourceActor: options.sourceActor,
            nodeName: options.nodeName,
            eventTimeFrom: options.eventTimeFrom,
            eventTimeTo: options.eventTimeTo,
            maxTier: options.maxTier,
            limit: candidateLimit,
            now: port.now,
          }),
        )
      : lexicalRecall(port, text, query, options, candidateLimit, exact);
  if (typeof selection.characterBudget !== "number") return recall;
  const terms = searchTerms(normalize(text));
  return recall.then((results) =>
    lengthAwareSelection(
      results,
      (result) =>
        typeof result.vectorScore === "number" && result.vectorScore > 0
          ? result.combinedScore
          : (result.lexicalScore ??
            lexicalTextScore(
              normalize(text),
              `${result.memory.statement} ${result.node.canonicalName} ${result.node.summary} ${recallTriggersFromStoredMarkers(result.memory.markers).join(" ")}`,
              terms,
            )),
      (result) => result.memory.statement.length,
      selection.characterBudget as number,
      lengthExponent(selection),
      limit,
    ),
  );
}

function lengthExponent(params: Readonly<Record<string, unknown>>) {
  return typeof params.lengthExponent === "number"
    ? params.lengthExponent
    : CONVERGED_DEFAULT_LENGTH_EXPONENT;
}

function responseLimit(options: MemoryQueryOptions, limit: number) {
  return options.deferResultLimit ? Infinity : limit;
}

function responseSelectionParams(
  options: MemoryQueryOptions,
  params: Readonly<Record<string, unknown>>,
) {
  if (options.deferResultLimit) return { ...params, characterBudget: undefined };
  const budget = options.statementBudget;
  return budget
    ? { ...params, characterBudget: budget.characters, lengthExponent: budget.lengthExponent }
    : params;
}

function mergeTemporalWindow(
  normal: readonly MemorySearchResult[],
  windowed: readonly MemorySearchResult[],
  limit: number,
  deferLimit = false,
): MemorySearchResult[] {
  if (!windowed.length) return [...normal];
  const maxNormal = normal.reduce((max, item) => Math.max(max, item.combinedScore), 0);
  const boosted = windowed.slice(0, Math.ceil(limit / 2)).map((item) => ({
    ...item,
    combinedScore: item.combinedScore + maxNormal + 1,
  }));
  const seen = new Set(boosted.map(({ memory }) => memory.id));
  const results = [...boosted, ...normal.filter(({ memory }) => !seen.has(memory.id))];
  return deferLimit ? results : results.slice(0, limit);
}

function isDueMemoryCandidate(
  entity: MemoryEntity,
  seen: ReadonlySet<string>,
  zone: string,
  today: string,
): entity is Extract<MemoryEntity, { kind: "memory" }> {
  if (entity.kind !== "memory" || seen.has(entity.value.id)) return false;
  const time = entity.value.eventTime;
  if (!time) return false;
  const anchor = new Date(time);
  if (!Number.isFinite(anchor.getTime()) || calendarDay(anchor, zone) >= today) return false;
  return futureDueDays(entity.value.statement, anchor, zone).includes(today);
}

async function scanDueTodayCandidates(
  port: MemorySnapshotPort,
  results: readonly MemorySearchResult[],
  options: MemoryQueryOptions,
  refDate: Date,
  zone: string,
  today: string,
): Promise<Extract<MemoryEntity, { kind: "memory" }>[]> {
  const seen = new Set(results.map(({ memory }) => memory.id));
  const windowFrom = new Date(refDate.getTime() - 45 * 86_400_000).toISOString();
  const windowTo = refDate.toISOString();
  const matches: Extract<MemoryEntity, { kind: "memory" }>[] = [];
  if (port.scanIndexableMemories) {
    const rows = port.scanIndexableMemories({
      kind: "memory",
      scope: options.scope,
      excludeScope: options.excludeScope,
      sessionId: options.sessionId,
      eventTimeFrom: windowFrom,
      eventTimeTo: windowTo,
      limit: 2048,
      offset: 0,
    });
    for (const entity of rows) {
      if (isDueMemoryCandidate(entity, seen, zone, today)) matches.push(entity);
    }
  } else {
    for (let page = 0; page < 4; page += 1) {
      const rows = await port.scan({
        kind: "memory",
        scope: options.scope,
        excludeScope: options.excludeScope,
        sessionId: options.sessionId,
        eventTimeFrom: windowFrom,
        eventTimeTo: windowTo,
        limit: 512,
        offset: page * 512,
      });
      for (const entity of rows) {
        if (isDueMemoryCandidate(entity, seen, zone, today)) matches.push(entity);
      }
      if (rows.length < 512) break;
    }
  }
  matches.sort(
    (a, b) =>
      (b.value.eventTime ?? "").localeCompare(a.value.eventTime ?? "") ||
      a.value.id.localeCompare(b.value.id),
  );
  return matches;
}

interface DeepTailCandidate {
  readonly entity: Extract<MemoryEntity, { kind: "memory" }>;
  readonly relation: SourceNeighbor["relation"] | "same_state";
}

function pushAdjacentTailCandidates(
  port: MemorySnapshotPort,
  anchor: MemorySearchResult,
  baseQuery: MemoryEntityQuery,
  seen: Set<string>,
  out: DeepTailCandidate[],
  maxExtra: number,
): void {
  if (!port.adjacentSources || out.length >= maxExtra) return;
  for (const neighbor of port.adjacentSources(anchor.evidence, {
    ...baseQuery,
    scope: anchor.memory.scope,
    limit: 4,
  })) {
    const id = neighbor.entity.value.id;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ entity: neighbor.entity, relation: neighbor.relation });
    if (out.length >= maxExtra) break;
  }
}

function pushSameStateTailCandidates(
  port: MemorySnapshotPort,
  anchor: MemorySearchResult,
  baseQuery: MemoryEntityQuery,
  seen: Set<string>,
  out: DeepTailCandidate[],
  maxExtra: number,
): void {
  if (!port.relationalNeighbors || !anchor.memory.stateKey || out.length >= maxExtra) return;
  for (const neighbor of port.relationalNeighbors(anchor.memory, {
    ...baseQuery,
    scope: anchor.memory.scope,
    limit: 4,
  })) {
    if (neighbor.reason !== "same_state") continue;
    const id = neighbor.entity.value.id;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ entity: neighbor.entity, relation: "same_state" });
    if (out.length >= maxExtra) break;
  }
}

function gatherDeepTailCandidates(
  port: MemorySnapshotPort,
  anchors: readonly MemorySearchResult[],
  baseQuery: MemoryEntityQuery,
  seen: Set<string>,
  maxExtra: number,
): DeepTailCandidate[] {
  const candidates: DeepTailCandidate[] = [];
  for (const anchor of anchors) {
    if (candidates.length >= maxExtra) break;
    pushAdjacentTailCandidates(port, anchor, baseQuery, seen, candidates, maxExtra);
    pushSameStateTailCandidates(port, anchor, baseQuery, seen, candidates, maxExtra);
  }
  return candidates;
}

async function collectDeepTailNeighbors(
  port: MemorySnapshotPort,
  results: readonly MemorySearchResult[],
  analysis: AnalyzedSearchQuery,
): Promise<MemorySearchResult[]> {
  if (
    analysis.semantic?.mode !== "hybrid" ||
    analysis.options.evidenceShortlist ||
    analysis.limit <= 80 ||
    !results.length ||
    (!port.adjacentSources && !port.relationalNeighbors)
  ) {
    return [...results];
  }
  const head = results.slice(0, 80);
  const maxExtra = Math.min(20, analysis.limit - head.length);
  if (maxExtra <= 0) return head;
  const seen = new Set(head.map(({ memory }) => memory.id));
  const candidates = gatherDeepTailCandidates(
    port,
    head.slice(0, 5),
    analysis.baseQuery,
    seen,
    maxExtra,
  );
  if (!candidates.length) return [...results];
  const hydrated = await hydrateCandidates(
    port,
    candidates.map(({ entity }) => entity),
    { ...analysis.options, limit: analysis.limit },
    false,
    (rows) => rows.slice(0, maxExtra),
  );
  if (!hydrated.length) return [...results];
  const relationById = new Map(
    candidates.map(({ entity, relation }) => [entity.value.id, relation]),
  );
  const tagged = hydrated.map((item) => ({
    ...item,
    neighborhood: relationById.get(item.memory.id),
  }));
  const supplement = capSupplementalTailScores(head.at(-1)?.combinedScore, tagged);
  const restBudget = Math.max(0, analysis.limit - head.length - supplement.length);
  const rest = results
    .slice(80)
    .filter(({ memory }) => !seen.has(memory.id))
    .slice(0, restBudget);
  const cappedRest = capSupplementalTailScores(
    supplement.at(-1)?.combinedScore ?? head.at(-1)?.combinedScore,
    rest,
  );
  return [...head, ...supplement, ...cappedRest];
}

function sourceSlots(out: readonly (MemorySearchResult & TailSelection)[], limit: number) {
  // Only replace ordinary rows after the last reserved pick. Earlier
  // selections must retain their prefix and their emitted scores.
  const last = out.findLastIndex((row) => row[tailPick] === true);
  return Math.min(2, Math.max(0, limit - last - 1));
}

async function collectMatchingSourceNeighbors(
  port: MemorySnapshotPort,
  results: readonly MemorySearchResult[],
  analysis: AnalyzedSearchQuery,
): Promise<MemorySearchResult[]> {
  const out = [...results];
  const { options, semantic, text, baseQuery, limit } = analysis;
  if (!options.expandSourceContext || semantic?.mode !== "hybrid") return out;
  if (!port.adjacentSources || !out.length || limit < 10) return out;
  const terms = searchTerms(normalize(text)).filter((term) => /\p{L}/u.test(term));
  const existingRanks = new Map(out.slice(1).map(({ memory }, index) => [memory.id, index + 1]));
  const slots = sourceSlots(out, limit);
  const seen = new Set(out.map(({ memory }) => memory.id));
  const matches: Array<SourceNeighbor & { overlap: number }> = [];
  for (const [anchorIndex, anchor] of out.slice(0, 2).entries()) {
    for (const neighbor of port.adjacentSources(anchor.evidence, {
      ...baseQuery,
      scope: anchor.memory.scope,
      limit: 8,
    })) {
      const { id, statement } = neighbor.entity.value;
      const existingRank = existingRanks.get(id);
      if (existingRank !== undefined) {
        const existing = out[existingRank]!;
        out[existingRank] = markRankedNeighborhood(existing, neighbor.relation);
      }
      if (seen.has(id)) continue;
      seen.add(id);
      const tokens = new Set(searchTerms(normalize(statement)));
      const overlap = terms.filter((term) => tokens.has(term)).length;
      if (overlap > 0 || anchorIndex === 0) matches.push({ ...neighbor, overlap });
    }
  }
  if (!slots) return out;
  matches.sort((a, b) => b.overlap - a.overlap);
  const relation = new Map(matches.map(({ entity, relation }) => [entity.value.id, relation]));
  const neighbors = await hydrateCandidates(
    port,
    matches.map(({ entity }) => entity),
    { ...options, limit },
    false,
    (rows) => rows.slice(0, slots),
  );
  const pivot = Math.min(out.length, limit - neighbors.length);
  const floor = out.slice(0, pivot).at(-1)?.combinedScore;
  out.splice(
    pivot,
    out.length - pivot,
    ...capSupplementalTailScores(
      floor,
      neighbors.map((result) => ({ ...result, neighborhood: relation.get(result.memory.id) })),
    ),
  );
  return out;
}

function markRankedNeighborhood(
  result: MemorySearchResult,
  relation: SourceNeighbor["relation"],
): MemorySearchResult {
  if (result.neighborhood !== undefined) return result;
  return { ...result, neighborhood: relation, rankedNeighborhood: true };
}

async function spliceDueReminders(
  port: MemorySnapshotPort,
  results: readonly MemorySearchResult[],
  analysis: AnalyzedSearchQuery,
): Promise<MemorySearchResult[]> {
  const out = [...results];
  const { options, limit } = analysis;
  if (!options.dueReminders || analysis.exact) return out;
  const reference = options.now ?? analysis.callerNow;
  const refDate = new Date(reference);
  if (!Number.isFinite(refDate.getTime())) return out;
  const zone = options.now ? referenceTimeZone(reference, refDate) : hostTimeZone(refDate);
  const today = calendarDay(refDate, zone);
  const candidates = await scanDueTodayCandidates(port, out, options, refDate, zone, today);
  if (!candidates.length) return out;
  const projected = await hydrateCandidates(port, candidates, options, false, (rows) =>
    rows.slice(0, Math.min(2, limit)),
  );
  if (!projected.length) return out;
  const tail = out.filter(isAdjacentTurnResult);
  const ranked = out.filter((item) => !isAdjacentTurnResult(item));
  const keepRanked = Math.max(0, limit - projected.length - tail.length);
  const kept = ranked.slice(0, keepRanked);
  const floor = kept.at(-1)?.combinedScore;
  const due = capSupplementalTailScores(
    floor,
    projected.map((item) => ({ ...item, neighborhood: "due_today" as const })),
  );
  return [
    ...kept,
    ...due,
    ...capSupplementalTailScores(due.at(-1)?.combinedScore ?? floor, tail),
  ].slice(0, limit);
}

async function searchIndependentTesserae(
  port: MemorySnapshotPort,
  text: string,
  options: MemoryQueryOptions,
  results: readonly MemorySearchResult[],
): Promise<TesseraHit[]> {
  const attached = await attachedTesserae(port, results);
  if (!options.findTesserae) return attached;
  const rows = await port.scan({ kind: "tessera", text, limit: 50 });
  const matches = rows.flatMap((row) => (row.kind === "tessera" ? [row.value] : []));
  const ids = [...new Set(matches.flatMap(({ memoryId }) => (memoryId ? [memoryId] : [])))];
  const owners = await port.scan({ kind: "memory", ids, sessionId: options.sessionId });
  const visible = new Set(
    owners.flatMap((row) =>
      row.kind === "memory" && searchableMemory(row.value, options, port.now) ? [row.value.id] : [],
    ),
  );
  const independent = matches
    .filter(({ memoryId }) => !memoryId || visible.has(memoryId))
    .slice(0, Math.min(options.limit ?? 8, 10))
    .map((item, rank) => ({ ...item, score: 1 / (rank + 1) }));
  return [...new Map([...attached, ...independent].map((item) => [item.id, item])).values()];
}

function restoreCandidateTail(
  head: MemorySearchResult[],
  ranked: readonly MemorySearchResult[],
): MemorySearchResult[] {
  const selected = new Set(head.map(({ memory }) => memory.id));
  return [...head, ...ranked.filter(({ memory }) => !selected.has(memory.id))];
}

function buildSearchRegistry(): ComputeRegistry<MemorySnapshotPort> {
  const registry = new ComputeRegistry<MemorySnapshotPort>();
  const readOp = (
    contract: string,
    deps: readonly ("storage_snapshot" | "clock")[] = ["storage_snapshot"],
  ) => ({
    version: "1.0.0",
    effect: "read" as const,
    contract,
    externalDeps: deps,
    cacheable: false,
    parallelSafe: false,
    resources: { execution: "async_io" as const },
  });

  registry.register(
    "analyze_search_query",
    async (inputs, port): Promise<AnalyzedSearchQuery> => {
      const req = inputs.default as EngineSearchInput;
      if (!req.text.trim()) throw new Error("Search query is required");
      const limit = searchLimit(req.options.limit);
      boundedGraphHops(req.options.graphHops);
      const eventTimeFrom = eventWindowStart(req.options.eventTimeFrom) ?? undefined;
      const eventTimeTo = eventWindowEnd(req.options.eventTimeTo) ?? undefined;
      const options = { ...req.options, eventTimeFrom, eventTimeTo };
      const callerNow = req.callerNow ?? port.now;
      let temporalWindow: { from?: string; to?: string } | undefined;
      if (!req.exact && !eventTimeFrom && !eventTimeTo) {
        const reference = options.now ?? callerNow;
        const zone = options.now ? undefined : hostTimeZone(new Date(reference));
        const temporal = queryEventWindow(req.text, reference, zone);
        if (temporal.from || temporal.to) temporalWindow = temporal;
      }
      const baseQuery: MemoryEntityQuery = {
        kind: "memory",
        nodeIds: await searchNodeIds(port, options.nodeName),
        scope: options.scope,
        excludeScope: options.excludeScope,
        sessionId: options.sessionId,
        eventTimeFrom,
        eventTimeTo,
        limit: 512,
      };
      return {
        text: req.text,
        limit,
        options,
        callerNow,
        semantic: req.semantic,
        exact: req.exact,
        temporalWindow,
        baseQuery,
      };
    },
    readOp("memory.query_analysis", ["storage_snapshot", "clock"]),
  );

  registry.register(
    "recall_primary_candidates",
    async (inputs, port, params): Promise<SearchBatchState> => {
      const analysis = inputs.default as AnalyzedSearchQuery;
      const results = await executeChannelRecall(
        port,
        analysis.text,
        analysis.baseQuery,
        analysis.options,
        analysis.limit,
        params.$loweredTarget === "sqlite_pushdown",
        analysis.semantic,
        analysis.exact,
      );
      return { results, exactMiss: Boolean(analysis.exact && !results.length) };
    },
    {
      ...readOp("memory.candidate_recall"),
      lowering: {
        target: "sqlite",
        exprKind: "relational_query",
        operation: "lexical_search_page",
      },
    },
  );

  registry.register(
    "read_hybrid_response_page",
    (inputs, port, params) => readHybridPage(port, inputs.default as AnalyzedSearchQuery, params),
    readOp("memory.candidate_recall"),
  );

  registry.register(
    "evaluate_search_response_page",
    async (inputs, port, params): Promise<SearchBatchState> => {
      const analysis = inputs.analysis as AnalyzedSearchQuery;
      const { text, options, limit, baseQuery, semantic, exact } = analysis;
      const page = inputs.page as MemoryHybridPage | undefined;
      const selection = responseSelectionParams(options, params);
      if (page && params.rawScores === true) {
        return {
          results: await evaluateRawResponses(
            port,
            page,
            { ...analysis, limit: responseLimit(options, limit) },
            selection,
          ),
          exactMiss: false,
        };
      }
      const results = page
        ? await evaluateHybridPage(
            port,
            page,
            text,
            options,
            responseLimit(options, limit),
            selection,
            analysis.semantic,
          )
        : await executeChannelRecall(
            port,
            text,
            baseQuery,
            options,
            limit,
            params.$loweredTarget === "sqlite_pushdown",
            semantic,
            exact,
            selection,
          );
      return { results, exactMiss: Boolean(exact && !results.length) };
    },
    {
      ...readOp("memory.candidate_recall"),
      lowering: {
        target: "sqlite",
        exprKind: "relational_query",
        operation: "lexical_search_page",
      },
    },
  );

  registry.register(
    "recall_temporal_window",
    async (inputs, port, params): Promise<SearchBatchState> => {
      const state = inputs.candidates as SearchBatchState;
      const analysis = inputs.analysis as AnalyzedSearchQuery;
      if (state.exactMiss || analysis.exact || !analysis.temporalWindow) return state;
      const window = {
        eventTimeFrom: analysis.temporalWindow.from,
        eventTimeTo: analysis.temporalWindow.to,
      };
      const baseQuery = { ...analysis.baseQuery, ...window };
      const options = { ...analysis.options, ...window };
      const page =
        params.extent === "snapshot" || params.shortlistLimit !== undefined
          ? await readHybridPage(port, { ...analysis, baseQuery, options }, params)
          : undefined;
      const selection = responseSelectionParams(options, params);
      const windowed = page
        ? await evaluateHybridPage(
            port,
            page,
            analysis.text,
            options,
            responseLimit(options, analysis.limit),
            selection,
            analysis.semantic,
          )
        : await executeChannelRecall(
            port,
            analysis.text,
            baseQuery,
            options,
            analysis.limit,
            params.$loweredTarget === "sqlite_pushdown",
            analysis.semantic,
          );
      return {
        exactMiss: false,
        results: mergeTemporalWindow(
          state.results,
          windowed,
          analysis.limit,
          options.deferResultLimit,
        ),
      };
    },
    {
      ...readOp("memory.candidate_recall"),
      lowering: {
        target: "sqlite",
        exprKind: "relational_query",
        operation: "lexical_search_page",
      },
    },
  );

  registry.register(
    "expand_search_neighbors",
    async (inputs, port): Promise<ExpandedSearchState> => {
      const state = inputs.candidates as SearchBatchState;
      const analysis = inputs.analysis as AnalyzedSearchQuery;
      if (state.exactMiss) return { results: [], relations: [], exactMiss: true };
      const stepOptions = { ...analysis.options, limit: analysis.limit };
      const head = stepOptions.deferResultLimit
        ? state.results.slice(0, analysis.limit)
        : state.results;
      const withDeepTail = await collectDeepTailNeighbors(port, head, analysis);
      const withTurns = await collectMatchingSourceNeighbors(port, withDeepTail, analysis);
      const withDue = await spliceDueReminders(port, withTurns, {
        ...analysis,
        options: stepOptions,
      });
      const withFollowUps = await spliceFollowUpCandidates(port, withDue, {
        ...analysis,
        options: stepOptions,
      });
      const includeLeaves = Boolean(stepOptions.expandLeafContext || stepOptions.graphHops);
      const seeds = includeLeaves
        ? withFollowUps.slice(0, MAX_LEAF_CONTEXT_RESULTS).map(({ memory }) => memory.id)
        : [];
      const relations = await expandNodeHops(port, withFollowUps, stepOptions);
      const budget = Math.min(MAX_LEAF_CONTEXT_RESULTS, stepOptions.limit - withFollowUps.length);
      if (includeLeaves) {
        await appendLeafPeers(port, withFollowUps, seeds, analysis.baseQuery, stepOptions, budget);
      }
      const associativeCues = await expandTierThreeAssociativeCues(port, analysis, withFollowUps);
      return {
        results: stepOptions.deferResultLimit
          ? restoreCandidateTail(withFollowUps, state.results)
          : withFollowUps,
        relations,
        exactMiss: false,
        ...(associativeCues.length ? { associativeCues } : {}),
      };
    },
    readOp("memory.neighborhood_expand"),
  );

  registry.register(
    "assemble_search_context",
    async (inputs, port, params): Promise<MemoryContext> => {
      const expanded = inputs.expanded as ExpandedSearchState | ExpandedAssociativeState;
      const analysis = inputs.analysis as AnalyzedSearchQuery;
      if (expanded.exactMiss) {
        return { results: [], relations: [], retrieval: { mode: "lexical", degraded: false } };
      }
      const stepOptions = { ...analysis.options, limit: analysis.limit };
      const results = expanded.results;
      const tesserae = await searchIndependentTesserae(port, analysis.text, stepOptions, results);
      return {
        results,
        relations: expanded.relations ?? [],
        chainEdges: projectResultChains(port, results, stepOptions.sessionId),
        retrieval: {
          mode:
            params.channels === "bm25" || params.channels === "match" || !analysis.semantic
              ? "lexical"
              : "hybrid",
          degraded: false,
        },
        ...(tesserae.length ? { tesserae } : {}),
        ...(expanded.associative ? { associative: expanded.associative } : {}),
        ...(expanded.associativeCues?.length ? { associativeCues: expanded.associativeCues } : {}),
      };
    },
    readOp("memory.context_assemble"),
  );

  registerAssociativeSearchOperators(registry);

  return registry;
}

export const ENGINE_SEARCH_REGISTRY = buildSearchRegistry();

export const DEFAULT_ENGINE_SEARCH_GRAPH: ComputeGraphSpec = {
  id: "engine-production-search-v1",
  nodes: [
    { id: "analyze", op: "analyze_search_query", contract: "memory.query_analysis" },
    { id: "recall", op: "recall_primary_candidates", contract: "memory.candidate_recall" },
    { id: "temporal", op: "recall_temporal_window", contract: "memory.candidate_recall" },
    { id: "expand", op: "expand_search_neighbors", contract: "memory.neighborhood_expand" },
    { id: "assemble", op: "assemble_search_context", contract: "memory.context_assemble" },
  ],
  edges: [
    { from: INPUT_NODE_ID, to: "analyze" },
    { from: "analyze", to: "recall" },
    { from: "recall", to: "temporal", port: "candidates" },
    { from: "analyze", to: "temporal", port: "analysis" },
    { from: "temporal", to: "expand", port: "candidates" },
    { from: "analyze", to: "expand", port: "analysis" },
    { from: "expand", to: "assemble", port: "expanded" },
    { from: "analyze", to: "assemble", port: "analysis" },
  ],
  output: "assemble",
};

function responsePlanSuffix(response: SearchResponsePlan): string {
  const channels =
    response.channels || response.rawScores
      ? `-${response.channels ?? "hybrid"}-${response.rawScores ? "raw" : "evaluated"}`
      : "";
  const budget =
    response.characterBudget === undefined
      ? ""
      : `-budget-${response.characterBudget}-length-${response.lengthExponent ?? CONVERGED_DEFAULT_LENGTH_EXPONENT}`;
  const set = response.setObjective
    ? `-${response.setObjective}-${response.budgetPenalty ?? 0}-${Number(response.budgetBackfill ?? false)}`
    : "";
  return (
    channels +
    (response.termPostings ? "-postings" : "") +
    budget +
    set +
    (response.vectorRead === "cached-exact"
      ? "-cached-exact"
      : response.vectorRead
        ? "-scan"
        : "") +
    (response.deferredNodes ? "-deferred" : "") +
    (response.cacheVocabulary ? "-vocabulary" : "")
  );
}

function validateMatchPlan(response: SearchResponsePlan) {
  const match = response.channels === "match" || response.channels === "match-dense";
  if (match && (!response.deferredNodes || response.rawScores)) {
    throw new RangeError("Match responses require deferred graph evaluation");
  }
  if (response.termPostings && !match)
    throw new RangeError("Term postings require a match response channel");
}

function validateResponsePlan(extent: "snapshot" | "shortlist", response: SearchResponsePlan) {
  const { channels, rawScores, characterBudget, lengthExponent } = response;
  validateMatchPlan(response);
  if (extent === "shortlist" && channels && channels !== "hybrid") {
    throw new RangeError("Independent response channels require the full snapshot reader");
  }
  if (
    characterBudget !== undefined &&
    (!Number.isSafeInteger(characterBudget) ||
      characterBudget < 1 ||
      (rawScores && response.setObjective !== undefined))
  ) {
    throw new RangeError("A positive character budget must use a compatible selection objective");
  }
  if (lengthExponent !== undefined && (!Number.isFinite(lengthExponent) || lengthExponent < 0)) {
    throw new RangeError("Length exponent must be finite and nonnegative");
  }
}

/** Bind the same evaluator to different physical hybrid response sources. */
export function createUnifiedSearchGraph(
  extent: "snapshot" | "shortlist",
  shortlistLimit?: number,
  response: SearchResponsePlan = {},
): ComputeGraphSpec {
  if (
    shortlistLimit !== undefined &&
    (!Number.isSafeInteger(shortlistLimit) || shortlistLimit < 1)
  ) {
    throw new RangeError("Shortlist limit must be a positive integer");
  }
  validateResponsePlan(extent, response);
  const base = DEFAULT_ENGINE_SEARCH_GRAPH;
  const width = shortlistLimit === undefined ? "" : "-width-" + shortlistLimit;
  const params =
    shortlistLimit === undefined
      ? { extent, ...response }
      : { extent, shortlistLimit, ...response };
  const directAssembly = Boolean(response.rawScores || response.characterBudget !== undefined);
  const assembleFrom = directAssembly ? "recall" : "expand";
  return {
    ...base,
    id: `engine-unified-search-${extent}${width}${responsePlanSuffix(response)}-v1`,
    nodes: [
      ...base.nodes
        .filter(
          ({ id }) => id !== "recall" && id !== "temporal" && (!directAssembly || id !== "expand"),
        )
        .map((node) =>
          node.id === "assemble" && response.channels
            ? { ...node, params: { channels: response.channels } }
            : node,
        ),
      {
        id: "read",
        op: "read_hybrid_response_page",
        contract: "memory.candidate_recall",
        params,
      },
      {
        id: "recall",
        op: "evaluate_search_response_page",
        contract: "memory.candidate_recall",
        params: { ...response },
      },
      ...(directAssembly
        ? []
        : [
            {
              id: "temporal",
              op: "recall_temporal_window",
              contract: "memory.candidate_recall",
              params,
            },
          ]),
    ],
    edges: [
      ...base.edges.filter(
        ({ to, port }) =>
          to !== "recall" &&
          (to !== "assemble" || port !== "expanded") &&
          (!directAssembly || (to !== "temporal" && to !== "expand")),
      ),
      { from: assembleFrom, to: "assemble", port: "expanded" },
      { from: "analyze", to: "read" },
      { from: "read", to: "recall", port: "page" },
      { from: "analyze", to: "recall", port: "analysis" },
    ],
  };
}

export const UNIFIED_CONVERGED_SEARCH_GRAPH = createUnifiedSearchGraph("snapshot", undefined, {
  deferredNodes: true,
});

export const PRODUCTION_ENGINE_SEARCH_GRAPH = UNIFIED_CONVERGED_SEARCH_GRAPH;

/** Execute the production MemoryEngine search ComputeGraph against a narrow snapshot port. */
export function executeEngineSearchGraph(
  input: EngineSearchInput,
  port: MemorySnapshotPort,
  spec: ComputeGraphSpec = PRODUCTION_ENGINE_SEARCH_GRAPH,
  registry: ComputeRegistry<MemorySnapshotPort> = ENGINE_SEARCH_REGISTRY,
  memo?: ComputeMemoCache,
  planOptions?: PhysicalPlanOptions,
): Promise<MemoryContext> {
  const trace = input.options.evaluationTrace;
  const profile = trace && traceGraphExecution(trace);
  const result = executeComputeGraph<EngineSearchInput, MemoryContext, MemorySnapshotPort>(
    spec,
    registry,
    input,
    port,
    memo,
    {
      backendTarget: port.hasRelationalPushdown ? "sqlite" : "portable",
      ...planOptions,
    },
    profile?.diagnostics,
    input.options.signal ? { signal: input.options.signal } : undefined,
  );
  return profile ? result.finally(profile.report) : result;
}
