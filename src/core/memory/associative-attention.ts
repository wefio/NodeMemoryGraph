import {
  ComputeRegistry,
  INPUT_NODE_ID,
  type ComputeGraphSpec,
} from "../../compute/compute-graph.ts";
import { normalize } from "../memory-normalization.ts";
import { computeQppComponents, qppCandidates } from "../../scheduler/orchestration/qpp.ts";
import { searchTerms } from "../store/search-ranking.ts";
import type {
  ActiveGraphSelection,
  AssociativeCueItem,
  AssociativeInfoClass,
  EdgePathStep,
  MemoryNode,
  MemoryRecord,
  MemoryRelationRecord,
  MemorySearchResult,
} from "../types.ts";
import type { MemoryEntity } from "../../backends/backend.ts";
import { cosineSimilarity } from "../../compute/vector.ts";
import {
  buildAssociativeSubgraph,
  clamp01,
  fetchSubgraphSnapshotRows,
  hashTextVector,
  mergeAssociativeParams,
  normalizeUnitVector,
  type AnalyzedQueryLike,
  type AssociativeGraphEdge,
  type AssociativeGraphNode,
  type AssociativePropagationOutput,
  type AssociativeQueryLink,
  type AssociativeSubgraph,
  type SearchBatchLike,
} from "./associative-activation.ts";
import {
  attachEvidenceToCandidates,
  hydrateCandidates,
  inEventWindow,
  type MemoryQueryOptions,
  type MemorySnapshotPort,
} from "./hydration.ts";
import { searchableMemory, unboundMemoryNode } from "./model.ts";

export const ATTENTION_ACTION_TYPES = [
  "stop",
  "disclose_local",
  "propagate_topology",
  "expand_post_read",
] as const;

export type AttentionStepAction = (typeof ATTENTION_ACTION_TYPES)[number];

export type AttentionBudgetRegime = "fixed_total_budget" | "extra_supplement_budget";

export interface ConflictStalenessLedger {
  readonly supersededIds: ReadonlySet<string>;
  readonly contradictedIds: ReadonlySet<string>;
  readonly exceptionParentIds: ReadonlyMap<string, readonly string[]>;
  readonly staleIds: ReadonlySet<string>;
}

export interface ActiveAttentionClue {
  readonly memoryId: string;
  readonly weight: number;
  readonly hashVector: Float32Array;
  readonly denseVector?: Float32Array;
  readonly terms: ReadonlySet<string>;
  readonly fromOpenedRead: boolean;
}

export interface ActiveAttentionState {
  readonly queryText: string;
  readonly queryHashVector: Float32Array;
  readonly queryDenseVector?: Float32Array;
  readonly stateHashVector: Float32Array;
  readonly stateDenseVector?: Float32Array;
  readonly clues: readonly ActiveAttentionClue[];
  readonly activeIds: ReadonlySet<string>;
  readonly primaryIds: ReadonlySet<string>;
  readonly openedIds: ReadonlySet<string>;
  readonly seenTerms: ReadonlySet<string>;
  readonly conflicts: ConflictStalenessLedger;
}

export interface AttentionCandidateSupport {
  readonly memoryId: string;
  readonly seedScore: number;
  readonly ruleSupport: number;
  readonly vectorSupport: number;
  readonly conjunctiveSupport: number;
  readonly multiRoundFlow: number;
  readonly postReadSupport: number;
  readonly actionableKind: number;
  readonly conflictStaleRisk: number;
  readonly lexicalGap: number;
  readonly hubPenalty: number;
  readonly totalScore: number;
  readonly hop: number;
  readonly infoClass: AssociativeInfoClass;
  readonly path: EdgePathStep[];
}

export interface NaturalReadCue {
  readonly text: string;
  readonly normalized: string;
  readonly kind: "error_code" | "flag" | "identifier" | "technical_phrase";
  readonly specificity: number;
  readonly sourceMemoryId: string;
}

export interface AttentionObservation {
  readonly primaryTop1: number;
  readonly primaryNqc: number;
  readonly topCandScore: number;
  readonly topCandMargin: number;
  readonly conjunctiveSupport: number;
  readonly novelCueStrength: number;
  readonly unqueriedCueRatio: number;
  readonly actionableKindScore: number;
  readonly conflictStaleRisk: number;
  readonly lowLexicalBridgeScore: number;
  readonly budgetRemainingRatio: number;
  readonly gainDecayRatio: number;
}

export const ATTENTION_OBS_DIM = 12;
export const ATTENTION_CAND_FEAT_DIM = 10;

export interface LearnedAttentionPolicyLike {
  readonly id: string;
  scoreCandidate(features: readonly number[]): number;
  predictStepValues(obsVector: readonly number[]): Record<AttentionStepAction, number>;
}

export interface AttentionPropagationConfig {
  readonly includeRuleOneHop?: boolean;
  readonly includeVectorSupplement?: boolean;
  readonly fullStateAggregation?: boolean;
  readonly conjunctiveSynergy?: boolean;
  readonly conflictGate?: boolean;
  readonly maxRounds?: number;
  readonly postReadExpand?: boolean;
  readonly activationThreshold?: number;
  readonly controller?: LearnedAttentionPolicyLike;
}

export interface AttentionDisclosureOptions {
  readonly regime: AttentionBudgetRegime;
  readonly totalBudgetChars?: number;
  readonly minPrimaryFloorChars?: number;
  readonly primaryBudgetChars?: number;
  readonly extraBudgetChars?: number;
  readonly cueCodePoints?: number;
  readonly activationThreshold?: number;
}

export interface PackedAttentionDisclosure {
  readonly regime: AttentionBudgetRegime;
  readonly primary: readonly MemorySearchResult[];
  readonly cues: readonly AssociativeCueItem[];
  readonly primaryRenderedChars: number;
  readonly cueRenderedChars: number;
  readonly totalRenderedChars: number;
  readonly suppressedIds: readonly string[];
  readonly outsideInitialPoolIds: readonly string[];
  readonly activatedActionableIds: readonly string[];
}

const STOP_CUE_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "when",
  "under",
  "only",
  "using",
  "check",
  "verify",
  "run",
  "set",
  "note",
  "log",
  "issue",
  "worker",
  "service",
  "system",
  "config",
  "status",
  "default",
  "current",
  "before",
  "after",
  "should",
  "must",
]);

function isExpiredMemory(memory: MemoryRecord, nowMs: number): boolean {
  if (memory.status !== "active") return true;
  if (memory.markers.some((m) => m.kind === "forget")) return true;
  const deadline = memory.expiresAt ?? memory.validUntil;
  if (!deadline) return false;
  const ms = Date.parse(deadline);
  return Number.isFinite(ms) && ms < nowMs;
}

