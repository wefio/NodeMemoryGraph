import type { RetrievalVocabulary } from "./operators/retrieval-vocabulary.ts";
import { measureEvaluationAsync } from "../compute/evaluation-timing.ts";
import { attachStateStamp, type ComputeGraphSpec } from "../compute/compute-graph.ts";
import { TESSERA_REF_MARKER } from "./types.ts";
import type {
  ActiveGraphBudget,
  EdgePathStep,
  HistoryRecord,
  MemoryActor,
  MemoryContext,
  MemoryNode,
  MemoryRecord,
  MemoryScope,
  MemorySearchResult,
  NodeRelation,
  TesseraHit,
} from "./types.ts";
import type {
  MemoryBackend,
  MemoryChainProjection,
  MemoryEntity,
  MemoryEntityQuery,
  MemoryHybridPage,
  MemoryResponseChannels,
  SnapshotResponseExecution,
  MemoryLexicalSearchQuery,
  MemoryOrderedGetQuery,
  MemoryReadView,
  MemoryRelationalProjectionPage,
  MemoryRelationalProjectionQuery,
  MemoryRelationalTopologyPage,
  MemoryUserProfilePage,
  MemoryUserProfileQuery,
  MemoryVectorCandidate,
  MemoryVectorQuery,
  RelationalMemoryNeighbor,
  SourceNeighbor,
} from "../backends/backend.ts";
import { searchableMemory, unboundMemoryNode } from "./model.ts";
import { eventWindowEnd, eventWindowStart } from "./event-time.ts";
import type { ImplicitCfNeighbor } from "./operators/implicit-cf-graph.ts";
import type { RegisterShiftOptions } from "./operators/query-register-shift.ts";

export interface MemoryQueryOptions {
  /** Cancel a search without aborting other readers of the same snapshot. */
  signal?: AbortSignal;
  scope?: MemoryScope;
  excludeScope?: MemoryScope;
  includeProfileEvidence?: boolean;
  sessionId?: string;
  limit?: number;
  maxTier?: 0 | 1 | 2 | 3;
  graphHops?: number;
  includeHistorical?: boolean;
  sourceActor?: MemoryActor;
  nodeName?: string;
  eventTimeFrom?: string;
  eventTimeTo?: string;
  /** Optional caller clock (ISO instant with Z or offset) for query-time windows and due reminders. */
  now?: string;
  dueReminders?: boolean;
  findTesserae?: boolean;
  expandLeafContext?: boolean;
  expandSourceContext?: boolean;
  /** Leave row admission to the caller that owns the rendered character budget. */
  deferResultLimit?: boolean;
  /** Per-call budget for candidate statements, applied before evidence hydration where supported. */
  statementBudget?: { readonly characters: number; readonly lengthExponent: number };
  /** Collect independent candidates for an injected evidence ranker before reading sources. */
  evidenceShortlist?: boolean;
  /** Restore vaulted secrets to plaintext when reading records explicitly via get(). */
  revealSecrets?: boolean;
  /** Optional composable rerank ComputeGraphSpec; pass false to bypass zero-model reranking. */
  rerankGraph?: ComputeGraphSpec | false;
  /** Optional composable search ComputeGraphSpec overriding the engine default search graph. */
  searchGraph?: ComputeGraphSpec;
  evaluationTrace?: SnapshotResponseExecution["trace"];
  /** Set false to disable the default Tier-3 associative cue supplement. */
  includeAssociativeCues?: boolean;
  /** Optional ActiveGraph disclosure budget bounds. */
  activeGraphBudget?: Partial<ActiveGraphBudget>;
  /** Ephemeral per-session associative state (CMR context vector + sticky/cooldown/delay ledger). */
  associativeSession?: unknown;
  /** Sparse associative plasticity overlay learned from external outcome utility (never factual truth). */
  associativePlasticity?: unknown;
  /** Pluggable inductive GNN/GAT associative scorer implementing AssociativeScorerLike. */
  associativeModel?: unknown;
  /** Optional per-call parameter overrides for associative activation operators. */
  associativeParams?: Readonly<Record<string, unknown>>;
  /** Enable causal online query register-mismatch shift (arXiv:2612.20045) for hybrid search. */
  queryRegisterShift?: boolean | RegisterShiftOptions;
}

