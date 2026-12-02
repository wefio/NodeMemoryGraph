import { createHash } from "node:crypto";
import type {
  SessionRecallHints,
  SessionRecallPreparation,
} from "../../scheduler/orchestration/session-recall.ts";
import type {
  CoordinationStateResult,
  CoordinationEventSummary,
} from "../../coordination/board/coordination-state.ts";
import type { AgentWorkStatus } from "../../coordination/board/coordination-events.ts";

import type {
  ActiveGraphBudget,
  TesseraInput,
  ClaimOutcomeEvent,
  ClaimPosterior,
  MemoryActor,
  MemoryChain,
  MemoryChainEdge,
  MemoryChainEdgeType,
  MemoryChainMember,
  MemoryChainType,
  MemoryContext,
  MemoryMarker,
  MemoryMaintenanceAction,
  MemoryMaintenanceDefect,
  MemoryMaintenancePolicyArtifact,
  MemoryMaintenanceProposal,
  MemoryExportBundle,
  MemoryNodeKind,
  MemoryRecord,
  TaskBoardVerdict,
  MemoryResolution,
  MemoryResidence,
  MemoryScope,
  MemoryStorageState,
  MemoryTier,
  MemoryType,
  MemoryWriteSource,
  NodeTransform,
  PerfAggregate,
  RememberResult,
  RecordClaimOutcomesInput,
  RetentionCandidate,
  TopologyAutomationAssessment,
  TopologyProposal,
  TaskBoardEntry,
  TaskBoardKind,
  TaskBoardPreview,
  TruthStatus,
} from "../../engine/types.ts";
import type {
  SessionDisclosureLevel,
  SessionActiveGraphItem,
  SessionActiveGraphItemKind,
  SessionActiveGraphSnapshot,
  WorkingStateBinding,
} from "../../engine/session-active-graph.ts";
import type {
  LabActivation,
  LabCapability,
  LabCapabilityDescriptor,
  LabScope,
} from "../../surface/lab-capabilities.ts";
import type { PreparedInformationOutput } from "../../surface/information-view.ts";
import type { ContextFeedbackLabels } from "../../lab/context-reward.ts";
import type { RunPlanTask, RunStatus } from "../../coordination/board/task-coordinator.ts";

// This is a compatibility epoch, not a feature revision. Additive RPCs,
// optional fields, and capabilities remain within the same epoch and are
// negotiated through hello.capabilities. Bump only when a live daemon from
// the previous epoch cannot faithfully implement the current client contract.
// v5 replaced the ambiguous
// recordActiveGraphUse RPC with diagnostic-only recordActiveGraphAttribution;
// a v4 daemon would otherwise accept the connection and reject that method at
// agent_end. v6 preserves natural/controlled provenance on claim outcomes;
// a v5 daemon would silently discard the optional field and contaminate audits.
// v7 completes the chain contract (DAG edges, member removal, and structured
// reads); a v6 daemon only implements the earlier partial chain surface. v8
// adds daemon-owned Lab capability leases and invocation; a v7 daemon cannot
// honor those agent-visible operations. v9 moves the session Active Graph into
// the daemon and makes returned Active Graph ids immutable projection ids; a v8
// daemon would silently keep Pi's working state in a separate local cache.
export const NMG_PROTOCOL_VERSION = "nmg.v9" as const;

export const NMG_CAPABILITIES = [
  "hello",
  "status",
  "remember",
  "event-time-reference",
  "batch-remember",
  "resolve-remember",
  "claim-outcome-posterior",
  "search",
  "get",
  "retention-candidates",
  "set-storage-state",
  "delete-memory",
  "export-memories",
  "merge-nodes",
  "rollback-node-transform",
  "split-node",
  "topology-proposals",
  "memory-maintenance-proposals",
  "sync-stg",
  "task-board",
  "directed-task-board-inbox",
  "shutdown",
  "http",
  "json-rpc",
  "lexical-retrieval",
  "optional-embedding-retrieval",
  "diagnostic-answer-attribution",
  "versioned-answer-attribution",
  "claim-outcome-origin-provenance",
  "memory-chains",
  "lab-capabilities",
  "session-active-graph",
  "state-spaces",
  "controlled-reload",
  "board-events",
  "board-wake-batches",
  "board-agent-activity",
  "board-agent-presence",
] as const;

export type NmgCapability = (typeof NMG_CAPABILITIES)[number];

/** A same-epoch owner must explicitly support source clocks before receiving them. */
export function requiresEventTimeReference(
  method: string,
  params: Record<string, unknown>,
): boolean {
  if (method === "remember")
    return params.referenceTime !== undefined || params.timeZone !== undefined;
  return (
    method === "rememberBatch" &&
    Array.isArray(params.items) &&
    params.items.some(
      (item) =>
        item !== null &&
        typeof item === "object" &&
        requiresEventTimeReference("remember", item as Record<string, unknown>),
    )
  );
}