/** Build a non-mutating conflict and staleness ledger across active and candidate memories. */
export function buildConflictStalenessLedger(
  memories: readonly MemoryRecord[],
  memoryRelations: readonly MemoryRelationRecord[],
  nowMs: number,
): ConflictStalenessLedger {
  const staleIds = new Set<string>();
  const supersededIds = new Set<string>();
  const contradictedIds = new Set<string>();
  const exceptionParentIds = new Map<string, string[]>();
  const byId = new Map(memories.map((m) => [m.id, m]));
  for (const memory of memories) {
    if (isExpiredMemory(memory, nowMs)) staleIds.add(memory.id);
  }
  for (const rel of memoryRelations) {
    if (rel.status !== "consolidated") continue;
    const src = rel.sourceKind === "memory" ? byId.get(rel.sourceId) : undefined;
    const tgtId = rel.targetId;
    const srcId = rel.sourceId;
    if (rel.relationType === "supersedes" && (!src || !staleIds.has(src.id))) {
      supersededIds.add(tgtId);
      staleIds.add(tgtId);
    } else if (rel.relationType === "contradicts") {
      contradictedIds.add(srcId);
      contradictedIds.add(tgtId);
    } else if (rel.relationType === "exception_to") {
      const list = exceptionParentIds.get(tgtId) ?? [];
      list.push(srcId);
      exceptionParentIds.set(tgtId, list);
    }
  }
  return { supersededIds, contradictedIds, exceptionParentIds, staleIds };
}

function addWeightedVector(
  accum: Float32Array,
  vec: Float32Array | undefined,
  weight: number,
): void {
  if (!vec || vec.length !== accum.length || weight <= 0) return;
  for (let i = 0; i < accum.length; i += 1) accum[i] = accum[i]! + vec[i]! * weight;
}

function collectNormalizedTerms(text: string): Set<string> {
  const out = new Set<string>();
  for (const term of searchTerms(normalize(text))) {
    if (term.length >= 2) out.add(term);
  }
  return out;
}

function fullMemoryText(hit: MemorySearchResult): string {
  return [hit.memory.statement, ...hit.evidenceRecords.map((ev) => ev.content)].join(" ");
}

function buildCluesFromHits(
  sourceHits: readonly MemorySearchResult[],
  openedIds: ReadonlySet<string>,
  conflicts: ConflictStalenessLedger,
  denseVectorsById?: ReadonlyMap<string, Float32Array>,
): ActiveAttentionClue[] {
  const clueMap = new Map<string, ActiveAttentionClue>();
  for (const hit of sourceHits) {
    const id = hit.memory.id;
    const isOpened = openedIds.has(id);
    const text = isOpened ? fullMemoryText(hit) : hit.memory.statement;
    const staleScale = conflicts.staleIds.has(id) ? 0.2 : 1;
    const weight = (isOpened ? 1.0 : clamp01(0.45 + 0.45 * hit.combinedScore)) * staleScale;
    const rawDense = denseVectorsById?.get(id);
    clueMap.set(id, {
      memoryId: id,
      weight,
      hashVector: hashTextVector(text),
      ...(rawDense ? { denseVector: normalizeUnitVector(rawDense) } : {}),
      terms: collectNormalizedTerms(text),
      fromOpenedRead: isOpened,
    });
  }
  return [...clueMap.values()];
}

function accumulateStateVectors(
  queryText: string,
  queryHashVector: Float32Array,
  queryDenseVector: Float32Array | undefined,
  clues: readonly ActiveAttentionClue[],
) {
  const stateHashAccum = Float32Array.from(queryHashVector);
  const denseDim =
    queryDenseVector?.length ?? clues.find((c) => c.denseVector)?.denseVector?.length;
  const stateDenseAccum = denseDim ? new Float32Array(denseDim) : undefined;
  if (stateDenseAccum && queryDenseVector)
    addWeightedVector(stateDenseAccum, queryDenseVector, 1.0);
  const seenTerms = collectNormalizedTerms(queryText);
  for (const clue of clues) {
    addWeightedVector(stateHashAccum, clue.hashVector, clue.weight);
    if (stateDenseAccum) addWeightedVector(stateDenseAccum, clue.denseVector, clue.weight);
    for (const term of clue.terms) seenTerms.add(term);
  }
  return {
    stateHashVector: normalizeUnitVector(stateHashAccum),
    ...(stateDenseAccum ? { stateDenseVector: normalizeUnitVector(stateDenseAccum) } : {}),
    seenTerms,
  };
}

/** Aggregate query, primary previews, and opened exact reads into one active attention state. */
export function aggregateActiveAttentionState(input: {
  readonly queryText: string;
  readonly queryDenseVector?: Float32Array;
  readonly primaryResults: readonly MemorySearchResult[];
  readonly openedResults: readonly MemorySearchResult[];
  readonly memories: readonly MemoryRecord[];
  readonly memoryRelations: readonly MemoryRelationRecord[];
  readonly denseVectorsById?: ReadonlyMap<string, Float32Array>;
  readonly nowMs: number;
  readonly fullStateAggregation?: boolean;
}): ActiveAttentionState {
  const queryHashVector = hashTextVector(input.queryText);
  const queryDenseVector = input.queryDenseVector
    ? normalizeUnitVector(input.queryDenseVector)
    : undefined;
  const openedIds = new Set(input.openedResults.map((r) => r.memory.id));
  const primaryIds = new Set(input.primaryResults.map((r) => r.memory.id));
  const conflicts = buildConflictStalenessLedger(
    input.memories,
    input.memoryRelations,
    input.nowMs,
  );
  const sourceHits =
    (input.fullStateAggregation ?? true)
      ? [...input.primaryResults, ...input.openedResults]
      : input.primaryResults.slice(0, 1);
  const clues = buildCluesFromHits(sourceHits, openedIds, conflicts, input.denseVectorsById);
  const vecState = accumulateStateVectors(
    input.queryText,
    queryHashVector,
    queryDenseVector,
    clues,
  );
  return {
    queryText: input.queryText,
    queryHashVector,
    ...(queryDenseVector ? { queryDenseVector } : {}),
    ...vecState,
    clues,
    activeIds: new Set(clues.map((c) => c.memoryId)),
    primaryIds,
    openedIds,
    conflicts,
  };
}

function clueNodeSimilarity(clue: ActiveAttentionClue, node: AssociativeGraphNode): number {
  if (clue.denseVector && node.denseVector && clue.denseVector.length === node.denseVector.length) {
    return clamp01(cosineSimilarity(clue.denseVector, node.denseVector));
  }
  return Math.max(0, (cosineSimilarity(clue.hashVector, node.hashVector) - 0.25) / 0.75);
}