export type SearchCandidate = Omit<MemorySearchResult, "evidence" | "evidenceRecords">;
export type SelectCandidates = (
  candidates: SearchCandidate[],
) => SearchCandidate[] | Promise<SearchCandidate[]>;
export const MAX_LEAF_CONTEXT_RESULTS = 4;

/** Narrow read-only snapshot port passed to compute graphs instead of MemoryEngine or DB handles. */
export interface MemorySnapshotPort {
  readonly retrievalVocabulary?: RetrievalVocabulary;
  readonly namespace: string;
  readonly revision: number;
  readonly now: string;
  readonly backendKind: MemoryBackend["kind"];
  readonly hasVectorIndex: boolean;
  readonly hasRelationalPushdown: boolean;
  readonly hydrationPage?: (kind: "node" | "history", ids: string[]) => Promise<MemoryEntity[]>;
  readonly scan: (query: MemoryEntityQuery) => Promise<MemoryEntity[]>;
  readonly scanIndexableMemories?: (
    query: MemoryEntityQuery,
  ) => Extract<MemoryEntity, { kind: "memory" }>[];
  readonly scanBatch?: (queries: readonly MemoryEntityQuery[]) => Promise<MemoryEntity[][]>;
  readonly adjacentSources?: (source: HistoryRecord, query: MemoryEntityQuery) => SourceNeighbor[];
  readonly relationalNeighbors?: (
    anchor: MemoryRecord,
    query: MemoryEntityQuery,
  ) => RelationalMemoryNeighbor[];
  readonly leafPeers?: (
    seedIds: readonly string[],
    excluded: readonly string[],
    query: MemoryEntityQuery,
  ) => Promise<MemoryEntity[]>;
  readonly chainProjection?: (ids: readonly string[], sessionId?: string) => MemoryChainProjection;
  readonly cfNeighbors?: (seedIds: readonly string[], limit?: number) => ImplicitCfNeighbor[];
  readonly projectMemories?: (
    query: MemoryRelationalProjectionQuery,
  ) => MemoryRelationalProjectionPage;
  readonly projectMemoriesWithTopology?: (
    query: MemoryRelationalProjectionQuery & { includeExplicitEdges?: boolean },
  ) => MemoryRelationalTopologyPage;
  readonly queryUserProfile?: (query: MemoryUserProfileQuery) => MemoryUserProfilePage;
  readonly profileEvidenceLinks?: (evidenceIds: readonly string[]) => Map<string, string[]>;
  readonly lexicalSearchPage?: (query: MemoryLexicalSearchQuery) => MemorySearchResult[];
  readonly orderedGetPage?: (query: MemoryOrderedGetQuery) => MemorySearchResult[];
  readonly hybridCandidates?: (
    query: MemoryEntityQuery & { text: string },
    semantic: MemoryVectorQuery,
  ) => MemoryHybridPage;
  readonly allHybridCandidates?: (
    query: MemoryEntityQuery & { text: string },
    semantic?: MemoryVectorQuery,
    channels?: MemoryResponseChannels,
    execution?: SnapshotResponseExecution,
  ) => MemoryHybridPage;
  readonly allHybridCandidatesAsync?: (
    query: MemoryEntityQuery & { text: string },
    semantic?: MemoryVectorQuery,
    channels?: MemoryResponseChannels,
    execution?: SnapshotResponseExecution,
  ) => Promise<MemoryHybridPage>;
  readonly vectorCandidates?: (
    query: MemoryEntityQuery,
    semantic: MemoryVectorQuery,
  ) => MemoryVectorCandidate[];
  readonly vectorEmbeddings?: (
    ids: readonly string[],
    indexId: string,
    dimensions: number,
  ) => Map<string, Float32Array>;
  readonly vectorMean?: (indexId: string, dimensions: number) => Float64Array | undefined;
}

