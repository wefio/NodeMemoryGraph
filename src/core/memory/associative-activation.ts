import { createHash } from "node:crypto";
import {
  ComputeRegistry,
  INPUT_NODE_ID,
  type ComputeGraphSpec,
  type ComputeRegisterOptions,
} from "../../compute/compute-graph.ts";
import { relationActivationDefaults } from "../edge-activation.ts";
import { normalize } from "../memory-normalization.ts";
import { recallTriggersFromStoredMarkers } from "../../scheduler/orchestration/recall-triggers.ts";
import { activeGraphBudget, selectWithinActiveGraphBudget } from "../store/active-graph.ts";
import { lexicalTextScore, searchTerms } from "../store/search-ranking.ts";
import type {
  ActiveGraphBudget,
  AssociativeActivationSummary,
  AssociativeCueItem,
  AssociativeInfoClass,
  AssociativeMetaAttributes,
  EdgePathStep,
  MemoryNode,
  MemoryRecord,
  MemoryRelationRecord,
  MemorySearchResult,
  NodeRelation,
  NodeRelationType,
} from "../types.ts";
import { cosineSimilarity, HashingVectorEmbedder } from "../../compute/vector.ts";
import type { MemoryEntity, MemoryEntityQuery } from "../../backends/backend.ts";
import {
  attachEvidenceToCandidates,
  hydrateCandidates,
  inEventWindow,
  readNodesForMemories,
  type MemoryQueryOptions,
  type MemorySnapshotPort,
  type SearchCandidate,
} from "./hydration.ts";
import { registerAssociativeAttentionOperators } from "./associative-attention.ts";
import { searchableMemory, unboundMemoryNode } from "./model.ts";

export const ASSOCIATIVE_META_MARKER = "associative_meta";
export const ASSOCIATIVE_HASH_DIM = 32;
export const ASSOCIATIVE_NODE_FEAT_DIM = 14;
export const ASSOCIATIVE_EDGE_FEAT_DIM = 12;

const SHARED_HASHER = new HashingVectorEmbedder(ASSOCIATIVE_HASH_DIM);

export type AssociativeEdgeRelationType =
  | NodeRelationType
  | "shared_concept"
  | "sequential"
  | "same_state"
  | "associative_prior"
  | "semantic_knn"
  | "query_association";

export interface AssociativeQueryLink {
  readonly sourceMemoryId: string;
  readonly targetMemoryId: string;
  readonly weight: number;
}

export type AssociativeEdgeAuthority = "explicit" | "inferred" | "associative_prior";
export type AssociativeEdgeChannel = "conductive" | "regulatory";

export interface AssociativeNodeMeta {
  readonly infoClass: AssociativeInfoClass;
  readonly triggers: readonly string[];
  readonly requireAllTriggers: readonly string[];
  readonly excludeTriggers: readonly string[];
  readonly inclusionGroup: string | null;
  readonly preventRecursion: boolean;
  readonly stickyTurns: number;
  readonly cooldownTurns: number;
  readonly delayTurns: number;
  readonly toolRef: string | null;
}

export interface AssociativeGraphNode {
  readonly memory: MemoryRecord;
  readonly node: MemoryNode;
  readonly meta: AssociativeNodeMeta;
  readonly seedScore: number;
  readonly lexicalSim: number;
  readonly vectorSim: number;
  readonly hashVector: Float32Array;
  readonly denseVector?: Float32Array;
  readonly nodeFeatures: Float32Array;
}

export interface AssociativeGraphEdge {
  readonly id: string;
  readonly sourceMemoryId: string;
  readonly targetMemoryId: string;
  readonly relationType: AssociativeEdgeRelationType;
  readonly authority: AssociativeEdgeAuthority;
  readonly channel: AssociativeEdgeChannel;
  readonly weight: number;
  readonly fanDilution: number;
  readonly edgeFeatures: Float32Array;
}

export interface AssociativeSubgraph {
  readonly queryText: string;
  readonly queryHashVector: Float32Array;
  readonly nodes: readonly AssociativeGraphNode[];
  readonly nodeIndexById: ReadonlyMap<string, number>;
  readonly edges: readonly AssociativeGraphEdge[];
  readonly incomingByNode: ReadonlyArray<readonly number[]>;
  readonly outgoingByNode: ReadonlyArray<readonly number[]>;
  readonly seedMemoryIds: readonly string[];
}

export interface AssociativeNodeTrace {
  readonly cumulative: number;
  readonly stickyUntilTurn: number;
  readonly cooldownUntilTurn: number;
  readonly firstCueTurn: number;
  readonly lastActivatedTurn: number;
}

/** Ephemeral per-session working context state (CMR context vector + lorebook timing ledger). */
export interface AssociativeSessionState {
  readonly sessionId: string;
  readonly turn: number;
  readonly contextVector: Float32Array;
  readonly denseContextVector?: Float32Array;
  readonly recentTurns: readonly string[];
  readonly nodeTraces: ReadonlyMap<string, AssociativeNodeTrace>;
  readonly maxTrackedNodes: number;
}

export interface AssociativePlasticityEdge {
  readonly key: string;
  readonly sourceMemoryId: string;
  readonly targetMemoryId: string;
  readonly deltaWeight: number;
  readonly observations: number;
  readonly utilityWins: number;
  readonly updatedAtTurn: number;
  /** Explicitly separates learned associative priors from factual semantic edges. */
  readonly epistemicKind: "associative_prior";
}

/** Sparse learned associative plasticity overlay stored separately from factual relations. */
export interface AssociativePlasticityOverlay {
  readonly version: 1;
  readonly maxEdges: number;
  readonly edges: ReadonlyMap<string, AssociativePlasticityEdge>;
}

export interface AssociativeScorerResult {
  readonly activations: Float32Array;
  readonly edgeAttentions?: ReadonlyMap<string, number>;
  readonly rounds: number;
}

/** Structural contract allowing Lab GNN/GAT scorers to plug in without core->lab imports. */
export interface AssociativeScorerLike {
  readonly id: string;
  scoreSubgraph(
    subgraph: AssociativeSubgraph,
    plasticity?: AssociativePlasticityOverlay,
    sessionState?: AssociativeSessionState,
  ): AssociativeScorerResult;
}

export interface AssociativePropagationOutput {
  readonly mechanism: string;
  readonly subgraph: AssociativeSubgraph;
  readonly activations: Float32Array;
  readonly paths: ReadonlyMap<string, EdgePathStep[]>;
  readonly suppressedIds: readonly string[];
  readonly rounds: number;
  readonly converged: boolean;
  readonly nextSessionState?: AssociativeSessionState;
}

export interface AnalyzedQueryLike {
  readonly text: string;
  readonly limit: number;
  readonly options: MemoryQueryOptions;
  readonly callerNow: string;
  readonly semantic?: { readonly indexId: string; readonly vector: readonly number[] };
  readonly exact?: RegExp;
  readonly baseQuery: MemoryEntityQuery;
}

export interface SearchBatchLike {
  readonly results: MemorySearchResult[];
  readonly exactMiss: boolean;
}

export interface ExpandedAssociativeState {
  readonly results: MemorySearchResult[];
  readonly relations: NodeRelation[];
  readonly exactMiss: boolean;
  readonly associative?: AssociativeActivationSummary;
  readonly associativeCues?: readonly AssociativeCueItem[];
}

export interface AssociativePropagationParams {
  readonly decay?: number;
  readonly alpha?: number;
  readonly kappa?: number;
  readonly inhibitionGamma?: number;
  readonly maxRounds?: number;
  readonly maxRecursionDepth?: number;
  readonly activationThreshold?: number;
  readonly contextBlend?: number;
  readonly traceWeight?: number;
  readonly model?: AssociativeScorerLike;
  readonly disclosureMode?: "rerank" | "residual_budget" | "dedicated_outlet";
  readonly primaryBudgetChars?: number;
  readonly outletMaxChars?: number;
  readonly cueCodePoints?: number;
  readonly cueActivationThreshold?: number;
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function clampRange(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

export function hashTextVector(text: string): Float32Array {
  return Float32Array.from(SHARED_HASHER.embed(text));
}

export function createAssociativeSessionState(
  sessionId: string,
  maxTrackedNodes = 256,
): AssociativeSessionState {
  return {
    sessionId,
    turn: 0,
    contextVector: new Float32Array(ASSOCIATIVE_HASH_DIM),
    recentTurns: [],
    nodeTraces: new Map(),
    maxTrackedNodes: Math.max(16, Math.floor(maxTrackedNodes)),
  };
}

export function createAssociativePlasticityOverlay(maxEdges = 512): AssociativePlasticityOverlay {
  return {
    version: 1,
    maxEdges: Math.max(16, Math.floor(maxEdges)),
    edges: new Map(),
  };
}

export function estimateAssociativeStateBytes(
  session?: AssociativeSessionState,
  plasticity?: AssociativePlasticityOverlay,
): number {
  let bytes = 0;
  if (session) {
    bytes += session.contextVector.byteLength + (session.denseContextVector?.byteLength ?? 0);
    bytes += session.recentTurns.reduce((sum, item) => sum + item.length * 2, 0);
    bytes += session.nodeTraces.size * 72;
  }
  if (plasticity) bytes += plasticity.edges.size * 96;
  return bytes;
}

export function normalizeUnitVector(vec: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i += 1) normSq += vec[i]! * vec[i]!;
  if (normSq <= 0) return vec;
  const inv = 1 / Math.sqrt(normSq);
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i += 1) out[i] = vec[i]! * inv;
  return out;
}

