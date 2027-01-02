import type {
  ClaimOutcomeEvent,
  ClaimPosterior,
  HistoryRecord,
  MemoryActor,
  MemoryNode,
  MemoryRecord,
  MemoryRelationRecord,
  MemoryResolution,
  MemoryScope,
  MemoryContext,
  MemorySearchResult,
  MemoryStatus,
  MemoryType,
  MemoryWriteEvent,
  NodeRelation,
  NodeRelationType,
  TesseraRecord,
  TopologyProposal,
} from "../engine/types.ts";

import type {
  ImplicitCfNeighbor,
  ImplicitCfRecordInput,
} from "../engine/operators/implicit-cf-graph.ts";
import type {
  ProgressiveBinaryMatrix,
  ProgressiveBitWidth,
} from "../compute/progressive-vectors.ts";

export const MAX_MEMORY_COMMIT_ENTITIES = 512;

export interface MemoryStateAlias {
  id: string;
  aliasKey: string;
  canonicalKey: string;
  scope: MemoryScope;
  createdAt: string;
}

export type MemoryEntity =
  | { kind: "memory"; value: MemoryRecord }
  | { kind: "history"; value: HistoryRecord }
  | { kind: "node"; value: MemoryNode }
  | { kind: "edge"; value: NodeRelation }
  | { kind: "memoryRelation"; value: MemoryRelationRecord }
  | { kind: "stateAlias"; value: MemoryStateAlias }
  | { kind: "writeEvent"; value: MemoryWriteEvent }
  | { kind: "relationProposal"; value: TopologyProposal & { sessionId: string | null } }
  | {
      kind: "claimPosterior";
      value: { id: string; sessionId: string | null; posterior: ClaimPosterior };
    }
  | { kind: "claimOutcome"; value: ClaimOutcomeEvent & { sessionId: string | null } }
  | {
      kind: "resolutionEvent";
      value: {
        id: string;
        memoryId: string;
        fromResolution: MemoryResolution;
        toResolution: MemoryResolution;
        openedAt: string | null;
        relatedMemoryIds: string[];
        reason: string | null;
        sessionId: string | null;
        createdAt: string;
      };
    }
  | { kind: "tessera"; value: TesseraRecord };

/** A service authenticates the namespace before opening a backend. */
export function sessionScopedEntity(kind: MemoryEntity["kind"]): boolean {
  return (
    kind === "memory" ||
    kind === "relationProposal" ||
    kind === "resolutionEvent" ||
    kind === "claimPosterior" ||
    kind === "claimOutcome"
  );
}

export interface MemoryReadView {
  readonly revision: number;
}

export interface MemoryEntityQuery {
  kind: MemoryEntity["kind"];
  ids?: readonly string[];
  nodeId?: string;
  nodeIds?: readonly string[];
  nodeName?: string;
  scope?: MemoryScope;
  excludeScope?: MemoryScope;
  /** Shared rows plus this session's provisional rows. Omit for shared rows only. */
  sessionId?: string;
  text?: string;
  exactText?: string;
  stateKey?: string;
  sourceMessageId?: string;
  supersedesId?: string;
  claimMemoryId?: string;
  consolidatedFrom?: string;
  eventTimeFrom?: string;
  eventTimeTo?: string;
  connectedTo?: string;
  limit?: number;
  offset?: number;
}

export interface MemoryChanges {
  upsert: readonly MemoryEntity[];
}

export interface MemoryCommitReceipt {
  operationId: string;
  requestHash: string;
  revision: number;
  /** Domain identities let the engine recover a result after a lost reply. */
  resultIds: string[];
  result?: unknown;
}

export interface MemoryCommitRequest {
  operationId: string;
  /** Hash of the trusted engine's canonical logical request, not a model field. */
  requestHash: string;
  expectedRevision: number;
  changes: MemoryChanges;
  audit?: readonly MemoryWriteEvent[];
  resultIds: readonly string[];
  result?: unknown;
}

export type MemoryCommitOutcome =
  | { status: "committed" | "replayed"; receipt: MemoryCommitReceipt }
  | { status: "conflict"; revision: number };

export interface MemoryRelationalProjectionQuery {
  scope?: MemoryScope;
  excludeScope?: MemoryScope;
  sessionId?: string;
  sourceSessionId?: string;
  nodeId?: string;
  nodeIds?: readonly string[];
  stateKey?: string;
  memoryType?: MemoryType;
  memoryTypes?: readonly MemoryType[];
  statuses?: readonly MemoryStatus[];
  evidenceId?: string;
  relationTypes?: readonly NodeRelationType[];
  sourceActor?: MemoryActor;
  eventTimeFrom?: string;
  eventTimeTo?: string;
  includeHistorical?: boolean;
  maxTier?: 0 | 1 | 2 | 3;
  text?: string;
  now: string;
  limit: number;
  offset: number;
}