/** Construct a narrow read-only snapshot port stamped with namespace, revision, and clock. */
export function createSnapshotPort(
  backend: MemoryBackend,
  view: MemoryReadView,
  now: string,
): MemorySnapshotPort {
  const port: MemorySnapshotPort = {
    namespace: backend.namespace,
    revision: view.revision,
    now,
    backendKind: backend.kind,
    hasVectorIndex: Boolean(backend.vectorIndex),
    hasRelationalPushdown: typeof backend.projectMemories === "function",
    scan: (query) => backend.scan(view, query),
    ...(backend.scanBatch ? { scanBatch: (queries) => backend.scanBatch!(view, queries) } : {}),
    ...(backend.adjacentSources
      ? { adjacentSources: (source, query) => backend.adjacentSources!(view, source, query) }
      : {}),
    ...(backend.relationalNeighbors
      ? {
          relationalNeighbors: (anchor, query) => backend.relationalNeighbors!(view, anchor, query),
        }
      : {}),
    ...(backend.leafPeers
      ? {
          leafPeers: (seedIds, excluded, query) =>
            backend.leafPeers!(view, seedIds, excluded, query),
        }
      : {}),
    ...(backend.chainProjection
      ? { chainProjection: (ids, sessionId) => backend.chainProjection!(view, ids, sessionId) }
      : {}),
    ...(backend.cfNeighbors
      ? { cfNeighbors: (seedIds, limit) => backend.cfNeighbors!(view, seedIds, limit) }
      : {}),
    ...(backend.projectMemories
      ? { projectMemories: (query) => backend.projectMemories!(view, query) }
      : {}),
    ...(backend.projectMemoriesWithTopology
      ? {
          projectMemoriesWithTopology: (query) => backend.projectMemoriesWithTopology!(view, query),
        }
      : {}),
    ...optionalQueryMethods(backend, view, now),
    ...(backend.vectorIndex
      ? {
          vectorCandidates: (query, semantic) =>
            backend.vectorIndex!.candidates(view, query, semantic),
          ...(backend.vectorIndex.vectorsForIds
            ? {
                vectorEmbeddings: (ids, indexId, dimensions) =>
                  backend.vectorIndex!.vectorsForIds!(view, ids, indexId, dimensions),
              }
            : {}),
          ...(backend.vectorIndex.meanVector
            ? {
                vectorMean: (indexId, dimensions) =>
                  backend.vectorIndex!.meanVector!(view, indexId, dimensions),
              }
            : {}),
        }
      : {}),
  };
  return attachStateStamp(port, {
    namespace: backend.namespace,
    revision: view.revision,
    snapshotId: `${backend.namespace}@${view.revision}`,
    extra: { now },
  });
}

function optionalQueryMethods(
  backend: MemoryBackend,
  view: MemoryReadView,
  now: string,
): Partial<MemorySnapshotPort> {
  return {
    ...(backend.queryUserProfile
      ? { queryUserProfile: (query) => backend.queryUserProfile!(view, query) }
      : {}),
    ...(backend.profileEvidenceLinks
      ? {
          profileEvidenceLinks: (evidenceIds) =>
            backend.profileEvidenceLinks!(view, evidenceIds, now),
        }
      : {}),
    ...(backend.lexicalSearchPage
      ? { lexicalSearchPage: (query) => backend.lexicalSearchPage!(view, query) }
      : {}),
    ...(backend.orderedGetPage
      ? { orderedGetPage: (query) => backend.orderedGetPage!(view, query) }
      : {}),
    ...(backend.allHybridCandidates
      ? {
          allHybridCandidates: (query, semantic, channels, execution) =>
            backend.allHybridCandidates!(view, query, semantic, channels, execution),
        }
      : {}),
    ...(backend.allHybridCandidatesAsync && !Object.hasOwn(backend, "allHybridCandidates")
      ? {
          allHybridCandidatesAsync: (query, semantic, channels, execution) =>
            backend.allHybridCandidatesAsync!(view, query, semantic, channels, execution),
        }
      : {}),
    ...(backend.hybridCandidates
      ? { hybridCandidates: (query, semantic) => backend.hybridCandidates!(view, query, semantic) }
      : {}),
    ...(backend.scanIndexableMemories
      ? {
          scanIndexableMemories: (query) => backend.scanIndexableMemories!(view, query),
        }
      : {}),
  };
}

export function boundedGraphHops(hops = 0): number {
  if (!Number.isInteger(hops) || hops < 0 || hops > 3) throw new Error("Graph hops must be 0..3");
  return hops;
}

export function searchLimit(limit = 20): number {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("Search limit must be 1..100");
  }
  return limit;
}