function cluePairCosine(a: ActiveAttentionClue, b: ActiveAttentionClue): number {
  if (a.denseVector && b.denseVector && a.denseVector.length === b.denseVector.length) {
    return Math.max(0, cosineSimilarity(a.denseVector, b.denseVector));
  }
  return Math.max(0, cosineSimilarity(a.hashVector, b.hashVector));
}

function edgeConductiveWeightMap(subgraph: AssociativeSubgraph): Map<string, number> {
  const weights = new Map<string, number>();
  for (const edge of subgraph.edges) {
    if (edge.channel !== "conductive") continue;
    const key = `${edge.sourceMemoryId}->${edge.targetMemoryId}`;
    const rawEff = edge.weight / Math.max(1, edge.fanDilution);
    // Inferred co-node / knn / sequential links are softer than explicit causal/dependency/query edges.
    const channelScale =
      edge.relationType === "shared_concept" ||
      edge.relationType === "sequential" ||
      edge.relationType === "semantic_knn"
        ? 0.35
        : 1.0;
    const eff = rawEff * channelScale;
    weights.set(key, Math.max(weights.get(key) ?? 0, eff));
    if (edge.relationType === "same_state") {
      const rev = `${edge.targetMemoryId}->${edge.sourceMemoryId}`;
      weights.set(rev, Math.max(weights.get(rev) ?? 0, eff));
    }
  }
  return weights;
}

/** Generate candidate memories from explicit 1-hop graph relations and/or dense/hash vector similarity. */
export function generateAttentionCandidates(
  subgraph: AssociativeSubgraph,
  state: ActiveAttentionState,
  options: {
    readonly includeRuleOneHop: boolean;
    readonly includeVectorSupplement: boolean;
    readonly maxCandidates?: number;
  },
): {
  readonly candidateIds: readonly string[];
  readonly edgeWeights: ReadonlyMap<string, number>;
} {
  const edgeWeights = edgeConductiveWeightMap(subgraph);
  const scored: Array<{ id: string; score: number }> = [];
  for (const node of subgraph.nodes) {
    if (state.activeIds.has(node.memory.id)) continue;
    const rule = options.includeRuleOneHop ? singleRuleSupport(state, node, edgeWeights) : 0;
    const vec = options.includeVectorSupplement ? candidateVectorSupport(state, node) : 0;
    const score = Math.max(rule, vec * 0.9);
    if (score > 0.05) scored.push({ id: node.memory.id, score });
  }
  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const limit = Math.max(1, options.maxCandidates ?? 24);
  return {
    candidateIds: scored.slice(0, limit).map((row) => row.id),
    edgeWeights,
  };
}

/**
 * Measure conjunctive multi-memory synergy without explicit AND triggers:
 * two non-redundant active memories must each lend independent rule/semantic support.
 */
export function computeConjunctiveSynergy(
  state: ActiveAttentionState,
  candidate: AssociativeGraphNode,
  edgeWeights: ReadonlyMap<string, number>,
): { synergy: number; activeSupports: number; maxClueSupport: number } {
  const eligibleClues = state.clues.filter((clue) => clue.weight >= 0.52);
  if (eligibleClues.length < 2) {
    const first = eligibleClues[0] ?? state.clues[0];
    const single = first
      ? Math.max(
          edgeWeights.get(`${first.memoryId}->${candidate.memory.id}`) ?? 0,
          clueNodeSimilarity(first, candidate) * 0.85,
        ) * first.weight
      : 0;
    return { synergy: 0, activeSupports: single >= 0.36 ? 1 : 0, maxClueSupport: single };
  }
  const perClue = eligibleClues.map((clue) => {
    const graphW = edgeWeights.get(`${clue.memoryId}->${candidate.memory.id}`) ?? 0;
    const semW = clueNodeSimilarity(clue, candidate);
    const support =
      clamp01(Math.max(graphW, semW * 0.82, 0.65 * graphW + 0.35 * semW)) * clue.weight;
    return { clue, support };
  });
  const active = perClue.filter((entry) => entry.support >= 0.36);
  let maxClueSupport = 0;
  for (const entry of perClue) maxClueSupport = Math.max(maxClueSupport, entry.support);
  if (active.length < 2) {
    return { synergy: 0, activeSupports: active.length, maxClueSupport };
  }
  let pairSum = 0;
  for (let i = 0; i < active.length; i += 1) {
    for (let j = i + 1; j < active.length; j += 1) {
      const sim = cluePairCosine(active[i]!.clue, active[j]!.clue);
      const independence = clamp01(1 - sim / 0.78);
      pairSum += independence * Math.min(active[i]!.support, active[j]!.support);
    }
  }
  const synergy = clamp01(1 - Math.exp(-2.2 * pairSum));
  return { synergy, activeSupports: active.length, maxClueSupport };
}

function classifyCuePattern(token: string): {
  kind: NaturalReadCue["kind"];
  specificity: number;
} {
  if (/^[A-Z][A-Z0-9]{1,}(?:_[A-Z0-9]{2,})+$/u.test(token)) {
    return { kind: "error_code", specificity: 1.0 };
  }
  if (/^--[a-z][a-z0-9-]{2,}$/u.test(token)) {
    return { kind: "flag", specificity: 0.95 };
  }
  if (/[_.]/u.test(token) || /^(?:[a-z0-9]+-){2,}[a-z0-9]+$/u.test(token)) {
    return { kind: "identifier", specificity: 0.85 };
  }
  return { kind: "technical_phrase", specificity: 0.55 };
}

function extractTechnicalTokensFromText(
  text: string,
  seenTerms: ReadonlySet<string>,
  sourceMemoryId: string,
): NaturalReadCue[] {
  const cues: NaturalReadCue[] = [];
  const patterns = [
    /\b[A-Z][A-Z0-9]{1,}(?:_[A-Z0-9]{2,})+\b/gu,
    /(?<![A-Za-z0-9-])--[a-z][a-z0-9-]{2,}\b/gu,
    /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/gu,
    /\b[a-z][a-z0-9_]*\.[a-z][a-z0-9_.]+\b/gu,
    /\b[a-z][a-z0-9]*(?:-[a-z0-9]+){2,}\b/gu,
  ];
  for (const regex of patterns) {
    for (const match of text.matchAll(regex)) {
      const raw = match[0]!;
      const norm = normalize(raw);
      const subTerms = searchTerms(norm);
      if (!norm || seenTerms.has(norm)) continue;
      if (subTerms.length > 0 && subTerms.every((t) => seenTerms.has(t))) continue;
      const meta = classifyCuePattern(raw);
      cues.push({ text: raw, normalized: norm, ...meta, sourceMemoryId });
    }
  }
  const causalMatches = text.matchAll(
    /(?:via|use|invoke|enable|set|flag|subsystem|module|protocol|requires|check|inspect)\s+([a-z][a-z0-9_-]{3,}(?:\s+[a-z][a-z0-9_-]{3,})?)/giu,
  );
  for (const match of causalMatches) {
    const phrase = match[1]?.trim() ?? "";
    const parts = searchTerms(normalize(phrase)).filter((t) => !STOP_CUE_WORDS.has(t));
    if (parts.length === 0 || parts.every((t) => seenTerms.has(t))) continue;
    cues.push({
      text: parts.join(" "),
      normalized: parts.join(" "),
      kind: "technical_phrase",
      specificity: 0.62,
      sourceMemoryId,
    });
  }
  return cues;
}