function stringArrayAttr(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter(
      (item): item is string => typeof item === "string" && item.trim().length > 0,
    );
  }
  if (typeof value === "string" && value.trim()) {
    return value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function positiveIntAttr(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function inferDefaultInfoClass(memory: MemoryRecord, node: MemoryNode): AssociativeInfoClass {
  if (node.kind === "procedure" || memory.memoryType === "strategy") return "procedure";
  if (memory.memoryType === "constraint" || node.kind === "constraint") return "constraint";
  if (memory.memoryType === "event" || memory.memoryType === "conversation_evidence") {
    return "experience";
  }
  return "knowledge";
}

/** Extract unified associative metadata across facts, experiences, skills, procedures, and tools. */
export function extractAssociativeNodeMeta(
  memory: MemoryRecord,
  node: MemoryNode,
): AssociativeNodeMeta {
  const marker = memory.markers.find((item) => item.kind === ASSOCIATIVE_META_MARKER);
  const attrs = (marker?.attributes ?? {}) as Partial<AssociativeMetaAttributes>;
  const triggers = [
    ...new Set([
      ...recallTriggersFromStoredMarkers(memory.markers),
      ...stringArrayAttr(attrs.toolRef),
    ]),
  ];
  return {
    infoClass: attrs.infoClass ?? inferDefaultInfoClass(memory, node),
    triggers,
    requireAllTriggers: stringArrayAttr(attrs.requireAllTriggers),
    excludeTriggers: stringArrayAttr(attrs.excludeTriggers),
    inclusionGroup:
      typeof attrs.inclusionGroup === "string" && attrs.inclusionGroup.trim()
        ? attrs.inclusionGroup.trim()
        : null,
    preventRecursion: Boolean(attrs.preventRecursion),
    stickyTurns: positiveIntAttr(attrs.stickyTurns),
    cooldownTurns: positiveIntAttr(attrs.cooldownTurns),
    delayTurns: positiveIntAttr(attrs.delayTurns),
    toolRef:
      typeof attrs.toolRef === "string" && attrs.toolRef.trim() ? attrs.toolRef.trim() : null,
  };
}

export function associativeMetaMarker(
  attrs: AssociativeMetaAttributes,
): MemoryRecord["markers"][number] {
  return {
    kind: ASSOCIATIVE_META_MARKER,
    attributes: {
      ...(attrs.infoClass ? { infoClass: attrs.infoClass } : {}),
      ...(attrs.inclusionGroup ? { inclusionGroup: attrs.inclusionGroup } : {}),
      ...(attrs.stickyTurns ? { stickyTurns: attrs.stickyTurns } : {}),
      ...(attrs.cooldownTurns ? { cooldownTurns: attrs.cooldownTurns } : {}),
      ...(attrs.delayTurns ? { delayTurns: attrs.delayTurns } : {}),
      ...(attrs.requireAllTriggers?.length
        ? { requireAllTriggers: attrs.requireAllTriggers.join(",") }
        : {}),
      ...(attrs.excludeTriggers?.length
        ? { excludeTriggers: attrs.excludeTriggers.join(",") }
        : {}),
      ...(attrs.preventRecursion !== undefined ? { preventRecursion: attrs.preventRecursion } : {}),
      ...(attrs.toolRef ? { toolRef: attrs.toolRef } : {}),
    },
  };
}

function buildNodeFeatureVector(
  memory: MemoryRecord,
  node: MemoryNode,
  meta: AssociativeNodeMeta,
  seedScore: number,
  lexicalSim: number,
  vectorSim: number,
  triggerHit: number,
  nowMs: number,
): Float32Array {
  const refMs = Date.parse(memory.eventTime ?? memory.createdAt);
  const ageDays = Number.isFinite(refMs) ? Math.max(0, (nowMs - refMs) / 86_400_000) : 30;
  const recencyScore = 1 / (1 + ageDays / 14);
  const logAccessScore = Math.min(1, Math.log2(1 + Math.max(0, memory.accessCount)) / 6);
  const confidencePrior = memory.confidence ?? (memory.truthStatus === "verified" ? 0.9 : 0.6);
  const arr = new Float32Array(ASSOCIATIVE_NODE_FEAT_DIM);
  arr[0] = clamp01(seedScore);
  arr[1] = clamp01(lexicalSim);
  arr[2] = clamp01(vectorSim);
  arr[3] = clamp01(triggerHit);
  arr[4] = clamp01(memory.importance);
  arr[5] = clamp01(confidencePrior);
  arr[6] = clamp01(recencyScore);
  arr[7] = clamp01(logAccessScore);
  arr[8] = meta.infoClass === "skill" || meta.infoClass === "tool" ? 1 : 0;
  arr[9] = meta.infoClass === "procedure" || meta.infoClass === "experience" ? 1 : 0;
  arr[10] = meta.infoClass === "constraint" || memory.memoryType === "preference" ? 1 : 0;
  arr[11] = node.unbound ? 0 : 0.5;
  return arr;
}

function buildEdgeFeatureVector(
  edge: Omit<AssociativeGraphEdge, "edgeFeatures">,
  isSeedSource: boolean,
  denseCoherence = 0.5,
): Float32Array {
  const arr = new Float32Array(ASSOCIATIVE_EDGE_FEAT_DIM);
  arr[0] = clamp01(edge.weight);
  arr[1] = edge.authority === "explicit" ? 1 : 0;
  arr[2] = edge.channel === "conductive" ? 1 : 0;
  arr[3] = edge.channel === "regulatory" ? 1 : 0;
  arr[4] = edge.relationType === "sequential" || edge.relationType === "causes" ? 1 : 0;
  arr[5] = edge.relationType === "shared_concept" ? 1 : 0;
  arr[6] =
    edge.relationType === "same_state" ||
    edge.relationType === "supersedes" ||
    edge.relationType === "derived_from"
      ? 1
      : 0;
  arr[7] = edge.authority === "associative_prior" ? 1 : 0;
  arr[8] = clamp01(1 / Math.max(1, edge.fanDilution));
  arr[9] = isSeedSource ? 1 : 0;
  arr[10] = clamp01(denseCoherence);
  arr[11] = edge.relationType === "semantic_knn" ? 1 : 0;
  return arr;
}

export interface SubgraphSnapshotRows {
  readonly memories: MemoryRecord[];
  readonly nodesById: Map<string, MemoryNode>;
  readonly nodeRelations: NodeRelation[];
  readonly memoryRelations: MemoryRelationRecord[];
}

function mergeSeedRecords(
  memories: readonly MemoryRecord[],
  nodesById: Map<string, MemoryNode>,
  seeds: readonly MemorySearchResult[],
  maxSubgraphNodes: number,
): MemoryRecord[] {
  const memMap = new Map<string, MemoryRecord>();
  for (const hit of seeds) {
    memMap.set(hit.memory.id, hit.memory);
    if (hit.node.id && !nodesById.has(hit.node.id)) nodesById.set(hit.node.id, hit.node);
  }
  for (const memory of memories) {
    if (memMap.size >= maxSubgraphNodes) break;
    if (!memMap.has(memory.id)) memMap.set(memory.id, memory);
  }
  return [...memMap.values()].slice(0, maxSubgraphNodes);
}

async function fetchSubgraphViaPushdown(
  port: MemorySnapshotPort,
  options: MemoryQueryOptions,
  seeds: readonly MemorySearchResult[],
  maxSubgraphNodes: number,
): Promise<SubgraphSnapshotRows> {
  const page = port.projectMemoriesWithTopology!({
    scope: options.scope,
    excludeScope: options.excludeScope,
    sessionId: options.sessionId,
    sourceActor: options.sourceActor,
    eventTimeFrom: options.eventTimeFrom,
    eventTimeTo: options.eventTimeTo,
    includeHistorical: options.includeHistorical,
    maxTier: options.maxTier,
    now: port.now,
    limit: maxSubgraphNodes,
    offset: 0,
    includeExplicitEdges: true,
  });
  const nodesById = new Map(page.nodes.map((node) => [node.id, node]));
  return {
    memories: mergeSeedRecords(page.memories, nodesById, seeds, maxSubgraphNodes),
    nodesById,
    nodeRelations: page.explicitRelations,
    memoryRelations: page.relations,
  };
}

function isVisibleSubgraphMemory(
  entity: MemoryEntity,
  options: MemoryQueryOptions,
  now: string,
): entity is Extract<MemoryEntity, { kind: "memory" }> {
  if (entity.kind !== "memory") return false;
  return (
    searchableMemory(entity.value, options, now) &&
    inEventWindow(entity.value, options) &&
    entity.value.tier <= (options.maxTier ?? 3)
  );
}

async function fetchNodeAndMemoryRelations(
  port: MemorySnapshotPort,
  nodeIds: readonly string[],
): Promise<{ nodeRelations: NodeRelation[]; memoryRelations: MemoryRelationRecord[] }> {
  const nodeRelationMap = new Map<string, NodeRelation>();
  for (const nodeId of nodeIds.slice(0, 64)) {
    const scanned = await port.scan({ kind: "edge", connectedTo: nodeId, limit: 64 });
    for (const item of scanned) {
      if (item.kind === "edge" && item.value.status === "consolidated") {
        nodeRelationMap.set(item.value.id, item.value);
      }
    }
  }
  const memRelEntities = await port.scan({ kind: "memoryRelation", limit: 256 });
  const memoryRelations = memRelEntities.flatMap((item) =>
    item.kind === "memoryRelation" && item.value.status === "consolidated" ? [item.value] : [],
  );
  return { nodeRelations: [...nodeRelationMap.values()], memoryRelations };
}

export async function fetchSubgraphSnapshotRows(
  port: MemorySnapshotPort,
  analysis: AnalyzedQueryLike,
  seeds: readonly MemorySearchResult[],
  useSqlitePushdown: boolean,
  maxSubgraphNodes: number,
): Promise<SubgraphSnapshotRows> {
  const { options } = analysis;
  if (useSqlitePushdown && port.projectMemoriesWithTopology) {
    return fetchSubgraphViaPushdown(port, options, seeds, maxSubgraphNodes);
  }
  const entities = await port.scan({
    kind: "memory",
    scope: options.scope,
    excludeScope: options.excludeScope,
    sessionId: options.sessionId,
    eventTimeFrom: options.eventTimeFrom,
    eventTimeTo: options.eventTimeTo,
    limit: maxSubgraphNodes,
  });
  const scanned = entities
    .filter((entity) => isVisibleSubgraphMemory(entity, options, port.now))
    .map((entity) => entity.value);
  const nodeEntities = await readNodesForMemories(port, scanned);
  const nodesById = new Map(
    nodeEntities.flatMap((item) =>
      item.kind === "node" ? [[item.value.id, item.value] as const] : [],
    ),
  );
  const memories = mergeSeedRecords(scanned, nodesById, seeds, maxSubgraphNodes);
  const rels = await fetchNodeAndMemoryRelations(port, [...nodesById.keys()]);
  return { memories, nodesById, ...rels };
}

function addDirectedCandidateEdge(
  edges: Map<string, Omit<AssociativeGraphEdge, "edgeFeatures">>,
  src: string,
  tgt: string,
  relationType: AssociativeEdgeRelationType,
  authority: AssociativeEdgeAuthority,
  channel: AssociativeEdgeChannel,
  weight: number,
  fanBudget: boolean,
): void {
  if (src === tgt) return;
  const id = `${relationType}:${src}->${tgt}`;
  const prev = edges.get(id);
  const clamped = clamp01(weight);
  if (!prev || clamped > prev.weight) {
    edges.set(id, {
      id,
      sourceMemoryId: src,
      targetMemoryId: tgt,
      relationType,
      authority,
      channel,
      weight: clamped,
      fanDilution: fanBudget ? 1 : 0,
    });
  }
}

function addExplicitMemoryRelationEdges(
  edges: Map<string, Omit<AssociativeGraphEdge, "edgeFeatures">>,
  visibleIds: ReadonlySet<string>,
  memoryRelations: readonly MemoryRelationRecord[],
): void {
  for (const rel of memoryRelations) {
    if (rel.status !== "consolidated" || rel.origin === "node_edge") continue;
    if (!visibleIds.has(rel.sourceId) || !visibleIds.has(rel.targetId)) continue;
    const defaults = relationActivationDefaults(rel.relationType);
    const channel: AssociativeEdgeChannel =
      defaults.activationRule === "regulatory" ? "regulatory" : "conductive";
    if (rel.direction !== "target->source") {
      addDirectedCandidateEdge(
        edges,
        rel.sourceId,
        rel.targetId,
        rel.relationType,
        "explicit",
        channel,
        rel.weight,
        defaults.fanBudget,
      );
    }
    if (rel.direction === "both" || rel.direction === "target->source") {
      addDirectedCandidateEdge(
        edges,
        rel.targetId,
        rel.sourceId,
        rel.relationType,
        "explicit",
        channel,
        rel.weight,
        defaults.fanBudget,
      );
    }
  }
}

function addNodeRelationEdges(
  edges: Map<string, Omit<AssociativeGraphEdge, "edgeFeatures">>,
  nodesByExplicitNodeId: ReadonlyMap<string, readonly string[]>,
  nodeRelations: readonly NodeRelation[],
): void {
  for (const rel of nodeRelations) {
    if (rel.status !== "consolidated") continue;
    const srcMems = nodesByExplicitNodeId.get(rel.sourceNodeId) ?? [];
    const tgtMems = nodesByExplicitNodeId.get(rel.targetNodeId) ?? [];
    const channel: AssociativeEdgeChannel =
      rel.activationRule === "regulatory" ? "regulatory" : "conductive";
    for (const s of srcMems.slice(0, 6)) {
      for (const t of tgtMems.slice(0, 6)) {
        if (rel.direction !== "target->source") {
          addDirectedCandidateEdge(
            edges,
            s,
            t,
            rel.type,
            "explicit",
            channel,
            rel.strength,
            rel.fanBudget,
          );
        }
        if (rel.direction !== "source->target") {
          addDirectedCandidateEdge(
            edges,
            t,
            s,
            rel.type,
            "explicit",
            channel,
            rel.strength,
            rel.fanBudget,
          );
        }
      }
    }
  }
}

function addCliqueEdges(
  edges: Map<string, Omit<AssociativeGraphEdge, "edgeFeatures">>,
  groups: ReadonlyMap<string, readonly string[]>,
  relationType: "shared_concept" | "same_state",
  weight: number,
  fanBudget: boolean,
): void {
  for (const group of groups.values()) {
    if (group.length < 2 || group.length > 8) continue;
    if (relationType === "same_state") {
      for (let i = 1; i < group.length; i += 1) {
        addDirectedCandidateEdge(
          edges,
          group[i - 1]!,
          group[i]!,
          relationType,
          "inferred",
          "conductive",
          weight,
          fanBudget,
        );
        addDirectedCandidateEdge(
          edges,
          group[i]!,
          group[i - 1]!,
          relationType,
          "inferred",
          "conductive",
          weight * 0.85,
          fanBudget,
        );
      }
      continue;
    }
    for (let i = 0; i < group.length; i += 1) {
      for (let j = i + 1; j < group.length; j += 1) {
        addDirectedCandidateEdge(
          edges,
          group[i]!,
          group[j]!,
          relationType,
          "inferred",
          "conductive",
          weight,
          fanBudget,
        );
        addDirectedCandidateEdge(
          edges,
          group[j]!,
          group[i]!,
          relationType,
          "inferred",
          "conductive",
          weight,
          fanBudget,
        );
      }
    }
  }
}

function pushGroupEntry(map: Map<string, string[]>, key: string, value: string): void {
  if (!key) return;
  const list = map.get(key) ?? [];
  list.push(value);
  map.set(key, list);
}

function addInferredStructureEdges(
  edges: Map<string, Omit<AssociativeGraphEdge, "edgeFeatures">>,
  nodes: readonly AssociativeGraphNode[],
  visibleIds: ReadonlySet<string>,
): void {
  const byTrigger = new Map<string, string[]>();
  const byStateKey = new Map<string, string[]>();
  for (const item of nodes) {
    const m = item.memory;
    if (m.supersedesId && visibleIds.has(m.supersedesId)) {
      addDirectedCandidateEdge(
        edges,
        m.id,
        m.supersedesId,
        "supersedes",
        "explicit",
        "regulatory",
        0.95,
        false,
      );
    }
    for (const relId of m.relatedMemoryIds) {
      if (visibleIds.has(relId)) {
        addDirectedCandidateEdge(
          edges,
          m.id,
          relId,
          "related_to",
          "explicit",
          "conductive",
          0.72,
          true,
        );
        addDirectedCandidateEdge(
          edges,
          relId,
          m.id,
          "related_to",
          "explicit",
          "conductive",
          0.72,
          true,
        );
      }
    }
    for (const trig of item.meta.triggers) pushGroupEntry(byTrigger, normalize(trig), m.id);
    if (m.stateKey) pushGroupEntry(byStateKey, m.stateKey, m.id);
  }
  addCliqueEdges(edges, byTrigger, "shared_concept", 0.48, true);
  addCliqueEdges(edges, byStateKey, "same_state", 0.55, false);
}

function addPlasticityEdges(
  edges: Map<string, Omit<AssociativeGraphEdge, "edgeFeatures">>,
  visibleIds: ReadonlySet<string>,
  plasticity: AssociativePlasticityOverlay | undefined,
): void {
  if (!plasticity) return;
  for (const entry of plasticity.edges.values()) {
    if (!visibleIds.has(entry.sourceMemoryId) || !visibleIds.has(entry.targetMemoryId)) continue;
    if (entry.deltaWeight > 0.02) {
      addDirectedCandidateEdge(
        edges,
        entry.sourceMemoryId,
        entry.targetMemoryId,
        "associative_prior",
        "associative_prior",
        "conductive",
        clamp01(0.3 + entry.deltaWeight),
        true,
      );
    } else if (entry.deltaWeight < -0.02) {
      addDirectedCandidateEdge(
        edges,
        entry.sourceMemoryId,
        entry.targetMemoryId,
        "associative_prior",
        "associative_prior",
        "regulatory",
        clamp01(-entry.deltaWeight),
        false,
      );
    }
  }
}

function addSemanticKnnEdges(
  edges: Map<string, Omit<AssociativeGraphEdge, "edgeFeatures">>,
  nodes: readonly AssociativeGraphNode[],
  threshold = 0.68,
): void {
  const denseNodes = nodes.filter((node) => Boolean(node.denseVector));
  if (denseNodes.length < 2) return;
  for (let i = 0; i < denseNodes.length; i += 1) {
    const src = denseNodes[i]!;
    const ranked: Array<{ id: string; sim: number }> = [];
    for (let j = 0; j < denseNodes.length; j += 1) {
      if (i === j) continue;
      const tgt = denseNodes[j]!;
      const sim = cosineSimilarity(src.denseVector!, tgt.denseVector!);
      if (sim >= threshold) ranked.push({ id: tgt.memory.id, sim });
    }
    ranked.sort((a, b) => b.sim - a.sim || a.id.localeCompare(b.id));
    for (const hit of ranked.slice(0, 2)) {
      addDirectedCandidateEdge(
        edges,
        src.memory.id,
        hit.id,
        "semantic_knn",
        "inferred",
        "conductive",
        hit.sim * 0.85,
        true,
      );
    }
  }
}

function applySubgraphDenseGeometry(nodes: readonly AssociativeGraphNode[]): void {
  if (nodes.length === 0) return;
  let sum = 0;
  for (const node of nodes) sum += node.vectorSim;
  const mean = sum / nodes.length;
  let sq = 0;
  for (const node of nodes) sq += (node.vectorSim - mean) ** 2;
  const std = Math.max(0.05, Math.sqrt(sq / nodes.length));
  for (const node of nodes) {
    node.nodeFeatures[12] = clamp01(0.5 + (node.vectorSim - mean) / (2 * std));
    node.nodeFeatures[13] = node.denseVector ? 1 : 0;
  }
}

function buildSingleGraphNode(
  memory: MemoryRecord,
  node: MemoryNode,
  seedHit: SearchCandidate | MemorySearchResult | undefined,
  maxSeedScore: number,
  queryNorm: string,
  terms: readonly string[],
  queryHashVector: Float32Array,
  queryDenseVector: Float32Array | undefined,
  denseVector: Float32Array | undefined,
  nowMs: number,
): AssociativeGraphNode {
  const meta = extractAssociativeNodeMeta(memory, node);
  const rawLex = lexicalTextScore(
    queryNorm,
    `${memory.statement} ${node.canonicalName} ${node.summary} ${meta.triggers.join(" ")}`,
    terms,
  );
  const lexicalSim = seedHit?.lexicalScore
    ? seedHit.lexicalScore / (seedHit.lexicalScore + 8)
    : rawLex / (rawLex + 8);
  const hashVec = hashTextVector(`${memory.statement} ${meta.triggers.join(" ")}`);
  const seedScore = seedHit ? clamp01(seedHit.combinedScore / maxSeedScore) : 0;
  const triggerHit = meta.triggers.some((t) => queryNorm.includes(normalize(t))) ? 1 : 0;
  const nativeDenseSim =
    queryDenseVector && denseVector && queryDenseVector.length === denseVector.length
      ? clamp01(cosineSimilarity(queryDenseVector, denseVector))
      : undefined;
  const rawVectorSim = seedHit?.vectorScore
    ? clamp01(seedHit.vectorScore)
    : (nativeDenseSim ?? Math.max(0, (cosineSimilarity(queryHashVector, hashVec) - 0.28) / 0.72));
  return {
    memory,
    node,
    meta,
    seedScore,
    lexicalSim,
    vectorSim: rawVectorSim,
    hashVector: hashVec,
    ...(denseVector ? { denseVector } : {}),
    nodeFeatures: buildNodeFeatureVector(
      memory,
      node,
      meta,
      seedScore,
      lexicalSim,
      rawVectorSim,
      triggerHit,
      nowMs,
    ),
  };
}

function pairDenseCoherence(
  src: AssociativeGraphNode | undefined,
  tgt: AssociativeGraphNode | undefined,
): number {
  if (!src?.denseVector || !tgt?.denseVector) return 0.5;
  if (src.denseVector.length !== tgt.denseVector.length) return 0.5;
  return clamp01(cosineSimilarity(src.denseVector, tgt.denseVector));
}

function finalizeSubgraphEdges(
  nodes: readonly AssociativeGraphNode[],
  nodeIndexById: ReadonlyMap<string, number>,
  rawEdges: ReadonlyMap<string, Omit<AssociativeGraphEdge, "edgeFeatures">>,
  seedSet: ReadonlySet<string>,
): {
  edges: AssociativeGraphEdge[];
  incomingByNode: number[][];
  outgoingByNode: number[][];
} {
  const outDegree = new Map<string, number>();
  const totalDegree = new Map<string, number>();
  for (const edge of rawEdges.values()) {
    outDegree.set(edge.sourceMemoryId, (outDegree.get(edge.sourceMemoryId) ?? 0) + 1);
    totalDegree.set(edge.sourceMemoryId, (totalDegree.get(edge.sourceMemoryId) ?? 0) + 1);
    totalDegree.set(edge.targetMemoryId, (totalDegree.get(edge.targetMemoryId) ?? 0) + 1);
  }
  for (const node of nodes) {
    node.nodeFeatures[11] = clamp01(Math.log2(1 + (totalDegree.get(node.memory.id) ?? 0)) / 5);
  }
  const edges: AssociativeGraphEdge[] = [];
  const incomingByNode: number[][] = nodes.map(() => []);
  const outgoingByNode: number[][] = nodes.map(() => []);
  for (const raw of rawEdges.values()) {
    const fanDilution =
      raw.fanDilution > 0 ? 1 + Math.log(Math.max(1, outDegree.get(raw.sourceMemoryId) ?? 1)) : 1;
    const sIdx = nodeIndexById.get(raw.sourceMemoryId);
    const tIdx = nodeIndexById.get(raw.targetMemoryId);
    const coherence = pairDenseCoherence(
      sIdx !== undefined ? nodes[sIdx] : undefined,
      tIdx !== undefined ? nodes[tIdx] : undefined,
    );
    const finalized: AssociativeGraphEdge = {
      ...raw,
      fanDilution,
      edgeFeatures: buildEdgeFeatureVector(
        { ...raw, fanDilution },
        seedSet.has(raw.sourceMemoryId),
        coherence,
      ),
    };
    const idx = edges.length;
    edges.push(finalized);
    if (sIdx !== undefined && tIdx !== undefined) {
      outgoingByNode[sIdx]!.push(idx);
      incomingByNode[tIdx]!.push(idx);
    }
  }
  return { edges, incomingByNode, outgoingByNode };
}

export function buildAssociativeSubgraph(input: {
  readonly queryText: string;
  readonly now: string;
  readonly seeds: readonly MemorySearchResult[];
  readonly memories: readonly MemoryRecord[];
  readonly nodesById: ReadonlyMap<string, MemoryNode>;
  readonly nodeRelations: readonly NodeRelation[];
  readonly memoryRelations: readonly MemoryRelationRecord[];
  readonly plasticity?: AssociativePlasticityOverlay;
  readonly queryDenseVector?: Float32Array;
  readonly denseVectorsById?: ReadonlyMap<string, Float32Array>;
  readonly queryLinks?: readonly AssociativeQueryLink[];
}): AssociativeSubgraph {
  const queryNorm = normalize(input.queryText);
  const terms = searchTerms(queryNorm);
  const queryHashVector = hashTextVector(input.queryText);
  const seedById = new Map(input.seeds.map((hit) => [hit.memory.id, hit]));
  const maxSeedScore = input.seeds.reduce((m, s) => Math.max(m, s.combinedScore), 0) || 1;
  const nowMs = Date.parse(input.now) || Date.now();

  const nodes: AssociativeGraphNode[] = [];
  const nodeIndexById = new Map<string, number>();
  const nodesByExplicitNodeId = new Map<string, string[]>();

  for (const memory of input.memories) {
    const fallbackNode = unboundMemoryNode(memory.residence, memory.createdAt);
    const node = memory.nodeId
      ? (input.nodesById.get(memory.nodeId) ?? fallbackNode)
      : fallbackNode;
    const rawDense = input.denseVectorsById?.get(memory.id);
    const denseVec = rawDense ? normalizeUnitVector(rawDense) : undefined;
    const built = buildSingleGraphNode(
      memory,
      node,
      seedById.get(memory.id),
      maxSeedScore,
      queryNorm,
      terms,
      queryHashVector,
      input.queryDenseVector,
      denseVec,
      nowMs,
    );
    nodeIndexById.set(memory.id, nodes.length);
    nodes.push(built);
    if (node.id) pushGroupEntry(nodesByExplicitNodeId, node.id, memory.id);
  }
  applySubgraphDenseGeometry(nodes);

  const visibleIds = new Set(nodes.map((n) => n.memory.id));
  const rawEdges = new Map<string, Omit<AssociativeGraphEdge, "edgeFeatures">>();
  addExplicitMemoryRelationEdges(rawEdges, visibleIds, input.memoryRelations);
  addNodeRelationEdges(rawEdges, nodesByExplicitNodeId, input.nodeRelations);
  addInferredStructureEdges(rawEdges, nodes, visibleIds);
  addSemanticKnnEdges(rawEdges, nodes);
  addPlasticityEdges(rawEdges, visibleIds, input.plasticity);
  for (const link of input.queryLinks ?? []) {
    if (!visibleIds.has(link.sourceMemoryId) || !visibleIds.has(link.targetMemoryId)) continue;
    addDirectedCandidateEdge(
      rawEdges,
      link.sourceMemoryId,
      link.targetMemoryId,
      "query_association",
      "inferred",
      "conductive",
      link.weight,
      true,
    );
  }

  const seedSet = new Set(input.seeds.map((s) => s.memory.id));
  const { edges, incomingByNode, outgoingByNode } = finalizeSubgraphEdges(
    nodes,
    nodeIndexById,
    rawEdges,
    seedSet,
  );
  return {
    queryText: input.queryText,
    queryHashVector,
    nodes,
    nodeIndexById,
    edges,
    incomingByNode,
    outgoingByNode,
    seedMemoryIds: [...seedSet],
  };
}

function matchesTriggerPhrase(haystackNorm: string, trigger: string): boolean {
  const norm = normalize(trigger);
  return Boolean(norm) && haystackNorm.includes(norm);
}

function passesLogicalTriggerFilters(scanCorpus: string, meta: AssociativeNodeMeta): boolean {
  if (meta.excludeTriggers.some((phrase) => matchesTriggerPhrase(scanCorpus, phrase))) return false;
  return meta.requireAllTriggers.every((phrase) => matchesTriggerPhrase(scanCorpus, phrase));
}

function evaluateTimingEligibility(
  nodeId: string,
  meta: AssociativeNodeMeta,
  directMatched: boolean,
  session: AssociativeSessionState | undefined,
): { eligible: boolean; stickyActive: boolean; cooled: boolean } {
  const currentTurn = (session?.turn ?? 0) + 1;
  const trace = session?.nodeTraces.get(nodeId);
  const stickyActive = Boolean(trace && trace.stickyUntilTurn >= currentTurn);
  const cooled = Boolean(trace && trace.cooldownUntilTurn >= currentTurn && !stickyActive);
  if (cooled) return { eligible: false, stickyActive: false, cooled: true };
  if (!directMatched) return { eligible: stickyActive, stickyActive, cooled: false };
  if (meta.delayTurns <= 0) return { eligible: true, stickyActive, cooled: false };
  const firstCue = trace?.firstCueTurn ?? currentTurn;
  return {
    eligible: stickyActive || currentTurn - firstCue >= meta.delayTurns,
    stickyActive,
    cooled: false,
  };
}

function toEdgeStepType(type: AssociativeEdgeRelationType): NodeRelationType {
  if (
    type === "shared_concept" ||
    type === "sequential" ||
    type === "same_state" ||
    type === "associative_prior" ||
    type === "semantic_knn" ||
    type === "query_association"
  ) {
    return "related_to";
  }
  return type;
}

function matchRecursiveTriggerSource(
  subgraph: AssociativeSubgraph,
  frontier: readonly number[],
  targetIdx: number,
  depth: number,
): { sourceIdx: number; step: EdgePathStep } | null {
  const target = subgraph.nodes[targetIdx]!;
  for (const srcIdx of frontier) {
    const src = subgraph.nodes[srcIdx]!;
    const srcText = normalize(`${src.memory.statement} ${src.node.summary}`);
    const literalHit =
      target.meta.triggers.some((t) => matchesTriggerPhrase(srcText, t)) ||
      (target.node.canonicalName
        ? matchesTriggerPhrase(srcText, target.node.canonicalName)
        : false);
    if (literalHit) {
      return {
        sourceIdx: srcIdx,
        step: {
          relationId: `wi:${src.memory.id}->${target.memory.id}`,
          sourceNodeId: src.memory.id,
          targetNodeId: target.memory.id,
          relationType: "related_to",
          hop: depth,
        },
      };
    }
  }
  for (const edgeIdx of subgraph.incomingByNode[targetIdx]!) {
    const edge = subgraph.edges[edgeIdx]!;
    const followsRead = edge.relationType === "query_association";
    if (edge.channel !== "conductive" || (edge.authority !== "explicit" && !followsRead)) continue;
    const srcIdx = subgraph.nodeIndexById.get(edge.sourceMemoryId);
    if (srcIdx !== undefined && frontier.includes(srcIdx)) {
      return {
        sourceIdx: srcIdx,
        step: {
          relationId: edge.id,
          sourceNodeId: edge.sourceMemoryId,
          targetNodeId: edge.targetMemoryId,
          relationType: toEdgeStepType(edge.relationType),
          hop: depth,
        },
      };
    }
  }
  return null;
}

function applyRegulatoryEdges(
  subgraph: AssociativeSubgraph,
  activations: Float32Array,
  suppressedIds: Set<string>,
): void {
  for (const edge of subgraph.edges) {
    if (edge.channel !== "regulatory") continue;
    const srcIdx = subgraph.nodeIndexById.get(edge.sourceMemoryId);
    const tgtIdx = subgraph.nodeIndexById.get(edge.targetMemoryId);
    if (srcIdx === undefined || tgtIdx === undefined) continue;
    if (activations[srcIdx]! > 0.25 && activations[tgtIdx]! > 0) {
      activations[tgtIdx] = clamp01(activations[tgtIdx]! * (1 - 0.85 * edge.weight));
      if (activations[tgtIdx]! < 0.15) suppressedIds.add(edge.targetMemoryId);
    }
  }
}

function seedWorldInfoFrontier(
  subgraph: AssociativeSubgraph,
  primaryCorpus: string,
  session: AssociativeSessionState | undefined,
  activations: Float32Array,
  paths: Map<string, EdgePathStep[]>,
  suppressedIds: Set<string>,
): { frontier: number[]; visited: Set<number> } {
  const frontier: number[] = [];
  const visited = new Set<number>();
  for (let i = 0; i < subgraph.nodes.length; i += 1) {
    const item = subgraph.nodes[i]!;
    const kwHit =
      item.meta.triggers.some((t) => matchesTriggerPhrase(primaryCorpus, t)) ||
      (item.node.canonicalName
        ? matchesTriggerPhrase(primaryCorpus, item.node.canonicalName)
        : false);
    const timing = evaluateTimingEligibility(
      item.memory.id,
      item.meta,
      kwHit || item.seedScore >= 0.45,
      session,
    );
    if (timing.cooled || !passesLogicalTriggerFilters(primaryCorpus, item.meta)) {
      if (timing.cooled) suppressedIds.add(item.memory.id);
      continue;
    }
    if (!timing.stickyActive && !kwHit && item.seedScore < 0.45) continue;
    activations[i] = timing.stickyActive
      ? Math.max(0.68, item.seedScore)
      : kwHit
        ? Math.max(0.82, item.seedScore)
        : clamp01(item.seedScore * 0.9);
    paths.set(item.memory.id, []);
    if (!item.meta.preventRecursion) {
      visited.add(i);
      frontier.push(i);
    }
  }
  return { frontier, visited };
}

function expandWorldInfoLayer(
  subgraph: AssociativeSubgraph,
  frontier: readonly number[],
  visited: Set<number>,
  activations: Float32Array,
  paths: Map<string, EdgePathStep[]>,
  primaryCorpus: string,
  session: AssociativeSessionState | undefined,
  depth: number,
  decay: number,
): number[] {
  const recursiveText = normalize(
    frontier
      .map((idx) => `${subgraph.nodes[idx]!.memory.statement} ${subgraph.nodes[idx]!.node.summary}`)
      .join(" "),
  );
  const fullCorpus = `${primaryCorpus} ${recursiveText}`;
  const nextFrontier: number[] = [];
  for (let j = 0; j < subgraph.nodes.length; j += 1) {
    if (activations[j]! > 0) continue;
    const target = subgraph.nodes[j]!;
    if (!passesLogicalTriggerFilters(fullCorpus, target.meta)) continue;
    const hit = matchRecursiveTriggerSource(subgraph, frontier, j, depth);
    if (!hit || !evaluateTimingEligibility(target.memory.id, target.meta, true, session).eligible)
      continue;
    activations[j] = clamp01(activations[hit.sourceIdx]! * Math.pow(decay, depth));
    paths.set(target.memory.id, [
      ...(paths.get(subgraph.nodes[hit.sourceIdx]!.memory.id) ?? []),
      hit.step,
    ]);
    if (!target.meta.preventRecursion && !visited.has(j)) {
      visited.add(j);
      nextFrontier.push(j);
    }
  }
  return nextFrontier;
}

/** Mechanism 1: SillyTavern Lorebook-style deterministic recursive + sticky/cooldown/delay cascade. */
export function propagateWorldInfoRecursive(
  subgraph: AssociativeSubgraph,
  session?: AssociativeSessionState,
  params: AssociativePropagationParams = {},
): AssociativePropagationOutput {
  const maxDepth = Math.max(0, Math.min(4, Math.floor(params.maxRecursionDepth ?? 2)));
  const decay = clamp01(params.decay ?? 0.78);
  const activations = new Float32Array(subgraph.nodes.length);
  const paths = new Map<string, EdgePathStep[]>();
  const suppressedIds = new Set<string>();
  const primaryCorpus = normalize(
    `${subgraph.queryText} ${session?.recentTurns.slice(-2).join(" ") ?? ""}`,
  );
  const { frontier: initialFrontier, visited } = seedWorldInfoFrontier(
    subgraph,
    primaryCorpus,
    session,
    activations,
    paths,
    suppressedIds,
  );
  let frontier = initialFrontier;

  let rounds = 0;
  for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth += 1) {
    rounds = depth;
    frontier = expandWorldInfoLayer(
      subgraph,
      frontier,
      visited,
      activations,
      paths,
      primaryCorpus,
      session,
      depth,
      decay,
    );
  }

  applyRegulatoryEdges(subgraph, activations, suppressedIds);
  return {
    mechanism: "world_info_recursive",
    subgraph,
    activations,
    paths,
    suppressedIds: [...suppressedIds],
    rounds,
    converged: true,
    nextSessionState: session
      ? advanceAssociativeSessionState(session, subgraph, topActivatedIds(subgraph, activations, 6))
      : undefined,
  };
}

function applySessionSeedPrior(
  base: number,
  node: AssociativeGraphNode,
  session: AssociativeSessionState,
  currentTurn: number,
  contextBlend: number,
  traceWeight: number,
): number {
  const ctxSim =
    session.denseContextVector &&
    node.denseVector &&
    session.denseContextVector.length === node.denseVector.length
      ? cosineSimilarity(session.denseContextVector, node.denseVector)
      : cosineSimilarity(session.contextVector, node.hashVector);
  const next = clamp01(base + contextBlend * Math.max(0, ctxSim));
  const trace = session.nodeTraces.get(node.memory.id);
  if (!trace) return next;
  if (trace.stickyUntilTurn >= currentTurn) return Math.max(next, 0.65);
  if (trace.cooldownUntilTurn >= currentTurn) return next * 0.2;
  return clamp01(next + traceWeight * trace.cumulative);
}

function buildSeedVector(
  subgraph: AssociativeSubgraph,
  session?: AssociativeSessionState,
  params: AssociativePropagationParams = {},
): Float32Array {
  const n = subgraph.nodes.length;
  const seeds = new Float32Array(n);
  const contextBlend = clamp01(params.contextBlend ?? 0.22);
  const traceWeight = clamp01(params.traceWeight ?? 0.25);
  const currentTurn = (session?.turn ?? 0) + 1;
  for (let i = 0; i < n; i += 1) {
    const node = subgraph.nodes[i]!;
    let base = Math.max(node.seedScore, node.lexicalSim * 0.85, node.vectorSim * 0.75);
    if (node.nodeFeatures[3]! > 0.5) base = Math.max(base, 0.72);
    if (session)
      base = applySessionSeedPrior(base, node, session, currentTurn, contextBlend, traceWeight);
    seeds[i] = clamp01(base);
  }
  return seeds;
}

function aggregateIncomingNode(
  subgraph: AssociativeSubgraph,
  current: Float32Array,
  targetIdx: number,
): {
  condSum: number;
  regSum: number;
  bestSource: number;
  bestEdge: AssociativeGraphEdge | undefined;
} {
  let condSum = 0;
  let regSum = 0;
  let bestSource = -1;
  let bestContribution = 0;
  let bestEdge: AssociativeGraphEdge | undefined;
  for (const edgeIdx of subgraph.incomingByNode[targetIdx]!) {
    const edge = subgraph.edges[edgeIdx]!;
    const srcIdx = subgraph.nodeIndexById.get(edge.sourceMemoryId);
    if (srcIdx === undefined || current[srcIdx]! <= 0.01) continue;
    if (edge.channel === "conductive") {
      const msg = (current[srcIdx]! * edge.weight) / Math.max(1, edge.fanDilution);
      condSum += msg;
      if (msg > bestContribution) {
        bestContribution = msg;
        bestSource = srcIdx;
        bestEdge = edge;
      }
    } else {
      regSum += current[srcIdx]! * edge.weight;
    }
  }
  return { condSum, regSum, bestSource, bestEdge };
}

function propagateIterative(
  subgraph: AssociativeSubgraph,
  seeds: Float32Array,
  params: AssociativePropagationParams,
): {
  activations: Float32Array;
  paths: Map<string, EdgePathStep[]>;
  suppressedIds: string[];
  rounds: number;
  converged: boolean;
} {
  const n = subgraph.nodes.length;
  const maxRounds = Math.max(1, Math.min(6, Math.floor(params.maxRounds ?? 3)));
  const alpha = clamp01(params.alpha ?? 0.78);
  const kappa = clampRange(params.kappa ?? 1.65, 0.2, 5);
  const gamma = clampRange(params.inhibitionGamma ?? 0.85, 0, 2);

  let current = Float32Array.from(seeds);
  const paths = new Map<string, EdgePathStep[]>();
  for (let i = 0; i < n; i += 1) {
    if (seeds[i]! >= 0.35) paths.set(subgraph.nodes[i]!.memory.id, []);
  }

  let converged = false;
  let rounds = 0;
  for (let round = 1; round <= maxRounds; round += 1) {
    rounds = round;
    const next = new Float32Array(n);
    let maxDelta = 0;
    for (let i = 0; i < n; i += 1) {
      const { condSum, regSum, bestSource, bestEdge } = aggregateIncomingNode(subgraph, current, i);
      const condGain = 1 - Math.exp(-kappa * condSum);
      const nextVal = clamp01((1 - alpha) * seeds[i]! + alpha * condGain - gamma * regSum);
      next[i] = Math.max(nextVal, seeds[i]! * (1 - clamp01(regSum)));
      maxDelta = Math.max(maxDelta, Math.abs(next[i]! - current[i]!));
      if (
        bestSource >= 0 &&
        bestEdge &&
        !paths.has(subgraph.nodes[i]!.memory.id) &&
        next[i]! >= 0.22
      ) {
        paths.set(subgraph.nodes[i]!.memory.id, [
          ...(paths.get(subgraph.nodes[bestSource]!.memory.id) ?? []),
          {
            relationId: bestEdge.id,
            sourceNodeId: bestEdge.sourceMemoryId,
            targetNodeId: bestEdge.targetMemoryId,
            relationType: toEdgeStepType(bestEdge.relationType),
            hop: round,
          },
        ]);
      }
    }
    current = next;
    if (maxDelta < 1e-4) {
      converged = true;
      break;
    }
  }
  const suppressedIds = subgraph.nodes
    .filter((_node, i) => seeds[i]! > 0.25 && current[i]! < seeds[i]! * 0.5)
    .map((node) => node.memory.id);
  return { activations: current, paths, suppressedIds, rounds, converged };
}

/** Mechanism 2: Damped conjunctive spreading activation with fan dilution and regulatory inhibition. */
export function propagateWeightedSpreading(
  subgraph: AssociativeSubgraph,
  params: AssociativePropagationParams = {},
): AssociativePropagationOutput {
  const seeds = buildSeedVector(subgraph, undefined, params);
  return {
    mechanism: "weighted_spreading",
    subgraph,
    ...propagateIterative(subgraph, seeds, params),
  };
}

/** Mechanism 3: Cumulative session state with CMR leaky unit-norm context drift + spreading. */
export function propagateStatefulCmr(
  subgraph: AssociativeSubgraph,
  session?: AssociativeSessionState,
  params: AssociativePropagationParams = {},
): AssociativePropagationOutput {
  const baseSession = session ?? createAssociativeSessionState("default");
  const seeds = buildSeedVector(subgraph, baseSession, params);
  const res = propagateIterative(subgraph, seeds, params);
  const topIds = topActivatedIds(subgraph, res.activations, 6);
  return {
    mechanism: "stateful_cmr",
    subgraph,
    ...res,
    nextSessionState: advanceAssociativeSessionState(baseSession, subgraph, topIds),
  };
}

function bestConductiveIncomingStep(
  subgraph: AssociativeSubgraph,
  targetIdx: number,
  scored: AssociativeScorerResult,
): EdgePathStep[] {
  let bestSrc: AssociativeGraphEdge | undefined;
  let bestSrcIdx = -1;
  let bestScore = -1;
  for (const edgeIdx of subgraph.incomingByNode[targetIdx]!) {
    const edge = subgraph.edges[edgeIdx]!;
    const srcIdx = subgraph.nodeIndexById.get(edge.sourceMemoryId);
    if (srcIdx === undefined || edge.channel !== "conductive") continue;
    const w =
      (scored.edgeAttentions?.get(edge.id) ?? edge.weight) * (scored.activations[srcIdx] ?? 0);
    if (w > bestScore) {
      bestScore = w;
      bestSrc = edge;
      bestSrcIdx = srcIdx;
    }
  }
  if (!bestSrc) return [];
  const srcNode = bestSrcIdx >= 0 ? subgraph.nodes[bestSrcIdx] : undefined;
  const hop = srcNode && (srcNode.seedScore >= 0.35 || srcNode.lexicalSim >= 0.35) ? 1 : 2;
  return [
    {
      relationId: bestSrc.id,
      sourceNodeId: bestSrc.sourceMemoryId,
      targetNodeId: bestSrc.targetMemoryId,
      relationType: toEdgeStepType(bestSrc.relationType),
      hop,
    },
  ];
}

/** Mechanism 4: Pluggable neural associative scorer (e.g. Lab GAT) with deterministic fallback. */
export function propagateAssociativeModel(
  subgraph: AssociativeSubgraph,
  model?: AssociativeScorerLike,
  plasticity?: AssociativePlasticityOverlay,
  session?: AssociativeSessionState,
  params: AssociativePropagationParams = {},
): AssociativePropagationOutput {
  if (!model) return propagateWeightedSpreading(subgraph, params);
  const scored = model.scoreSubgraph(subgraph, plasticity, session);
  const paths = new Map<string, EdgePathStep[]>();
  const suppressedIds: string[] = [];
  for (let i = 0; i < subgraph.nodes.length; i += 1) {
    const node = subgraph.nodes[i]!;
    const act = scored.activations[i] ?? 0;
    if (node.seedScore > 0.3 && act < 0.25) suppressedIds.push(node.memory.id);
    if (act >= 0.25) {
      paths.set(
        node.memory.id,
        node.seedScore >= 0.4 ? [] : bestConductiveIncomingStep(subgraph, i, scored),
      );
    }
  }
  return {
    mechanism: `model:${model.id}`,
    subgraph,
    activations: scored.activations,
    paths,
    suppressedIds,
    rounds: scored.rounds,
    converged: true,
    nextSessionState: session
      ? advanceAssociativeSessionState(
          session,
          subgraph,
          topActivatedIds(subgraph, scored.activations, 6),
        )
      : undefined,
  };
}

function topActivatedIds(
  subgraph: AssociativeSubgraph,
  activations: Float32Array,
  k: number,
): string[] {
  return subgraph.nodes
    .map((node, index) => ({ id: node.memory.id, act: activations[index] ?? 0 }))
    .filter((entry) => entry.act > 0.2)
    .sort((a, b) => b.act - a.act || a.id.localeCompare(b.id))
    .slice(0, k)
    .map((entry) => entry.id);
}

function computeNextContextVector(
  prevVec: Float32Array,
  subgraph: AssociativeSubgraph,
  activatedIds: readonly string[],
  beta: number,
): Float32Array {
  const retrievedVec = new Float32Array(ASSOCIATIVE_HASH_DIM);
  for (const id of activatedIds) {
    const idx = subgraph.nodeIndexById.get(id);
    if (idx === undefined) continue;
    const hv = subgraph.nodes[idx]!.hashVector;
    for (let d = 0; d < ASSOCIATIVE_HASH_DIM; d += 1) retrievedVec[d] += hv[d]!;
  }
  const normRetrieved = normalizeUnitVector(retrievedVec);
  const nextContext = new Float32Array(ASSOCIATIVE_HASH_DIM);
  for (let d = 0; d < ASSOCIATIVE_HASH_DIM; d += 1) {
    nextContext[d] = (1 - beta) * prevVec[d]! + beta * normRetrieved[d]!;
  }
  return normalizeUnitVector(nextContext);
}

function nextTraceForActiveNode(
  node: AssociativeGraphNode,
  oldTrace: AssociativeNodeTrace | undefined,
  nextTurn: number,
): AssociativeNodeTrace {
  const stickyEnd =
    node.meta.stickyTurns > 0 ? nextTurn + node.meta.stickyTurns : (oldTrace?.stickyUntilTurn ?? 0);
  const cooldownEnd =
    node.meta.cooldownTurns > 0 && stickyEnd <= nextTurn
      ? nextTurn + node.meta.cooldownTurns
      : (oldTrace?.cooldownUntilTurn ?? 0);
  return {
    cumulative: clamp01((oldTrace?.cumulative ?? 0) + 0.5),
    stickyUntilTurn: stickyEnd,
    cooldownUntilTurn: cooldownEnd,
    firstCueTurn: oldTrace?.firstCueTurn ?? nextTurn,
    lastActivatedTurn: nextTurn,
  };
}

function updateNodeTraceMap(
  prevTraces: ReadonlyMap<string, AssociativeNodeTrace>,
  subgraph: AssociativeSubgraph,
  activeSet: ReadonlySet<string>,
  nextTurn: number,
  decay: number,
  maxTrackedNodes: number,
): Map<string, AssociativeNodeTrace> {
  const nextTraces = new Map<string, AssociativeNodeTrace>();
  for (const [id, trace] of prevTraces) {
    const decayed = trace.cumulative * decay;
    if (
      decayed >= 0.02 ||
      trace.stickyUntilTurn >= nextTurn ||
      trace.cooldownUntilTurn >= nextTurn
    ) {
      nextTraces.set(id, { ...trace, cumulative: decayed });
    }
  }
  for (const node of subgraph.nodes) {
    const id = node.memory.id;
    const oldTrace = nextTraces.get(id);
    if (activeSet.has(id)) {
      nextTraces.set(id, nextTraceForActiveNode(node, oldTrace, nextTurn));
    } else if (node.meta.delayTurns > 0 && node.lexicalSim > 0.25 && !oldTrace) {
      nextTraces.set(id, {
        cumulative: 0.1,
        stickyUntilTurn: 0,
        cooldownUntilTurn: 0,
        firstCueTurn: nextTurn,
        lastActivatedTurn: 0,
      });
    }
  }
  if (nextTraces.size > maxTrackedNodes) {
    const sorted = [...nextTraces.entries()].sort(
      (a, b) =>
        a[1].lastActivatedTurn - b[1].lastActivatedTurn || a[1].cumulative - b[1].cumulative,
    );
    for (let i = 0; i < nextTraces.size - maxTrackedNodes; i += 1) nextTraces.delete(sorted[i]![0]);
  }
  return nextTraces;
}

function computeNextDenseContextVector(
  prevVec: Float32Array | undefined,
  subgraph: AssociativeSubgraph,
  activatedIds: readonly string[],
  beta: number,
): Float32Array | undefined {
  const denseSample = subgraph.nodes.find((n) => n.denseVector)?.denseVector;
  if (!denseSample) return prevVec;
  const dim = denseSample.length;
  const retrievedVec = new Float32Array(dim);
  let count = 0;
  for (const id of activatedIds) {
    const idx = subgraph.nodeIndexById.get(id);
    const dv = idx !== undefined ? subgraph.nodes[idx]!.denseVector : undefined;
    if (!dv || dv.length !== dim) continue;
    for (let d = 0; d < dim; d += 1) retrievedVec[d] += dv[d]!;
    count += 1;
  }
  if (count === 0) return prevVec;
  const normRetrieved = normalizeUnitVector(retrievedVec);
  const basePrev = prevVec && prevVec.length === dim ? prevVec : new Float32Array(dim);
  const nextContext = new Float32Array(dim);
  for (let d = 0; d < dim; d += 1) {
    nextContext[d] = (1 - beta) * basePrev[d]! + beta * normRetrieved[d]!;
  }
  return normalizeUnitVector(nextContext);
}

/** Advance ephemeral CMR unit-norm context vector + sticky/cooldown/delay state without touching persistence. */
export function advanceAssociativeSessionState(
  prev: AssociativeSessionState,
  subgraph: AssociativeSubgraph,
  activatedIds: readonly string[],
  options: { readonly driftBeta?: number; readonly traceDecay?: number } = {},
): AssociativeSessionState {
  const beta = clamp01(options.driftBeta ?? 0.35);
  const nextTurn = prev.turn + 1;
  const contextVector = computeNextContextVector(prev.contextVector, subgraph, activatedIds, beta);
  const denseContextVector = computeNextDenseContextVector(
    prev.denseContextVector,
    subgraph,
    activatedIds,
    beta,
  );
  const nodeTraces = updateNodeTraceMap(
    prev.nodeTraces,
    subgraph,
    new Set(activatedIds),
    nextTurn,
    clamp01(options.traceDecay ?? 0.65),
    prev.maxTrackedNodes,
  );
  return {
    sessionId: prev.sessionId,
    turn: nextTurn,
    contextVector,
    ...(denseContextVector ? { denseContextVector } : {}),
    recentTurns: [...prev.recentTurns, subgraph.queryText].slice(-4),
    nodeTraces,
    maxTrackedNodes: prev.maxTrackedNodes,
  };
}

function plasticityPairKey(sourceMemoryId: string, targetMemoryId: string): string {
  return `${sourceMemoryId}->${targetMemoryId}`;
}

function trimPlasticityEdges(
  edges: Map<string, AssociativePlasticityEdge>,
  maxEdges: number,
): void {
  if (edges.size <= maxEdges) return;
  const ordered = [...edges.values()].sort(
    (a, b) =>
      Math.abs(a.deltaWeight) - Math.abs(b.deltaWeight) || a.updatedAtTurn - b.updatedAtTurn,
  );
  for (let i = 0; i < edges.size - maxEdges; i += 1) edges.delete(ordered[i]!.key);
}

/** Bounded Rescorla-Wagner prediction-error plasticity update from verified task outcomes. */
export function updateOutcomeVerifiedPlasticity(
  overlay: AssociativePlasticityOverlay,
  pairs: ReadonlyArray<{ readonly sourceMemoryId: string; readonly targetMemoryId: string }>,
  outcomeUtility: number,
  predictedUtility: number,
  options: {
    readonly learningRate?: number;
    readonly weightDecay?: number;
    readonly turn?: number;
  } = {},
): AssociativePlasticityOverlay {
  const lr = clamp01(options.learningRate ?? 0.12);
  const decay = clamp01(options.weightDecay ?? 0.02);
  const turn = options.turn ?? 0;
  const error = clamp01(outcomeUtility) - clamp01(predictedUtility);
  const nextEdges = new Map(overlay.edges);
  for (const pair of pairs) {
    if (pair.sourceMemoryId === pair.targetMemoryId) continue;
    const key = plasticityPairKey(pair.sourceMemoryId, pair.targetMemoryId);
    const prev = nextEdges.get(key);
    nextEdges.set(key, {
      key,
      sourceMemoryId: pair.sourceMemoryId,
      targetMemoryId: pair.targetMemoryId,
      deltaWeight: clampRange((prev?.deltaWeight ?? 0) * (1 - decay) + lr * error, -0.6, 0.6),
      observations: (prev?.observations ?? 0) + 1,
      utilityWins: (prev?.utilityWins ?? 0) + (outcomeUtility > 0.5 ? 1 : 0),
      updatedAtTurn: turn,
      epistemicKind: "associative_prior",
    });
  }
  trimPlasticityEdges(nextEdges, overlay.maxEdges);
  return { ...overlay, edges: nextEdges };
}

/** Ablation-only ungated Hebbian co-activation rule (demonstrates false-association drift without outcome gating). */
export function updateUngatedHebbianPlasticity(
  overlay: AssociativePlasticityOverlay,
  pairs: ReadonlyArray<{ readonly sourceMemoryId: string; readonly targetMemoryId: string }>,
  options: { readonly learningRate?: number; readonly turn?: number } = {},
): AssociativePlasticityOverlay {
  const lr = clamp01(options.learningRate ?? 0.12);
  const turn = options.turn ?? 0;
  const nextEdges = new Map(overlay.edges);
  for (const pair of pairs) {
    if (pair.sourceMemoryId === pair.targetMemoryId) continue;
    const key = plasticityPairKey(pair.sourceMemoryId, pair.targetMemoryId);
    const prev = nextEdges.get(key);
    nextEdges.set(key, {
      key,
      sourceMemoryId: pair.sourceMemoryId,
      targetMemoryId: pair.targetMemoryId,
      deltaWeight: clampRange((prev?.deltaWeight ?? 0) + lr, -0.6, 0.6),
      observations: (prev?.observations ?? 0) + 1,
      utilityWins: prev?.utilityWins ?? 0,
      updatedAtTurn: turn,
      epistemicKind: "associative_prior",
    });
  }
  trimPlasticityEdges(nextEdges, overlay.maxEdges);
  return { ...overlay, edges: nextEdges };
}

export interface AssociativeDisclosedItem {
  readonly memoryId: string;
  readonly previewComplete: boolean;
  readonly path?: readonly EdgePathStep[];
}

function clickedPairsWithShortcut(
  item: AssociativeDisclosedItem,
): Array<{ readonly sourceMemoryId: string; readonly targetMemoryId: string }> {
  const path = item.path;
  if (!path?.length) return [];
  const pairs = path.map((step) => ({
    sourceMemoryId: step.sourceNodeId,
    targetMemoryId: step.targetNodeId,
  }));
  if (path.length > 1) {
    pairs.push({ sourceMemoryId: path[0]!.sourceNodeId, targetMemoryId: item.memoryId });
  }
  return pairs;
}

function unclickedTerminalPair(
  item: AssociativeDisclosedItem,
  protectedIds: ReadonlySet<string>,
  naiveMode: boolean,
): Array<{ readonly sourceMemoryId: string; readonly targetMemoryId: string }> {
  const lastStep = item.path?.at(-1);
  if (!lastStep) return [];
  if (!naiveMode && protectedIds.has(lastStep.targetNodeId)) return [];
  return [{ sourceMemoryId: lastStep.sourceNodeId, targetMemoryId: lastStep.targetNodeId }];
}

function unclickedClickRate(
  naive: boolean,
  maxClickedRank: number,
  rank: number,
  lr: number,
): { predicted: number; rate: number } | undefined {
  if (naive) return { predicted: 0.55, rate: lr };
  if (maxClickedRank > rank) return { predicted: 0.55, rate: lr * 0.75 };
  if (maxClickedRank === -1) return { predicted: 0.35, rate: lr * 0.35 };
  return undefined;
}

function analyzeClickContext(
  disclosed: readonly AssociativeDisclosedItem[],
  inspectedIds: ReadonlySet<string>,
  naive: boolean,
): { maxClickedRank: number; protectedIds: Set<string> } {
  let maxClickedRank = -1;
  const protectedIds = new Set<string>();
  for (let i = 0; i < disclosed.length; i += 1) {
    const entry = disclosed[i]!;
    if (inspectedIds.has(entry.memoryId)) maxClickedRank = i;
    if (inspectedIds.has(entry.memoryId) || (!naive && entry.previewComplete)) {
      protectedIds.add(entry.memoryId);
    }
  }
  return { maxClickedRank, protectedIds };
}

/** Truncation- and skip-above-aware `get` click attribution: protects complete previews from Good Abandonment LTD. */
export function updateClickAttributionPlasticity(
  overlay: AssociativePlasticityOverlay,
  disclosed: readonly AssociativeDisclosedItem[],
  inspectedIds: ReadonlySet<string>,
  options: {
    readonly turn?: number;
    readonly learningRate?: number;
    readonly naivePunishAllUnclicked?: boolean;
  } = {},
): AssociativePlasticityOverlay {
  const lr = clamp01(options.learningRate ?? 0.16);
  const turn = options.turn ?? 0;
  const naive = Boolean(options.naivePunishAllUnclicked);
  const { maxClickedRank, protectedIds } = analyzeClickContext(disclosed, inspectedIds, naive);
  let current = overlay;
  for (let rank = 0; rank < disclosed.length; rank += 1) {
    const item = disclosed[rank]!;
    if (!item.path?.length) continue;
    if (inspectedIds.has(item.memoryId)) {
      current = updateOutcomeVerifiedPlasticity(current, clickedPairsWithShortcut(item), 1, 0.25, {
        learningRate: lr,
        turn,
      });
      continue;
    }
    if (!naive && item.previewComplete) continue;
    const pairs = unclickedTerminalPair(item, protectedIds, naive);
    const decay = unclickedClickRate(naive, maxClickedRank, rank, lr);
    if (pairs.length > 0 && decay) {
      current = updateOutcomeVerifiedPlasticity(current, pairs, 0, decay.predicted, {
        learningRate: decay.rate,
        turn,
      });
    }
  }
  return current;
}

function selectCompetitiveRankedItems(
  propagation: AssociativePropagationOutput,
  primaryById: ReadonlyMap<string, MemorySearchResult>,
  threshold: number,
): Array<{ node: AssociativeGraphNode; score: number }> {
  const { subgraph, activations, suppressedIds } = propagation;
  const suppressedSet = new Set(suppressedIds);
  const ranked: Array<{ node: AssociativeGraphNode; score: number }> = [];
  for (let i = 0; i < subgraph.nodes.length; i += 1) {
    const node = subgraph.nodes[i]!;
    const score = activations[i] ?? 0;
    if (
      score >= threshold ||
      (primaryById.has(node.memory.id) && !suppressedSet.has(node.memory.id))
    ) {
      ranked.push({ node, score });
    }
  }
  ranked.sort((a, b) => b.score - a.score || a.node.memory.id.localeCompare(b.node.memory.id));
  const wonGroups = new Set<string>();
  return ranked.filter(({ node }) => {
    const group = node.meta.inclusionGroup;
    if (!group) return true;
    if (wonGroups.has(group)) return false;
    wonGroups.add(group);
    return true;
  });
}

function assembleRankedCandidates(
  competitive: ReadonlyArray<{ node: AssociativeGraphNode; score: number }>,
  primaryById: ReadonlyMap<string, MemorySearchResult>,
  hydratedById: ReadonlyMap<string, MemorySearchResult>,
  paths: ReadonlyMap<string, EdgePathStep[]>,
): { assembled: MemorySearchResult[]; nonSimilar: string[]; classCounts: Record<string, number> } {
  const assembled: MemorySearchResult[] = [];
  const nonSimilar: string[] = [];
  const classCounts: Record<string, number> = {};
  for (const { node, score } of competitive) {
    const isDirect = primaryById.has(node.memory.id);
    const base = primaryById.get(node.memory.id) ?? hydratedById.get(node.memory.id);
    if (!base) continue;
    const edgePath = paths.get(node.memory.id);
    if (!isDirect && node.lexicalSim < 0.15) nonSimilar.push(node.memory.id);
    classCounts[node.meta.infoClass] = (classCounts[node.meta.infoClass] ?? 0) + 1;
    assembled.push({
      ...base,
      routeScore: score,
      combinedScore: Math.max(score, isDirect ? base.combinedScore * 0.65 + score * 0.35 : score),
      recallReason: isDirect ? (base.recallReason ?? "lexical_match") : "learned_route",
      ...(edgePath?.length ? { path: edgePath } : {}),
      ...(!isDirect ? { neighborhood: "graph" as const } : {}),
    });
  }
  assembled.sort(
    (a, b) => b.combinedScore - a.combinedScore || a.memory.id.localeCompare(b.memory.id),
  );
  return { assembled, nonSimilar, classCounts };
}

/** Resolve inclusion-group competition and ActiveGraphBudget disclosure limits cleanly. */
export async function packAssociativeDisclosure(
  port: MemorySnapshotPort,
  propagation: AssociativePropagationOutput,
  primary: readonly MemorySearchResult[],
  analysis: AnalyzedQueryLike,
  threshold = 0.25,
  budget: ActiveGraphBudget = activeGraphBudget(analysis.options),
): Promise<ExpandedAssociativeState> {
  const primaryById = new Map(primary.map((item) => [item.memory.id, item]));
  const competitive = selectCompetitiveRankedItems(propagation, primaryById, threshold);
  const missingEntities: Extract<MemoryEntity, { kind: "memory" }>[] = competitive
    .filter(({ node }) => !primaryById.has(node.memory.id))
    .map(({ node }) => ({ kind: "memory", value: node.memory }));
  const hydratedExtra = missingEntities.length
    ? await hydrateCandidates(port, missingEntities, analysis.options, false, (rows) => rows)
    : [];
  const hydratedById = new Map(hydratedExtra.map((row) => [row.memory.id, row]));
  const { assembled, nonSimilar, classCounts } = assembleRankedCandidates(
    competitive,
    primaryById,
    hydratedById,
    propagation.paths,
  );
  const budgeted = selectWithinActiveGraphBudget(assembled, budget, analysis.limit).results;
  const disclosedIds = budgeted.map((item) => item.memory.id);
  const finalResults = budgeted.every((item) => item.evidence)
    ? budgeted
    : await attachEvidenceToCandidates(
        port,
        budgeted as unknown as SearchCandidate[],
        propagation.subgraph.nodes.map((n) => n.memory),
      );
  const session = analysis.options.associativeSession as AssociativeSessionState | undefined;
  const plasticity = analysis.options.associativePlasticity as
    AssociativePlasticityOverlay | undefined;

  return {
    results: finalResults,
    relations: [],
    exactMiss: false,
    associative: {
      mechanism: propagation.mechanism,
      subgraphNodes: propagation.subgraph.nodes.length,
      subgraphEdges: propagation.subgraph.edges.length,
      rounds: propagation.rounds,
      converged: propagation.converged,
      disclosureMode: "rerank",
      disclosedIds,
      discoveredNonSimilarIds: nonSimilar.filter((id) => disclosedIds.includes(id)),
      suppressedIds: propagation.suppressedIds,
      activatedInfoClasses: classCounts,
      stateBytes: estimateAssociativeStateBytes(
        propagation.nextSessionState ?? session,
        plasticity,
      ),
      ...(propagation.nextSessionState ? { nextSessionState: propagation.nextSessionState } : {}),
    },
  };
}

function formatShortAssociativeCue(
  statement: string,
  maxCodePoints: number,
): { cue: string; previewComplete: boolean } {
  const normalized = statement.replace(/\s+/gu, " ").trim();
  const chars = Array.from(normalized);
  if (chars.length <= maxCodePoints) return { cue: normalized, previewComplete: true };
  return {
    cue: `${chars
      .slice(0, Math.max(8, maxCodePoints - 1))
      .join("")
      .trimEnd()}…`,
    previewComplete: false,
  };
}

function cueCostChars(item: AssociativeCueItem): number {
  return item.cue.length + item.infoClass.length + 22;
}

function collectNonDirectAssociativeWinners(
  propagation: AssociativePropagationOutput,
  primaryById: ReadonlyMap<string, MemorySearchResult>,
  threshold: number,
  cueCodePoints: number,
  nodeName?: string,
): { winners: AssociativeCueItem[]; nonSimilarIds: string[]; classCounts: Record<string, number> } {
  const { subgraph, activations, suppressedIds, paths } = propagation;
  const excludedIds = new Set([...primaryById.keys(), ...suppressedIds]);
  const scored: Array<{ node: AssociativeGraphNode; score: number }> = [];
  const classCounts: Record<string, number> = {};
  for (let i = 0; i < subgraph.nodes.length; i += 1) {
    const node = subgraph.nodes[i]!;
    if (nodeName && node.node.canonicalName !== nodeName) continue;
    const score = activations[i] ?? 0;
    if (score < threshold || excludedIds.has(node.memory.id)) continue;
    scored.push({ node, score });
  }
  scored.sort((a, b) => b.score - a.score || a.node.memory.id.localeCompare(b.node.memory.id));
  const wonGroups = new Set<string>();
  const winners: AssociativeCueItem[] = [];
  const nonSimilarIds: string[] = [];
  for (const { node, score } of scored) {
    const group = node.meta.inclusionGroup;
    if (group) {
      if (wonGroups.has(group)) continue;
      wonGroups.add(group);
    }
    const edgePath = paths.get(node.memory.id) ?? [];
    const hop = edgePath.length > 0 ? edgePath[edgePath.length - 1]!.hop || 1 : 1;
    const { cue, previewComplete } = formatShortAssociativeCue(
      node.memory.statement,
      cueCodePoints,
    );
    if (node.lexicalSim < 0.15) nonSimilarIds.push(node.memory.id);
    classCounts[node.meta.infoClass] = (classCounts[node.meta.infoClass] ?? 0) + 1;
    winners.push({
      memoryId: node.memory.id,
      nodeName: node.node.canonicalName,
      infoClass: node.meta.infoClass,
      hop,
      activation: Number(score.toFixed(4)),
      cue,
      previewComplete,
      path: edgePath,
    });
  }
  return { winners, nonSimilarIds, classCounts };
}

/** SillyTavern-style greedy round-priority residual admission: stops cleanly on first overflow. */
function selectTavernResidualCues(
  winners: readonly AssociativeCueItem[],
  primary: readonly MemorySearchResult[],
  primaryBudgetChars: number,
): AssociativeCueItem[] {
  const usedPrimary = primary.reduce((sum, item) => {
    const len = Array.from(item.memory.statement.replace(/\s+/gu, " ").trim()).length;
    return sum + Math.min(len, 160) + 24;
  }, 0);
  let remaining = Math.max(0, primaryBudgetChars - usedPrimary);
  const byRound = [...winners].sort(
    (a, b) => a.hop - b.hop || b.activation - a.activation || a.memoryId.localeCompare(b.memoryId),
  );
  const admitted: AssociativeCueItem[] = [];
  for (const item of byRound) {
    const cost = cueCostChars(item);
    if (cost > remaining) break;
    admitted.push(item);
    remaining -= cost;
  }
  return admitted;
}

/** Slotted dedicated outlet: interleaves context bridges with action/skill/tool cues within outlet budget. */
function selectSlottedOutletCues(
  winners: readonly AssociativeCueItem[],
  outletMaxChars: number,
): AssociativeCueItem[] {
  const contextSlot = winners.filter(
    (item) => item.infoClass === "knowledge" || item.infoClass === "experience",
  );
  const actionSlot = winners.filter(
    (item) => item.infoClass !== "knowledge" && item.infoClass !== "experience",
  );
  const ordered: AssociativeCueItem[] = [];
  const maxLen = Math.max(contextSlot.length, actionSlot.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (contextSlot[i]) ordered.push(contextSlot[i]!);
    if (actionSlot[i]) ordered.push(actionSlot[i]!);
  }
  let used = 0;
  const admitted: AssociativeCueItem[] = [];
  for (const item of ordered) {
    const cost = cueCostChars(item);
    if (used + cost > outletMaxChars) continue;
    admitted.push(item);
    used += cost;
  }
  return admitted;
}

/** Preserve primary search results untouched while exposing bounded [assoc:<class>] cues. */
async function packProtectedOutletDisclosure(
  port: MemorySnapshotPort,
  propagation: AssociativePropagationOutput,
  primary: readonly MemorySearchResult[],
  analysis: AnalyzedQueryLike,
  params: AssociativePropagationParams,
): Promise<ExpandedAssociativeState> {
  const primaryById = new Map(primary.map((item) => [item.memory.id, item]));
  const mode = params.disclosureMode === "residual_budget" ? "residual_budget" : "dedicated_outlet";
  const cueThreshold = clamp01(params.cueActivationThreshold ?? params.activationThreshold ?? 0.34);
  const cueCodePoints = Math.max(24, Math.floor(params.cueCodePoints ?? 72));
  const { winners, nonSimilarIds, classCounts } = collectNonDirectAssociativeWinners(
    propagation,
    primaryById,
    cueThreshold,
    cueCodePoints,
    analysis.options.nodeName,
  );
  const cues =
    mode === "residual_budget"
      ? selectTavernResidualCues(winners, primary, params.primaryBudgetChars ?? 900)
      : selectSlottedOutletCues(winners, params.outletMaxChars ?? 160);
  const finalPrimary = primary.every((item) => item.evidence)
    ? [...primary]
    : await attachEvidenceToCandidates(
        port,
        primary as unknown as SearchCandidate[],
        propagation.subgraph.nodes.map((n) => n.memory),
      );
  const cueIds = cues.map((c) => c.memoryId);
  const disclosedIds = [...finalPrimary.map((r) => r.memory.id), ...cueIds];
  const disclosedCueChars = cues.reduce((sum, item) => sum + cueCostChars(item), 0);
  const session = analysis.options.associativeSession as AssociativeSessionState | undefined;
  const plasticity = analysis.options.associativePlasticity as
    AssociativePlasticityOverlay | undefined;

  return {
    results: finalPrimary,
    relations: [],
    exactMiss: false,
    associativeCues: cues,
    associative: {
      mechanism: propagation.mechanism,
      subgraphNodes: propagation.subgraph.nodes.length,
      subgraphEdges: propagation.subgraph.edges.length,
      rounds: propagation.rounds,
      converged: propagation.converged,
      disclosureMode: mode,
      disclosedCueChars,
      disclosedIds,
      discoveredNonSimilarIds: nonSimilarIds.filter((id) => cueIds.includes(id)),
      suppressedIds: propagation.suppressedIds,
      activatedInfoClasses: classCounts,
      stateBytes: estimateAssociativeStateBytes(
        propagation.nextSessionState ?? session,
        plasticity,
      ),
      ...(propagation.nextSessionState ? { nextSessionState: propagation.nextSessionState } : {}),
    },
  };
}

export function mergeAssociativeParams(
  analysis: AnalyzedQueryLike,
  nodeParams: Readonly<Record<string, unknown>>,
): AssociativePropagationParams {
  const queryParams = (analysis.options.associativeParams ??
    {}) as Partial<AssociativePropagationParams>;
  return {
    ...(nodeParams as Partial<AssociativePropagationParams>),
    ...queryParams,
    model:
      (analysis.options.associativeModel as AssociativeScorerLike | undefined) ??
      (nodeParams.model as AssociativeScorerLike | undefined),
  };
}

const ASSOCIATIVE_OPERATOR_META: Record<string, ComputeRegisterOptions> = {
  extract_associative_subgraph: {
    version: "1.0.0",
    effect: "read",
    contract: "memory.graph_projection",
    externalDeps: ["storage_snapshot", "clock"],
    cacheable: true,
    parallelSafe: false,
    resources: { execution: "async_io" },
    lowering: {
      target: "sqlite",
      exprKind: "relational_query",
      operation: "project_memories_with_topology",
    },
  },
  propagate_world_info_recursive: {
    version: "1.0.0",
    effect: "pure",
    contract: "memory.associative_activation",
    cacheable: true,
    parallelSafe: true,
    resources: { execution: "cpu" },
  },
  propagate_weighted_spreading: {
    version: "1.0.0",
    effect: "pure",
    contract: "memory.associative_activation",
    cacheable: true,
    parallelSafe: true,
    resources: { execution: "cpu" },
  },
  propagate_stateful_cmr: {
    version: "1.0.0",
    effect: "pure",
    contract: "memory.associative_activation",
    cacheable: true,
    parallelSafe: true,
    resources: { execution: "cpu" },
  },
  propagate_associative_model: {
    version: "1.0.0",
    effect: "pure",
    contract: "memory.associative_activation",
    cacheable: false,
    parallelSafe: false,
    resources: { execution: "cpu" },
  },
  pack_associative_disclosure: {
    version: "1.0.0",
    effect: "read",
    contract: "memory.neighborhood_expand",
    externalDeps: ["storage_snapshot", "clock"],
    cacheable: false,
    parallelSafe: false,
    resources: { execution: "async_io" },
  },
};

/** Register shared associative extraction, propagation, and disclosure operators onto a ComputeRegistry. */
export function registerAssociativeSearchOperators(
  registry: ComputeRegistry<MemorySnapshotPort>,
  disclosureBudget = activeGraphBudget,
): ComputeRegistry<MemorySnapshotPort> {
  registry.register(
    "extract_associative_subgraph",
    async (inputs, port, params): Promise<AssociativeSubgraph> => {
      const candidates = inputs.candidates as SearchBatchLike;
      const analysis = inputs.analysis as AnalyzedQueryLike;
      const maxSubgraphNodes = clampRange(Number(params.maxSubgraphNodes ?? 160), 16, 512);
      const rows = await fetchSubgraphSnapshotRows(
        port,
        analysis,
        candidates.results,
        params.$loweredTarget === "sqlite_pushdown",
        maxSubgraphNodes,
      );
      const semantic = analysis.semantic;
      const queryDenseVector =
        semantic && semantic.vector.length > 0
          ? normalizeUnitVector(Float32Array.from(semantic.vector))
          : undefined;
      const denseVectorsById =
        queryDenseVector && semantic && port.vectorEmbeddings
          ? port.vectorEmbeddings(
              rows.memories.map((m) => m.id),
              semantic.indexId,
              queryDenseVector.length,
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
        plasticity: analysis.options.associativePlasticity as
          AssociativePlasticityOverlay | undefined,
        ...(queryDenseVector ? { queryDenseVector } : {}),
        ...(denseVectorsById ? { denseVectorsById } : {}),
      });
    },
    ASSOCIATIVE_OPERATOR_META.extract_associative_subgraph,
  );
  registry.register(
    "propagate_world_info_recursive",
    (inputs, _port, params) =>
      propagateWorldInfoRecursive(
        inputs.subgraph as AssociativeSubgraph,
        (inputs.analysis as AnalyzedQueryLike).options.associativeSession as
          AssociativeSessionState | undefined,
        mergeAssociativeParams(inputs.analysis as AnalyzedQueryLike, params),
      ),
    ASSOCIATIVE_OPERATOR_META.propagate_world_info_recursive,
  );
  registry.register(
    "propagate_weighted_spreading",
    (inputs, _port, params) =>
      propagateWeightedSpreading(
        inputs.subgraph as AssociativeSubgraph,
        mergeAssociativeParams(inputs.analysis as AnalyzedQueryLike, params),
      ),
    ASSOCIATIVE_OPERATOR_META.propagate_weighted_spreading,
  );
  registry.register(
    "propagate_stateful_cmr",
    (inputs, _port, params) =>
      propagateStatefulCmr(
        inputs.subgraph as AssociativeSubgraph,
        (inputs.analysis as AnalyzedQueryLike).options.associativeSession as
          AssociativeSessionState | undefined,
        mergeAssociativeParams(inputs.analysis as AnalyzedQueryLike, params),
      ),
    ASSOCIATIVE_OPERATOR_META.propagate_stateful_cmr,
  );
  registry.register(
    "propagate_associative_model",
    (inputs, _port, params) => {
      const analysis = inputs.analysis as AnalyzedQueryLike;
      const merged = mergeAssociativeParams(analysis, params);
      return propagateAssociativeModel(
        inputs.subgraph as AssociativeSubgraph,
        merged.model,
        analysis.options.associativePlasticity as AssociativePlasticityOverlay | undefined,
        analysis.options.associativeSession as AssociativeSessionState | undefined,
        merged,
      );
    },
    ASSOCIATIVE_OPERATOR_META.propagate_associative_model,
  );
  registry.register(
    "pack_associative_disclosure",
    async (inputs, port, params): Promise<ExpandedAssociativeState> => {
      const candidates = inputs.candidates as SearchBatchLike;
      const analysis = inputs.analysis as AnalyzedQueryLike;
      if (candidates.exactMiss) return { results: [], relations: [], exactMiss: true };
      const merged = mergeAssociativeParams(analysis, params);
      const mode = merged.disclosureMode ?? "rerank";
      if (mode === "residual_budget" || mode === "dedicated_outlet") {
        return packProtectedOutletDisclosure(
          port,
          inputs.propagation as AssociativePropagationOutput,
          candidates.results,
          analysis,
          merged,
        );
      }
      const threshold = clamp01(Number(merged.activationThreshold ?? 0.25));
      return packAssociativeDisclosure(
        port,
        inputs.propagation as AssociativePropagationOutput,
        candidates.results,
        analysis,
        threshold,
        disclosureBudget(analysis.options),
      );
    },
    ASSOCIATIVE_OPERATOR_META.pack_associative_disclosure,
  );
  registerAssociativeAttentionOperators(registry);
  return registry;
}