export interface MemoryRelationalProjectionPage {
  memories: MemoryRecord[];
  relations: MemoryRelationRecord[];
  hasMore: boolean;
}

export interface MemoryRelationalTopologyPage extends MemoryRelationalProjectionPage {
  nodes: MemoryNode[];
  explicitRelations: NodeRelation[];
}

export interface MemoryUserProfileQuery {
  text: string;
  list: boolean;
  limit: number;
  scope?: MemoryScope;
  excludeScope?: MemoryScope;
  nodeName?: string;
  nodeIds?: readonly string[];
  eventTimeFrom?: string;
  eventTimeTo?: string;
  sessionId?: string;
  sourceActor?: MemoryActor;
  maxTier?: 0 | 1 | 2 | 3;
  now: string;
}

export interface MemoryUserProfilePage {
  results: MemorySearchResult[];
  profileItems: NonNullable<MemoryContext["userProfile"]>;
}

export interface MemoryLexicalSearchQuery {
  text: string;
  baseQuery: MemoryEntityQuery;
  includeHistorical?: boolean;
  sourceActor?: MemoryActor;
  nodeName?: string;
  eventTimeFrom?: string;
  eventTimeTo?: string;
  maxTier?: 0 | 1 | 2 | 3;
  limit: number;
  now: string;
}

export interface MemoryOrderedGetQuery {
  ids: readonly string[];
  sessionId?: string;
  scope?: MemoryScope;
  includeHistorical?: boolean;
  sourceActor?: MemoryActor;
  maxTier?: 0 | 1 | 2 | 3;
  eventTimeFrom?: string;
  eventTimeTo?: string;
  now: string;
}

export interface RelationalMemoryNeighbor {
  entity: Extract<MemoryEntity, { kind: "memory" }>;
  reason: "memory_relation" | "same_state" | "same_event_day";
}

export interface MemorySecretRecord {
  readonly id: string;
  readonly memoryId: string;
  readonly kind: string;
  readonly value: string;
  readonly createdAt: string;
}

export interface MemorySecretStore {
  save(records: readonly MemorySecretRecord[]): Promise<void> | void;
  get(ids: readonly string[]): Promise<Map<string, string>> | Map<string, string>;
  deleteByMemoryIds(memoryIds: readonly string[]): Promise<void> | void;
}

export interface PrecomputedLexicalHits {
  readonly revision: number;
  readonly key: string;
  readonly hits: ReadonlyMap<
    string,
    { entity: Extract<MemoryEntity, { kind: "memory" }>; bm25: number }
  >;
}

/** Opaque, request-local handle. Only the backend that prepared it can reuse the scores. */
export interface PrecomputedProgressiveLexical {
  readonly revision: number;
}