export interface NmgRpcDescriptor {
  /** Additive same-epoch methods are callable only when hello advertises this. */
  optionalCapability?: NmgCapability;
}

/**
 * Runtime source of truth for RPC existence and additive capability gates.
 * Parsers, handlers, transactions, and host exposure remain explicit because
 * their semantics cannot be inferred safely from a wire descriptor.
 */
const RPC_DESCRIPTOR_SOURCE = {
  get: {},
  recordActiveGraphAttribution: {},
  hello: {},
  perfAggregates: {},
  pruneRetrievalTraces: {},
  remember: {},
  rememberBatch: { optionalCapability: "batch-remember" },
  resolveRemember: {},
  recordClaimOutcomes: {},
  recordFeedback: {},
  search: {},
  retentionCandidates: {},
  setStorageState: {},
  deleteMemory: {},
  exportMemories: {},
  mergeNodes: {},
  rollbackNodeTransform: {},
  splitNode: {},
  topologyProposal: {},
  memoryMaintenanceProposal: {},
  syncStg: {},
  stgPurgeSession: {},
  taskBoard: {},
  taskRun: {},
  chainCreate: {},
  chainAdd: {},
  chainRemove: {},
  chainEdgeAdd: {},
  chainEdgeRemove: {},
  chainGet: {},
  chainList: {},
  lab: {},
  state: { optionalCapability: "state-spaces" },
  sessionActiveGraph: { optionalCapability: "session-active-graph" },
  shutdown: {},
  status: {},
  operator: {},
} as const satisfies Record<string, NmgRpcDescriptor>;

for (const descriptor of Object.values(RPC_DESCRIPTOR_SOURCE)) Object.freeze(descriptor);

/** Process-lifetime catalog. Controlled reload replaces the process, never mutates its catalog. */
export const NMG_RPC_DESCRIPTORS = Object.freeze(RPC_DESCRIPTOR_SOURCE);

export type NmgMethod = keyof typeof NMG_RPC_DESCRIPTORS;

export const NMG_METHODS = Object.freeze(Object.keys(NMG_RPC_DESCRIPTORS) as NmgMethod[]);

/** Stable discovery/cache identity. A mismatch is not an epoch compatibility verdict. */
export function fingerprintRpcCatalog(
  descriptors: Readonly<Record<string, Readonly<NmgRpcDescriptor>>>,
): string {
  const normalized = Object.entries(descriptors)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([method, descriptor]) => ({
      method,
      ...(descriptor.optionalCapability
        ? { optionalCapability: descriptor.optionalCapability }
        : {}),
    }));
  return `sha256:${createHash("sha256").update(JSON.stringify(normalized)).digest("hex")}`;
}

export const NMG_RPC_CATALOG_FINGERPRINT = fingerprintRpcCatalog(NMG_RPC_DESCRIPTORS);

/** Derived gate table; never maintain a second method list by hand. */
export const NMG_OPTIONAL_METHOD_CAPABILITIES = Object.freeze(
  Object.fromEntries(
    Object.entries(NMG_RPC_DESCRIPTORS).flatMap(([method, descriptor]) =>
      "optionalCapability" in descriptor ? [[method, descriptor.optionalCapability] as const] : [],
    ),
  ) as Partial<Record<NmgMethod, NmgCapability>>,
);

export interface NmgHelloResult {
  /** Wire value is open; assertDaemonProtocol narrows it to this client epoch. */
  protocol: string;
  service: "node-memory-graph";
  version: string;
  capabilities: readonly string[];
  /** Runtime discovery surface; optional so earlier same-epoch daemons remain compatible. */
  methods?: readonly string[];
  searchParameters?: readonly string[];
  /** Optional same-epoch catalog identity used only for cache invalidation and diagnostics. */
  catalogFingerprint?: string;
}

export interface NmgStatusResult extends NmgHelloResult {
  rpcRejections?: readonly NmgRpcRejection[];
  /** Get input attempts since service startup; optional for earlier same-epoch daemons. */
  getReferenceUsage?: { fullIds: number; compoundRefs: number };
  process: {
    pid: number;
    node: string;
  };
  storage: {
    databasePath: string;
    exists: boolean;
    bytes: number;
    loaded: boolean;
  };
  embedding: {
    configured: boolean;
    provider: string | null;
    indexId: string | null;
    health: unknown;
    reason: string | null;
  };
}

export interface NmgRpcRejection {
  method: string;
  code: string;
  parameter?: string;
  count: number;
  lastAt: string;
}

