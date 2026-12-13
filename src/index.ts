export { MemoryEngine } from "./engine/engine.ts";
export { openMemoryBackend } from "./backends/open.ts";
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
export { HashingVectorEmbedder } from "./compute/vector.ts";
export { OpenAIEmbeddingClient } from "./providers/openai-embedding.ts";
export { GeminiEmbeddingClient } from "./providers/embedding-providers/gemini.ts";
export {
  configuredProvider,
  createEmbeddingClientFromEnv,
} from "./providers/embedding-provider.ts";
export type { EmbeddingClient, EmbeddingProvider } from "./providers/embedding-provider.ts";
export {
  configuredGraphHops,
  configuredQpp1Mode,
  configuredQpp2Mode,
  configuredQpp2RetainedMass,
  configuredSearchRecommendationMode,
} from "./scheduler/config/config.ts";
export type { QppActuationMode, SearchRecommendationMode } from "./scheduler/config/config.ts";
export {
  composeSearchSurface,
  composeUserProfile,
  prepareSearchSurface,
  prepareAutomaticRecallSurface,
  compactSearchInformationViews,
  prepareCompactSearchSurface,
  prepareEvidenceSurface,
  projectEvidenceRows,
  projectRememberRows,
  projectSessionActiveGraphRows,
  projectTaskBoardRows,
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
} from "./surface/renderers/index.ts";
export { composeFrame } from "./surface/layout-engine.ts";
export { emitText } from "./surface/emitters/text/index.ts";
export { emitJson, type PublicSurfaceRowJson } from "./surface/emitters/json.ts";
export type {
  ComposedFrame,
  LayoutBudget,
  SelectedSurfaceRow,
  SurfaceRow,
  SurfaceRowDensity,
  SurfaceRowTier,
} from "./surface/surface-frame.ts";
export type {
  EvidenceSurfaceOptions,
  RememberSurfaceOptions,
  SearchSurfaceOptions,
  SessionActiveGraphSurfaceOptions,
  TaskBoardDirectoryEntry,
  TaskBoardSurfaceEntry,
  TaskBoardSurfaceOptions,
  TaskBoardSurfaceResult,
} from "./surface/renderers/index.ts";
export {
  prepareInformationOutput,
  confirmInformationOutput,
} from "./surface/information-output.ts";
export type {
  InformationOutputOptions,
  PreparedSurfaceOutput,
} from "./surface/information-output.ts";
export { DEFAULT_CONTEXT_OUTPUT_CHARACTERS } from "./surface/information-view.ts";
export {
  contextStateViews,
  contextNotice,
  checkpointInformationViews,
  contextBoardEntries,
} from "./scheduler/orchestration/context-information.ts";
export type {
  InformationPurpose,
  InformationSource,
  InformationView,
  InformationOutputEntry,
  InformationOutputReceipt,
  PreparedInformationOutput,
} from "./surface/information-view.ts";
export {
  prepareWorkingStateInput,
  PI_WORKING_STATE_INPUT_CAPABILITY,
} from "./scheduler/orchestration/working-state-input.ts";
export type { WorkingStateInput } from "./scheduler/orchestration/working-state-input.ts";
export type { AgentHistoryMessage, AgentHistorySnapshot } from "./surface/evidence.ts";
export { renderTemporalEvidence } from "./surface/temporal-evidence.ts";
export {
  projectHttpMemory,
  projectHttpMultimodalMemory,
  projectHttpMemory as projectAmlMemory,
  projectHttpMultimodalMemory as projectAmlMultimodalMemory,
} from "./surface/http-memory-projection.ts";
export type {
  HttpMemoryRow,
  HttpMultimodalMemoryRow,
  HttpMemoryRow as AmlMemoryRow,
  HttpMultimodalMemoryRow as AmlMultimodalMemoryRow,
} from "./surface/http-memory-projection.ts";
export {
  normalizeContent,
  describeContent,
  contentText,
  contentHasImages,
  ContentValidationError,
} from "./providers/multimodal-content.ts";
export type {
  MemoryContent,
  MemoryContent as AmlContent,
  ContentPart,
  ContentLimits,
  ImageDescriber,
} from "./providers/multimodal-content.ts";
export {
  captureMemoryReferenceTargets,
  createMemoryReferences,
  isMemoryReference,
  MemoryReferenceError,
  resolveMemoryReferences,
} from "./surface/memory-reference.ts";
export type { MemoryReferenceTarget } from "./surface/memory-reference.ts";
export { UsearchAnnIndex } from "./compute/ann.ts";
export { decideMemoryLoad } from "./scheduler/orchestration/gate.ts";
export {
  RecallScheduler,
  type RecallScheduleDecision,
  type RecallScheduleInput,
  type RecallTier,
} from "./scheduler/orchestration/recall-scheduler.ts";
export { DeferredReleaseQueue } from "./scheduler/orchestration/deferred-release.ts";
export {
  StageTimer,
  executeOverlappedRecall,
  type OverlappedRecallOptions,
  type StageTimerSnapshot,
} from "./scheduler/orchestration/recall-pipeline.ts";
export { SessionActiveGraphRuntime } from "./engine/session-active-graph.ts";
export type {
  SessionActiveGraphItem,
  SessionActiveGraphItemKind,
  SessionActiveGraphProjection,
  SessionActiveGraphSnapshot,
  WorkingStateBinding,
} from "./engine/session-active-graph.ts";
export { captureWorkingStateInvocation, renderLabOutput } from "./surface/lab-capabilities.ts";
export {
  captureStateInvocation,
  renderStateOutput,
  stateOperation,
  STATE_AG_READ_OPERATIONS,
  STATE_AG_WRITE_OPERATIONS,
  STATE_BOARD_READ_OPERATIONS,
  STATE_BOARD_WRITE_OPERATIONS,
  STATE_OPERATIONS,
} from "./surface/state.ts";
export type { NmgStateResult } from "./host/daemon/protocol.ts";
export { normalizeClaims } from "./engine/claims.ts";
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
} from "./scheduler/config/capability-config.ts";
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
} from "./compute/compute-graph.ts";
export {
  loadSharedL1Config,
  resolveEffectiveNmgConfig,
  NMG_L0_CONTRACT_GRAPHS,
  NMG_NAMED_RECIPES,
  type EffectiveNmgConfig,
} from "./scheduler/config/runtime-config.ts";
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
} from "./compute/runtime/index.ts";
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
} from "./engine/types.ts";
export { EphemeralSecretPointerRegistry, type SecretPolicy } from "./engine/secret-store.ts";
export type { MemorySecretRecord, MemorySecretStore } from "./backends/backend.ts";