/** Extract natural novel retrieval cues from exact-read memory bodies (0 LLM calls, 0 synthetic tags). */
export function extractNaturalReadCues(
  openedResults: readonly MemorySearchResult[],
  seenTerms: ReadonlySet<string>,
  maxCues = 4,
): NaturalReadCue[] {
  const bestByNorm = new Map<string, NaturalReadCue>();
  for (const hit of openedResults) {
    const body = fullMemoryText(hit);
    for (const cue of extractTechnicalTokensFromText(body, seenTerms, hit.memory.id)) {
      const prev = bestByNorm.get(cue.normalized);
      if (!prev || cue.specificity > prev.specificity) bestByNorm.set(cue.normalized, cue);
    }
  }
  return [...bestByNorm.values()]
    .sort((a, b) => b.specificity - a.specificity || a.normalized.localeCompare(b.normalized))
    .slice(0, maxCues);
}

async function collectMatchedCueEntities(
  port: MemorySnapshotPort,
  cueText: string,
  options: {
    readonly baseQuery: MemoryQueryOptions;
    readonly limitPerQuery: number;
    readonly embedQuery?: (text: string) => Promise<Float32Array | undefined>;
    readonly vectorIndexId?: string;
  },
): Promise<Array<Extract<MemoryEntity, { kind: "memory" }>>> {
  const scanned = await port.scan({
    kind: "memory",
    text: cueText,
    scope: options.baseQuery.scope,
    excludeScope: options.baseQuery.excludeScope,
    sessionId: options.baseQuery.sessionId,
    limit: options.limitPerQuery,
  });
  const matched: Array<Extract<MemoryEntity, { kind: "memory" }>> = [];
  for (const entity of scanned) {
    if (
      entity.kind === "memory" &&
      searchableMemory(entity.value, options.baseQuery, port.now) &&
      inEventWindow(entity.value, options.baseQuery)
    ) {
      matched.push(entity);
    }
  }
  const vec = options.embedQuery ? await options.embedQuery(cueText) : undefined;
  if (!vec || !options.vectorIndexId || !port.vectorCandidates) return matched;
  const vecHits = port.vectorCandidates(
    {
      kind: "memory",
      scope: options.baseQuery.scope,
      excludeScope: options.baseQuery.excludeScope,
      limit: options.limitPerQuery,
    },
    { indexId: options.vectorIndexId, vector: [...vec], mode: "vector" },
  );
  for (const hit of vecHits) {
    if (
      hit.entity.kind === "memory" &&
      searchableMemory(hit.entity.value, options.baseQuery, port.now)
    ) {
      matched.push(hit.entity);
    }
  }
  return matched;
}

/** Dynamically expand the candidate pool outside initial hits & explicit edges using natural read cues. */
export async function expandPostReadCandidates(
  port: MemorySnapshotPort,
  openedResults: readonly MemorySearchResult[],
  seenTerms: ReadonlySet<string>,
  options: {
    readonly baseQuery: MemoryQueryOptions;
    readonly maxQueries?: number;
    readonly limitPerQuery?: number;
    readonly alreadyPresentIds?: ReadonlySet<string>;
    readonly embedQuery?: (text: string) => Promise<Float32Array | undefined>;
    readonly vectorIndexId?: string;
  },
): Promise<{
  readonly cues: readonly NaturalReadCue[];
  readonly addedMemories: MemoryRecord[];
  readonly addedNodesById: Map<string, MemoryNode>;
  readonly queryLinks: AssociativeQueryLink[];
}> {
  const cues = extractNaturalReadCues(openedResults, seenTerms, 4);
  const maxQueries = Math.max(1, options.maxQueries ?? 2);
  const limitPerQuery = Math.max(2, options.limitPerQuery ?? 6);
  const present = new Set(options.alreadyPresentIds ?? []);
  const addedMap = new Map<string, MemoryRecord>();
  const addedNodesById = new Map<string, MemoryNode>();
  const queryLinks: AssociativeQueryLink[] = [];

  for (const cue of cues.slice(0, maxQueries)) {
    const matchedEntities = await collectMatchedCueEntities(port, cue.text, {
      baseQuery: options.baseQuery,
      limitPerQuery,
      embedQuery: options.embedQuery,
      vectorIndexId: options.vectorIndexId,
    });
    const hydrated = matchedEntities.length
      ? await hydrateCandidates(port, matchedEntities, options.baseQuery, false, (rows) =>
          rows.slice(0, limitPerQuery),
        )
      : [];
    for (const hit of hydrated) {
      if (!present.has(hit.memory.id) && !addedMap.has(hit.memory.id)) {
        addedMap.set(hit.memory.id, hit.memory);
        if (hit.node.id) addedNodesById.set(hit.node.id, hit.node);
      }
      queryLinks.push({
        sourceMemoryId: cue.sourceMemoryId,
        targetMemoryId: hit.memory.id,
        weight: clamp01(0.55 + 0.35 * cue.specificity),
      });
    }
  }
  return { cues, addedMemories: [...addedMap.values()], addedNodesById, queryLinks };
}

function candidateVectorSupport(state: ActiveAttentionState, node: AssociativeGraphNode): number {
  if (
    state.stateDenseVector &&
    node.denseVector &&
    state.stateDenseVector.length === node.denseVector.length
  ) {
    return clamp01(cosineSimilarity(state.stateDenseVector, node.denseVector));
  }
  return Math.max(0, (cosineSimilarity(state.stateHashVector, node.hashVector) - 0.28) / 0.72);
}

function singleRuleSupport(
  state: ActiveAttentionState,
  node: AssociativeGraphNode,
  edgeWeights: ReadonlyMap<string, number>,
): number {
  let best = 0;
  for (const clueId of state.activeIds) {
    const w = edgeWeights.get(`${clueId}->${node.memory.id}`) ?? 0;
    if (w > best) best = w;
  }
  return clamp01(best);
}