export interface NmgRememberParams {
  statement: string;
  nodeName: string;
  memoryType?: MemoryType;
  stateKey?: string;
  eventTime?: string;
  referenceTime?: string;
  timeZone?: string;
  sourceActor?: MemoryActor;
  truthStatus?: TruthStatus;
  evidence?: string;
  /** Rust-unsafe-style escape hatch (docs §3.6): explicit opt-out of the
   *  transient/instruction write policy. Secrets are never bypassable. */
  unsafe?: boolean;
  evidenceSource?: {
    actor: MemoryActor;
    content: string;
    sourceMessageId: string;
    sourceRef?: string;
  };
  tier?: MemoryTier;
  importance?: number;
  scope?: MemoryScope;
  validFrom?: string;
  validUntil?: string;
  resolution?: MemoryResolution;
  openedAt?: string;
  relatedMemoryIds?: string[];
  evidenceRole?: "contradict" | "example" | "exception" | "origin" | "support" | "update";
  supersedesId?: string;
  residence?: MemoryResidence;
  expiresAt?: string;
  writeReason?: string;
  /** Submission channel; distinct from sourceActor content attribution. */
  writeSource?: MemoryWriteSource;
  sessionId?: string;
  sourceRef?: string;
  markers?: MemoryMarker[];
  /** Short aliases or likely query phrases used only for recall routing. */
  recallTriggers?: string[];
  /** Optional file tesserae (bookmarks): path + content snippet pointing into a
   *  project file. Persisted with the memory; searchable as an independent
   *  source. */
  tesserae?: TesseraInput[];
  projectDir?: string;
}

/** Additive daemon transport for natural bulk boundaries. One batch targets one
 * physical LTG or session-owned STG store and commits atomically in input order. */
export interface NmgRememberBatchParams {
  items: NmgRememberParams[];
}

export interface NmgSupersedeRememberParams {
  action: "supersede";
  newMemoryId: string;
  supersededMemoryId: string;
  reason?: string;
  projectDir?: string;
  sessionId?: string;
}

export const MEMORY_RELATION_JUDGEMENTS = [
  "conflict",
  "distinct",
  "refines",
  "related",
  "same_entity",
] as const;
export type MemoryRelationJudgement = (typeof MEMORY_RELATION_JUDGEMENTS)[number];

export interface NmgRelateRememberParams {
  action: "relate";
  newMemoryId: string;
  relatedMemoryId: string;
  relationJudgement: MemoryRelationJudgement;
  confidence?: number;
  projectDir?: string;
  sessionId?: string;
}

export interface NmgForgetRememberParams {
  action: "forget";
  memoryId: string;
  projectDir?: string;
  sessionId?: string;
}

interface NmgResolutionRememberBase {
  memoryId: string;
  relatedMemoryIds?: string[];
  reason?: string;
  projectDir?: string;
  sessionId?: string;
}

export interface NmgResolveMemoryParams extends NmgResolutionRememberBase {
  action: "resolve";
}

export interface NmgReopenMemoryParams extends NmgResolutionRememberBase {
  action: "reopen";
}

export type NmgResolutionRememberParams = NmgResolveMemoryParams | NmgReopenMemoryParams;

export type NmgResolveRememberParams =
  | NmgSupersedeRememberParams
  | NmgRelateRememberParams
  | NmgForgetRememberParams
  | NmgResolutionRememberParams;

export interface NmgRecordClaimOutcomesParams extends RecordClaimOutcomesInput {
  projectDir?: string;
}

/** Online context-use feedback (RSCB-style): labels for one recalled graph. */
export interface NmgRecordFeedbackParams extends ContextFeedbackLabels {
  /** Explicit graph being rated. Omission skips training without selecting a latest graph. */
  activeGraphId?: string;
  /** Session owning the recall; required to resolve the latest staged graph
   *  when activeGraphId is absent. */
  sessionId?: string;
  /** Free-form note from the labelling model (informational). */
  note?: string;
}