export function inEventWindow(memory: MemoryRecord, options: MemoryQueryOptions): boolean {
  const { eventTimeFrom, eventTimeTo } = options;
  if (!eventTimeFrom && !eventTimeTo) return true;
  const time = memory.eventTime;
  return Boolean(
    time && (!eventTimeFrom || time >= eventTimeFrom) && (!eventTimeTo || time <= eventTimeTo),
  );
}

export function resolveCandidateNode(
  memory: MemoryRecord,
  nodesById: ReadonlyMap<string, MemoryNode>,
): MemoryNode {
  if (!memory.nodeId) return unboundMemoryNode(memory.residence, memory.createdAt);
  const node = nodesById.get(memory.nodeId);
  if (!node) throw new Error("Broken memory references");
  return node;
}

export function seedNodeIds(results: readonly MemorySearchResult[]): string[] {
  return [...new Set(results.map((item) => item.node.id).filter(Boolean))];
}

export async function searchNodeIds(
  port: MemorySnapshotPort,
  nodeName: string | undefined,
): Promise<string[] | undefined> {
  if (!nodeName) return undefined;
  const nodes = await port.scan({ kind: "node", nodeName, limit: 512 });
  return nodes.flatMap((node) =>
    node.kind === "node" && node.value.canonicalName === nodeName ? [node.value.id] : [],
  );
}

/** Resolve identical filters against each snapshot, including node names and date-only bounds. */
export async function searchBaseQuery(
  port: MemorySnapshotPort,
  options: MemoryQueryOptions,
): Promise<MemoryEntityQuery> {
  return {
    kind: "memory",
    nodeIds: await searchNodeIds(port, options.nodeName),
    scope: options.scope,
    excludeScope: options.excludeScope,
    sessionId: options.sessionId,
    eventTimeFrom: eventWindowStart(options.eventTimeFrom) ?? undefined,
    eventTimeTo: eventWindowEnd(options.eventTimeTo) ?? undefined,
    limit: 512,
  };
}

function hydrationPage(port: MemorySnapshotPort, kind: "node" | "history", ids: string[]) {
  return port.hydrationPage?.(kind, ids) ?? port.scan({ kind, ids, limit: 512 });
}

export async function readNodesForMemories(
  port: MemorySnapshotPort,
  memories: readonly MemoryRecord[],
): Promise<MemoryEntity[]> {
  const ids = [...new Set(memories.map((memory) => memory.nodeId).filter(Boolean))];
  const nodes: MemoryEntity[] = [];
  for (let offset = 0; offset < ids.length; offset += 512) {
    nodes.push(...(await hydrationPage(port, "node", ids.slice(offset, offset + 512))));
  }
  return nodes;
}

export async function readHistoriesBatch(
  port: MemorySnapshotPort,
  ids: readonly string[],
): Promise<HistoryRecord[]> {
  const result: HistoryRecord[] = [];
  for (let offset = 0; offset < ids.length; offset += 512) {
    const batch = ids.slice(offset, offset + 512);
    const entities = await hydrationPage(port, "history", batch);
    for (const entity of entities) if (entity.kind === "history") result.push(entity.value);
  }
  return result;
}

async function selectedHistories(
  port: MemorySnapshotPort,
  selected: readonly SearchCandidate[],
  candidates: readonly MemoryRecord[],
) {
  const wanted = new Set<string>();
  for (const { memory } of selected) for (const id of memory.evidenceIds) wanted.add(id);
  // A single source per result makes cross-page ordering unobservable.
  if (selected.every(({ memory }) => memory.evidenceIds.length === 1)) {
    const ids: string[] = [];
    for (const memory of candidates) {
      const evidence = memory.evidenceIds;
      for (let i = 0; i < evidence.length; i++) {
        const id = evidence[i]!;
        if (wanted.delete(id)) ids.push(id);
      }
      if (!wanted.size) break;
    }
    return readHistoriesBatch(port, ids);
  }

  return readOrderedHistories(port, candidates, wanted);
}

async function readOrderedHistories(
  port: MemorySnapshotPort,
  candidates: readonly MemoryRecord[],
  wanted: Set<string>,
) {
  // Preserve the original 512-distinct-ID pages and the backend's order within
  // each page. Only matching IDs need to reach the reader.
  const seen = new Set<string>();
  let page: string[] = [];
  const histories: HistoryRecord[] = [];
  for (const memory of candidates) {
    for (const id of memory.evidenceIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (wanted.delete(id)) page.push(id);
      if (seen.size % 512 === 0 && page.length) {
        histories.push(...(await readHistoriesBatch(port, page)));
        page = [];
      }
    }
    if (!wanted.size) break;
  }
  if (page.length) histories.push(...(await readHistoriesBatch(port, page)));
  return histories;
}