export interface MemoryBackend {
  /** Opt in only for stable read transactions over a shared projection. */
  readonly sharedScanRows?: number;
  readonly residentCache?: import("../compute/runtime/resident-memory.ts").ResidentCache;
  readonly namespace: string;
  readonly kind: "sqlite";
  readonly vectorIndex?: MemoryVectorIndex;
  readonly secretStore?: MemorySecretStore;
  precomputeHybridLexical?(
    view: MemoryReadView,
    query: MemoryEntityQuery & { text: string },
  ): PrecomputedLexicalHits;
  precomputeProgressiveLexical?(
    view: MemoryReadView,
    query: MemoryEntityQuery & { text: string },
  ): PrecomputedProgressiveLexical | undefined;
  adjacentSources?(
    view: MemoryReadView,
    source: HistoryRecord,
    query: MemoryEntityQuery,
  ): SourceNeighbor[];
  projectMemories?(
    view: MemoryReadView,
    query: MemoryRelationalProjectionQuery,
  ): MemoryRelationalProjectionPage;
  projectMemoriesWithTopology?(
    view: MemoryReadView,
    query: MemoryRelationalProjectionQuery & { includeExplicitEdges?: boolean },
  ): MemoryRelationalTopologyPage;
  queryUserProfile?(view: MemoryReadView, query: MemoryUserProfileQuery): MemoryUserProfilePage;
  profileEvidenceLinks?(
    view: MemoryReadView,
    evidenceIds: readonly string[],
    now: string,
  ): Map<string, string[]>;
  lexicalSearchPage?(view: MemoryReadView, query: MemoryLexicalSearchQuery): MemorySearchResult[];
  orderedGetPage?(view: MemoryReadView, query: MemoryOrderedGetQuery): MemorySearchResult[];
  relationalNeighbors?(
    view: MemoryReadView,
    anchor: MemoryRecord,
    query: MemoryEntityQuery,
  ): RelationalMemoryNeighbor[];
  leafPeers?(
    view: MemoryReadView,
    seedIds: readonly string[],
    excluded: readonly string[],
    query: MemoryEntityQuery,
  ): Promise<MemoryEntity[]>;
  chainProjection?(
    view: MemoryReadView,
    ids: readonly string[],
    sessionId?: string,
  ): MemoryChainProjection;
  /** Behavioral co-use priors; separate from factual memories and relations. */
  cfNeighbors?(
    view: MemoryReadView,
    seedIds: readonly string[],
    limit?: number,
  ): ImplicitCfNeighbor[];
  recordCoActivation?(input: Omit<ImplicitCfRecordInput, "namespace">): void;
  openRead(): Promise<MemoryReadView>;
  counts?(view: MemoryReadView): Promise<{ memories: number; nodes: number }>;
  scan(view: MemoryReadView, query: MemoryEntityQuery): Promise<MemoryEntity[]>;
  scanIndexableMemories?(
    view: MemoryReadView,
    query: MemoryEntityQuery,
  ): Extract<MemoryEntity, { kind: "memory" }>[];
  /** Ranked lexical and vector admissions plus their available cross-scores from the same snapshot. */
  hybridCandidates?(
    view: MemoryReadView,
    query: MemoryEntityQuery & { text: string },
    semantic: MemoryVectorQuery,
  ): MemoryHybridPage;
  /** Exact channel scores for the eligible snapshot, without channel top-k admission. */
  allHybridCandidates?(
    view: MemoryReadView,
    query: MemoryEntityQuery & { text: string },
    semantic?: MemoryVectorQuery,
    channels?: MemoryResponseChannels,
    execution?: SnapshotResponseExecution,
  ): MemoryHybridPage;
  /** Async variant used when the optional DataFusion engine scores dense vectors off-thread. */
  allHybridCandidatesAsync?(
    view: MemoryReadView,
    query: MemoryEntityQuery & { text: string },
    semantic?: MemoryVectorQuery,
    channels?: MemoryResponseChannels,
    execution?: SnapshotResponseExecution,
  ): Promise<MemoryHybridPage>;
  /** Read the requested pages in order from the same snapshot. */
  scanBatch?(
    view: MemoryReadView,
    queries: readonly MemoryEntityQuery[],
  ): Promise<MemoryEntity[][]>;
  receipt(view: MemoryReadView, operationId: string): Promise<MemoryCommitReceipt | null>;
  closeRead(view: MemoryReadView): Promise<void>;
  commit(request: MemoryCommitRequest): Promise<MemoryCommitOutcome>;
  findMemoryIdsByMarker?(kind: string, attrKey: string, attrValue: string): Promise<string[]>;
  listAllMemoryIds?(): Promise<string[]>;
  deleteMemories?(
    ids: readonly string[],
    options?: { readonly operationIds?: readonly string[] },
  ): Promise<{ deletedIds: string[]; evidenceContents: string[] }>;
  close(): Promise<void>;
}

export interface SourceNeighbor {
  entity: Extract<MemoryEntity, { kind: "memory" }>;
  relation: "previous_turn" | "next_turn";
}

export interface MemoryChainProjection {
  memberships: Map<string, NonNullable<MemorySearchResult["chainMemberships"]>>;
  edges: NonNullable<MemoryContext["chainEdges"]>;
}

export interface MemoryVectorQuery {
  indexId: string;
  vector: readonly number[];
  mode: "vector" | "hybrid";
  readonly precomputedLexical?: PrecomputedLexicalHits;
  readonly precomputedProgressiveLexical?: PrecomputedProgressiveLexical;
}

export interface MemoryVectorDocument {
  id: string;
  statement: string;
  text: string;
  readonly chunkIndex?: number;
}

export interface MemoryVectorCursor {
  createdAt: string;
  id: string;
}

export interface MemoryVectorCandidate {
  entity: Extract<MemoryEntity, { kind: "memory" }>;
  recordScore: number;
}

export type MemoryResponseChannels = "bm25" | "embedding" | "hybrid" | "match" | "match-dense";