export interface NmgSearchParams {
  query: string;
  /** Original search graph for a compound reference used as the query. */
  activeGraphId?: string;
  /** Extra retrieval clauses fused with the primary query (union of results). */
  queries?: string[];
  /** Optional literal proposal piggybacked on an independently chosen search. */
  recallCue?: string;
  /** Explicit prepare revision for clients without a native turn observation. */
  recallRevision?: number;
  /** Host-only native observation; stripped before retrieval, providers and traces. */
  recallSource?: { prompt: string; generation: number; turn: number };
  nodeName?: string;
  scope?: MemoryScope;
  sourceActor?: MemoryActor;
  includeHistorical?: boolean;
  /** Inclusive bounds on memory event_time for candidate generation. A date
   *  phrase is widened to its grain ("2026-06-30" covers that whole day); a
   *  phrase that resolves to no instant is rejected, not ignored. */
  eventTimeFrom?: string;
  eventTimeTo?: string;
  maxTier?: MemoryTier;
  limit?: number;
  graphHops?: number;
  expandChains?: boolean;
  chainExpansionMaxMembers?: number;
  chainExpansionMaxChains?: number;
  chainExpansionMaxHops?: number;
  chainExpansionMaxMemoryHops?: number;
  chainExpansionMaxEdges?: number;
  appendedMaxChars?: number;
  appendedMaxRatio?: number;
  retrievalMode?: "legacy" | "fts5" | "hashing" | "qwen3" | "hybrid";
  vectorGranularity?: "hierarchy" | "records" | "union";
  secondPass?: boolean;
  initialEvidenceTarget?: number;
  strongHitTopGap?: number;
  strongHitInitialTarget?: number;
  progressiveWarmDisclosure?: boolean;
  tieredDisclosure?: boolean;
  /** True only for the host's automatic recall search — the one whose injected
   *  graph is eligible for online learning. Explicit nmg_search tool calls stay
   *  unstaged (the model chose them, so they are not auto-recall decisions). */
  autoRecall?: boolean;
  /** Remaining automatic-hook budget. Explicit searches do not apply this deadline. */
  autoRecallBudgetMs?: number;
  /** Internal planning probes are not eligible for feedback and must not persist a trace. */
  persistTrace?: boolean;
  /** Hard Active Graph envelope selected by a caller-side controller. */
  activeGraphBudget?: Partial<ActiveGraphBudget>;
  perf?: boolean;
  projectDir?: string;
  sessionId?: string;
}

export interface NmgGetParams {
  memoryIds: string[];
  /** Active Graph that recommended these IDs; enables session-owned disclosure tracking. */
  activeGraphId?: string;
  graphHops?: number;
  projectDir?: string;
  sessionId?: string;
  revealSecrets?: boolean;
}

export type NmgSessionActiveGraphParams =
  | { action: "recallDisplay"; sessionId: string; mode?: "compact" | "full" }
  | {
      action: "observe";
      sessionId: string;
      statement: string;
      sourceId?: string;
      /** Temporary provenance, not durable evidence or a recovery assertion. */
      sourceKind?: string;
      nodeId?: string;
      taskFrameId?: string;
      kind?: Exclude<SessionActiveGraphItemKind, "semantic_memory" | "working_state">;
      activation?: number;
    }
  | {
      action: "snapshot" | "activate" | "release" | "clearDisclosures";
      sessionId: string;
    }
  | {
      action: "beginDisclosureTurn";
      sessionId: string;
      projectDir?: string;
      recall?: { prompt: string; scheduled: boolean; projectDir: string };
      prompt?: string;
    }
  | {
      action: "disclose";
      sessionId: string;
      projectionId?: string;
      disclosure: SessionDisclosureLevel;
      entries: Array<{ memoryId: string; contentHash: string }>;
    };

export type NmgSessionActiveGraphResult =
  | { action: "recallDisplay"; mode: "compact" | "full" }
  | { action: "observe"; added: boolean; item: SessionActiveGraphItem }
  | {
      action: "snapshot" | "activate";
      snapshot: SessionActiveGraphSnapshot | null;
    }
  | { action: "release"; released: boolean }
  | { action: "clearDisclosures"; cleared: boolean }
  | {
      action: "beginDisclosureTurn";
      turn: number;
      recallGateActive?: boolean;
      recallGate?: SessionRecallHints & { expiresAt: string };
      sessionRecall?: SessionRecallPreparation;
    }
  | { action: "disclose"; freshMemoryIds: string[]; foldedMemoryIds: string[] };

export interface NmgChainCreateParams {
  chainType: MemoryChainType;
  topic: string;
  ownerSessionId?: string;
  projectDir?: string;
  sessionId?: string;
}

export interface NmgChainAddParams {
  chainId: string;
  memoryId: string;
  position?: number;
  note?: string;
  projectDir?: string;
  sessionId?: string;
}

export interface NmgChainRemoveParams {
  chainId: string;
  memoryId: string;
  projectDir?: string;
  sessionId?: string;
}

export interface NmgChainEdgeAddParams {
  chainId: string;
  sourceMemoryId: string;
  targetMemoryId: string;
  edgeType?: MemoryChainEdgeType;
  projectDir?: string;
  sessionId?: string;
}

export interface NmgChainEdgeRemoveParams {
  chainId: string;
  sourceMemoryId: string;
  targetMemoryId: string;
  projectDir?: string;
  sessionId?: string;
}

export interface NmgChainGetParams {
  chainId: string;
  projectDir?: string;
  sessionId?: string;
}

export interface NmgChainListParams {
  chainType?: MemoryChainType;
  ownerSessionId?: string;
  projectDir?: string;
  sessionId?: string;
}

/**
 * Agent-end diagnostic attribution: the harness derives which recalled memories
 * visibly surfaced in the final answer (deriveAnswerOverlapMemoryIds) and records
 * them as attributed_memory_ids. Provider/model behaviour may drift; this RPC
 * cannot create useful evidence, train routing, or alter graph stability.
 */
