import {
  ComputeRegistry,
  INPUT_NODE_ID,
  executeComputeGraph,
  type ComputeGraphSpec,
  type PhysicalPlanOptions,
} from "../compute/compute-graph.ts";
import type {
  LinkMemoriesInput,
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
import {
  applyFollowUpObservation,
  applyFollowUpSuppression,
  followUpEdgeId,
} from "./follow-up-edges.ts";
import { recordClaimOutcomes } from "./claim-outcomes.ts";
import {
  changeResolution,
  proposeMemoryRelation,
  supersedeMemory,
  type MemoryRelationProposal,
  type MemoryResolutionChange,
  type MemorySupersession,
} from "./lifecycle.ts";
import { memoryIdentity, visibleMemory, type MemoryInput } from "./model.ts";
import {
  memoryForgetSessionKey,
  parseSourceOrdinal,
  selectTopicForgetTargets,
  type ForgetTopicInput,
  type ForgetTopicResult,
} from "./operators/forget-closure.ts";
import type { MemoryPlan } from "./plan.ts";

export interface RememberPlanInput {
  readonly inputs: readonly MemoryInput[];
  readonly operationId: string;
  readonly timestamp: string;
}

export interface PlannedGraphOutput<T> {
  readonly result: T;
  readonly ids: string[];
}

export type LifecyclePlanPayload =
  | { readonly action: "resolution"; readonly input: MemoryResolutionChange; readonly now: string }
  | { readonly action: "supersession"; readonly input: MemorySupersession; readonly now: string }
  | {
      readonly action: "relationProposal";
      readonly input: MemoryRelationProposal;
      readonly now: string;
    }
  | {
      readonly action: "storageState";
      readonly memoryId: string;
      readonly target: MemoryStorageState;
      readonly recoveryDays: number;
      readonly now: string;
    }
  | {
      readonly action: "claimOutcomes";
      readonly input: RecordClaimOutcomesInput;
      readonly now: string;
    }
  | {
      readonly action: "usage";
      readonly ids: readonly string[];
      readonly sessionId?: string;
      readonly now: string;
    }
  | {
      readonly action: "attachNode";
      readonly memoryId: string;
      readonly input: {
        nodeName: string;
        nodeSummary?: string;
        nodeKind?: MemoryNode["kind"];
        sessionId?: string;
      };
      readonly now: string;
    }
  | {
      readonly action: "linkNodes";
      readonly namespace: string;
      readonly input: {
        sourceNodeId: string;
        targetNodeId: string;
        type: NodeRelation["type"];
        evidenceIds?: string[];
      };
      readonly now: string;
    }
  | {
      readonly action: "linkMemories";
      readonly namespace: string;
      readonly input: LinkMemoriesInput;
      readonly now: string;
    }
  | {
      readonly action: "recordFollowUp";
      readonly namespace: string;
      readonly input: RecordFollowUpInput;
      readonly now: string;
    }
  | {
      readonly action: "suppressFollowUp";
      readonly namespace: string;
      readonly input: SuppressFollowUpInput;
      readonly now: string;
    }
  | {
      readonly action: "withdraw";
      readonly memoryId: string;
      readonly sessionId?: string;
      readonly cascadeLineage?: boolean;
    }
  | {
      readonly action: "forgetTopic";
      readonly input: ForgetTopicInput;
    }
  | {
      readonly action: "tesseraFingerprint";
      readonly input: {
        id: string;
        memoryId: string;
        path: string;
        fileSimhash: string;
        sessionId?: string;
      };
    }
  | {
      readonly action: "rejectionAudit";
      readonly event: MemoryWriteEvent;
    };

async function planStorageStateTransition(
  plan: MemoryPlan,
  payload: Extract<LifecyclePlanPayload, { action: "storageState" }>,
): Promise<PlannedGraphOutput<MemoryStorageState>> {
  const memory = await plan.record(payload.memoryId);
  if (!memory) throw new Error(`memory ${payload.memoryId} does not exist`);
  if (memory.residence !== "ltg") {
    throw new Error("Retention applies only to shared LTG memories");
  }
  if ((memory.storageState ?? "indexed") === payload.target) {
    return { result: payload.target, ids: [payload.memoryId] };
  }
  if (memory.resolution !== "resolved" && payload.target !== "indexed") {
    throw new Error("open memories must be resolved before archival or quarantine");
  }
  const quarantineUntil =
    payload.target === "quarantine"
      ? new Date(Date.parse(payload.now) + payload.recoveryDays * 86_400_000).toISOString()
      : null;
  plan.put({
    kind: "memory",
    value: {
      ...memory,
      storageState: payload.target === "indexed" ? undefined : payload.target,
      retentionChangedAt: payload.now,
      quarantineUntil,
    },
  });
  return { result: payload.target, ids: [payload.memoryId] };
}

async function planLinkNodes(
  plan: MemoryPlan,
  payload: Extract<LifecyclePlanPayload, { action: "linkNodes" }>,
): Promise<PlannedGraphOutput<NodeRelation>> {
  const { input, now, namespace } = payload;
  const nodes = await plan.find({
    kind: "node",
    ids: [input.sourceNodeId, input.targetNodeId],
  });
  if (
    nodes.length !== 2 ||
    nodes.some(
      (entity) =>
        entity.kind !== "node" ||
        entity.value.status !== "active" ||
        entity.value.residence !== "ltg",
    )
  ) {
    throw new Error("Relations require active LTG nodes");
  }
  const evidenceIds = input.evidenceIds ?? [];
  const evidence = await plan.find({ kind: "history", ids: evidenceIds });
  if (
    evidence.length !== new Set(evidenceIds).size ||
    evidence.some((entity) => entity.kind !== "history" || entity.value.sessionId !== null)
  ) {
    throw new Error("Relation evidence must exist and be shared");
  }
  const result: NodeRelation = {
    ...input,
    evidenceIds,
    id: memoryIdentity(namespace, "edge", input.sourceNodeId, input.targetNodeId, input.type),
    residence: "ltg",
    status: "consolidated",
    stability: 1,
    strength: 1,
    direction: "both",
    fanBudget: true,
    activationRule: "conductive",
    consolidationSource: "explicit",
    consolidatedAt: now,
    createdAt: now,
  };
  plan.put({ kind: "edge", value: result });
  return { result, ids: [result.id] };
}

async function planLinkMemories(
  plan: MemoryPlan,
  payload: Extract<LifecyclePlanPayload, { action: "linkMemories" }>,
): Promise<PlannedGraphOutput<MemoryRelationRecord>> {
  const { input, now, namespace } = payload;
  const rows = await plan.find({
    kind: "memory",
    ids: [input.sourceMemoryId, input.targetMemoryId],
    sessionId: input.sessionId,
  });
  const memories = rows.flatMap((row) => (row.kind === "memory" ? [row.value] : []));
  if (memories.length !== 2 || memories.some((m) => m.status === "deleted")) {
    throw new Error("Memory relations require two accessible memories");
  }
  const result: MemoryRelationRecord = {
    id: memoryIdentity(
      namespace,
      "memoryRelation",
      input.sourceMemoryId,
      input.targetMemoryId,
      input.type,
    ),
    sourceId: input.sourceMemoryId,
    targetId: input.targetMemoryId,
    sourceKind: "memory",
    targetKind: "memory",
    relationType: input.type,
    weight: input.weight ?? 1.0,
    status: "consolidated",
    direction: input.direction ?? "both",
    origin: "explicit",
    createdAt: now,
  };
  plan.put({ kind: "memoryRelation", value: result });
  return { result, ids: [result.id] };
}

async function requireFollowUpEndpoints(
  plan: MemoryPlan,
  sourceMemoryId: string,
  targetMemoryId: string,
): Promise<void> {
  const rows = await plan.find({
    kind: "memory",
    ids: [sourceMemoryId, targetMemoryId],
  });
  const memories = rows.flatMap((row) => (row.kind === "memory" ? [row.value] : []));
  if (memories.length !== 2 || memories.some((m) => m.status === "deleted")) {
    throw new Error("Follow-up edges require two accessible memories");
  }
}

async function loadFollowUpEdge(
  plan: MemoryPlan,
  id: string,
): Promise<MemoryRelationRecord | undefined> {
  const existing = await plan.find({ kind: "memoryRelation", ids: [id] });
  const match = existing.find(
    (entity) => entity.kind === "memoryRelation" && entity.value.id === id,
  );
  return match?.kind === "memoryRelation" ? match.value : undefined;
}

async function planRecordFollowUp(
  plan: MemoryPlan,
  payload: Extract<LifecyclePlanPayload, { action: "recordFollowUp" }>,
): Promise<PlannedGraphOutput<MemoryRelationRecord>> {
  const { input, now, namespace } = payload;
  await requireFollowUpEndpoints(plan, input.sourceMemoryId, input.targetMemoryId);
  const id = followUpEdgeId(namespace, input.sourceMemoryId, input.targetMemoryId);
  const existing = await loadFollowUpEdge(plan, id);
  const result = applyFollowUpObservation(existing, input, id, now);
  if (result !== existing) {
    plan.put({ kind: "memoryRelation", value: result });
  }
  return { result, ids: [result.id] };
}

async function planSuppressFollowUp(
  plan: MemoryPlan,
  payload: Extract<LifecyclePlanPayload, { action: "suppressFollowUp" }>,
): Promise<PlannedGraphOutput<MemoryRelationRecord>> {
  const { input, now, namespace } = payload;
  const id = followUpEdgeId(namespace, input.sourceMemoryId, input.targetMemoryId);
  const existing = await loadFollowUpEdge(plan, id);
  if (!existing) {
    await requireFollowUpEndpoints(plan, input.sourceMemoryId, input.targetMemoryId);
  }
  const result = applyFollowUpSuppression(existing, input, id, now);
  plan.put({ kind: "memoryRelation", value: result });
  return { result, ids: [result.id] };
}

function indexLineage(all: readonly MemoryRecord[]) {
  const bySupersedes = new Map<string, MemoryRecord[]>();
  const byEvidence = new Map<string, MemoryRecord[]>();
  for (const m of all) {
    if (m.status === "deleted") continue;
    if (m.supersedesId) {
      const list = bySupersedes.get(m.supersedesId) ?? [];
      list.push(m);
      bySupersedes.set(m.supersedesId, list);
    }
    if (m.evidenceId) {
      const list = byEvidence.get(m.evidenceId) ?? [];
      list.push(m);
      byEvidence.set(m.evidenceId, list);
    }
  }
  return { bySupersedes, byEvidence };
}

async function collectSessionHistoryOrdinals(
  plan: MemoryPlan,
  allMemories: readonly MemoryRecord[],
  directiveMemoryId?: string,
): Promise<Map<string, number> | undefined> {
  if (!directiveMemoryId) return undefined;
  const directive = allMemories.find((m) => m.id === directiveMemoryId && m.status !== "deleted");
  if (!directive) return undefined;
  const sessionKey = memoryForgetSessionKey(directive);
  const candidates = allMemories.filter(
    (m) =>
      m.status !== "deleted" && (sessionKey === null || memoryForgetSessionKey(m) === sessionKey),
  );
  const evidenceIds = [...new Set(candidates.map((m) => m.evidenceId))];
  if (evidenceIds.length === 0) return undefined;
  const histories = await plan.find({ kind: "history", ids: evidenceIds });
  const ordinalByEvidence = new Map<string, number>();
  for (const entity of histories) {
    if (entity.kind !== "history") continue;
    const ord =
      parseSourceOrdinal(entity.value.sourceMessageId) ??
      parseSourceOrdinal(entity.value.sourceRef);
    if (ord !== undefined) ordinalByEvidence.set(entity.value.id, ord);
  }
  if (ordinalByEvidence.size === 0) return undefined;
  const ordinalByMemory = new Map<string, number>();
  for (const memory of candidates) {
    const ord = ordinalByEvidence.get(memory.evidenceId);
    if (ord !== undefined) ordinalByMemory.set(memory.id, ord);
  }
  return ordinalByMemory;
}

async function planForgetTopic(
  plan: MemoryPlan,
  input: ForgetTopicInput,
): Promise<PlannedGraphOutput<ForgetTopicResult>> {
  const allEntities = await plan.find({ kind: "memory", sessionId: input.sessionId });
  const allMemories = allEntities.flatMap((e) => (e.kind === "memory" ? [e.value] : []));
  const ordinals =
    input.suppressDirectiveAndReply === false
      ? undefined
      : await collectSessionHistoryOrdinals(plan, allMemories, input.directiveMemoryId);
  const selection = selectTopicForgetTargets(allMemories, input, ordinals);
  const lineage = indexLineage(allMemories);
  const withdrawnMap = new Map<string, MemoryRecord>();
  for (const target of selection.targets) {
    if (withdrawnMap.has(target.id)) continue;
    for (const item of collectLineageTargets(target, allMemories, lineage)) {
      withdrawnMap.set(item.id, item);
    }
  }
  const withdrawnIds: string[] = [];
  for (const target of withdrawnMap.values()) {
    plan.put({ kind: "memory", value: { ...target, status: "deleted" as const } });
    withdrawnIds.push(target.id);
  }
  const result: ForgetTopicResult = {
    topic: input.topic,
    withdrawnIds,
    directiveWithdrawn: selection.directiveId !== null,
    replyWithdrawn: selection.replyId !== null,
    topicMentionsWithdrawn: selection.topicMentionIds.length,
  };
  return { result, ids: withdrawnIds };
}

function collectLineageTargets(
  root: MemoryRecord,
  all: readonly MemoryRecord[],
  precomputed?: ReturnType<typeof indexLineage>,
): MemoryRecord[] {
  const { bySupersedes, byEvidence } = precomputed ?? indexLineage(all);
  const visited = new Set<string>([root.id]);
  const targets: MemoryRecord[] = [root];
  const queue: MemoryRecord[] = [root];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const related = [
      ...(cur.evidenceId ? (byEvidence.get(cur.evidenceId) ?? []) : []),
      ...(bySupersedes.get(cur.id) ?? []),
    ];
    for (const next of related) {
      if (visited.has(next.id)) continue;
      visited.add(next.id);
      targets.push(next);
      queue.push(next);
    }
  }
  return targets;
}