function postReadLinkSupport(subgraph: AssociativeSubgraph, targetId: string): number {
  let best = 0;
  for (const edge of subgraph.edges) {
    if (edge.relationType === "query_association" && edge.targetMemoryId === targetId) {
      if (edge.weight > best) best = edge.weight;
    }
  }
  return clamp01(best);
}

function conflictStalenessRiskForNode(
  state: ActiveAttentionState,
  subgraph: AssociativeSubgraph,
  targetId: string,
): number {
  if (state.conflicts.staleIds.has(targetId) || state.conflicts.supersededIds.has(targetId)) {
    return 1.0;
  }
  if (state.conflicts.contradictedIds.has(targetId)) return 0.75;
  for (const edge of subgraph.edges) {
    if (
      edge.channel === "regulatory" &&
      edge.targetMemoryId === targetId &&
      state.activeIds.has(edge.sourceMemoryId)
    ) {
      return clamp01(0.7 + 0.3 * edge.weight);
    }
  }
  return 0;
}

function actionableClassWeight(
  infoClass: AssociativeInfoClass,
  hasExceptionOverride: boolean,
): number {
  if (hasExceptionOverride) return 0.25;
  switch (infoClass) {
    case "skill":
    case "tool":
      return 1.0;
    case "constraint":
    case "procedure":
      return 0.9;
    case "experience":
      return 0.78;
    default:
      return 0.45;
  }
}

export function candidateSupportToVector(s: AttentionCandidateSupport): number[] {
  return [
    s.seedScore,
    s.ruleSupport,
    s.vectorSupport,
    s.conjunctiveSupport,
    s.multiRoundFlow,
    s.postReadSupport,
    s.actionableKind,
    s.conflictStaleRisk,
    s.lexicalGap,
    s.hubPenalty,
  ];
}

function bestConductiveStep(
  subgraph: AssociativeSubgraph,
  nodeId: string,
  activeIds: ReadonlySet<string>,
): EdgePathStep[] {
  let best: AssociativeGraphEdge | undefined;
  let bestWeight = -1;
  for (const edge of subgraph.edges) {
    if (edge.targetMemoryId !== nodeId || edge.channel !== "conductive") continue;
    const bonus = activeIds.has(edge.sourceMemoryId) ? 0.4 : 0;
    if (edge.weight + bonus > bestWeight) {
      bestWeight = edge.weight + bonus;
      best = edge;
    }
  }
  if (!best) return [];
  const relationType =
    best.relationType === "shared_concept" ||
    best.relationType === "sequential" ||
    best.relationType === "same_state" ||
    best.relationType === "associative_prior" ||
    best.relationType === "semantic_knn" ||
    best.relationType === "query_association"
      ? "related_to"
      : best.relationType;
  return [
    {
      relationId: best.id,
      sourceNodeId: best.sourceMemoryId,
      targetNodeId: best.targetMemoryId,
      relationType,
      hop: activeIds.has(best.sourceMemoryId) ? 1 : 2,
    },
  ];
}

function weightedAttentionScore(
  fields: {
    readonly ruleSupport: number;
    readonly vectorSupport: number;
    readonly synergy: number;
    readonly multiRoundAct: number;
    readonly postReadSupport: number;
    readonly actionable: number;
    readonly hubPenalty: number;
  },
  config: AttentionPropagationConfig,
): number {
  if (
    !config.includeVectorSupplement &&
    !config.conjunctiveSynergy &&
    (config.maxRounds ?? 1) <= 1
  ) {
    return 0.78 * fields.ruleSupport + 0.14 * fields.actionable - 0.14 * fields.hubPenalty;
  }
  if (!config.conjunctiveSynergy && (config.maxRounds ?? 1) <= 1) {
    return (
      0.5 * fields.ruleSupport +
      0.38 * fields.vectorSupport +
      0.12 * fields.actionable -
      0.18 * fields.hubPenalty
    );
  }
  return (
    0.42 * fields.ruleSupport +
    0.22 * fields.vectorSupport +
    0.38 * fields.synergy +
    0.34 * fields.multiRoundAct +
    0.58 * fields.postReadSupport +
    0.14 * fields.actionable -
    0.24 * fields.hubPenalty
  );
}

function scoreNodeSupport(
  state: ActiveAttentionState,
  subgraph: AssociativeSubgraph,
  node: AssociativeGraphNode,
  edgeWeights: ReadonlyMap<string, number>,
  multiRoundAct: number,
  config: AttentionPropagationConfig,
): AttentionCandidateSupport {
  const ruleSupport =
    config.includeRuleOneHop === false ? 0 : singleRuleSupport(state, node, edgeWeights);
  const vectorSupport =
    config.includeVectorSupplement === false ? 0 : candidateVectorSupport(state, node);
  const syn = config.conjunctiveSynergy
    ? computeConjunctiveSynergy(state, node, edgeWeights)
    : { synergy: 0, activeSupports: ruleSupport > 0.25 ? 1 : 0, maxClueSupport: ruleSupport };
  const postReadSupport = config.postReadExpand ? postReadLinkSupport(subgraph, node.memory.id) : 0;
  const risk = config.conflictGate
    ? conflictStalenessRiskForNode(state, subgraph, node.memory.id)
    : 0;
  const actionable = actionableClassWeight(
    node.meta.infoClass,
    state.conflicts.exceptionParentIds.has(node.memory.id),
  );
  const lexicalGap = clamp01(1 - node.lexicalSim);
  const hubPenalty = node.nodeFeatures[11] ?? 0;

  let baseScore = weightedAttentionScore(
    {
      ruleSupport,
      vectorSupport,
      synergy: syn.synergy,
      multiRoundAct,
      postReadSupport,
      actionable,
      hubPenalty,
    },
    config,
  );
  if (config.controller) {
    baseScore = config.controller.scoreCandidate(
      candidateSupportToVector({
        memoryId: node.memory.id,
        seedScore: node.seedScore,
        ruleSupport,
        vectorSupport,
        conjunctiveSupport: syn.synergy,
        multiRoundFlow: multiRoundAct,
        postReadSupport,
        actionableKind: actionable,
        conflictStaleRisk: risk,
        lexicalGap,
        hubPenalty,
        totalScore: 0,
        hop: 1,
        infoClass: node.meta.infoClass,
        path: [],
      }),
    );
  }
  const gatedScore = clamp01(baseScore * (1 - 0.85 * risk));
  const path = bestConductiveStep(subgraph, node.memory.id, state.activeIds);
  return {
    memoryId: node.memory.id,
    seedScore: node.seedScore,
    ruleSupport,
    vectorSupport,
    conjunctiveSupport: syn.synergy,
    multiRoundFlow: multiRoundAct,
    postReadSupport,
    actionableKind: actionable,
    conflictStaleRisk: risk,
    lexicalGap,
    hubPenalty,
    totalScore: gatedScore,
    hop: path.length > 0 ? path[0]!.hop || 1 : 2,
    infoClass: node.meta.infoClass,
    path,
  };
}