export async function attachEvidenceToCandidates(
  port: MemorySnapshotPort,
  selected: readonly SearchCandidate[],
  candidates: readonly MemoryRecord[],
): Promise<MemorySearchResult[]> {
  if (!selected.length) return [];
  const histories = await selectedHistories(port, selected, candidates);
  const byId = new Map(histories.map((history, index) => [history.id, { history, index }]));
  return selected.map((item) => {
    const { memory } = item;
    const evidenceRecords = [...new Set(memory.evidenceIds)]
      .flatMap((id) => byId.get(id) ?? [])
      .sort((left, right) => left.index - right.index)
      .map(({ history }) => history);
    const evidence = byId.get(memory.evidenceId)?.history;
    if (!evidence || !memory.evidenceIds.includes(evidence.id)) {
      throw new Error("Broken memory references");
    }
    // Snapshot scoring can borrow frozen cache rows. Detach only the selected
    // records, including mutable fields such as scope, claims and marker attributes.
    return {
      ...item,
      memory: Object.isFrozen(memory) ? structuredClone(memory) : memory,
      evidence,
      evidenceRecords,
    };
  });
}

export async function hydrateCandidates(
  port: MemorySnapshotPort,
  entities: readonly MemoryEntity[],
  options: MemoryQueryOptions,
  includeRetained = false,
  select?: SelectCandidates,
  evidenceOrder?: readonly MemoryRecord[],
): Promise<MemorySearchResult[]> {
  const memories = entities.flatMap((entity) =>
    entity.kind === "memory" &&
    searchableMemory(entity.value, options, port.now, includeRetained) &&
    inEventWindow(entity.value, options) &&
    entity.value.tier <= (options.maxTier ?? 3)
      ? [entity.value]
      : [],
  );
  if (!memories.length) return [];
  const nodes = await measureEvaluationAsync(options.evaluationTrace, "selectedNodeHydration", () =>
    readNodesForMemories(port, memories),
  );
  const nodesById = new Map(
    nodes.flatMap((node) => (node.kind === "node" ? [[node.value.id, node.value] as const] : [])),
  );
  const candidates = memories.flatMap((memory, index): SearchCandidate[] => {
    const node = resolveCandidateNode(memory, nodesById);
    if (options.nodeName && node.canonicalName !== options.nodeName) return [];
    return [
      {
        memory,
        node,
        lexicalScore: 1 / (index + 1),
        vectorScore: 0,
        routeScore: 0,
        combinedScore: 1 / (index + 1),
        recallReason: "lexical_match",
      },
    ];
  });
  const selected = select?.(candidates) ?? candidates;
  const chosen = Array.isArray(selected) ? selected : await selected;
  return measureEvaluationAsync(options.evaluationTrace, "selectedEvidenceHydration", () =>
    attachEvidenceToCandidates(port, chosen, evidenceOrder ?? memories),
  );
}

export async function attachedTesserae(
  port: MemorySnapshotPort,
  results: readonly MemorySearchResult[],
): Promise<TesseraHit[]> {
  const references = collectTesseraReferences(results);
  const ids = [...references.keys()];
  const hits: TesseraHit[] = [];
  for (let offset = 0; offset < ids.length; offset += 512) {
    const entities = await port.scan({
      kind: "tessera",
      ids: ids.slice(offset, offset + 512),
      limit: 512,
    });
    for (const entity of entities) {
      if (
        entity.kind !== "tessera" ||
        !references.get(entity.value.id)?.has(entity.value.memoryId ?? "")
      ) {
        continue;
      }
      const { id, path, snippet, label, kind, memoryId, fileSimhash } = entity.value;
      hits.push({ id, path, snippet, label, kind, memoryId, fileSimhash });
    }
  }
  return hits;
}

function collectTesseraReferences(
  results: readonly MemorySearchResult[],
): Map<string, Set<string>> {
  const references = new Map<string, Set<string>>();
  for (const { memory } of results) {
    for (const marker of memory.markers) {
      const id = marker.attributes?.tesseraId;
      if (marker.kind !== TESSERA_REF_MARKER || typeof id !== "string") continue;
      const owners = references.get(id) ?? new Set<string>();
      owners.add(memory.id);
      references.set(id, owners);
    }
  }
  return references;
}