async function planWithdraw(
  plan: MemoryPlan,
  memoryId: string,
  sessionId?: string,
  cascadeLineage = false,
): Promise<
  PlannedGraphOutput<{ memoryId: string; memory: MemoryRecord; withdrawnIds?: string[] }>
> {
  const found = await plan.find({ kind: "memory", ids: [memoryId], sessionId });
  if (found[0]?.kind !== "memory") throw new Error("Memory does not exist in this session");
  const root = found[0].value;
  if (!cascadeLineage) {
    const nextMemory = { ...root, status: "deleted" as const };
    plan.put({ kind: "memory", value: nextMemory });
    return { result: { memoryId, memory: nextMemory }, ids: [memoryId] };
  }
  const allEntities = await plan.find({ kind: "memory", sessionId });
  const allMemories = allEntities.flatMap((e) => (e.kind === "memory" ? [e.value] : []));
  const targets = collectLineageTargets(root, allMemories);
  const ids: string[] = [];
  let nextRoot: MemoryRecord = { ...root, status: "deleted" as const };
  for (const target of targets) {
    const next = { ...target, status: "deleted" as const };
    plan.put({ kind: "memory", value: next });
    ids.push(target.id);
    if (target.id === memoryId) nextRoot = next;
  }
  return { result: { memoryId, memory: nextRoot, withdrawnIds: ids }, ids };
}