function computeIncomingFlowForNode(
  subgraph: AssociativeSubgraph,
  nodeIdx: number,
  cur: Float32Array,
  edgeWeights: ReadonlyMap<string, number>,
  config: AttentionPropagationConfig,
  state: ActiveAttentionState,
): number {
  const tgt = subgraph.nodes[nodeIdx]!;
  let condSum = 0;
  for (const eIdx of subgraph.incomingByNode[nodeIdx]!) {
    const edge = subgraph.edges[eIdx]!;
    if (edge.channel !== "conductive") continue;
    if (!config.includeVectorSupplement && edge.relationType === "semantic_knn") continue;
    const sIdx = subgraph.nodeIndexById.get(edge.sourceMemoryId);
    if (sIdx === undefined || cur[sIdx]! <= 0.05) continue;
    const w = edgeWeights.get(`${edge.sourceMemoryId}->${tgt.memory.id}`) ?? edge.weight;
    condSum += cur[sIdx]! * w;
  }
  const risk = config.conflictGate
    ? conflictStalenessRiskForNode(state, subgraph, tgt.memory.id)
    : 0;
  const incoming = 1 - Math.exp(-1.4 * condSum);
  const selfKeep = state.activeIds.has(tgt.memory.id) ? 0.4 * cur[nodeIdx]! : 0;
  return clamp01(selfKeep + 0.72 * incoming) * (1 - 0.85 * risk);
}

function runMultiRoundConductivePass(
  subgraph: AssociativeSubgraph,
  state: ActiveAttentionState,
  edgeWeights: ReadonlyMap<string, number>,
  config: AttentionPropagationConfig,
): { flowByNode: Float32Array; rounds: number; converged: boolean } {
  const n = subgraph.nodes.length;
  const maxRounds = Math.max(1, Math.min(3, config.maxRounds ?? 1));
  let cur = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const clue = state.clues.find((c) => c.memoryId === subgraph.nodes[i]!.memory.id);
    if (clue) cur[i] = clue.weight;
  }
  if (maxRounds <= 1) return { flowByNode: cur, rounds: 1, converged: true };

  let rounds = 0;
  let converged = false;
  for (let r = 1; r <= maxRounds; r += 1) {
    rounds = r;
    const next = new Float32Array(n);
    let maxDelta = 0;
    for (let i = 0; i < n; i += 1) {
      const val = computeIncomingFlowForNode(subgraph, i, cur, edgeWeights, config, state);
      next[i] = val;
      maxDelta = Math.max(maxDelta, Math.abs(val - cur[i]!));
    }
    cur = next;
    if (maxDelta < 1e-3) {
      converged = true;
      break;
    }
  }
  return { flowByNode: cur, rounds, converged };
}

/** Execute composable candidate scoring + optional multi-round propagation over an active state. */
export function propagateExternalAttention(
  subgraph: AssociativeSubgraph,
  state: ActiveAttentionState,
  config: AttentionPropagationConfig = {},
): {
  readonly supports: readonly AttentionCandidateSupport[];
  readonly propagation: AssociativePropagationOutput;
  readonly rounds: number;
  readonly converged: boolean;
} {
  const edgeWeights = edgeConductiveWeightMap(subgraph);
  const { flowByNode, rounds, converged } = runMultiRoundConductivePass(
    subgraph,
    state,
    edgeWeights,
    config,
  );
  const activations = new Float32Array(subgraph.nodes.length);
  const supports: AttentionCandidateSupport[] = [];
  const paths = new Map<string, EdgePathStep[]>();
  const suppressedIds: string[] = [];

  for (let i = 0; i < subgraph.nodes.length; i += 1) {
    const node = subgraph.nodes[i]!;
    if (state.activeIds.has(node.memory.id)) continue;
    const sup = scoreNodeSupport(state, subgraph, node, edgeWeights, flowByNode[i] ?? 0, config);
    activations[i] = sup.totalScore;
    supports.push(sup);
    if (sup.conflictStaleRisk >= 0.7) suppressedIds.push(node.memory.id);
    if (sup.path.length > 0 && sup.totalScore >= 0.15) paths.set(node.memory.id, sup.path);
  }
  supports.sort((a, b) => b.totalScore - a.totalScore || a.memoryId.localeCompare(b.memoryId));
  return {
    supports,
    rounds,
    converged,
    propagation: {
      mechanism: config.controller ? `learned:${config.controller.id}` : "external_attention",
      subgraph,
      activations,
      paths,
      suppressedIds,
      rounds,
      converged,
    },
  };
}

/** Build normalized 12-d observation vector for stopping and continuation judgment. */
export function computeAttentionObservation(input: {
  readonly queryText: string;
  readonly primaryResults: readonly MemorySearchResult[];
  readonly supports: readonly AttentionCandidateSupport[];
  readonly naturalCues: readonly NaturalReadCue[];
  readonly remainingBudgetRatio: number;
  readonly previousTopScore?: number;
}): { readonly observation: AttentionObservation; readonly vector: number[] } {
  const qppSelections: ActiveGraphSelection[] = input.primaryResults.map((hit, idx) => ({
    memoryId: hit.memory.id,
    nodeId: hit.node.id,
    tier: hit.memory.tier,
    estimatedTokens: Math.ceil(hit.memory.statement.length / 4),
    rank: idx,
    source: "direct",
    reason: hit.recallReason ?? "hybrid_match",
    scores: {
      lexical: hit.lexicalScore ?? 0,
      vector: hit.vectorScore ?? 0,
      route: hit.routeScore ?? hit.combinedScore,
      combined: hit.combinedScore,
      usefulness: hit.memory.importance,
    },
  }));
  const qpp = computeQppComponents(
    input.queryText,
    qppCandidates(input.primaryResults, qppSelections),
  );
  const top1 = input.supports[0];
  const top2 = input.supports[1];
  const topCandScore = top1?.totalScore ?? 0;
  const topCandMargin = top1 ? clamp01(top1.totalScore - (top2?.totalScore ?? 0)) : 0;
  const maxRisk = input.supports.slice(0, 3).reduce((m, s) => Math.max(m, s.conflictStaleRisk), 0);
  const novelCueStrength = input.naturalCues[0]?.specificity ?? 0;
  const unqueriedCueRatio = clamp01(input.naturalCues.length / 4);
  const prevTop = input.previousTopScore ?? 0;
  const gainDecayRatio =
    prevTop > 0 ? clamp01(1 - Math.max(0, topCandScore - prevTop) / Math.max(0.15, prevTop)) : 0;

  const observation: AttentionObservation = {
    primaryTop1: clamp01(qpp.top1),
    primaryNqc: clamp01(qpp.nqc),
    topCandScore,
    topCandMargin,
    conjunctiveSupport: top1?.conjunctiveSupport ?? 0,
    novelCueStrength,
    unqueriedCueRatio,
    actionableKindScore: top1?.actionableKind ?? 0,
    conflictStaleRisk: maxRisk,
    lowLexicalBridgeScore: top1 ? clamp01(top1.totalScore * top1.lexicalGap) : 0,
    budgetRemainingRatio: clamp01(input.remainingBudgetRatio),
    gainDecayRatio,
  };
  return {
    observation,
    vector: [
      observation.primaryTop1,
      observation.primaryNqc,
      observation.topCandScore,
      observation.topCandMargin,
      observation.conjunctiveSupport,
      observation.novelCueStrength,
      observation.unqueriedCueRatio,
      observation.actionableKindScore,
      observation.conflictStaleRisk,
      observation.lowLexicalBridgeScore,
      observation.budgetRemainingRatio,
      observation.gainDecayRatio,
    ],
  };
}