export interface NmgRecordActiveGraphAttributionParams {
  activeGraphId: string;
  /** Memories whose statement tokens appeared in the final agent answer (diagnostic only). */
  attributedMemoryIds: string[];
  /** Native completed answer. Requires an owned live projection and versioned candidates.
   * Empty attributedMemoryIds selects daemon-side diagnostic derivation. */
  answerText?: string;
  memoryVersions?: Array<{ memoryId: string; statementHash: string }>;
  projectDir?: string;
  sessionId?: string;
}

export interface NmgSyncStgParams {
  projectDir: string;
  sessionId?: string;
  scope: MemoryScope;
  limit?: number;
}

export interface NmgStgPurgeSessionParams {
  projectDir: string;
  /** Session whose provisional STG rows should be removed (kept: shared cached_from_ltg). */
  sessionId: string;
}

interface NmgTaskBoardBase {
  taskId: string;
  agentId: string;
}

export interface NmgTaskBoardPutParams extends NmgTaskBoardBase {
  notification?: import("../../coordination/board/board-notifications.ts").BoardNotificationRequest;
  eventId?: string;
  action: "put";
  content: string;
  kind?: TaskBoardKind;
  sourceSessionId?: string;
  ttlSeconds?: number;
  expiresAt?: string;
  /** Directed delivery (A2A-compatible find→direct protocol): stable
   * agent_name that should be woken for this entry. Only that agent's LLM is
   * woken; everyone else sees it on read but stays silent. Uses the stable
   * agent name, never sessionId (session changes on reload). Omit = ordinary
   * broadcast to subscribers. */
  to?: string;
  /** Adopt this entry into a run's task in the same transition that creates it. The binding is a run
   *  fact, so creating the entry and binding it have to stand or fall together: an entry that exists
   *  without its binding would be an unmanaged hole a later direct write could move.
   *
   *  A client gates this field on the daemon advertising the `taskRun` method (see protocol.ts's
   *  descriptor for it): an older same-epoch daemon would ignore it and create an entry that the
   *  caller believes the run manages. */
  adopt?: { runId: string; taskId: string; attempt?: number };
}

export interface NmgTaskBoardReadParams extends NmgTaskBoardBase {
  action: "read";
  pendingForSession?: string;
  /** Opaque continuation cursor: the id of the last entry already seen.
   * Clients must treat it as an opaque string, never parse it. */
  afterCursor?: string;
  limit?: number;
  includeResolved?: boolean;
}

/** Wake-loop internal: open entries addressed to either the stable routing id
 * or current display name, across all named channels. */
export interface NmgTaskBoardReadDirectedParams {
  action: "readDirected";
  agentId: string;
  agentName: string;
  pendingForSession?: string;
  limit?: number;
}

/** Actionable-for-me inbox (F2): open handoff/question/blocker work across
 * all boards the agent should act on — directed to it, or the currently
 * offered un-directed broadcast actionable on a channel. Same shape as
 * readDirected. */
export interface NmgTaskBoardReadInboxParams {
  action: "readInbox";
  agentId: string;
  agentName: string;
  limit?: number;
}

export interface NmgTaskBoardReadPreviewsParams extends NmgTaskBoardBase {
  action: "readPreviews";
  afterCursor?: string;
  limit?: number;
  includeResolved?: boolean;
}

export interface NmgTaskBoardResolveParams extends NmgTaskBoardBase {
  action: "resolve";
  entryId: string;
  resolution?: string;
}

export interface NmgTaskBoardAcknowledgeParams extends NmgTaskBoardBase {
  action: "acknowledge";
  entryId: string;
  reason?: string;
}

export interface NmgTaskBoardClaimParams extends NmgTaskBoardBase {
  action: "claim";
  entryId: string;
  /** Lease duration in seconds (clamped 60..86400, default 3600). */
  leaseSeconds?: number;
}

export interface NmgTaskBoardReleaseParams extends NmgTaskBoardBase {
  action: "release";
  entryId: string;
}

export interface NmgTaskBoardVetoParams extends NmgTaskBoardBase {
  action: "veto";
  entryId: string;
  reason?: string;
}

/** P1 slice: the claim holder delivers an artifact for the current attempt. The
 * board stores the digest (identity), not the bytes: it stays a light
 * coordination medium, and the digest is what a verdict is bound to. */
export interface NmgTaskBoardDeliverParams extends NmgTaskBoardBase {
  action: "deliver";
  entryId: string;
  digest: string;
  /** Where the artifact can be read (path or reference). */
  ref?: string;
  summary?: string;
}

/** P1 slice: an independent verdict on a delivered artifact. The deliverer can
 * never judge its own deliverable, and `undecidable` is a first-class outcome
 * rather than a softer `rejected`. */
export interface NmgTaskBoardJudgeParams extends NmgTaskBoardBase {
  action: "judge";
  entryId: string;
  verdict: TaskBoardVerdict;
  reason?: string;
}