export function projectResultChains(
  port: MemorySnapshotPort,
  results: MemorySearchResult[],
  sessionId?: string,
): MemoryContext["chainEdges"] | undefined {
  const projection = port.chainProjection?.(
    results.map((item) => item.memory.id),
    sessionId,
  );
  if (!projection) return undefined;
  for (const result of results) {
    const memberships = projection.memberships.get(result.memory.id);
    const primary = memberships?.[0];
    if (!primary) continue;
    result.chainId = primary.chainId;
    result.chainPosition = primary.position;
    result.chainType = primary.chainType;
    result.chainMemberships = memberships;
  }
  return projection.edges.length ? projection.edges : undefined;
}

export async function appendLeafPeers(
  port: MemorySnapshotPort,
  results: MemorySearchResult[],
  seeds: readonly string[],
  query: MemoryEntityQuery,
  options: MemoryQueryOptions,
  budget: number,
): Promise<void> {
  if (budget <= 0 || !seeds.length || !port.leafPeers) return;
  const peers = await port.leafPeers(
    seeds,
    results.map(({ memory }) => memory.id),
    { ...query, limit: 64 },
  );
  const context = await hydrateCandidates(port, peers, options, false, (rows) =>
    rows.slice(0, budget),
  );
  results.push(
    ...context.map((item): MemorySearchResult => ({
      ...item,
      lexicalScore: 0,
      combinedScore: 0,
      recallReason: "leaf_context",
    })),
  );
}

interface HopExpandState {
  readonly port: MemorySnapshotPort;
  readonly results: MemorySearchResult[];
  readonly options: MemoryQueryOptions;
  readonly visited: Set<string>;
  readonly paths: Map<string, EdgePathStep[]>;
  readonly relations: Map<string, NodeRelation>;
  readonly next: string[];
}

async function visitEdgeNeighbors(state: HopExpandState, nodeId: string, depth: number) {
  const edges = await state.port.scan({ kind: "edge", connectedTo: nodeId, limit: 128 });
  for (const entity of edges) {
    if (
      entity.kind !== "edge" ||
      entity.value.status !== "consolidated" ||
      state.relations.size >= 128
    ) {
      continue;
    }
    const edge = entity.value;
    if (edge.direction === "source->target" && edge.sourceNodeId !== nodeId) continue;
    state.relations.set(edge.id, edge);
    const adjacent = edge.sourceNodeId === nodeId ? edge.targetNodeId : edge.sourceNodeId;
    if (state.visited.has(adjacent)) continue;
    state.visited.add(adjacent);
    state.next.push(adjacent);
    const path: EdgePathStep[] = [
      ...state.paths.get(nodeId)!,
      {
        relationId: edge.id,
        sourceNodeId: nodeId,
        targetNodeId: adjacent,
        relationType: edge.type,
        hop: depth + 1,
      },
    ];
    state.paths.set(adjacent, path);
    const found = await state.port.scan({
      kind: "memory",
      nodeId: adjacent,
      scope: state.options.scope,
      excludeScope: state.options.excludeScope,
      sessionId: state.options.sessionId,
      limit: 100,
    });
    const projected = await hydrateCandidates(state.port, found, state.options);
    for (const item of projected) {
      if (state.results.length < state.options.limit!) state.results.push({ ...item, path });
    }
  }
}

export async function expandNodeHops(
  port: MemorySnapshotPort,
  results: MemorySearchResult[],
  options: MemoryQueryOptions,
): Promise<NodeRelation[]> {
  let frontier = seedNodeIds(results);
  const visited = new Set(frontier);
  const paths = new Map<string, EdgePathStep[]>(frontier.map((id) => [id, []]));
  const relations = new Map<string, NodeRelation>();
  for (
    let depth = 0;
    depth < (options.graphHops ?? 0) && results.length < options.limit!;
    depth += 1
  ) {
    const next: string[] = [];
    const state: HopExpandState = { port, results, options, visited, paths, relations, next };
    for (const nodeId of frontier) {
      await visitEdgeNeighbors(state, nodeId, depth);
    }
    frontier = next;
  }
  return [...relations.values()];
}
