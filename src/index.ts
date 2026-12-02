export { MemoryEngine } from "./core/memory/engine.ts";
export { openMemoryBackend } from "./core/memory/open.ts";
export type {
  CoordinationEvent,
  CoordinationEventChange,
  CoordinationMutation,
  CoordinationChannel,
  CoordinationEffect,
  CreateCoordinationEvent,
  UpdateCoordinationEvent,
  AgentWorkStatus,
} from "./coordination/board/coordination-events.ts";
export type {
  BoardNotificationRequest,
  BoardNotificationScope,
  BoardMessageInput,
  BoardNoticeMetadata,
} from "./coordination/board/board-notifications.ts";
export { HashingVectorEmbedder } from "./core/vector.ts";
export { OpenAIEmbeddingClient } from "./core/openai-embedding.ts";
export { GeminiEmbeddingClient } from "./core/embedding-providers/gemini.ts";
export { configuredProvider, createEmbeddingClientFromEnv } from "./core/embedding-provider.ts";
export type { EmbeddingClient, EmbeddingProvider } from "./core/embedding-provider.ts";
export {
  configuredGraphHops,
  configuredQpp1Mode,
  configuredQpp2Mode,
  configuredQpp2RetainedMass,
  configuredSearchRecommendationMode,
} from "./integration/config.ts";
export type { QppActuationMode, SearchRecommendationMode } from "./integration/config.ts";
export {
  prepareSearchSurface,
  prepareAutomaticRecallSurface,
  compactSearchInformationViews,
  prepareCompactSearchSurface,
  prepareEvidenceSurface,
  prepareRememberSurface,
  prepareSessionActiveGraphSurface,
  prepareTaskBoardSurface,
  renderEvidenceSurface,
  renderRememberSurface,
  renderSearchSurface,
  renderSessionActiveGraphSurface,
  searchInformationViews,
  renderTaskBoardSurface,
  TASK_BOARD_CONVENTIONS,
} from "./integration/renderers/index.ts";
export type {
  EvidenceSurfaceOptions,
  RememberSurfaceOptions,
  SearchSurfaceOptions,
  SessionActiveGraphSurfaceOptions,
  TaskBoardDirectoryEntry,
  TaskBoardSurfaceEntry,
  TaskBoardSurfaceOptions,
  TaskBoardSurfaceResult,
} from "./integration/renderers/index.ts";
export {
  prepareInformationOutput,
  confirmInformationOutput,
} from "./integration/information-output.ts";
export type { InformationOutputOptions } from "./integration/information-output.ts";
export { DEFAULT_CONTEXT_OUTPUT_CHARACTERS } from "./core/information-view.ts";
export {
  contextStateViews,
  contextNotice,
  checkpointInformationViews,
  contextBoardEntries,
} from "./integration/context-information.ts";
export type {
  InformationPurpose,
  InformationSource,
  InformationView,
  InformationOutputEntry,
  InformationOutputReceipt,
  PreparedInformationOutput,
} from "./core/information-view.ts";
export {
  prepareWorkingStateInput,
  PI_WORKING_STATE_INPUT_CAPABILITY,
} from "./integration/working-state-input.ts";
export type { WorkingStateInput } from "./integration/working-state-input.ts";
export type { AgentHistoryMessage, AgentHistorySnapshot } from "./integration/evidence.ts";
export { renderTemporalEvidence } from "./integration/temporal-evidence.ts";
export { projectAmlMemory, projectAmlMultimodalMemory } from "./integration/aml-projection.ts";
export type { AmlMemoryRow, AmlMultimodalMemoryRow } from "./integration/aml-projection.ts";
export {
  normalizeContent,
  describeContent,
  contentText,
  contentHasImages,
  ContentValidationError,
} from "./integration/multimodal-content.ts";
export type {
  AmlContent,
  ContentPart,
  ContentLimits,
  ImageDescriber,
} from "./integration/multimodal-content.ts";
export {
  captureMemoryReferenceTargets,
  createMemoryReferences,
  isMemoryReference,
  MemoryReferenceError,
  resolveMemoryReferences,
} from "./integration/memory-reference.ts";
export type { MemoryReferenceTarget } from "./integration/memory-reference.ts";
export { UsearchAnnIndex } from "./core/ann.ts";
export { decideMemoryLoad } from "./core/gate.ts";
export { SessionActiveGraphRuntime } from "./core/session-active-graph.ts";
export type {
  SessionActiveGraphItem,
  SessionActiveGraphItemKind,
  SessionActiveGraphProjection,
  SessionActiveGraphSnapshot,
  WorkingStateBinding,
} from "./core/session-active-graph.ts";
export { captureWorkingStateInvocation, renderLabOutput } from "./integration/lab-capabilities.ts";
export {
  captureStateInvocation,
  renderStateOutput,
  stateOperation,
  STATE_AG_READ_OPERATIONS,
  STATE_AG_WRITE_OPERATIONS,
  STATE_BOARD_READ_OPERATIONS,
  STATE_BOARD_WRITE_OPERATIONS,
  STATE_OPERATIONS,
} from "./integration/state.ts";
export type { NmgStateResult } from "./cli/protocol.ts";
export { normalizeClaims } from "./core/claims.ts";
export {
  PolicyViolationError,
  L0_PARAMETER_SCHEMA,
  resolveLayeredConfig,
  materializeBoundGraph,
  type ConfigLayer,
  type NmgLayerConfig,
  type OptimizationPolicy,
  type OptimizationPolicyOverride,
  type SubgraphOverrideSpec,
} from "./core/capability-config.ts";
export {
  ComputeBackendRegistry,
  DEFAULT_BACKEND_REGISTRY,
  JS_V8_BACKEND_ADAPTER,
  PORTABLE_BACKEND_ADAPTER,
  SQLITE_BACKEND_ADAPTER,
  type ComputeBackendAdapter,
  type ComputeBackendCapabilities,
  type ComputeLoweringRule,
  type LoweredRegionCandidate,
} from "./core/compute-graph.ts";
export {
  loadSharedL1Config,
  resolveEffectiveNmgConfig,
  NMG_L0_CONTRACT_GRAPHS,
  NMG_NAMED_RECIPES,
  type EffectiveNmgConfig,
} from "./integration/runtime-config.ts";
export {
  ComputeCostModel,
  HostLoadGovernor,
  InFlightCoalescer,
  LocalWorkerThreadPool,
  ResourceLockManager,
  SchedulingDomain,
  UnifiedRuntimeScheduler,
  ZeroPollLatch,
  getSharedRuntimeScheduler,
  computeUpwardRanks,
  evaluatePlacementCost,
  type RuntimeWorker,
  type TaskPriority,
} from "./core/runtime/index.ts";
export type {
  ActivationSignal,
  ActiveGraph,
  ActiveGraphBudget,
  ActiveGraphBudgetUsage,
  ActiveGraphEdge,
  ConsolidationEvent,
  ConsolidationResult,
  EdgeStability,
  EmbeddingIndexHealth,
  HistoryRecord,
  EvidenceRole,
  DeriveMemoryInput,
  MemoryActor,
  MemoryClaim,
  MemoryContext,
  MemoryGateDecision,
  MemoryLoadMode,
  MemoryNode,
  MemoryNodeKind,
  NodeEmbeddingDocument,
  ExternalNodeEmbedding,
  ExternalLeafEmbedding,
  LeafBlock,
  LeafEmbeddingDocument,
  LeafSummaryProvider,
  LeafSummaryTask,
  MemoryRecord,
  MemoryResidence,
  MemoryScope,
  MemorySearchResult,
  MemoryTier,
  MemoryType,
  NodeRoute,
  NodeTransform,
  NodeRelation,
  NodeRelationType,
  RememberInput,
  RememberResult,
  SearchOptions,
  SessionArchive,
  TruthStatus,
  RebalanceResult,
  MaintenanceBatchResult,
  SemanticMaintenanceResult,
  RecallCue,
  RecallIndex,
  VectorEmbedder,
} from "./core/types.ts";