function decideControllerStep(
  controller: LearnedAttentionPolicyLike,
  obsVector: readonly number[],
  legalActions: readonly AttentionStepAction[],
): AttentionStepAction {
  const predicted = controller.predictStepValues(obsVector);
  let bestAction: AttentionStepAction = "stop";
  let bestAdvantage = 0;
  for (const action of legalActions) {
    if (action === "stop") continue;
    const adv = (predicted[action] ?? -1) - (predicted.stop ?? 0);
    if (adv > bestAdvantage) {
      bestAdvantage = adv;
      bestAction = action;
    }
  }
  return bestAction;
}

function shouldHeuristicStop(obs: AttentionObservation, minAct: number): boolean {
  if (obs.budgetRemainingRatio <= 0.05) return true;
  if (obs.topCandScore < minAct) return true;
  if (obs.conflictStaleRisk >= 0.7 && obs.topCandScore < 0.38) return true;
  return obs.actionableKindScore < 0.5 && obs.topCandMargin < 0.04 && obs.primaryTop1 >= 0.72;
}

/** Zero-LLM deterministic early-stopping and step-selection gate. */
export function decideAttentionStep(
  obs: AttentionObservation,
  obsVector: readonly number[],
  legalActions: readonly AttentionStepAction[],
  options: {
    readonly controller?: LearnedAttentionPolicyLike;
    readonly minActivation?: number;
  } = {},
): AttentionStepAction {
  if (options.controller) return decideControllerStep(options.controller, obsVector, legalActions);
  if (obs.novelCueStrength >= 0.65 && legalActions.includes("expand_post_read")) {
    return "expand_post_read";
  }
  if (shouldHeuristicStop(obs, options.minActivation ?? 0.24)) return "stop";
  if (
    obs.conjunctiveSupport < 0.2 &&
    legalActions.includes("propagate_topology") &&
    obs.topCandScore < 0.45
  ) {
    return "propagate_topology";
  }
  return legalActions.includes("disclose_local") ? "disclose_local" : "stop";
}