async function planUsageUpdate(
  plan: MemoryPlan,
  ids: readonly string[],
  now: string,
  sessionId?: string,
): Promise<PlannedGraphOutput<null>> {
  const rows = await plan.find({ kind: "memory", ids, sessionId });
  for (const row of rows) {
    if (row.kind !== "memory" || !visibleMemory(row.value, sessionId, now)) continue;
    plan.put({
      kind: "memory",
      value: { ...row.value, accessCount: row.value.accessCount + 1, lastAccessedAt: now },
    });
  }
  return { result: null, ids: [] };
}

async function planTesseraFingerprint(
  plan: MemoryPlan,
  input: Extract<LifecyclePlanPayload, { action: "tesseraFingerprint" }>["input"],
): Promise<PlannedGraphOutput<null>> {
  const [entity] = await plan.find({ kind: "tessera", ids: [input.id] });
  const owner = await plan.record(input.memoryId, input.sessionId);
  if (
    entity?.kind === "tessera" &&
    entity.value.memoryId === owner?.id &&
    entity.value.path === input.path &&
    !entity.value.fileSimhash
  ) {
    plan.put({ kind: "tessera", value: { ...entity.value, fileSimhash: input.fileSimhash } });
  }
  return { result: null, ids: [] };
}

type LifecycleActionHandler = (
  plan: MemoryPlan,
  payload: LifecyclePlanPayload,
) => Promise<PlannedGraphOutput<unknown>> | PlannedGraphOutput<unknown>;