export interface NmgTaskBoardListParams {
  action: "list";
  agentId: string;
}

/** Wake-loop internal: which entries are already delivered to this session and
 * whether the channel is suppressed for it. Kept out of the nmg_board tool. */
export interface NmgTaskBoardDeliveryCheckParams {
  action: "deliveryCheck";
  agentId: string;
  sessionId: string;
  taskId: string;
  entryIds: string[];
}

export type NmgTaskBoardRecordDeliveryParams = {
  action: "recordDelivery";
  agentId: string;
  sessionId: string;
  source?: string;
} & ({ entryId: string; entryIds?: never } | { entryIds: string[]; entryId?: never });

/** Agent-facing: join (subscribe) or leave (unsubscribe) a channel.
 * Topic-based membership controls broadcast wake notices: a session receives
 * them only for the world channel plus channels it subscribed to. Explicit
 * point-to-point entries use the separate directed inbox. */
export interface NmgTaskBoardUnsubscribeParams {
  action: "unsubscribe";
  agentId: string;
  sessionId: string;
  taskId: string;
}

export interface NmgTaskBoardSubscribeParams {
  action: "subscribe";
  agentId: string;
  sessionId: string;
  taskId: string;
}

/** Wake-loop internal: which named channels this session has joined, so the
 * loop scans only member channels (never every active board). */
export interface NmgTaskBoardListSubscriptionsParams {
  action: "listSubscriptions";
  agentId: string;
  sessionId: string;
}

/** System-layer agent registration (A2A AgentCard local edition). Called by
 * hooks/extensions on startup; never wakes an LLM. Fields aligned with A2A
 * AgentCard so a future external-agent gateway maps with zero model change.
 * id = stable unique routing key (A2A AgentCard id field); agentName = mutable
 * display label, runtime-renamable without changing the id. */
export interface NmgTaskBoardRegisterAgentParams {
  action: "registerAgent";
  id: string;
  agentName: string;
  description?: string;
  version?: string;
  url?: string;
  capabilities?: string;
  skills?: string;
  supportedInterfaces?: string;
  presenceToken?: string;
}

/** System-layer heartbeat: refresh last_seen_at for a stable id. */
export interface NmgTaskBoardHeartbeatParams {
  action: "heartbeat";
  id: string;
  presenceToken?: string;
}

/** Withdraw a registration generation without deleting its identity or work. */
export interface NmgTaskBoardUnregisterAgentParams {
  action: "unregisterAgent";
  id: string;
  presenceToken?: string;
}

/** Runtime rename: change the display agent_name for a stable id (routing key
 * unchanged). Industry practice: names are not unique/stable, so only the
 * human-readable label is mutable. */
export interface NmgTaskBoardRenameParams {
  action: "rename";
  id: string;
  agentName: string;
}

/** Find-and-direct: broadcast a need to the system layer (hooks auto-reply
 * identity, no LLM woken), optionally filtered by capabilities. Returns the
 * online agents that can help — the roster used to pick `to=` for a directed
 * put. A2A discovery semantics localised. */
export interface NmgTaskBoardDiscoverParams extends NmgTaskBoardBase {
  action: "discover";
  need?: string;
  capabilities?: string;
}

export type NmgTaskBoardParams =
  | NmgTaskBoardPutParams
  | NmgTaskBoardReadParams
  | NmgTaskBoardReadDirectedParams
  | NmgTaskBoardReadInboxParams
  | NmgTaskBoardReadPreviewsParams
  | NmgTaskBoardResolveParams
  | NmgTaskBoardVetoParams
  | NmgTaskBoardDeliverParams
  | NmgTaskBoardJudgeParams
  | NmgTaskBoardAcknowledgeParams
  | NmgTaskBoardClaimParams
  | NmgTaskBoardReleaseParams
  | NmgTaskBoardListParams
  | NmgTaskBoardDeliveryCheckParams
  | NmgTaskBoardRecordDeliveryParams
  | NmgTaskBoardUnsubscribeParams
  | NmgTaskBoardSubscribeParams
  | NmgTaskBoardListSubscriptionsParams
  | NmgTaskBoardRegisterAgentParams
  | NmgTaskBoardHeartbeatParams
  | NmgTaskBoardUnregisterAgentParams
  | NmgTaskBoardRenameParams
  | NmgTaskBoardDiscoverParams;

/** The run surface: the transitions a run goes through, reachable by any process that can reach the
 *  daemon. Registering a run and freezing its plan are the run's own record; `bind` adopts a board
 *  entry that already exists, while `taskBoard put` with `adopt` creates and adopts in one
 *  transition. `status` is a read of the same record. */
