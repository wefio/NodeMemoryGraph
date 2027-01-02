import type { OptimizationPolicy, RuntimePolicy } from "../config/capability-config.ts";
import {
  getRuntimeScheduler,
  withRuntimePolicy,
  type UnifiedRuntimeScheduler,
} from "../compute/runtime/scheduler.ts";
import { SearchBatchQueue, supportsSharedSearch } from "./search-batch.ts";
import { randomUUID } from "node:crypto";
import type {
  ComputeGraphSpec,
  ComputeMemoCache,
  ComputeRegistry,
  PhysicalPlanOptions,
} from "../compute/compute-graph.ts";
import type { ExactLookupAnchor } from "./operators/search-ranking.ts";
import type { ForgetTopicInput, ForgetTopicResult } from "./operators/forget-closure.ts";
import { MemoryWriteRejected } from "./write-policy.ts";
import type {
  LinkMemoriesInput,
  MemoryActor,
  MemoryContext,
  MemoryExportBundle,
  MemoryNode,
  MemoryRecord,
  MemoryRelationRecord,
  MemoryStorageState,
  MemoryWriteEvent,
  NodeRelation,
  RecordFollowUpInput,
  RememberResult,
  RecordClaimOutcomesInput,
  SuppressFollowUpInput,
} from "./types.ts";
import type {
  MemoryBackend,
  MemoryCommitReceipt,
  MemoryReadView,
  MemoryVectorQuery,
  PrecomputedLexicalHits,
  PrecomputedProgressiveLexical,
} from "../backends/backend.ts";
import { MemoryOperationConflict } from "../backends/backend.ts";
import {
  InMemoryImplicitCfStore,
  type ImplicitCfRecordInput,
} from "./operators/implicit-cf-graph.ts";
import type { GraphProjectionOptions, MemoryGraphProjection } from "./graph-projection.ts";
import {
  boundedGraphHops,
  createSnapshotPort,
  readHistoriesBatch,
  resolveCandidateNode,
  searchLimit,
  searchBaseQuery,
  type MemoryQueryOptions,
  type MemorySnapshotPort,
} from "./hydration.ts";
import { recordClaimOutcomes } from "./claim-outcomes.ts";
import {
  changeResolution,
  proposeMemoryRelation,
  type MemoryRelationProposal,
  type MemoryResolutionChange,
  type MemorySupersession,
} from "./lifecycle.ts";
import { memoryIdentity, requestHash, validateMemoryInput, visibleMemory } from "./model.ts";
import type { MemoryInput } from "./model.ts";
import {
  collectContextSecretIds,
  EphemeralSecretPointerRegistry,
  type ExtractedSecret,
  projectRememberResultWithPointers,
  rewriteContextWithSecrets,
  sanitizeSecretWriteInput,
  type SecretPolicy,
  toMemorySecretRecords,
} from "./secret-store.ts";
import { RetrievalVocabulary } from "./operators/retrieval-vocabulary.ts";
import { OnlineQueryRegisterTracker } from "./operators/query-register-shift.ts";
import { MemoryPlan } from "./plan.ts";
import {
  PRODUCTION_ENGINE_SEARCH_GRAPH,
  ENGINE_SEARCH_REGISTRY,
  executeEngineSearchGraph,
} from "./search-compute-graph.ts";
import {
  DEFAULT_GET_CONTEXT_GRAPH,
  DEFAULT_NEIGHBORHOOD_GRAPH,
  DEFAULT_PROJECT_GRAPH,
  DEFAULT_USER_PROFILE_GRAPH,
  ENGINE_VIEW_REGISTRY,
  executeGetContextGraph,
  executeNeighborhoodGraph,
  executeProjectGraph,
  executeUserProfileGraph,
} from "./view-compute-graphs.ts";
import {
  DEFAULT_LIFECYCLE_PLAN_GRAPH,
  DEFAULT_REMEMBER_PLAN_GRAPH,
  ENGINE_WRITE_REGISTRY,
  executeLifecyclePlanGraph,
  executeRememberPlanGraph,
  type LifecyclePlanPayload,
} from "./write-compute-graphs.ts";

export { MAX_LEAF_CONTEXT_RESULTS, type MemoryQueryOptions } from "./hydration.ts";

export interface MemoryEngineGraphOptions {
  readonly searchGraph?: ComputeGraphSpec;
  readonly searchRegistry?: ComputeRegistry<MemorySnapshotPort>;
  readonly searchMemo?: ComputeMemoCache;
  readonly rerankGraph?: ComputeGraphSpec | false;
  readonly configIdentity?: string;
  readonly configResolver?: () => MemoryEngineGraphOptions;
  readonly runtime?: RuntimePolicy;
  readonly optimization?: OptimizationPolicy;
  readonly scheduler?: UnifiedRuntimeScheduler;
  readonly getGraph?: ComputeGraphSpec;
  readonly neighborhoodGraph?: ComputeGraphSpec;
  readonly projectGraph?: ComputeGraphSpec;
  readonly userProfileGraph?: ComputeGraphSpec;
  readonly viewRegistry?: ComputeRegistry<MemorySnapshotPort>;
  readonly rememberPlanGraph?: ComputeGraphSpec;
  readonly lifecyclePlanGraph?: ComputeGraphSpec;
  readonly writeRegistry?: ComputeRegistry<MemoryPlan>;
  /** Secret handling at write time: `"store"` (default) isolates secrets in backend secretStore; `"reject"` throws MemoryWriteRejected. */
  readonly secretPolicy?: SecretPolicy;
}