function buildAssociativeRecipe(
  id: string,
  propagateOp: string,
  packParams?: Readonly<Record<string, unknown>>,
): ComputeGraphSpec {
  return {
    id,
    nodes: [
      { id: "analyze", op: "analyze_search_query", contract: "memory.query_analysis" },
      { id: "recall", op: "recall_primary_candidates", contract: "memory.candidate_recall" },
      { id: "temporal", op: "recall_temporal_window", contract: "memory.candidate_recall" },
      { id: "subgraph", op: "extract_associative_subgraph", contract: "memory.graph_projection" },
      { id: "propagate", op: propagateOp, contract: "memory.associative_activation" },
      {
        id: "pack",
        op: "pack_associative_disclosure",
        contract: "memory.neighborhood_expand",
        ...(packParams ? { params: packParams } : {}),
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
      { from: "analyze", to: "propagate", port: "analysis" },
      { from: "propagate", to: "pack", port: "propagation" },
      { from: "temporal", to: "pack", port: "candidates" },
      { from: "analyze", to: "pack", port: "analysis" },
      { from: "pack", to: "assemble", port: "expanded" },
      { from: "analyze", to: "assemble", port: "analysis" },
    ],
    output: "assemble",
  };
}

export const ASSOCIATIVE_WORLD_INFO_SEARCH_GRAPH = buildAssociativeRecipe(
  "associative-world-info-v1",
  "propagate_world_info_recursive",
);
export const ASSOCIATIVE_SPREADING_SEARCH_GRAPH = buildAssociativeRecipe(
  "associative-spreading-v1",
  "propagate_weighted_spreading",
);
export const ASSOCIATIVE_CMR_SEARCH_GRAPH = buildAssociativeRecipe(
  "associative-cmr-stateful-v1",
  "propagate_stateful_cmr",
);
export const ASSOCIATIVE_GNN_SEARCH_GRAPH = buildAssociativeRecipe(
  "associative-gnn-gat-v1",
  "propagate_associative_model",
);
export const ASSOCIATIVE_TAVERN_RESIDUAL_SEARCH_GRAPH = buildAssociativeRecipe(
  "associative-tavern-residual-v1",
  "propagate_associative_model",
  {
    disclosureMode: "residual_budget",
    primaryBudgetChars: 900,
    cueActivationThreshold: 0.34,
    cueCodePoints: 72,
  },
);
export const ASSOCIATIVE_OUTLET_SLOTTED_SEARCH_GRAPH = buildAssociativeRecipe(
  "associative-outlet-slotted-v1",
  "propagate_associative_model",
  {
    disclosureMode: "dedicated_outlet",
    outletMaxChars: 160,
    cueActivationThreshold: 0.34,
    cueCodePoints: 72,
  },
);

/** Clone a search ComputeRegistry with cacheable prefix reads for multi-recipe prefix memo experiments. */
export function createAssociativeExperimentRegistry(
  base: ComputeRegistry<MemorySnapshotPort>,
  disclosureBudget?: typeof activeGraphBudget,
): ComputeRegistry<MemorySnapshotPort> {
  const reg = new ComputeRegistry<MemorySnapshotPort>();
  for (const op of [
    "analyze_search_query",
    "recall_primary_candidates",
    "recall_temporal_window",
    "expand_search_neighbors",
    "assemble_search_context",
  ]) {
    const caps = base.getCapabilities(op);
    const cacheablePrefix =
      op === "analyze_search_query" ||
      op === "recall_primary_candidates" ||
      op === "recall_temporal_window";
    reg.register(op, base.get(op), { ...caps, cacheable: cacheablePrefix ? true : caps.cacheable });
  }
  return registerAssociativeSearchOperators(reg, disclosureBudget);
}

export function associativeSubgraphDigest(subgraph: AssociativeSubgraph): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        query: subgraph.queryText,
        nodes: subgraph.nodes.map((n) => n.memory.id),
        edges: subgraph.edges.map((e) => [e.id, e.channel, e.weight]),
      }),
    )
    .digest("hex")
    .slice(0, 16);
}