export interface SnapshotResponseExecution {
  /** Internal scoring may borrow frozen records until selected evidence hydration. */
  readonly borrowFrozenRecords?: true;
  readonly retainPrimaryVectors?: boolean;
  readonly vectorRead?: "eligible-scan" | "cached-exact";
  readonly termPostings?: boolean;
  readonly trace?: import("../compute/evaluation-timing.ts").EvaluationTrace;
}

export interface HybridCandidateColumns {
  readonly memories: readonly MemoryRecord[];
  readonly bm25?: Float64Array;
  readonly vectorRaw?: Float64Array;
  readonly vectorSlots?: Int32Array;
  readonly sourceSessionId?: readonly (string | null)[];
  readonly turnOrdinal?: Int32Array;
  readonly normalizedStatements?: readonly string[];
}

export interface MemoryHybridPage {
  readonly primaryVectors?: ReadonlyMap<string, Float32Array>;
  readonly vectorSoa?: import("../compute/segmented-vector-soa.ts").SegmentedVectorSoa;
  /** Optional corpus-sampled SoA used purely for a query-invariant White5 whitening basis. */
  readonly whiteningSoa?: import("../compute/segmented-vector-soa.ts").SegmentedVectorSoa;
  readonly globalVectorMoments?: import("../compute/progressive-vectors.ts").ProgressiveMoments;
  readonly globalLexicalMoments?: import("../compute/progressive-vectors.ts").ProgressiveMoments;
  readonly whiteScores?: Pick<ReadonlyMap<string, number>, "get">;
  readonly datafusionVectors?: import("../engine/operators/rerank-types.ts").DataFusionVectorAccess;
  readonly normalizedStatements?: ReadonlyMap<string, string>;
  readonly cjkPostings?: import("../engine/operators/rerank-types.ts").CjkBigramPostings;
  readonly columns?: HybridCandidateColumns;
  readonly hydrateSelectedMemories?: (ids: readonly string[]) => MemoryRecord[];
  /** True when statistical calibration covers the full eligible corpus (not just channel top-k). */
  readonly exhaustive?: true;
  /** True when materialized candidates were truncated to a bounded shortlist despite full-corpus moments. */
  readonly shortlisted?: true;
  readonly independentMatch?: true;
  candidates: Array<
    MemoryVectorCandidate & {
      bm25: number;
      matchedTerms?: readonly string[];
      vectorObserved?: boolean;
      sourceSessionId?: string | null;
      turnOrdinal?: number | null;
    }
  >;
  vectorIds: string[];
  lexicalIds: string[];
}

export interface MemoryVectorIndex {
  has(indexId: string, dimensions?: number): boolean;
  stats(indexId: string): { indexed: number; pending: number };
  pending(
    indexId: string,
    limit: number,
    after?: MemoryVectorCursor,
  ): (MemoryVectorDocument & MemoryVectorCursor)[];
  save(
    indexId: string,
    documents: readonly MemoryVectorDocument[],
    vectors: readonly (number[] | Float32Array)[],
  ): void;
  candidates(
    view: MemoryReadView,
    query: MemoryEntityQuery,
    semantic: MemoryVectorQuery,
  ): MemoryVectorCandidate[];
  vectorsForIds?(
    view: MemoryReadView,
    ids: readonly string[],
    indexId: string,
    dimensions: number,
  ): Map<string, Float32Array>;
  meanVector?(view: MemoryReadView, indexId: string, dimensions: number): Float64Array | undefined;
}

export interface ProgressiveVectorEntry {
  id: string;
  vector: Float32Array;
}

export interface ProgressiveHotSnapshot {
  readonly model: string;
  readonly matrix: ProgressiveBinaryMatrix;
  readonly ids: string[];
  readonly slots: Int32Array;
  readonly slotToRow: Map<number, number>;
  readonly dimensions: number;
  readonly paddedDims: number;
  readonly totalBits: ProgressiveBitWidth;
}

export interface ProgressiveVectorStore {
  upsertBatch(
    model: string,
    entries: readonly ProgressiveVectorEntry[],
    totalBits?: ProgressiveBitWidth,
  ): number;
  deleteIds(model: string, ids: readonly string[]): number;
  count(model: string): number;
  loadHotMatrix(model: string, maxBytes?: number): ProgressiveHotSnapshot | null;
  fetchColdPatches(model: string, slots: ArrayLike<number>): Map<number, Uint8Array>;
  reconstructSlots(
    model: string,
    snapshot: ProgressiveHotSnapshot,
    slots: ArrayLike<number>,
  ): Map<number, Float32Array>;
}

export class MemoryOperationConflict extends Error {
  constructor(operationId: string) {
    super(`Memory operation ${operationId} already has different content`);
    this.name = "MemoryOperationConflict";
  }
}