const LIFECYCLE_HANDLERS: Record<LifecyclePlanPayload["action"], LifecycleActionHandler> = {
  resolution: async (plan, p) => {
    const payload = p as Extract<LifecyclePlanPayload, { action: "resolution" }>;
    return {
      result: await changeResolution(plan, payload.input, payload.now),
      ids: [payload.input.memoryId],
    };
  },
  supersession: async (plan, p) => {
    const payload = p as Extract<LifecyclePlanPayload, { action: "supersession" }>;
    return {
      result: await supersedeMemory(plan, payload.input, payload.now),
      ids: [payload.input.memoryId],
    };
  },
  relationProposal: async (plan, p) => {
    const payload = p as Extract<LifecyclePlanPayload, { action: "relationProposal" }>;
    return {
      result: await proposeMemoryRelation(plan, payload.input, payload.now),
      ids: [payload.input.memoryId],
    };
  },
  storageState: (plan, p) =>
    planStorageStateTransition(
      plan,
      p as Extract<LifecyclePlanPayload, { action: "storageState" }>,
    ),
  claimOutcomes: async (plan, p) => {
    const payload = p as Extract<LifecyclePlanPayload, { action: "claimOutcomes" }>;
    const result = await recordClaimOutcomes(plan, payload.input, payload.now);
    return { result, ids: result.events.map((event) => event.id) };
  },
  usage: (plan, p) => {
    const payload = p as Extract<LifecyclePlanPayload, { action: "usage" }>;
    return planUsageUpdate(plan, payload.ids, payload.now, payload.sessionId);
  },
  attachNode: async (plan, p) => {
    const payload = p as Extract<LifecyclePlanPayload, { action: "attachNode" }>;
    const result = await plan.attachNode(payload.memoryId, payload.input, payload.now);
    return { result, ids: [result.memory.id, result.node.id] };
  },
  linkNodes: (plan, p) =>
    planLinkNodes(plan, p as Extract<LifecyclePlanPayload, { action: "linkNodes" }>),
  linkMemories: (plan, p) =>
    planLinkMemories(plan, p as Extract<LifecyclePlanPayload, { action: "linkMemories" }>),
  recordFollowUp: (plan, p) =>
    planRecordFollowUp(plan, p as Extract<LifecyclePlanPayload, { action: "recordFollowUp" }>),
  suppressFollowUp: (plan, p) =>
    planSuppressFollowUp(plan, p as Extract<LifecyclePlanPayload, { action: "suppressFollowUp" }>),
  withdraw: (plan, p) => {
    const payload = p as Extract<LifecyclePlanPayload, { action: "withdraw" }>;
    return planWithdraw(plan, payload.memoryId, payload.sessionId, payload.cascadeLineage);
  },
  forgetTopic: (plan, p) => {
    const payload = p as Extract<LifecyclePlanPayload, { action: "forgetTopic" }>;
    return planForgetTopic(plan, payload.input);
  },
  tesseraFingerprint: (plan, p) => {
    const payload = p as Extract<LifecyclePlanPayload, { action: "tesseraFingerprint" }>;
    return planTesseraFingerprint(plan, payload.input);
  },
  rejectionAudit: (plan, p) => {
    const payload = p as Extract<LifecyclePlanPayload, { action: "rejectionAudit" }>;
    plan.audit.push(payload.event);
    return { result: null, ids: [] };
  },
};