export type NmgTaskRunParams =
  | {
      action: "register";
      runId: string;
      planDigest: string;
      policy: string;
      revision: string;
      retention: string;
    }
  | {
      action: "freeze";
      runId: string;
      /** The array order is the plan order, so the caller cannot send an order that disagrees with
       *  the positions. */
      tasks: Array<Omit<RunPlanTask, "position">>;
    }
  | {
      action: "bind";
      runId: string;
      taskId: string;
      boardTaskId: string;
      entryId: string;
      attempt?: number;
    }
  | {
      action: "cancel";
      runId: string;
      /** Omit to cancel the run; name a task to cancel that task. */ taskId?: string;
      reason?: string;
    }
  | { action: "status"; runId: string };

export interface NmgRetentionCandidatesParams {
  dormantAfterDays?: number;
  quarantineAfterDays?: number;
  maximumImportance?: number;
  maximumAccessCount?: number;
}

export interface NmgPerfParams {
  /** Prune raw traces beyond the retention window. */
  action?: "aggregates" | "prune";
  maxDays?: number;
  maxRows?: number;
}

export interface NmgSetStorageStateParams {
  memoryId: string;
  storageState: MemoryStorageState;
  recoveryDays?: number;
}

export interface NmgDeleteMemoryParams {
  memoryId: string;
}

export interface NmgExportMemoriesParams {
  sourceActor?: MemoryActor;
  includeDeleted?: boolean;
}

export interface NmgMergeNodesParams {
  sourceNodeIds: string[];
  targetName: string;
  targetKind?: MemoryNodeKind;
  summary?: string;
}

export interface NmgSplitNodeParams {
  sourceNodeId: string;
  partitions: Array<{
    nodeName: string;
    memoryIds: string[];
    nodeKind?: MemoryNodeKind;
    summary?: string;
  }>;
}

export interface NmgRollbackNodeTransformParams {
  transformId: string;
}

export type NmgTopologyProposalParams =
  | { action: "list"; status?: TopologyProposal["status"] }
  | {
      action: "assess";
      proposalId: string;
      minimumObservations?: number;
      minimumEstimatedGain?: number;
      minimumEvidenceMemories?: number;
    }
  | { action: "review"; proposalId: string; decision: "accept" | "reject" }
  | { action: "actuate"; proposalId: string };

export type NmgMemoryMaintenanceProposalParams =
  | { action: "list"; status?: MemoryMaintenanceProposal["status"] }
  | {
      action: "propose";
      defectType: MemoryMaintenanceDefect;
      maintenanceAction: MemoryMaintenanceAction;
      targetMemoryIds: string[];
      evidenceMemoryIds?: string[];
      evidenceTraceIds?: string[];
      proposedStatement?: string;
      proposedScope?: MemoryScope;
      policy: MemoryMaintenancePolicyArtifact;
      longHorizonScore: number;
      evaluationKind: "held_out" | "matched_replay";
      evaluationRef: string;
    }
  | {
      action: "review";
      proposalId: string;
      decision: "accept" | "reject";
      reason: string;
    };

export type NmgLabParams =
  | { action: "list" }
  | { action: "status"; capability: LabCapability; sessionId: string }
  | {
      action: "enable";
      capability: LabCapability;
      scope?: LabScope;
      sessionId: string;
      requester: string;
      reason: string;
      ttlSeconds?: number;
    }
  | { action: "disable"; capability: LabCapability; sessionId: string }
  | {
      action: "invoke";
      capability: LabCapability;
      sessionId: string;
      operation: string;
      input?: unknown;
      /** Trusted client capture, separate from model-authored operation input. */
      workingStateBinding?: WorkingStateBinding;
    };

export type NmgLabResult =
  | { action: "list"; capabilities: LabCapabilityDescriptor[] }
  | {
      action: "status" | "enable" | "disable";
      activation: LabActivation | null;
    }
  | {
      action: "invoke";
      capability: LabCapability;
      operation: string;
      output: unknown;
    };

/** State dispatch preserves domain results; presentation reuses the existing output protocol. */
export interface NmgStateResult {
  action: "read" | "write";
  space: "ag" | "board";
  operation: string;
  result:
    | NmgLabResult
    | NmgSessionActiveGraphResult
    | NmgMethodResult["taskBoard"]
    | CoordinationStateResult;
  information?: PreparedInformationOutput;
}