interface PlannedResult<T> {
  result: T;
  ids: string[];
}

function resolveEnginePlanOptions(
  port: MemorySnapshotPort,
  graphs: MemoryEngineGraphOptions,
): PhysicalPlanOptions {
  const opt = graphs.optimization;
  const backendTarget =
    opt?.backend === "portable"
      ? "portable"
      : opt?.backend === "sqlite"
        ? "sqlite"
        : port.hasRelationalPushdown
          ? "sqlite"
          : "portable";
  return {
    backendTarget,
    ...(opt
      ? {
          enableRegionLowering: opt.enableRegionLowering,
          enableLinearFusion: opt.enableLinearFusion,
          enableSyncKernel: opt.enableSyncKernel,
          costRatioThreshold: opt.costRatioThreshold,
        }
      : {}),
    ...(graphs.configIdentity ? { configIdentity: graphs.configIdentity } : {}),
  };
}

/** Memory business orchestrator delegating recall, view, projection, and write-plan compute to ComputeGraphs. */
export class MemoryEngine {
  readonly backend: MemoryBackend;
  private readonly now: () => string;
  private readonly graphs: MemoryEngineGraphOptions;
  private readonly searchBatches = new SearchBatchQueue();
  private readonly vocabulary = new RetrievalVocabulary();

  constructor(
    backend: MemoryBackend,
    now = () => new Date().toISOString(),
    graphs: MemoryEngineGraphOptions = {},
  ) {
    this.backend = backend;
    this.now = now;
    this.graphs = graphs;
  }

  private readonly fallbackCf = new InMemoryImplicitCfStore();
  private readonly secretPointers = new EphemeralSecretPointerRegistry();
  private readonly queryRegister = new OnlineQueryRegisterTracker();

  /** Record a behavioral co-use signal; best-effort and never part of factual truth. */
  recordCoActivation(input: Omit<ImplicitCfRecordInput, "namespace">): void {
    const now = input.now ?? this.now();
    try {
      if (this.backend.recordCoActivation) this.backend.recordCoActivation({ ...input, now });
      else this.fallbackCf.record({ ...input, namespace: this.backend.namespace, now });
    } catch {
      // Associative priors must never fail a read or a write.
    }
  }

  private recordWriteClosures(inputs: readonly MemoryInput[], results: readonly RememberResult[]) {
    const bySession = new Map<string, string[]>();
    inputs.forEach((input, index) => {
      const sessionId = input.sessionId?.trim();
      const id = results[index]?.memory.id;
      if (sessionId && id) bySession.set(sessionId, [...(bySession.get(sessionId) ?? []), id]);
    });
    for (const [sessionId, memoryIds] of bySession) {
      this.recordCoActivation({ sessionId, memoryIds, signal: "remember_closure" });
    }
  }

  private effectiveGraphs(): MemoryEngineGraphOptions {
    return { ...this.graphs.configResolver?.(), ...this.graphs };
  }

  withRuntime<T>(run: () => T): T {
    const { runtime, scheduler } = this.effectiveGraphs();
    return withRuntimePolicy(runtime, run, scheduler);
  }

  private effectiveSecretPolicy(): SecretPolicy {
    return this.effectiveGraphs().secretPolicy ?? "store";
  }

  private prepareInputsForWrite(
    inputs: readonly MemoryInput[],
    operationId: string,
    secretPolicy: SecretPolicy,
  ): { sanitizedInputs: MemoryInput[]; extractedBySlot: ExtractedSecret[][] } {
    if (secretPolicy !== "store") {
      return { sanitizedInputs: [...inputs], extractedBySlot: inputs.map(() => []) };
    }
    const sanitizedInputs: MemoryInput[] = [];
    const extractedBySlot: ExtractedSecret[][] = [];
    inputs.forEach((input, slot) => {
      const prepared = sanitizeSecretWriteInput(input, operationId, slot);
      sanitizedInputs.push(prepared.input);
      extractedBySlot.push(prepared.secrets);
    });
    return { sanitizedInputs, extractedBySlot };
  }

  private async saveExtractedSecrets(
    extractedBySlot: readonly ExtractedSecret[][],
    results: readonly RememberResult[],
    timestamp: string,
  ): Promise<void> {
    if (!this.backend.secretStore) return;
    const records = extractedBySlot.flatMap((secrets, slot) => {
      const result = results[slot];
      return result && secrets.length ? toMemorySecretRecords(secrets, result, timestamp) : [];
    });
    if (records.length) await this.backend.secretStore.save(records);
  }

  private async applySecretProjection(
    context: MemoryContext,
    reveal?: ReadonlySet<string> | "all",
  ): Promise<MemoryContext> {
    const secretIds = collectContextSecretIds(context, reveal);
    const values =
      secretIds.length && this.backend.secretStore
        ? await this.backend.secretStore.get(secretIds)
        : new Map<string, string>();
    return rewriteContextWithSecrets(context, this.secretPointers, values, reveal);
  }