function executeLifecyclePlanAction(
  plan: MemoryPlan,
  payload: LifecyclePlanPayload,
): Promise<PlannedGraphOutput<unknown>> | PlannedGraphOutput<unknown> {
  return LIFECYCLE_HANDLERS[payload.action](plan, payload);
}

function buildWriteRegistry(): ComputeRegistry<MemoryPlan> {
  const registry = new ComputeRegistry<MemoryPlan>();
  const planWriteOp = (contract: string) => ({
    version: "1.0.0",
    effect: "write" as const,
    contract,
    cacheable: false,
    parallelSafe: false,
    reorderable: false,
    eliminable: false,
    idempotentWrite: true,
    transactional: true,
    // The plan belongs to one mutation. Revision checks at commit arbitrate writers.
    resources: { execution: "async_io" as const },
  });

  registry.register(
    "prefetch_remember_batch",
    async (inputs, plan): Promise<RememberPlanInput> => {
      const req = inputs.default as RememberPlanInput;
      await plan.prefetchRemember(req.inputs);
      return req;
    },
    planWriteOp("memory.write_plan"),
  );

  registry.register(
    "plan_remember_slots",
    async (inputs, plan): Promise<PlannedGraphOutput<RememberResult[]>> => {
      const req = inputs.default as RememberPlanInput;
      const result: RememberResult[] = [];
      for (const [slot, input] of req.inputs.entries()) {
        result.push(await plan.remember(input, req.operationId, slot, req.timestamp));
      }
      return { result, ids: result.map((item) => item.memory.id) };
    },
    planWriteOp("memory.write_plan"),
  );

  registry.register(
    "plan_lifecycle_mutation",
    (inputs, plan): Promise<PlannedGraphOutput<unknown>> | PlannedGraphOutput<unknown> => {
      const payload = inputs.default as LifecyclePlanPayload;
      return executeLifecyclePlanAction(plan, payload);
    },
    planWriteOp("memory.lifecycle_plan"),
  );

  return registry;
}