export type NmgMethodResult = {
  hello: NmgHelloResult;
  status: NmgStatusResult;
  operator: Record<string, unknown>;
  remember: RememberResult;
  rememberBatch: { results: RememberResult[] };
  resolveRemember:
    | {
        action: "supersede";
        newMemoryId: string;
        supersededMemoryId: string;
        applied: boolean;
      }
    | {
        action: "relate";
        newMemoryId: string;
        relatedMemoryId: string;
        proposal: TopologyProposal;
      }
    | {
        action: "forget";
        memoryId: string;
        deleted: boolean;
      }
    | {
        action: "resolve" | "reopen";
        memoryId: string;
        resolution: MemoryResolution;
        openedAt: string | null;
        relatedMemoryIds: string[];
      };
  recordClaimOutcomes: {
    events: ClaimOutcomeEvent[];
    posteriors: ClaimPosterior[];
    consolidationCandidates: string[];
    consolidatedMemories: Array<{ sourceMemoryId: string; memoryId: string }>;
    retractedMemories: Array<{ sourceMemoryId: string; memoryId: string }>;
  };
  recordFeedback: {
    trained: boolean;
    reward?: number;
    loss?: number;
    activeGraphId: string | null;
  };
  search: MemoryContext;
  get: MemoryContext & { missingMemoryIds: string[] };
  chainCreate: MemoryChain;
  chainAdd: MemoryChainMember;
  chainRemove: { removed: boolean };
  chainEdgeAdd: MemoryChainEdge;
  chainEdgeRemove: { removed: boolean };
  chainGet: {
    chain: MemoryChain;
    members: MemoryChainMember[];
    edges: MemoryChainEdge[];
    topologicalOrder: string[];
  } | null;
  chainList: MemoryChain[];
  lab: NmgLabResult;
  state: NmgStateResult;
  sessionActiveGraph: NmgSessionActiveGraphResult;
  recordActiveGraphAttribution: {
    activeGraphId: string;
    attributedMemoryIds: string[];
  };
  retentionCandidates: { candidates: RetentionCandidate[] };
  setStorageState: { memoryId: string; storageState: MemoryStorageState };
  perfAggregates: PerfAggregate[];
  pruneRetrievalTraces: { pruned: number };
  deleteMemory: { deleted: boolean; memory: MemoryRecord | null };
  exportMemories: MemoryExportBundle;
  mergeNodes: NodeTransform;
  rollbackNodeTransform: NodeTransform;
  splitNode: NodeTransform;
  topologyProposal:
    | { action: "list"; proposals: TopologyProposal[] }
    | { action: "assess"; assessment: TopologyAutomationAssessment }
    | { action: "review"; proposal: TopologyProposal }
    | { action: "actuate"; transform: NodeTransform };
  memoryMaintenanceProposal:
    | { action: "list"; proposals: MemoryMaintenanceProposal[] }
    | { action: "propose" | "review"; proposal: MemoryMaintenanceProposal };
  syncStg: { copied: number; projectDir: string };
  stgPurgeSession: { purged: number; projectDir: string };
  taskBoard:
    | {
        action: "put";
        entry: TaskBoardEntry;
        /** Present when the put adopted the entry: the binding fact of that same transition. */
        bound?: { sequence: number; recorded: boolean };
      }
    | {
        action: "resolve" | "claim" | "release" | "acknowledge" | "veto" | "deliver" | "judge";
        entry: TaskBoardEntry;
      }
    | {
        action: "read";
        entries: TaskBoardEntry[];
        nextCursor: string | null;
        events?: CoordinationEventSummary[];
        agents?: Array<{ id: string; agentName: string; lastSeenAt: string } & AgentWorkStatus>;
      }
    | { action: "readDirected"; entries: TaskBoardEntry[] }
    | { action: "readInbox"; entries: TaskBoardEntry[] }
    | {
        action: "readPreviews";
        previews: TaskBoardPreview[];
        nextCursor: string | null;
      }
    | {
        action: "list";
        boards: Array<{
          taskId: string;
          entryCount: number;
          lastUpdatedAt: string;
        }>;
      }
    | {
        action: "deliveryCheck";
        delivered: string[];
        acked: string[];
        inactive?: string[];
        suppressed: boolean;
      }
    | { action: "recordDelivery"; recorded: boolean }
    | { action: "unsubscribe" | "subscribe"; taskId: string }
    | {
        action: "listSubscriptions";
        subscriptions: Array<{ taskId: string; subscribedAt: string }>;
      }
    | {
        action: "registerAgent" | "heartbeat" | "unregisterAgent" | "rename";
        agentName: string;
        id: string;
      }
    | {
        action: "discover";
        agents: Array<{
          id: string;
          agentName: string;
          description: string | null;
          capabilities: string | null;
          lastSeenAt: string;
          activity?: AgentWorkStatus["activity"];
          statusNote?: string;
          tasks?: AgentWorkStatus["tasks"];
          taskCount?: number;
        }>;
      };
  shutdown: { shuttingDown: true };
  taskRun:
    | { action: "register"; runId: string }
    | { action: "freeze"; runId: string; frozen: number }
    | { action: "bind"; sequence: number; recorded: boolean }
    | { action: "cancel"; sequence: number; recorded: boolean }
    | { action: "status"; status: RunStatus };
};

export class NmgProtocolError extends Error {
  readonly code: string;
  readonly parameter?: string;

  constructor(code: string, message: string, parameter?: string) {
    super(message);
    this.code = code;
    this.parameter = parameter;
    this.name = "NmgProtocolError";
  }
}