function compactText(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function primaryEntryCost(result: MemorySearchResult, previewChars = 180): number {
  const snippet = compactText(result.memory.statement);
  return Math.min(snippet.length, previewChars) + 28;
}

function formatAssociativeCueItem(
  support: AttentionCandidateSupport,
  node: AssociativeGraphNode,
  cueCodePoints: number,
  conflictWarning: boolean,
): { readonly item: AssociativeCueItem; readonly costChars: number } {
  const norm = compactText(node.memory.statement);
  const rawChars = Array.from(norm);
  const prefix = conflictWarning ? "[stale/conflict] " : "";
  const budget = Math.max(16, cueCodePoints - prefix.length);
  const trimmed =
    rawChars.length <= budget
      ? norm
      : `${rawChars
          .slice(0, Math.max(8, budget - 1))
          .join("")
          .trimEnd()}…`;
  const cue = `${prefix}${trimmed}`;
  const item: AssociativeCueItem = {
    memoryId: node.memory.id,
    nodeName: node.node.canonicalName,
    infoClass: support.infoClass,
    hop: support.hop,
    activation: Number(support.totalScore.toFixed(4)),
    cue,
    previewComplete: rawChars.length <= budget && !conflictWarning,
    path: support.path,
  };
  return { item, costChars: cue.length + support.infoClass.length + 22 };
}

function allocateDisclosureBudgets(
  primaryList: readonly MemorySearchResult[],
  supports: readonly AttentionCandidateSupport[],
  options: AttentionDisclosureOptions,
  threshold: number,
): { keptPrimary: MemorySearchResult[]; primaryBudget: number; cueBudget: number } {
  if (options.regime !== "fixed_total_budget") {
    const keptPrimary = [...primaryList];
    return {
      keptPrimary,
      primaryBudget: keptPrimary.reduce((sum, hit) => sum + primaryEntryCost(hit), 0),
      cueBudget: options.extraBudgetChars ?? 0,
    };
  }
  const totalCap = Math.max(160, options.totalBudgetChars ?? 900);
  const floorCap = Math.min(
    totalCap,
    Math.max(180, options.minPrimaryFloorChars ?? Math.floor(totalCap * 0.65)),
  );
  let usedPrimary = 0;
  const bounded: MemorySearchResult[] = [];
  for (const hit of primaryList) {
    const cost = primaryEntryCost(hit);
    if (
      bounded.length > 0 &&
      usedPrimary + cost > floorCap &&
      (supports[0]?.totalScore ?? 0) >= threshold
    )
      break;
    if (usedPrimary + cost > totalCap) break;
    bounded.push(hit);
    usedPrimary += cost;
  }
  const keptPrimary = bounded.length > 0 ? bounded : primaryList.slice(0, 1);
  return {
    keptPrimary,
    primaryBudget: usedPrimary,
    cueBudget: Math.max(0, totalCap - usedPrimary),
  };
}

/** Dual-regime disclosure packer supporting fixed total budget and bounded supplemental budget. */
export function packAttentionDisclosure(input: {
  readonly primary: readonly MemorySearchResult[];
  readonly supports: readonly AttentionCandidateSupport[];
  readonly subgraph: AssociativeSubgraph;
  readonly options: AttentionDisclosureOptions;
}): PackedAttentionDisclosure {
  const threshold = clamp01(input.options.activationThreshold ?? 0.24);
  const cueCodePoints = Math.max(32, Math.floor(input.options.cueCodePoints ?? 96));
  const { keptPrimary, primaryBudget, cueBudget } = allocateDisclosureBudgets(
    input.primary,
    input.supports,
    input.options,
    threshold,
  );
  const keptPrimarySet = new Set(keptPrimary.map((r) => r.memory.id));
  const allPrimarySet = new Set(input.primary.map((r) => r.memory.id));
  const cues: AssociativeCueItem[] = [];
  const suppressedIds: string[] = [];
  const outsideInitialPoolIds: string[] = [];
  const activatedActionableIds: string[] = [];
  let cueRenderedChars = 0;

  for (const sup of input.supports) {
    if (keptPrimarySet.has(sup.memoryId)) continue;
    if (sup.conflictStaleRisk >= 0.7) {
      suppressedIds.push(sup.memoryId);
      continue;
    }
    const idx =
      sup.totalScore >= threshold ? input.subgraph.nodeIndexById.get(sup.memoryId) : undefined;
    if (idx === undefined) continue;
    const formatted = formatAssociativeCueItem(
      sup,
      input.subgraph.nodes[idx]!,
      cueCodePoints,
      sup.conflictStaleRisk >= 0.4,
    );
    if (cueRenderedChars + formatted.costChars > cueBudget) continue;
    cues.push(formatted.item);
    cueRenderedChars += formatted.costChars;
    if (!allPrimarySet.has(sup.memoryId)) outsideInitialPoolIds.push(sup.memoryId);
    if (sup.infoClass === "skill" || sup.infoClass === "tool" || sup.infoClass === "procedure") {
      activatedActionableIds.push(sup.memoryId);
    }
  }

  return {
    regime: input.options.regime,
    primary: keptPrimary,
    cues,
    primaryRenderedChars: primaryBudget,
    cueRenderedChars,
    totalRenderedChars: primaryBudget + cueRenderedChars,
    suppressedIds,
    outsideInitialPoolIds,
    activatedActionableIds,
  };
}

/** Register composable external-attention propagation and disclosure operators onto ComputeRegistry. */
export function registerAssociativeAttentionOperators(
  registry: ComputeRegistry<MemorySnapshotPort>,
): ComputeRegistry<MemorySnapshotPort> {
  registry.register(
    "propagate_external_attention",
    (inputs, _port, params) => {
      const subgraph = inputs.subgraph as AssociativeSubgraph;
      const analysis = inputs.analysis as AnalyzedQueryLike;
      const merged = mergeAssociativeParams(analysis, params) as AttentionPropagationConfig & {
        readonly disclosureRegime?: AttentionBudgetRegime;
      };
      const primary = (inputs.candidates as SearchBatchLike).results;
      const state = aggregateActiveAttentionState({
        queryText: analysis.text,
        primaryResults: primary,
        openedResults:
          (analysis.options.associativeParams?.openedResults as MemorySearchResult[] | undefined) ??
          [],
        memories: subgraph.nodes.map((n) => n.memory),
        memoryRelations: [],
        nowMs: Date.now(),
        fullStateAggregation: merged.fullStateAggregation ?? true,
      });
      return propagateExternalAttention(subgraph, state, merged).propagation;
    },
    {
      version: "1.0.0",
      effect: "pure",
      contract: "memory.associative_activation",
      cacheable: false,
      parallelSafe: false,
      resources: { execution: "cpu" },
    },
  );
  registry.register(
    "extract_attention_subgraph_with_reads",
    async (inputs, port, params): Promise<AssociativeSubgraph> => {
      const candidates = inputs.candidates as SearchBatchLike;
      const analysis = inputs.analysis as AnalyzedQueryLike;
      const rows = await fetchSubgraphSnapshotRows(
        port,
        analysis,
        candidates.results,
        false,
        Number(params.maxSubgraphNodes ?? 160),
      );
      const semantic = analysis.semantic;
      const qVec = semantic?.vector?.length
        ? normalizeUnitVector(Float32Array.from(semantic.vector))
        : undefined;
      const denseById =
        qVec && semantic && port.vectorEmbeddings
          ? port.vectorEmbeddings(
              rows.memories.map((m) => m.id),
              semantic.indexId,
              qVec.length,
            )
          : undefined;
      return buildAssociativeSubgraph({
        queryText: analysis.text,
        now: port.now,
        seeds: candidates.results,
        memories: rows.memories,
        nodesById: rows.nodesById,
        nodeRelations: rows.nodeRelations,
        memoryRelations: rows.memoryRelations,
        ...(qVec ? { queryDenseVector: qVec } : {}),
        ...(denseById ? { denseVectorsById: denseById } : {}),
      });
    },
    {
      version: "1.0.0",
      effect: "read",
      contract: "memory.graph_projection",
      externalDeps: ["storage_snapshot", "clock"],
      cacheable: true,
      parallelSafe: false,
      resources: { execution: "async_io" },
    },
  );
  void unboundMemoryNode;
  void attachEvidenceToCandidates;
  return registry;
}

export const ASSOCIATIVE_EXTERNAL_ATTENTION_SEARCH_GRAPH: ComputeGraphSpec = {
  id: "associative-external-attention-v1",
  nodes: [
    { id: "analyze", op: "analyze_search_query", contract: "memory.query_analysis" },
    { id: "recall", op: "recall_primary_candidates", contract: "memory.candidate_recall" },
    { id: "temporal", op: "recall_temporal_window", contract: "memory.candidate_recall" },
    { id: "subgraph", op: "extract_associative_subgraph", contract: "memory.graph_projection" },
    {
      id: "propagate",
      op: "propagate_external_attention",
      contract: "memory.associative_activation",
    },
    {
      id: "pack",
      op: "pack_associative_disclosure",
      contract: "memory.neighborhood_expand",
      params: {
        disclosureMode: "dedicated_outlet",
        outletMaxChars: 240,
        cueActivationThreshold: 0.24,
      },
    },
    { id: "assemble", op: "assemble_search_context", contract: "memory.context_assemble" },
  ],
  edges: [
    { from: INPUT_NODE_ID, to: "analyze" },
    { from: "analyze", to: "recall" },
    { from: "recall", to: "temporal", port: "candidates" },
    { from: "analyze", to: "temporal", port: "analysis" },
    { from: "temporal", to: "subgraph", port: "candidates" },
    { from: "analyze", to: "subgraph", port: "analysis" },
    { from: "subgraph", to: "propagate", port: "subgraph" },
    { from: "temporal", to: "propagate", port: "candidates" },
    { from: "analyze", to: "propagate", port: "analysis" },
    { from: "propagate", to: "pack", port: "propagation" },
    { from: "temporal", to: "pack", port: "candidates" },
    { from: "analyze", to: "pack", port: "analysis" },
    { from: "pack", to: "assemble", port: "expanded" },
    { from: "analyze", to: "assemble", port: "analysis" },
  ],
  output: "assemble",
};