  private resolveGetInputs(rawIds: readonly string[]): {
    memoryIds: string[];
    revealSecretIds: Set<string>;
  } {
    const memoryIds: string[] = [];
    const seen = new Set<string>();
    const revealSecretIds = new Set<string>();
    for (const rawId of rawIds) {
      const target = this.secretPointers.resolvePointer(rawId);
      if (target) {
        revealSecretIds.add(target.secretId);
        if (!seen.has(target.memoryId)) {
          seen.add(target.memoryId);
          memoryIds.push(target.memoryId);
        }
        continue;
      }
      if (/^\[?NMG_REF:/i.test(rawId.trim())) continue;
      if (!seen.has(rawId)) {
        seen.add(rawId);
        memoryIds.push(rawId);
      }
    }
    return { memoryIds, revealSecretIds };
  }

  async remember(input: MemoryInput, operationId: string = randomUUID()): Promise<RememberResult> {
    return (await this.rememberMany([input], operationId))[0]!;
  }

  async rememberMany(
    inputs: readonly MemoryInput[],
    operationId: string = randomUUID(),
  ): Promise<RememberResult[]> {
    if (!inputs.length || inputs.length > 128) {
      throw new Error("A memory batch needs 1..128 inputs");
    }
    const timestamp = this.now();
    const secretPolicy = this.effectiveSecretPolicy();
    const { sanitizedInputs, extractedBySlot } = this.prepareInputsForWrite(
      inputs,
      operationId,
      secretPolicy,
    );
    await this.validateWrites(sanitizedInputs, operationId, timestamp, secretPolicy);
    const results = await this.mutate(
      operationId,
      { action: "remember", inputs: sanitizedInputs.map(rememberRequest) },
      (plan, graphs) =>
        executeRememberPlanGraph(
          { inputs: sanitizedInputs, operationId, timestamp },
          plan,
          graphs.rememberPlanGraph ?? DEFAULT_REMEMBER_PLAN_GRAPH,
          graphs.writeRegistry ?? ENGINE_WRITE_REGISTRY,
        ),
      async (view, receipt) => {
        const result = receipt.result as RememberResult[];
        await this.requireAvailable(view, result);
        return result;
      },
    );
    await this.saveExtractedSecrets(extractedBySlot, results, timestamp);
    this.recordWriteClosures(sanitizedInputs, results);
    return results.map((result) => projectRememberResultWithPointers(result, this.secretPointers));
  }

  async get(ids: readonly string[], options: MemoryQueryOptions = {}): Promise<MemoryContext> {
    boundedGraphHops(options.graphHops);
    const { memoryIds, revealSecretIds } = this.resolveGetInputs(ids);
    if (!memoryIds.length) return { results: [], relations: [] };
    const context = await this.withSnapshot((port, _view, graphs) =>
      executeGetContextGraph(
        { ids: memoryIds, options },
        port,
        graphs.getGraph ?? DEFAULT_GET_CONTEXT_GRAPH,
        graphs.viewRegistry ?? ENGINE_VIEW_REGISTRY,
        undefined,
        resolveEnginePlanOptions(port, graphs),
      ),
    );
    const reveal =
      options.revealSecrets === true ? "all" : revealSecretIds.size ? revealSecretIds : undefined;
    return this.applySecretProjection(context, reveal);
  }

  /** Browse readable neighbors of a known record on a single backend snapshot. */
  async searchNeighborhood(
    id: string,
    options: MemoryQueryOptions,
  ): Promise<MemoryContext | undefined> {
    const context = await this.withSnapshot((port, _view, graphs) =>
      executeNeighborhoodGraph(
        { id, options },
        port,
        graphs.neighborhoodGraph ?? DEFAULT_NEIGHBORHOOD_GRAPH,
        graphs.viewRegistry ?? ENGINE_VIEW_REGISTRY,
        undefined,
        resolveEnginePlanOptions(port, graphs),
      ),
    );
    return context ? this.applySecretProjection(context) : undefined;
  }

  search(
    text: string,
    options: MemoryQueryOptions = {},
    semantic?: MemoryVectorQuery,
  ): Promise<MemoryContext> {
    return this.searchContext(text, options, semantic);
  }

  private searchResponseReader(options: MemoryQueryOptions) {
    const graph = options.searchGraph ?? this.graphs.searchGraph ?? PRODUCTION_ENGINE_SEARCH_GRAPH;
    return graph.nodes.find(({ op }) => op === "read_hybrid_response_page")?.params;
  }

  searchCharacterBudget(): number | undefined {
    const budget = this.searchResponseReader({})?.characterBudget;
    return typeof budget === "number" ? budget : undefined;
  }

  usesSearchEmbedding(options: MemoryQueryOptions = {}): boolean {
    const channels = this.searchResponseReader(options)?.channels;
    return channels !== "bm25" && channels !== "match";
  }

  usesLexicalPrecompute(options: MemoryQueryOptions = {}): boolean {
    if (!this.backend.precomputeHybridLexical || !this.usesSearchEmbedding(options)) return false;
    return (
      options.evidenceShortlist === true ||
      this.searchResponseReader(options)?.extent !== "snapshot"
    );
  }

  /** Precompute hybrid lexical candidates on an isolated snapshot for pipeline overlap reuse. */
  async precomputeHybridLexical(
    text: string,
    options: MemoryQueryOptions = {},
  ): Promise<PrecomputedLexicalHits | undefined> {
    if (!text.trim() || !this.usesLexicalPrecompute(options)) return undefined;
    if (this.secretPointers.findPointersInText(text).length) return undefined;
    return this.withSnapshot(async (port, view) =>
      this.backend.precomputeHybridLexical!(view, {
        ...(await searchBaseQuery(port, options)),
        text,
        limit: 100,
      }),
    );
  }

  /** Prepare only the primary lexical pass used by progressive hybrid snapshot reads. */
  async precomputeProgressiveLexical(
    text: string,
    options: MemoryQueryOptions = {},
  ): Promise<PrecomputedProgressiveLexical | undefined> {
    const reader = this.searchResponseReader(options);
    if (
      !this.backend.precomputeProgressiveLexical ||
      reader?.extent !== "snapshot" ||
      (reader.channels !== undefined && reader.channels !== "hybrid") ||
      reader.vectorRead !== undefined ||
      options.evidenceShortlist ||
      !text.trim() ||
      this.secretPointers.findPointersInText(text).length
    )
      return undefined;
    return this.withSnapshot(async (port, view) => {
      const query = await searchBaseQuery(port, options);
      options.signal?.throwIfAborted();
      return this.backend.precomputeProgressiveLexical!(view, { ...query, text });
    });
  }

  searchExactAnchor(
    anchor: ExactLookupAnchor,
    options: MemoryQueryOptions,
  ): Promise<MemoryContext> {
    return this.searchContext(anchor.text, options, undefined, anchor.pattern);
  }

  /** Build an on-demand multi-dimensional pivot graph across stored memories. */
  async projectGraph(options: GraphProjectionOptions = {}): Promise<MemoryGraphProjection> {
    return this.withSnapshot((port, _view, graphs) =>
      executeProjectGraph(
        { options },
        port,
        graphs.projectGraph ?? DEFAULT_PROJECT_GRAPH,
        graphs.viewRegistry ?? ENGINE_VIEW_REGISTRY,
        undefined,
        resolveEnginePlanOptions(port, graphs),
      ),
    );
  }

  async userProfile(text: string, options: MemoryQueryOptions = {}): Promise<MemoryContext> {
    searchLimit(options.limit);
    const context = await this.withSnapshot((port, _view, graphs) =>
      executeUserProfileGraph(
        { text, options },
        port,
        graphs.userProfileGraph ?? DEFAULT_USER_PROFILE_GRAPH,
        graphs.viewRegistry ?? ENGINE_VIEW_REGISTRY,
        undefined,
        resolveEnginePlanOptions(port, graphs),
      ),
    );
    return this.applySecretProjection(context);
  }

  /** Read profile/constraint records over a single engine snapshot port (pushdown or scan fallback). */
  async readProfileCandidates(options: {
    readonly sourceActor?: MemoryActor;
    readonly memoryTypes: readonly MemoryRecord["memoryType"][];
    readonly limit?: number;
    readonly now?: string;
  }): Promise<MemoryRecord[]> {
    const records = await this.withSnapshot(async (port, _view, graphs) => {
      const effectiveNow = options.now ?? port.now;
      if (port.projectMemories && graphs.optimization?.backend !== "portable") {
        const limit = options.limit ?? 200;
        const page = port.projectMemories({
          sourceActor: options.sourceActor,
          memoryTypes: options.memoryTypes,
          now: effectiveNow,
          limit,
          offset: 0,
        });
        return page.memories;
      }
      const entities = await port.scan({
        kind: "memory",
        limit: Math.min(512, Math.max(1, options.limit ?? 512)),
      });
      const types = new Set(options.memoryTypes);
      return entities
        .flatMap((entity) =>
          entity.kind === "memory" &&
          types.has(entity.value.memoryType) &&
          (!options.sourceActor || entity.value.sourceActor === options.sourceActor) &&
          visibleMemory(entity.value, undefined, effectiveNow) &&
          !entity.value.storageState
            ? [entity.value]
            : [],
        )
        .sort(
          (a, b) =>
            (b.eventTime || b.createdAt).localeCompare(a.eventTime || a.createdAt) ||
            a.id.localeCompare(b.id),
        );
    });
    return records.map((record) => {
      const statement = this.secretPointers.rewriteToPointers(record.statement, record.id);
      return statement === record.statement ? record : { ...record, statement };
    });
  }

  async backfillTesseraFingerprint(input: {
    id: string;
    memoryId: string;
    path: string;
    fileSimhash: string;
    sessionId?: string;
  }): Promise<void> {
    await this.mutate(
      memoryIdentity("tessera-fingerprint", JSON.stringify(input)),
      input,
      (plan, graphs) =>
        this.runLifecyclePlan(plan, graphs, { action: "tesseraFingerprint", input }),
      async () => null,
    );
  }

  async exportMemories(
    options: { sourceActor?: MemoryActor; includeDeleted?: boolean } = {},
  ): Promise<MemoryExportBundle> {
    return this.withSnapshot(async (port, view) => {
      const plan = new MemoryPlan(this.backend, view);
      const rows = await plan.find({ kind: "memory" });
      const selected = rows
        .flatMap((row) => (row.kind === "memory" ? [row.value] : []))
        .filter(
          (memory) =>
            (options.includeDeleted || memory.status !== "deleted") &&
            (!options.sourceActor || memory.sourceActor === options.sourceActor),
        );
      const evidenceIds = [...new Set(selected.flatMap(({ evidenceIds }) => evidenceIds))];
      const evidence = new Map(
        (await readHistoriesBatch(port, evidenceIds)).map((record) => [record.id, record]),
      );
      const nodes = new Map(
        (await plan.find({ kind: "node" })).flatMap((row) =>
          row.kind === "node" ? [[row.value.id, row.value] as const] : [],
        ),
      );
      const items = selected
        .map((memory) => ({
          memory,
          node: resolveCandidateNode(memory, nodes),
          evidence: memory.evidenceIds.map((id) => evidence.get(id)!),
        }))
        .sort(
          (a, b) =>
            a.memory.createdAt.localeCompare(b.memory.createdAt) ||
            a.memory.id.localeCompare(b.memory.id),
        );
      return { format: "nmg.memory-export.v1", exportedAt: this.now(), items };
    });
  }

  async linkNodes(
    input: {
      sourceNodeId: string;
      targetNodeId: string;
      type: NodeRelation["type"];
      evidenceIds?: string[];
    },
    operationId: string = randomUUID(),
  ): Promise<NodeRelation> {
    if (input.sourceNodeId === input.targetNodeId) {
      throw new Error("Self relations are not supported");
    }
    const now = this.now();
    return this.mutate(
      operationId,
      { action: "link", input },
      (plan, graphs) =>
        this.runLifecyclePlan<NodeRelation>(plan, graphs, {
          action: "linkNodes",
          namespace: this.backend.namespace,
          input,
          now,
        }),
      async (_view, receipt) => receipt.result as NodeRelation,
    );
  }

  /** Link two memories directly without requiring any pre-created MemoryNode. */
  async linkMemories(
    input: LinkMemoriesInput,
    operationId: string = randomUUID(),
  ): Promise<MemoryRelationRecord> {
    if (input.sourceMemoryId === input.targetMemoryId) {
      throw new Error("Self relations are not supported");
    }
    const now = this.now();
    return this.mutate(
      operationId,
      { action: "linkMemories", input },
      (plan, graphs) =>
        this.runLifecyclePlan<MemoryRelationRecord>(plan, graphs, {
          action: "linkMemories",
          namespace: this.backend.namespace,
          input,
          now,
        }),
      async (_view, receipt) => receipt.result as MemoryRelationRecord,
    );
  }

  /** Record a recurring cross-session follow-up observation (`source -> target`). */
  async recordFollowUp(
    input: RecordFollowUpInput,
    operationId: string = randomUUID(),
  ): Promise<MemoryRelationRecord> {
    if (input.sourceMemoryId === input.targetMemoryId) {
      throw new Error("Self follow-up edges are not supported");
    }
    if (!input.sessionId.trim()) {
      throw new Error("Follow-up observations require a non-empty sessionId");
    }
    const now = this.now();
    return this.mutate(
      operationId,
      { action: "recordFollowUp", input },
      (plan, graphs) =>
        this.runLifecyclePlan<MemoryRelationRecord>(plan, graphs, {
          action: "recordFollowUp",
          namespace: this.backend.namespace,
          input,
          now,
        }),
      async (_view, receipt) => receipt.result as MemoryRelationRecord,
    );
  }

  /** Suppress or re-enable a `followed_by` edge before retrieval (prevents white-bear surfacing). */
  async suppressFollowUp(
    input: SuppressFollowUpInput,
    operationId: string = randomUUID(),
  ): Promise<MemoryRelationRecord> {
    if (input.sourceMemoryId === input.targetMemoryId) {
      throw new Error("Self follow-up edges are not supported");
    }
    const now = this.now();
    return this.mutate(
      operationId,
      { action: "suppressFollowUp", input },
      (plan, graphs) =>
        this.runLifecyclePlan<MemoryRelationRecord>(plan, graphs, {
          action: "suppressFollowUp",
          namespace: this.backend.namespace,
          input,
          now,
        }),
      async (_view, receipt) => receipt.result as MemoryRelationRecord,
    );
  }

  async withdraw(
    memoryId: string,
    operationId: string = randomUUID(),
    sessionId?: string,
    options?: { readonly cascadeLineage?: boolean },
  ): Promise<{ memoryId: string; memory: MemoryRecord; withdrawnIds?: string[] }> {
    const cascadeLineage = options?.cascadeLineage === true;
    const result = await this.mutate<{
      memoryId: string;
      memory: MemoryRecord;
      withdrawnIds?: string[];
    }>(
      operationId,
      { action: "withdraw", memoryId, sessionId, ...(cascadeLineage ? { cascadeLineage } : {}) },
      (plan, graphs) =>
        this.runLifecyclePlan(plan, graphs, {
          action: "withdraw",
          memoryId,
          sessionId,
          ...(cascadeLineage ? { cascadeLineage } : {}),
        }),
      async (_view, receipt) =>
        receipt.result as { memoryId: string; memory: MemoryRecord; withdrawnIds?: string[] },
    );
    const withdrawnIds = result.withdrawnIds ?? [memoryId];
    await this.backend.secretStore?.deleteByMemoryIds(withdrawnIds);
    for (const id of withdrawnIds) this.secretPointers.forgetMemory(id);
    return result;
  }

  async forgetTopic(
    input: ForgetTopicInput,
    operationId: string = randomUUID(),
  ): Promise<ForgetTopicResult> {
    const result = await this.mutate<ForgetTopicResult>(
      operationId,
      { action: "forgetTopic", input },
      (plan, graphs) => this.runLifecyclePlan(plan, graphs, { action: "forgetTopic", input }),
      async (_view, receipt) => receipt.result as ForgetTopicResult,
    );
    if (result.withdrawnIds.length > 0) {
      await this.backend.secretStore?.deleteByMemoryIds(result.withdrawnIds);
      for (const id of result.withdrawnIds) this.secretPointers.forgetMemory(id);
    }
    return result;
  }

  async findMemoryIdsByMarker(kind: string, attrKey: string, attrValue: string): Promise<string[]> {
    if (!this.backend.findMemoryIdsByMarker) {
      throw new Error("Memory backend does not support marker lookup");
    }
    return this.backend.findMemoryIdsByMarker(kind, attrKey, attrValue);
  }

  async listAllMemoryIds(): Promise<string[]> {
    if (!this.backend.listAllMemoryIds) {
      throw new Error("Memory backend does not support listing memory IDs");
    }
    return this.backend.listAllMemoryIds();
  }

  async deleteMemories(
    ids: readonly string[],
    options: { readonly operationIds?: readonly string[] } = {},
  ): Promise<{ deletedIds: string[]; evidenceContents: string[] }> {
    if (!this.backend.deleteMemories) {
      throw new Error("Memory backend does not support physical memory deletion");
    }
    const result = await this.backend.deleteMemories(ids, options);
    if (result.deletedIds.length > 0) {
      await this.backend.secretStore?.deleteByMemoryIds(result.deletedIds);
      for (const id of result.deletedIds) this.secretPointers.forgetMemory(id);
    }
    return result;
  }

  async record(id: string, sessionId?: string): Promise<MemoryRecord | null> {
    const view = await this.backend.openRead();
    try {
      return await new MemoryPlan(this.backend, view).record(id, sessionId);
    } finally {
      await this.backend.closeRead(view);
    }
  }

  setResolution(input: MemoryResolutionChange): ReturnType<typeof changeResolution> {
    return this.lifecycle<Awaited<ReturnType<typeof changeResolution>>, MemoryResolutionChange>(
      "resolution",
      input,
      {
        action: "resolution",
        input,
        now: this.now(),
      },
    );
  }

  /** Attach or rebind an existing memory record to a named graph node progressively. */
  attachNode(
    memoryId: string,
    input: {
      nodeName: string;
      nodeSummary?: string;
      nodeKind?: MemoryNode["kind"];
      sessionId?: string;
    },
    operationId: string = randomUUID(),
  ) {
    const now = this.now();
    return this.mutate(
      operationId,
      { action: "attachNode", memoryId, input },
      (plan, graphs) =>
        this.runLifecyclePlan<{ memory: MemoryRecord; node: MemoryNode }>(plan, graphs, {
          action: "attachNode",
          memoryId,
          input,
          now,
        }),
      async (_view, receipt) => receipt.result as { memory: MemoryRecord; node: MemoryNode },
    );
  }

  recordClaimOutcomes(input: RecordClaimOutcomesInput): ReturnType<typeof recordClaimOutcomes> {
    const now = this.now();
    return this.mutate(
      randomUUID(),
      { action: "claimOutcomes", input },
      (plan, graphs) =>
        this.runLifecyclePlan<Awaited<ReturnType<typeof recordClaimOutcomes>>>(plan, graphs, {
          action: "claimOutcomes",
          input,
          now,
        }),
      async (_view, receipt) => receipt.result as Awaited<ReturnType<typeof recordClaimOutcomes>>,
    );
  }

  async consolidatedFrom(sourceMemoryId: string): Promise<MemoryRecord[]> {
    const view = await this.backend.openRead();
    try {
      const entities = await new MemoryPlan(this.backend, view).find({
        kind: "memory",
        consolidatedFrom: sourceMemoryId,
      });
      return entities.flatMap((entity) =>
        entity.kind === "memory" &&
        entity.value.status === "active" &&
        entity.value.markers.some(
          (marker) =>
            marker.kind === "consolidated_from_stg" &&
            marker.attributes?.sourceMemoryId === sourceMemoryId,
        )
          ? [entity.value]
          : [],
      );
    } finally {
      await this.backend.closeRead(view);
    }
  }

  supersede(input: MemorySupersession) {
    return this.lifecycle<boolean, MemorySupersession>("supersession", input, {
      action: "supersession",
      input,
      now: this.now(),
    });
  }

  setStorageState(memoryId: string, target: MemoryStorageState, recoveryDays = 30) {
    return this.lifecycle<
      MemoryStorageState,
      { memoryId: string; target: MemoryStorageState; recoveryDays: number }
    >(
      "storageState",
      { memoryId, target, recoveryDays },
      { action: "storageState", memoryId, target, recoveryDays, now: this.now() },
    );
  }

  recordUsage(ids: readonly string[], sessionId?: string): Promise<void> {
    const now = this.now();
    return this.mutate(
      randomUUID(),
      { action: "usage", ids, sessionId },
      (plan, graphs) =>
        this.runLifecyclePlan(plan, graphs, { action: "usage", ids, sessionId, now }),
      async () => null,
    ).then(() => {
      if (sessionId && ids.length) {
        this.recordCoActivation({ sessionId, memoryIds: ids, signal: "co_get" });
      }
    });
  }

  proposeRelation(input: MemoryRelationProposal): ReturnType<typeof proposeMemoryRelation> {
    return this.lifecycle<
      Awaited<ReturnType<typeof proposeMemoryRelation>>,
      MemoryRelationProposal
    >("relationProposal", input, {
      action: "relationProposal",
      input,
      now: this.now(),
    });
  }

  private async searchContext(
    text: string,
    options: MemoryQueryOptions,
    semantic?: MemoryVectorQuery,
    exact?: RegExp,
  ): Promise<MemoryContext> {
    options.signal?.throwIfAborted();
    if (!text.trim()) throw new Error("Search query is required");
    searchLimit(options.limit);
    boundedGraphHops(options.graphHops);
    const pointerTargets = this.secretPointers.findPointersInText(text);
    if (pointerTargets.length) {
      const ids = [...new Set(pointerTargets.map((target) => target.memoryId))];
      const context = await this.withSnapshot((port, _view, graphs) =>
        executeGetContextGraph(
          { ids, options },
          port,
          graphs.getGraph ?? DEFAULT_GET_CONTEXT_GRAPH,
          graphs.viewRegistry ?? ENGINE_VIEW_REGISTRY,
          undefined,
          resolveEnginePlanOptions(port, graphs),
        ),
      );
      return this.applySecretProjection(context);
    }
    const graphs = this.effectiveGraphs();
    const search = (port: MemorySnapshotPort) => {
      options.signal?.throwIfAborted();
      const searchGraph =
        options.searchGraph ?? graphs.searchGraph ?? PRODUCTION_ENGINE_SEARCH_GRAPH;
      const effectiveOptions =
        options.rerankGraph === undefined && graphs.rerankGraph !== undefined
          ? { ...options, rerankGraph: graphs.rerankGraph }
          : options;
      const planOptions = resolveEnginePlanOptions(port, graphs);
      const shiftOpt = effectiveOptions.queryRegisterShift;
      const effectiveSemantic =
        shiftOpt && semantic?.mode === "hybrid" && semantic.vector.length > 0 && port.vectorMean
          ? {
              ...semantic,
              vector: this.queryRegister.shiftAndRecord(
                semantic.indexId,
                semantic.vector,
                port.vectorMean(semantic.indexId, semantic.vector.length),
                typeof shiftOpt === "object" ? shiftOpt : undefined,
              ),
            }
          : semantic;
      return executeEngineSearchGraph(
        {
          text,
          options: effectiveOptions,
          callerNow: port.now,
          semantic: effectiveSemantic,
          exact,
        },
        { ...port, retrievalVocabulary: this.vocabulary },
        searchGraph,
        graphs.searchRegistry ?? ENGINE_SEARCH_REGISTRY,
        graphs.searchMemo,
        planOptions,
      );
    };
    const queued =
      !exact &&
      this.backend.residentCache &&
      this.backend.sharedScanRows !== undefined &&
      supportsSharedSearch(semantic, options, graphs)
        ? withRuntimePolicy(
            graphs.runtime,
            () =>
              this.searchBatches.enqueue(
                semantic,
                options,
                search,
                () => this.backend.sharedScanRows ?? 0,
                (run, admit) => this.withSnapshot(run, undefined, graphs, admit),
              ),
            graphs.scheduler,
          )
        : undefined;
    if (!queued) this.searchBatches.seal();
    const context = await (queued ?? this.withSnapshot(search, options.evaluationTrace, graphs));
    options.signal?.throwIfAborted();
    return this.applySecretProjection(context);
  }

  private withCfFallback(port: MemorySnapshotPort): MemorySnapshotPort {
    if (port.cfNeighbors) return port;
    return {
      ...port,
      cfNeighbors: (seedIds, limit) => this.fallbackCf.neighbors(port.namespace, seedIds, limit),
    };
  }

  private async withSnapshot<T>(
    run: (
      port: MemorySnapshotPort,
      view: MemoryReadView,
      graphs: MemoryEngineGraphOptions,
    ) => Promise<T>,
    trace?: MemoryQueryOptions["evaluationTrace"],
    graphs = this.effectiveGraphs(),
    admit?: () => void,
  ): Promise<T> {
    return withRuntimePolicy(
      graphs.runtime,
      () =>
        getRuntimeScheduler().runRead(
          async () => {
            admit?.();
            const start = trace ? performance.now() : 0;
            const view = await this.backend.openRead();
            try {
              trace?.("snapshot.openMs", performance.now() - start);
              const port = this.withCfFallback(createSnapshotPort(this.backend, view, this.now()));
              return await run(port, view, graphs);
            } finally {
              await this.backend.closeRead(view);
            }
          },
          trace && ((ms) => trace("snapshot.queueMs", ms)),
          this.backend.residentCache,
        ),
      graphs.scheduler,
    );
  }

  private runLifecyclePlan<T>(
    plan: MemoryPlan,
    graphs: MemoryEngineGraphOptions,
    payload: LifecyclePlanPayload,
  ): Promise<PlannedResult<T>> {
    return executeLifecyclePlanGraph<T>(
      payload,
      plan,
      graphs.lifecyclePlanGraph ?? DEFAULT_LIFECYCLE_PLAN_GRAPH,
      graphs.writeRegistry ?? ENGINE_WRITE_REGISTRY,
    );
  }

  private lifecycle<T, Input extends { memoryId: string }>(
    action: string,
    input: Input,
    payload: LifecyclePlanPayload,
  ): Promise<T> {
    return this.mutate(
      randomUUID(),
      { action, input },
      (plan, graphs) => this.runLifecyclePlan<T>(plan, graphs, payload),
      async (_view, receipt) => receipt.result as T,
    );
  }

  private async validateWrites(
    inputs: readonly MemoryInput[],
    operationId: string,
    now: string,
    secretPolicy: SecretPolicy,
  ) {
    const rejectedIndices: number[] = [];
    let firstRejection: MemoryWriteRejected | undefined;
    for (const [slot, input] of inputs.entries()) {
      try {
        validateMemoryInput(input, { secretPolicy });
      } catch (error) {
        if (!(error instanceof MemoryWriteRejected)) {
          if (firstRejection) continue;
          throw error;
        }
        firstRejection ??= error;
        rejectedIndices.push(slot);
        await this.recordRejection(input, operationId, slot, error.reason, now);
      }
    }
    if (firstRejection) throw new MemoryWriteRejected(firstRejection.reason, rejectedIndices);
  }

  private async recordRejection(
    input: MemoryInput,
    operationId: string,
    slot: number,
    policyReason: string,
    now: string,
  ) {
    const id = memoryIdentity("rejected-memory-write", operationId, String(slot), policyReason);
    const metadata: Omit<MemoryWriteEvent, "createdAt"> = {
      id,
      memoryId: null,
      historyId: null,
      sessionId: input.sessionId ?? null,
      decision: "rejected",
      policyReason,
      writeReason: `cli_rejected_${input.memoryType ?? "fact"}`,
      writeSource: input.writeSource ?? "agent",
      memoryType: input.memoryType ?? "fact",
      requestedResidence: input.residence ?? "ltg",
    };
    await this.mutate(
      `audit:${id}`,
      metadata,
      (plan, graphs) =>
        this.runLifecyclePlan<null>(plan, graphs, {
          action: "rejectionAudit",
          event: { ...metadata, createdAt: now },
        }),
      async () => null,
    );
  }

  private async mutate<T>(
    operationId: string,
    request: unknown,
    prepare: (plan: MemoryPlan, graphs: MemoryEngineGraphOptions) => Promise<PlannedResult<T>>,
    replay: (view: MemoryReadView, receipt: MemoryCommitReceipt) => Promise<T>,
  ): Promise<T> {
    this.searchBatches.seal();
    const hash = requestHash(request);
    const graphs = this.effectiveGraphs();
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const view = await this.backend.openRead();
      try {
        const previous = await this.backend.receipt(view, operationId);
        if (previous) {
          if (previous.requestHash !== hash) throw new MemoryOperationConflict(operationId);
          return await replay(view, previous);
        }
        const plan = new MemoryPlan(this.backend, view);
        const prepared = await withRuntimePolicy(
          graphs.runtime,
          () => prepare(plan, graphs),
          graphs.scheduler,
        );
        const outcome = await this.backend.commit({
          operationId,
          requestHash: hash,
          expectedRevision: view.revision,
          changes: { upsert: [...plan.changes.values()] },
          audit: plan.audit,
          resultIds: prepared.ids,
          result: prepared.result,
        });
        if (outcome.status === "committed") return prepared.result;
        if (outcome.status === "replayed") {
          const current = await this.backend.openRead();
          try {
            return await replay(current, outcome.receipt);
          } finally {
            await this.backend.closeRead(current);
          }
        }
      } finally {
        await this.backend.closeRead(view);
      }
    }
    throw new Error("Memory write conflicted repeatedly; retry the same operation ID");
  }

  private async requireAvailable(view: MemoryReadView, results: RememberResult[]): Promise<void> {
    // Receipts acknowledge prior writes, but must not disclose subsequently withdrawn evidence.
    for (const result of results) {
      const sessionId = result.memory.sessionId ?? undefined;
      const found = await this.backend.scan(view, {
        kind: "memory",
        ids: [result.memory.id],
        sessionId,
        limit: 1,
      });
      if (found[0]?.kind !== "memory" || !visibleMemory(found[0].value, sessionId, this.now())) {
        throw new Error("The recorded operation result is unavailable");
      }
    }
  }
}

function rememberRequest(input: MemoryInput): MemoryInput {
  if (!input.tesserae) return input;
  return {
    ...input,
    tesserae: input.tesserae.map(({ fileSimhash: _fileSimhash, ...item }) => item),
  };
}