export const ENGINE_WRITE_REGISTRY = buildWriteRegistry();

export const DEFAULT_REMEMBER_PLAN_GRAPH: ComputeGraphSpec = {
  id: "engine-remember-plan-v1",
  nodes: [
    {
      id: "prefetch",
      op: "prefetch_remember_batch",
      contract: "memory.write_plan",
      sideEffect: true,
    },
    { id: "plan", op: "plan_remember_slots", contract: "memory.write_plan", sideEffect: true },
  ],
  edges: [
    { from: INPUT_NODE_ID, to: "prefetch" },
    { from: "prefetch", to: "plan" },
  ],
  output: "plan",
};

export const DEFAULT_LIFECYCLE_PLAN_GRAPH: ComputeGraphSpec = {
  id: "engine-lifecycle-plan-v1",
  nodes: [
    {
      id: "plan",
      op: "plan_lifecycle_mutation",
      contract: "memory.lifecycle_plan",
      sideEffect: true,
    },
  ],
  edges: [{ from: INPUT_NODE_ID, to: "plan" }],
  output: "plan",
};

const WRITE_PLAN_OPTIONS: PhysicalPlanOptions = {
  enableCse: false,
  enableDce: false,
  enableLinearFusion: false,
};

export function executeRememberPlanGraph(
  input: RememberPlanInput,
  plan: MemoryPlan,
  spec: ComputeGraphSpec = DEFAULT_REMEMBER_PLAN_GRAPH,
  registry: ComputeRegistry<MemoryPlan> = ENGINE_WRITE_REGISTRY,
): Promise<PlannedGraphOutput<RememberResult[]>> {
  return executeComputeGraph<RememberPlanInput, PlannedGraphOutput<RememberResult[]>, MemoryPlan>(
    spec,
    registry,
    input,
    plan,
    undefined,
    WRITE_PLAN_OPTIONS,
  );
}

export function executeLifecyclePlanGraph<T>(
  payload: LifecyclePlanPayload,
  plan: MemoryPlan,
  spec: ComputeGraphSpec = DEFAULT_LIFECYCLE_PLAN_GRAPH,
  registry: ComputeRegistry<MemoryPlan> = ENGINE_WRITE_REGISTRY,
): Promise<PlannedGraphOutput<T>> {
  return executeComputeGraph<LifecyclePlanPayload, PlannedGraphOutput<T>, MemoryPlan>(
    spec,
    registry,
    payload,
    plan,
    undefined,
    WRITE_PLAN_OPTIONS,
  );
}
