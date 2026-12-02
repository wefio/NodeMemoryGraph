import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  buildAssociativeSubgraph,
  type AssociativeQueryLink,
  type AssociativeSubgraph,
} from "../../src/engine/operators/associative-activation.ts";
import {
  aggregateActiveAttentionState,
  candidateSupportToVector,
  computeAttentionObservation,
  decideAttentionStep,
  expandPostReadCandidates,
  packAttentionDisclosure,
  propagateExternalAttention,
  type AttentionBudgetRegime,
  type AttentionCandidateSupport,
  type AttentionDisclosureOptions,
  type AttentionPropagationConfig,
  type AttentionStepAction,
} from "../../src/engine/operators/associative-attention.ts";
import { createSnapshotPort } from "../../src/engine/hydration.ts";
import { InMemoryImplicitCfStore } from "../../src/engine/operators/implicit-cf-graph.ts";
import { expandTierThreeAssociativeCues } from "../../src/engine/operators/tiered-associative-cues.ts";
import type {
  AssociativeCueItem,
  MemoryRelationRecord,
  MemorySearchResult,
} from "../../src/engine/types.ts";
import { LearnedAttentionController } from "../../src/lab/associative-attention-policy.ts";
import { writeJsonAtomic } from "../../scripts/lib/fs.ts";
import { positiveIntegerOr } from "../../scripts/lib/numbers.ts";
import { mean } from "../../scripts/lib/stats.ts";
import {
  LlmResponseCache,
  runLiveProblemSolvingEpisode,
  judgeEpisodeWithLlm,
  resolveLlmEndpoint,
  type AgentEpisodeRun,
  type LlmEndpoint,
  type LlmJudgeVerdict,
} from "./agent-llm-harness.ts";
import { indexBackendWithBge, openLocalBgeEmbedder, type LocalBgeHandle } from "./bge-embedder.ts";
import { buildRealisticEngineeringWorlds } from "./problem-solving-realistic.ts";
import {
  buildProblemSolvingWorld,
  EVAL_PROBLEM_NOW,
  HELDOUT_WORLD_PROFILES,
  TRAIN_WORLD_PROFILES,
  verifyRemediationSubmission,
  type BuiltProblemWorld,
  type ProblemArchetype,
  type ProblemSolvingTask,
} from "./problem-solving-worlds.ts";

export const PROBLEM_ARMS = [
  "0_none",
  "1_rule_1hop",
  "2_rule_vector",
  "3_full_state",
  "4_multi_round_topo",
  "5_post_read_expand",
  "6_learned_policy",
  "7_tiered_3slot_cold",
  "8_tiered_implicit_cf",
] as const;

export type ProblemArm = (typeof PROBLEM_ARMS)[number];

export interface BudgetPointSpec {
  readonly id: string;
  readonly regime: AttentionBudgetRegime;
  readonly totalBudgetChars?: number;
  readonly primaryBudgetChars?: number;
  readonly extraBudgetChars?: number;
}

export const HEADLINE_BUDGET_POINTS: readonly BudgetPointSpec[] = [
  { id: "fixed_640", regime: "fixed_total_budget", totalBudgetChars: 640 },
  { id: "fixed_920", regime: "fixed_total_budget", totalBudgetChars: 920 },
  {
    id: "extra_120",
    regime: "extra_supplement_budget",
    primaryBudgetChars: 900,
    extraBudgetChars: 120,
  },
  {
    id: "extra_260",
    regime: "extra_supplement_budget",
    primaryBudgetChars: 900,
    extraBudgetChars: 260,
  },
  {
    id: "extra_440",
    regime: "extra_supplement_budget",
    primaryBudgetChars: 900,
    extraBudgetChars: 440,
  },
];

export interface TaskArmResult {
  readonly taskId: string;
  readonly track: ProblemSolvingTask["track"];
  readonly domain: string;
  readonly archetype: ProblemArchetype;
  readonly isNegative: boolean;
  readonly arm: ProblemArm;
  readonly budgetId: string;
  readonly regime: AttentionBudgetRegime;
  readonly primaryFingerprint: string;
  readonly solved: boolean;
  readonly interferenceTriggered: boolean;
  readonly discoveredOutsidePool: boolean;
  readonly activatedSkillOrTool: boolean;
  readonly invalidAssocDisclosed: boolean;
  readonly earlyStopped: boolean;
  readonly initialCues: readonly AssociativeCueItem[];
  readonly postReadCues: readonly AssociativeCueItem[];
  readonly primaryRenderedChars: number;
  readonly extraDisclosedChars: number;
  readonly llmCalls: number;
  readonly toolCalls: number;
  readonly searchToolCalls: number;
  readonly getToolCalls: number;
  readonly totalTokens: number;
  readonly associativeCpuMs: number;
  readonly endToEndMs: number;
  readonly failureReasons: readonly string[];
  readonly submissionSummary?: string;
  readonly agentAnswer: string;
  readonly truncatedTurns: number;
  readonly llmJudge?: LlmJudgeVerdict;
  readonly judgeError?: string;
  readonly error?: string;
}

interface FrozenTaskPrimary {
  readonly task: ProblemSolvingTask;
  readonly rawPrimary: readonly MemorySearchResult[];
  readonly queryDense?: Float32Array;
  readonly fingerprint: string;
}

function armPropagationConfig(
  arm: ProblemArm,
  controller?: LearnedAttentionController,
): AttentionPropagationConfig {
  switch (arm) {
    case "0_none":
    case "7_tiered_3slot_cold":
    case "8_tiered_implicit_cf":
      return {
        includeRuleOneHop: false,
        includeVectorSupplement: false,
        fullStateAggregation: false,
        conjunctiveSynergy: false,
        conflictGate: false,
        maxRounds: 1,
        postReadExpand: false,
      };
    case "1_rule_1hop":
      return {
        includeRuleOneHop: true,
        includeVectorSupplement: false,
        fullStateAggregation: false,
        conjunctiveSynergy: false,
        conflictGate: false,
        maxRounds: 1,
        postReadExpand: false,
      };
    case "2_rule_vector":
      return {
        includeRuleOneHop: true,
        includeVectorSupplement: true,
        fullStateAggregation: false,
        conjunctiveSynergy: false,
        conflictGate: false,
        maxRounds: 1,
        postReadExpand: false,
      };
    case "3_full_state":
      return {
        includeRuleOneHop: true,
        includeVectorSupplement: true,
        fullStateAggregation: true,
        conjunctiveSynergy: true,
        conflictGate: true,
        maxRounds: 1,
        postReadExpand: false,
      };
    case "4_multi_round_topo":
      return {
        includeRuleOneHop: true,
        includeVectorSupplement: true,
        fullStateAggregation: true,
        conjunctiveSynergy: true,
        conflictGate: true,
        maxRounds: 3,
        postReadExpand: false,
      };
    case "5_post_read_expand":
      return {
        includeRuleOneHop: true,
        includeVectorSupplement: true,
        fullStateAggregation: true,
        conjunctiveSynergy: true,
        conflictGate: true,
        maxRounds: 3,
        postReadExpand: true,
      };
    case "6_learned_policy":
      return {
        includeRuleOneHop: true,
        includeVectorSupplement: true,
        fullStateAggregation: true,
        conjunctiveSynergy: true,
        conflictGate: true,
        maxRounds: 3,
        postReadExpand: true,
        controller,
      };
  }
}

async function withWorldPort<T>(
  world: BuiltProblemWorld,
  fn: (port: ReturnType<typeof createSnapshotPort>) => Promise<T>,
): Promise<T> {
  const view = await world.backend.openRead();
  try {
    return await fn(createSnapshotPort(world.backend, view, EVAL_PROBLEM_NOW));
  } finally {
    await world.backend.closeRead(view);
  }
}

async function countWorldEntities(world: BuiltProblemWorld): Promise<{ mem: number; rel: number }> {
  return withWorldPort(world, async (port) => {
    const mems = await port.scan({ kind: "memory", limit: 512 });
    const rels = await port.scan({ kind: "memoryRelation", limit: 512 });
    return { mem: mems.length, rel: rels.length };
  });
}

async function prepareWorldEmbeddings(
  world: BuiltProblemWorld,
  embedder: LocalBgeHandle | undefined,
): Promise<void> {
  if (!embedder) return;
  await indexBackendWithBge(world.backend, embedder);
}

async function freezePrimaryForTask(
  world: BuiltProblemWorld,
  task: ProblemSolvingTask,
  embedder: LocalBgeHandle | undefined,
): Promise<FrozenTaskPrimary> {
  let queryDense: Float32Array | undefined;
  const searchOpts = embedder
    ? {
        scope: { world: task.domain },
        limit: 2,
        maxTier: 2 as const,
        expandLeafContext: false,
        vector: {
          indexId: embedder.indexId,
          vector: (await embedder.embedQueries([task.searchQuery]))[0]!,
          mode: "hybrid" as const,
        },
      }
    : {
        scope: { world: task.domain },
        limit: 2,
        maxTier: 2 as const,
        expandLeafContext: false,
      };
  if (embedder && searchOpts.vector) {
    queryDense = Float32Array.from(searchOpts.vector.vector);
  }
  const page = await world.engine.search(task.searchQuery, searchOpts);
  const rawPrimary = page.results.slice(0, 2);
  Object.freeze(rawPrimary);
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(rawPrimary.map((r) => [r.memory.id, r.memory.statement])))
    .digest("hex")
    .slice(0, 16);
  return { task, rawPrimary, queryDense, fingerprint };
}

async function loadSubgraphForState(
  world: BuiltProblemWorld,
  frozen: FrozenTaskPrimary,
  embedder: LocalBgeHandle | undefined,
  extraMemories: readonly MemorySearchResult["memory"][] = [],
  extraLinks: readonly AssociativeQueryLink[] = [],
): Promise<{
  readonly subgraph: AssociativeSubgraph;
  readonly memoryRelations: readonly MemoryRelationRecord[];
  readonly denseMap?: Map<string, Float32Array>;
}> {
  return withWorldPort(world, async (port) => {
    const memEnts = await port.scan({
      kind: "memory",
      scope: { world: frozen.task.domain },
      limit: 200,
    });
    const nodeEnts = await port.scan({ kind: "node", limit: 200 });
    const relEnts = await port.scan({ kind: "memoryRelation", limit: 300 });
    const memoriesMap = new Map(
      memEnts.flatMap((e) => (e.kind === "memory" ? [[e.value.id, e.value]] : [])),
    );
    for (const m of extraMemories) memoriesMap.set(m.id, m);
    const memories = [...memoriesMap.values()];
    const nodesById = new Map(
      nodeEnts.flatMap((e) => (e.kind === "node" ? [[e.value.id, e.value]] : [])),
    );
    const memoryRelations = relEnts.flatMap((e) => (e.kind === "memoryRelation" ? [e.value] : []));
    const denseMap =
      embedder && port.vectorEmbeddings
        ? port.vectorEmbeddings(
            memories.map((m) => m.id),
            embedder.indexId,
            384,
          )
        : undefined;
    const subgraph = buildAssociativeSubgraph({
      queryText: frozen.task.query,
      now: EVAL_PROBLEM_NOW,
      seeds: frozen.rawPrimary,
      memories,
      nodesById,
      nodeRelations: [],
      memoryRelations,
      ...(frozen.queryDense ? { queryDenseVector: frozen.queryDense } : {}),
      ...(denseMap ? { denseVectorsById: denseMap } : {}),
      ...(extraLinks.length > 0 ? { queryLinks: extraLinks } : {}),
    });
    return { subgraph, memoryRelations, denseMap };
  });
}

function disclosureOptionsForPoint(
  point: BudgetPointSpec,
  arm: ProblemArm,
): AttentionDisclosureOptions {
  const threshold = arm === "6_learned_policy" ? 0.28 : 0.3;
  if (point.regime === "fixed_total_budget") {
    return {
      regime: "fixed_total_budget",
      totalBudgetChars: point.totalBudgetChars ?? 640,
      cueCodePoints: 108,
      activationThreshold: threshold,
    };
  }
  return {
    regime: "extra_supplement_budget",
    primaryBudgetChars: point.primaryBudgetChars ?? 900,
    extraBudgetChars: arm === "0_none" ? 0 : (point.extraBudgetChars ?? 260),
    cueCodePoints: 108,
    activationThreshold: threshold,
  };
}

function stepConfigWithStopGate(
  arm: ProblemArm,
  action: AttentionStepAction,
  base: AttentionPropagationConfig,
): { readonly stop: boolean; readonly config: AttentionPropagationConfig } {
  if (
    arm !== "0_none" &&
    (arm === "3_full_state" ||
      arm === "4_multi_round_topo" ||
      arm === "5_post_read_expand" ||
      arm === "6_learned_policy")
  ) {
    if (action === "stop") return { stop: true, config: base };
    if (action === "disclose_local") return { stop: false, config: { ...base, maxRounds: 1 } };
    if (action === "propagate_topology") return { stop: false, config: { ...base, maxRounds: 3 } };
  }
  return { stop: arm === "0_none", config: base };
}

const HISTORY_NAMESPACE = "history";
const HISTORY_STORES = new WeakMap<BuiltProblemWorld, InMemoryImplicitCfStore>();
const RECURRING_ARCHETYPES: ReadonlySet<ProblemArchetype> = new Set([
  "C1_low_lexical_root_cause",
  "C2_conjunctive_pair",
  "C4_skill_tool_activation",
]);

function seedRecurringIncident(store: InMemoryImplicitCfStore, task: ProblemSolvingTask): void {
  const clue = task.primaryClueIds[0];
  if (!clue || !RECURRING_ARCHETYPES.has(task.archetype)) return;
  for (const gold of task.goldMemoryIds) {
    for (const n of [1, 2]) {
      const sessionId = `${task.taskId}:incident-${n}`;
      store.record({ namespace: HISTORY_NAMESPACE, sessionId, memoryIds: [clue, gold] });
    }
    store.record({
      namespace: HISTORY_NAMESPACE,
      sessionId: `${task.taskId}:resolved`,
      memoryIds: [gold],
      contextMemoryIds: [clue],
      signal: "helpful",
    });
  }
}

function seedHistoryNoise(
  store: InMemoryImplicitCfStore,
  task: ProblemSolvingTask,
  hubId: string | undefined,
): void {
  const clue = task.primaryClueIds[0];
  if (!clue) return;
  const read = (sessionId: string, other: string | undefined, times = 1) => {
    if (!other) return;
    for (let i = 0; i < times; i += 1) {
      store.record({ namespace: HISTORY_NAMESPACE, sessionId, memoryIds: [clue, other] });
    }
  };
  read(`${task.taskId}:hub`, hubId);
  read(`${task.taskId}:cold`, task.distractorIds[1]);
  read(`${task.taskId}:spam`, task.distractorIds[0], 8);
  const trap = task.staleOrTrapIds[0];
  if (task.archetype === "N3_stale_superseded") {
    for (const n of [1, 2, 3, 4]) read(`${task.taskId}:stale-${n}`, trap);
  }
  if (task.archetype === "N4_misleading_trap" && trap) {
    for (const n of [1, 2]) read(`${task.taskId}:trap-${n}`, trap);
    for (const n of [1, 2]) {
      store.record({
        namespace: HISTORY_NAMESPACE,
        sessionId: `${task.taskId}:trap-bad-${n}`,
        memoryIds: [trap],
        contextMemoryIds: [clue],
        signal: "contradicted",
      });
    }
  }
}

/** Per-world behavioral history: recurring incidents plus hub, cold, spam, stale and trap noise. */
function historyStoreFor(world: BuiltProblemWorld): InMemoryImplicitCfStore {
  const cached = HISTORY_STORES.get(world);
  if (cached) return cached;
  const store = new InMemoryImplicitCfStore();
  const hubId = world.tasks.flatMap((task) => task.distractorIds)[0];
  for (const task of world.tasks) {
    seedRecurringIncident(store, task);
    seedHistoryNoise(store, task, hubId);
  }
  HISTORY_STORES.set(world, store);
  return store;
}

async function evaluateTieredDisclosure(
  world: BuiltProblemWorld,
  frozen: FrozenTaskPrimary,
  arm: ProblemArm,
  point: BudgetPointSpec,
  subgraph: AssociativeSubgraph,
  cpuStart: number,
) {
  const store = arm === "8_tiered_implicit_cf" ? historyStoreFor(world) : undefined;
  const found = await withWorldPort(world, (port) => {
    const scoped = store
      ? {
          ...port,
          cfNeighbors: (ids: readonly string[], n?: number) =>
            store.neighbors(HISTORY_NAMESPACE, ids, n),
        }
      : port;
    return expandTierThreeAssociativeCues(
      scoped,
      {
        options: { scope: { world: frozen.task.domain }, maxTier: 2 },
        explicitDisabled: Boolean(store),
      },
      frozen.rawPrimary,
    );
  });
  const base = packAttentionDisclosure({
    primary: frozen.rawPrimary,
    supports: [],
    subgraph,
    options: disclosureOptionsForPoint(point, arm),
  });
  const budget =
    point.regime === "extra_supplement_budget"
      ? (point.extraBudgetChars ?? 260)
      : Math.max(0, (point.totalBudgetChars ?? 640) - base.primaryRenderedChars);
  const cues: AssociativeCueItem[] = [];
  let used = 0;
  for (const cue of found) {
    const cost = cue.cue.length + cue.infoClass.length + 22;
    if (used + cost > budget) break;
    cues.push(cue);
    used += cost;
  }
  const packed = {
    ...base,
    cues,
    cueRenderedChars: used,
    totalRenderedChars: base.primaryRenderedChars + used,
  };
  return {
    packed,
    supports: [] as AttentionCandidateSupport[],
    cpuMs: performance.now() - cpuStart,
    earlyStopped: cues.length === 0,
    obsVec: [] as number[],
  };
}

async function evaluateInitialDisclosure(
  world: BuiltProblemWorld,
  frozen: FrozenTaskPrimary,
  arm: ProblemArm,
  point: BudgetPointSpec,
  embedder: LocalBgeHandle | undefined,
  controller?: LearnedAttentionController,
) {
  const cpuStart = performance.now();
  const baseCfg = armPropagationConfig(arm, controller);
  const { subgraph, memoryRelations, denseMap } = await loadSubgraphForState(
    world,
    frozen,
    embedder,
  );
  if (arm === "7_tiered_3slot_cold" || arm === "8_tiered_implicit_cf") {
    return evaluateTieredDisclosure(world, frozen, arm, point, subgraph, cpuStart);
  }
  const state = aggregateActiveAttentionState({
    queryText: frozen.task.query,
    queryDenseVector: frozen.queryDense,
    primaryResults: frozen.rawPrimary,
    openedResults: [],
    memories: subgraph.nodes.map((n) => n.memory),
    memoryRelations,
    denseVectorsById: denseMap,
    nowMs: Date.parse(EVAL_PROBLEM_NOW),
    fullStateAggregation: baseCfg.fullStateAggregation,
  });

  if (arm === "0_none") {
    const packed = packAttentionDisclosure({
      primary: frozen.rawPrimary,
      supports: [],
      subgraph,
      options: disclosureOptionsForPoint(point, arm),
    });
    return {
      packed,
      supports: [],
      cpuMs: performance.now() - cpuStart,
      earlyStopped: true,
      obsVec: [],
    };
  }

  let prop = propagateExternalAttention(subgraph, state, baseCfg);
  const obs = computeAttentionObservation({
    queryText: frozen.task.query,
    primaryResults: frozen.rawPrimary,
    supports: prop.supports,
    naturalCues: [],
    remainingBudgetRatio: 1.0,
  });
  const legal: AttentionStepAction[] = ["stop", "disclose_local"];
  if ((baseCfg.maxRounds ?? 1) > 1) legal.push("propagate_topology");
  const action = decideAttentionStep(obs.observation, obs.vector, legal, {
    controller: baseCfg.controller,
  });
  const gated = stepConfigWithStopGate(arm, action, baseCfg);
  if (gated.stop) {
    const packed = packAttentionDisclosure({
      primary: frozen.rawPrimary,
      supports: [],
      subgraph,
      options: disclosureOptionsForPoint(point, arm),
    });
    return {
      packed,
      supports: prop.supports,
      cpuMs: performance.now() - cpuStart,
      earlyStopped: true,
      obsVec: obs.vector,
    };
  }
  if ((gated.config.maxRounds ?? 1) !== (baseCfg.maxRounds ?? 1)) {
    prop = propagateExternalAttention(subgraph, state, gated.config);
  }
  const packed = packAttentionDisclosure({
    primary: frozen.rawPrimary,
    supports: prop.supports,
    subgraph,
    options: disclosureOptionsForPoint(point, arm),
  });
  return {
    packed,
    supports: prop.supports,
    cpuMs: performance.now() - cpuStart,
    earlyStopped: false,
    obsVec: obs.vector,
  };
}

async function runPostReadExpansion(
  world: BuiltProblemWorld,
  frozen: FrozenTaskPrimary,
  arm: ProblemArm,
  point: BudgetPointSpec,
  opened: readonly MemorySearchResult[],
  disclosedSoFar: readonly AssociativeCueItem[],
  embedder: LocalBgeHandle | undefined,
  controller?: LearnedAttentionController,
): Promise<{ readonly newCues: AssociativeCueItem[]; readonly cpuMs: number }> {
  const cpuStart = performance.now();
  const baseCfg = armPropagationConfig(arm, controller);
  if (!baseCfg.postReadExpand || opened.length === 0) return { newCues: [], cpuMs: 0 };

  const {
    subgraph: baseSub,
    memoryRelations,
    denseMap,
  } = await loadSubgraphForState(world, frozen, embedder);
  const preState = aggregateActiveAttentionState({
    queryText: frozen.task.query,
    queryDenseVector: frozen.queryDense,
    primaryResults: frozen.rawPrimary,
    openedResults: opened.slice(0, -1),
    memories: baseSub.nodes.map((n) => n.memory),
    memoryRelations,
    denseVectorsById: denseMap,
    nowMs: Date.parse(EVAL_PROBLEM_NOW),
    fullStateAggregation: true,
  });

  const expanded = await withWorldPort(world, (port) =>
    expandPostReadCandidates(port, [opened[opened.length - 1]!], preState.seenTerms, {
      baseQuery: { scope: { world: frozen.task.domain } },
      maxQueries: 2,
      limitPerQuery: 5,
      alreadyPresentIds: new Set([
        ...frozen.rawPrimary.map((r) => r.memory.id),
        ...disclosedSoFar.map((c) => c.memoryId),
      ]),
      embedQuery: embedder
        ? async (txt) => Float32Array.from((await embedder.embedQueries([txt]))[0]!)
        : undefined,
      vectorIndexId: embedder?.indexId,
    }),
  );
  if (expanded.cues.length === 0) return { newCues: [], cpuMs: performance.now() - cpuStart };

  const {
    subgraph,
    memoryRelations: rels2,
    denseMap: d2,
  } = await loadSubgraphForState(
    world,
    frozen,
    embedder,
    expanded.addedMemories,
    expanded.queryLinks,
  );
  const nextState = aggregateActiveAttentionState({
    queryText: frozen.task.query,
    queryDenseVector: frozen.queryDense,
    primaryResults: frozen.rawPrimary,
    openedResults: opened,
    memories: subgraph.nodes.map((n) => n.memory),
    memoryRelations: rels2,
    denseVectorsById: d2,
    nowMs: Date.parse(EVAL_PROBLEM_NOW),
    fullStateAggregation: true,
  });
  const prop = propagateExternalAttention(subgraph, nextState, baseCfg);
  const obs = computeAttentionObservation({
    queryText: frozen.task.query,
    primaryResults: frozen.rawPrimary,
    supports: prop.supports,
    naturalCues: expanded.cues,
    remainingBudgetRatio: 0.7,
  });
  const step = decideAttentionStep(obs.observation, obs.vector, ["stop", "expand_post_read"], {
    controller: baseCfg.controller,
  });
  if (step === "stop") return { newCues: [], cpuMs: performance.now() - cpuStart };

  const usedExtra = disclosedSoFar.reduce((s, c) => s + c.cue.length + 28, 0);
  const cumulativeCap =
    point.regime === "extra_supplement_budget"
      ? (point.extraBudgetChars ?? 260)
      : Math.max(120, Math.floor((point.totalBudgetChars ?? 640) * 0.35));
  const maxExtra = Math.max(0, cumulativeCap - usedExtra);
  if (maxExtra < 48 || disclosedSoFar.length >= 3) {
    return { newCues: [], cpuMs: performance.now() - cpuStart };
  }

  const seenSet = new Set([
    ...frozen.rawPrimary.map((r) => r.memory.id),
    ...disclosedSoFar.map((c) => c.memoryId),
    ...opened.map((r) => r.memory.id),
  ]);
  const packed = packAttentionDisclosure({
    primary: frozen.rawPrimary,
    supports: prop.supports.filter((s) => !seenSet.has(s.memoryId)),
    subgraph,
    options: {
      regime: "extra_supplement_budget",
      primaryBudgetChars: 900,
      extraBudgetChars: maxExtra,
      cueCodePoints: 108,
      activationThreshold: arm === "6_learned_policy" ? 0.3 : 0.24,
    },
  });
  return { newCues: [...packed.cues], cpuMs: performance.now() - cpuStart };
}

function deterministicOracleEpisode(
  frozen: FrozenTaskPrimary,
  initialCues: readonly AssociativeCueItem[],
  postReadCues: readonly AssociativeCueItem[],
): AgentEpisodeRun {
  const { task } = frozen;
  const visibleIds = new Set([
    ...frozen.rawPrimary.map((r) => r.memory.id),
    ...initialCues.map((c) => c.memoryId),
    ...postReadCues.map((c) => c.memoryId),
  ]);
  const hasGold =
    task.goldMemoryIds.length === 0 || task.goldMemoryIds.some((id) => visibleIds.has(id));
  const sawTrap = task.staleOrTrapIds.some((id) => initialCues.some((c) => c.memoryId === id));
  const configUpdates: Record<string, string | number | boolean> =
    hasGold && !sawTrap
      ? { ...task.expectation.requiredConfig }
      : sawTrap && task.expectation.forbiddenConfig
        ? { ...task.expectation.forbiddenConfig }
        : {};
  return {
    submission: {
      rootCause: hasGold
        ? (task.expectation.requiredRootCauseAny?.[0] ?? "verified")
        : "insufficient context",
      toolOrMethod:
        hasGold && task.expectation.requiredTools?.[0]
          ? task.expectation.requiredTools[0]
          : "config_apply",
      arguments: hasGold && task.expectation.requiredArgs ? [...task.expectation.requiredArgs] : [],
      configUpdates,
    },
    llmCalls: 0,
    toolCalls: 2,
    searchToolCalls: 0,
    getToolCalls: postReadCues.length > 0 ? 1 : 0,
    openedMemoryIds: postReadCues.map((c) => c.memoryId),
    tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    cacheHits: 0,
    wallLatencyMs: 1,
    trace: [],
    truncatedTurns: 0,
    agentAnswer: "deterministic oracle",
  };
}

/** Train LearnedAttentionController strictly on disjoint TRAIN_WORLD_PROFILES via counterfactual net utility. */
async function collectTrainRolloutForTask(
  world: BuiltProblemWorld,
  task: ProblemSolvingTask,
  embedder: LocalBgeHandle | undefined,
  stepExamples: Array<{
    obsVector: number[];
    legalActions: AttentionStepAction[];
    counterfactualAdvantage: Record<AttentionStepAction, number>;
  }>,
  candExamples: Array<{ features: number[]; utilityLabel: number }>,
): Promise<void> {
  const frozen = await freezePrimaryForTask(world, task, embedder);
  const { subgraph, memoryRelations, denseMap } = await loadSubgraphForState(
    world,
    frozen,
    embedder,
  );
  const state = aggregateActiveAttentionState({
    queryText: task.query,
    queryDenseVector: frozen.queryDense,
    primaryResults: frozen.rawPrimary,
    openedResults: [],
    memories: subgraph.nodes.map((n) => n.memory),
    memoryRelations,
    denseVectorsById: denseMap,
    nowMs: Date.parse(EVAL_PROBLEM_NOW),
    fullStateAggregation: true,
  });
  const prop1 = propagateExternalAttention(subgraph, state, armPropagationConfig("3_full_state"));
  const prop3 = propagateExternalAttention(
    subgraph,
    state,
    armPropagationConfig("4_multi_round_topo"),
  );
  const obs = computeAttentionObservation({
    queryText: task.query,
    primaryResults: frozen.rawPrimary,
    supports: prop3.supports,
    naturalCues: [],
    remainingBudgetRatio: 1.0,
  });
  const primaryHasGold = task.goldMemoryIds.some((id) =>
    frozen.rawPrimary.some((r) => r.memory.id === id),
  );
  const evalSupportUtil = (sups: readonly AttentionCandidateSupport[]): number => {
    if (task.goldMemoryIds.length === 0 || primaryHasGold || task.isNegative) return -0.75;
    const top = sups.filter((s) => s.conflictStaleRisk < 0.7).slice(0, 2);
    const hitGold = top.some((s) => task.goldMemoryIds.includes(s.memoryId));
    const hitTrap = top.some((s) => task.staleOrTrapIds.includes(s.memoryId));
    return (hitGold ? 1.05 : -0.35) - (hitTrap ? 0.8 : 0);
  };
  stepExamples.push({
    obsVector: obs.vector,
    legalActions: ["stop", "disclose_local", "propagate_topology"],
    counterfactualAdvantage: {
      stop: 0,
      disclose_local: evalSupportUtil(prop1.supports),
      propagate_topology: evalSupportUtil(prop3.supports),
      expand_post_read: -0.5,
    },
  });
  if (frozen.rawPrimary[0]) {
    const ctx = await world.engine.get([frozen.rawPrimary[0].memory.id]);
    const openedHit = ctx.results[0];
    if (openedHit) {
      const expanded = await withWorldPort(world, (port) =>
        expandPostReadCandidates(port, [openedHit], state.seenTerms, {
          baseQuery: { scope: { world: task.domain } },
          maxQueries: 2,
          limitPerQuery: 5,
          alreadyPresentIds: new Set(frozen.rawPrimary.map((r) => r.memory.id)),
          embedQuery: embedder
            ? async (txt) => Float32Array.from((await embedder.embedQueries([txt]))[0]!)
            : undefined,
          vectorIndexId: embedder?.indexId,
        }),
      );
      const {
        subgraph: s2,
        memoryRelations: r2,
        denseMap: d2,
      } = await loadSubgraphForState(
        world,
        frozen,
        embedder,
        expanded.addedMemories,
        expanded.queryLinks,
      );
      const nextState = aggregateActiveAttentionState({
        queryText: task.query,
        queryDenseVector: frozen.queryDense,
        primaryResults: frozen.rawPrimary,
        openedResults: [openedHit],
        memories: s2.nodes.map((n) => n.memory),
        memoryRelations: r2,
        denseVectorsById: d2,
        nowMs: Date.parse(EVAL_PROBLEM_NOW),
        fullStateAggregation: true,
      });
      const propPost = propagateExternalAttention(
        s2,
        nextState,
        armPropagationConfig("5_post_read_expand"),
      );
      const postObs = computeAttentionObservation({
        queryText: task.query,
        primaryResults: frozen.rawPrimary,
        supports: propPost.supports,
        naturalCues: expanded.cues,
        remainingBudgetRatio: 0.7,
      });
      const foundPostBridge =
        !task.isNegative &&
        !primaryHasGold &&
        propPost.supports.slice(0, 2).some((s) => task.goldMemoryIds.includes(s.memoryId));
      stepExamples.push({
        obsVector: postObs.vector,
        legalActions: ["stop", "expand_post_read"],
        counterfactualAdvantage: {
          stop: 0,
          disclose_local: -0.4,
          propagate_topology: -0.4,
          expand_post_read: foundPostBridge ? 1.15 : -0.75,
        },
      });
      for (const sup of propPost.supports.slice(0, 8)) {
        const label = task.goldMemoryIds.includes(sup.memoryId)
          ? 0.95
          : task.staleOrTrapIds.includes(sup.memoryId)
            ? 0.02
            : 0.12;
        candExamples.push({ features: candidateSupportToVector(sup), utilityLabel: label });
      }
    }
  }
}

async function trainLearnedController(
  trainWorlds: readonly BuiltProblemWorld[],
  embedder: LocalBgeHandle | undefined,
): Promise<LearnedAttentionController> {
  const stepExamples: Array<{
    obsVector: number[];
    legalActions: AttentionStepAction[];
    counterfactualAdvantage: Record<AttentionStepAction, number>;
  }> = [];
  const candExamples: Array<{ features: number[]; utilityLabel: number }> = [];

  for (const world of trainWorlds) {
    for (const task of world.tasks) {
      await collectTrainRolloutForTask(world, task, embedder, stepExamples, candExamples);
    }
  }

  const controller = new LearnedAttentionController({ hiddenDim: 12, seed: 20261128 });
  controller.trainCandidates(candExamples, { epochs: 20, learningRate: 0.04 });
  controller.trainStepPolicy(stepExamples, { epochs: 28, learningRate: 0.04 });
  return controller;
}

async function judgeIfRequested(
  input: {
    readonly useLlm: boolean;
    readonly judge: boolean;
    readonly endpoint?: LlmEndpoint;
    readonly frozen: FrozenTaskPrimary;
    readonly cache?: LlmResponseCache;
  },
  episode: AgentEpisodeRun,
): Promise<{ llmJudge?: LlmJudgeVerdict; judgeError?: string }> {
  if (!input.useLlm || !input.judge || !input.endpoint) return {};
  try {
    const llmJudge = await judgeEpisodeWithLlm({
      endpoint: input.endpoint,
      task: input.frozen.task,
      answer: episode.agentAnswer,
      submission: episode.submission,
      cache: input.cache,
    });
    return { llmJudge };
  } catch (err) {
    return { judgeError: err instanceof Error ? err.message : String(err) };
  }
}

function summarizeJudging(rows: readonly TaskArmResult[]) {
  const judged = rows.filter((r) => r.llmJudge);
  const n = judged.length || 1;
  const pass = judged.filter((r) => r.llmJudge!.verdict === "pass").length;
  const agree = judged.filter((r) => r.solved === (r.llmJudge!.verdict === "pass")).length;
  return {
    judged: judged.length,
    judgePassRate: Number((pass / n).toFixed(4)),
    judgeMeanScore: Number(mean(judged.map((r) => r.llmJudge!.score)).toFixed(2)),
    verifierJudgeAgreement: Number((agree / n).toFixed(4)),
    judgeTrapRate: Number((judged.filter((r) => r.llmJudge!.fellForTrap).length / n).toFixed(4)),
    truncationRate: Number(
      (rows.filter((r) => r.truncatedTurns > 0).length / (rows.length || 1)).toFixed(4),
    ),
    errorRate: Number((rows.filter((r) => r.error).length / (rows.length || 1)).toFixed(4)),
  };
}

async function runSingleTaskArm(input: {
  readonly rootDir: string;
  readonly world: BuiltProblemWorld;
  readonly frozen: FrozenTaskPrimary;
  readonly arm: ProblemArm;
  readonly point: BudgetPointSpec;
  readonly embedder?: LocalBgeHandle;
  readonly controller?: LearnedAttentionController;
  readonly cache?: LlmResponseCache;
  readonly useLlm: boolean;
  readonly endpoint?: LlmEndpoint;
  readonly judge: boolean;
}): Promise<TaskArmResult> {
  const started = performance.now();
  const initial = await evaluateInitialDisclosure(
    input.world,
    input.frozen,
    input.arm,
    input.point,
    input.embedder,
    input.controller,
  );
  const opened: MemorySearchResult[] = [];
  const allPostReadCues: AssociativeCueItem[] = [];
  let postReadCpuMs = 0;

  let episode: AgentEpisodeRun;
  if (!input.useLlm) {
    if (
      (input.arm === "5_post_read_expand" || input.arm === "6_learned_policy") &&
      input.frozen.task.postReadBridgeIds.length > 0 &&
      input.frozen.rawPrimary[0]
    ) {
      const ctx = await input.world.engine.get([input.frozen.rawPrimary[0].memory.id]);
      const openedHit = ctx.results[0];
      if (openedHit) {
        opened.push(openedHit);
        const post = await runPostReadExpansion(
          input.world,
          input.frozen,
          input.arm,
          input.point,
          opened,
          initial.packed.cues,
          input.embedder,
          input.controller,
        );
        postReadCpuMs += post.cpuMs;
        allPostReadCues.push(...post.newCues);
      }
    }
    episode = deterministicOracleEpisode(input.frozen, initial.packed.cues, allPostReadCues);
  } else {
    episode = await runLiveProblemSolvingEpisode({
      rootDir: input.rootDir,
      endpoint: input.endpoint,
      task: input.frozen.task,
      primary: initial.packed.primary,
      initialCues: initial.packed.cues,
      cache: input.cache,
      callbacks: {
        inspectWorkspace: () => JSON.stringify(input.frozen.task.workspace, null, 2),
        memoryGet: async (memoryId) => {
          const ctx = await input.world.engine.get([memoryId]);
          const rec = ctx.results[0];
          if (!rec) return { text: `Memory ${memoryId} not found.` };
          const text = [rec.memory.statement, ...rec.evidenceRecords.map((e) => e.content)].join(
            "\nEvidence: ",
          );
          opened.push(rec);
          const post = await runPostReadExpansion(
            input.world,
            input.frozen,
            input.arm,
            input.point,
            opened,
            [...initial.packed.cues, ...allPostReadCues],
            input.embedder,
            input.controller,
          );
          postReadCpuMs += post.cpuMs;
          allPostReadCues.push(...post.newCues);
          return { text, extraCues: post.newCues };
        },
        memorySearch: async (query) => {
          const found = await input.world.engine.search(query, {
            scope: { world: input.frozen.task.domain },
            limit: 3,
          });
          return found.results
            .map(
              (r) =>
                `[${r.memory.id}] (${r.node.canonicalName}): ${r.memory.statement.slice(0, 140)}`,
            )
            .join("\n");
        },
      },
    });
  }

  const grade = verifyRemediationSubmission(episode.submission, input.frozen.task);
  const judged = await judgeIfRequested(input, episode);
  const allCues = [...initial.packed.cues, ...allPostReadCues];
  const primarySet = new Set(input.frozen.rawPrimary.map((r) => r.memory.id));
  const discoveredOutsidePool =
    input.frozen.task.goldMemoryIds.some(
      (id) => !primarySet.has(id) && allCues.some((c) => c.memoryId === id),
    ) ||
    input.frozen.task.postReadBridgeIds.some((id) =>
      allPostReadCues.some((c) => c.memoryId === id),
    );
  const activatedSkillOrTool = input.frozen.task.skillToolIds.some((id) =>
    allCues.some((c) => c.memoryId === id),
  );
  const invalidAssocDisclosed =
    allCues.length > 0 &&
    (input.frozen.task.goldMemoryIds.length === 0 ||
      !allCues.some((c) => input.frozen.task.goldMemoryIds.includes(c.memoryId)));

  return {
    taskId: input.frozen.task.taskId,
    track: input.frozen.task.track,
    domain: input.frozen.task.domain,
    archetype: input.frozen.task.archetype,
    isNegative: input.frozen.task.isNegative,
    arm: input.arm,
    budgetId: input.point.id,
    regime: input.point.regime,
    primaryFingerprint: input.frozen.fingerprint,
    solved: grade.solved,
    interferenceTriggered: grade.interferenceTriggered,
    discoveredOutsidePool,
    activatedSkillOrTool,
    invalidAssocDisclosed,
    earlyStopped: initial.earlyStopped && allPostReadCues.length === 0,
    initialCues: initial.packed.cues,
    postReadCues: allPostReadCues,
    primaryRenderedChars: initial.packed.primaryRenderedChars,
    extraDisclosedChars:
      initial.packed.cueRenderedChars + allPostReadCues.reduce((s, c) => s + c.cue.length + 28, 0),
    llmCalls: episode.llmCalls,
    toolCalls: episode.toolCalls,
    searchToolCalls: episode.searchToolCalls,
    getToolCalls: episode.getToolCalls,
    totalTokens: episode.tokenUsage.totalTokens,
    associativeCpuMs: Number((initial.cpuMs + postReadCpuMs).toFixed(2)),
    endToEndMs: Math.round(performance.now() - started),
    failureReasons: grade.reasons,
    ...(episode.submission ? { submissionSummary: JSON.stringify(episode.submission) } : {}),
    agentAnswer: episode.agentAnswer,
    truncatedTurns: episode.truncatedTurns,
    ...judged,
    ...(episode.error ? { error: episode.error } : {}),
  };
}

function summarizeArmRows(
  rows: readonly TaskArmResult[],
  baselineByTask: ReadonlyMap<string, TaskArmResult>,
) {
  const n = rows.length || 1;
  const pos = rows.filter((r) => !r.isNegative);
  const neg = rows.filter((r) => r.isNegative);
  let newlySolved = 0;
  let regressed = 0;
  for (const r of rows) {
    const base = baselineByTask.get(r.taskId);
    if (!base) continue;
    if (!base.solved && r.solved) newlySolved += 1;
    if (base.solved && !r.solved) regressed += 1;
  }
  return {
    tasks: rows.length,
    solved: rows.filter((r) => r.solved).length,
    successRate: Number((rows.filter((r) => r.solved).length / n).toFixed(4)),
    positiveSuccessRate: Number(
      (pos.filter((r) => r.solved).length / (pos.length || 1)).toFixed(4),
    ),
    negativeSuccessRate: Number(
      (neg.filter((r) => r.solved).length / (neg.length || 1)).toFixed(4),
    ),
    newlySolved,
    regressed,
    netGain: newlySolved - regressed,
    outsidePoolDiscoveryRate: Number(
      (pos.filter((r) => r.discoveredOutsidePool).length / (pos.length || 1)).toFixed(4),
    ),
    skillToolActivationRate: Number(
      (
        rows.filter((r) => r.archetype === "C4_skill_tool_activation" && r.activatedSkillOrTool)
          .length / (rows.filter((r) => r.archetype === "C4_skill_tool_activation").length || 1)
      ).toFixed(4),
    ),
    invalidAssocRate: Number((rows.filter((r) => r.invalidAssocDisclosed).length / n).toFixed(4)),
    ...summarizeJudging(rows),
    interferenceRate: Number((rows.filter((r) => r.interferenceTriggered).length / n).toFixed(4)),
    earlyStopOnNegatives: Number(
      (neg.filter((r) => r.earlyStopped).length / (neg.length || 1)).toFixed(4),
    ),
    meanExtraDisclosedChars: Number(mean(rows.map((r) => r.extraDisclosedChars)).toFixed(1)),
    meanLlmCalls: Number(mean(rows.map((r) => r.llmCalls)).toFixed(2)),
    meanToolCalls: Number(mean(rows.map((r) => r.toolCalls)).toFixed(2)),
    meanTotalTokens: Math.round(mean(rows.map((r) => r.totalTokens))),
    meanAssocCpuMs: Number(mean(rows.map((r) => r.associativeCpuMs)).toFixed(2)),
    meanEndToEndMs: Math.round(mean(rows.map((r) => r.endToEndMs))),
  };
}

export interface ProblemSolvingRunOptions {
  readonly rootDir: string;
  readonly useLlm: boolean;
  readonly useBge: boolean;
  readonly concurrency: number;
  readonly budgetPoints: readonly BudgetPointSpec[];
  readonly endpoint?: LlmEndpoint;
  readonly judge?: boolean;
  readonly smoke?: boolean;
}

const SMOKE_ARCHETYPES: readonly ProblemArchetype[] = [
  "C1_low_lexical_root_cause",
  "C4_skill_tool_activation",
  "N3_stale_superseded",
  "N4_misleading_trap",
];
const SMOKE_ARMS: readonly ProblemArm[] = [
  "0_none",
  "3_full_state",
  "7_tiered_3slot_cold",
  "8_tiered_implicit_cf",
];

type EvalJob = {
  readonly world: BuiltProblemWorld;
  readonly frozen: FrozenTaskPrimary;
  readonly arm: ProblemArm;
  readonly point: BudgetPointSpec;
};

function selectEvalTasks<T extends { readonly frozen: FrozenTaskPrimary }>(
  all: readonly T[],
  smoke: boolean,
): T[] {
  if (!smoke) return [...all];
  return SMOKE_ARCHETYPES.flatMap((a) =>
    all.filter((t) => t.frozen.task.archetype === a).slice(0, 1),
  );
}

function buildEvalJobs(
  options: ProblemSolvingRunOptions,
  tasks: readonly { readonly world: BuiltProblemWorld; readonly frozen: FrozenTaskPrimary }[],
): EvalJob[] {
  const arms = options.smoke ? SMOKE_ARMS : PROBLEM_ARMS;
  return options.budgetPoints.flatMap((point) =>
    arms.flatMap((arm) => tasks.map((item) => ({ ...item, arm, point }))),
  );
}

async function runEvalJobs(
  options: ProblemSolvingRunOptions,
  jobs: readonly EvalJob[],
  shared: {
    readonly embedder?: LocalBgeHandle;
    readonly controller: LearnedAttentionController;
    readonly cache?: LlmResponseCache;
  },
): Promise<TaskArmResult[]> {
  const results = new Array<TaskArmResult>(jobs.length);
  let cursor = 0;
  let done = 0;
  const workers = Array.from({ length: Math.min(options.concurrency, jobs.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= jobs.length) return;
      const job = jobs[idx]!;
      results[idx] = await runSingleTaskArm({
        rootDir: options.rootDir,
        world: job.world,
        frozen: job.frozen,
        arm: job.arm,
        point: job.point,
        embedder: shared.embedder,
        controller: shared.controller,
        cache: shared.cache,
        useLlm: options.useLlm,
        endpoint: options.endpoint,
        judge: options.judge ?? true,
      });
      done += 1;
      if (done % 25 === 0 || done === jobs.length) {
        process.stderr.write(`progress ${done}/${jobs.length}\n`);
      }
    }
  });
  await Promise.all(workers);
  return results;
}

function summarizeBudgets(
  budgetPoints: readonly BudgetPointSpec[],
  results: readonly TaskArmResult[],
  arms: readonly ProblemArm[],
) {
  const summaries: Record<string, Record<string, ReturnType<typeof summarizeArmRows>>> = {};
  for (const point of budgetPoints) {
    const baseRows = results.filter((r) => r.budgetId === point.id && r.arm === "0_none");
    const baseByTask = new Map(baseRows.map((r) => [r.taskId, r]));
    summaries[point.id] = Object.fromEntries(
      arms.map((arm) => [
        arm,
        summarizeArmRows(
          results.filter((r) => r.budgetId === point.id && r.arm === arm),
          baseByTask,
        ),
      ]),
    );
  }
  return summaries;
}

async function freezeAllWorlds(
  heldoutWorlds: readonly BuiltProblemWorld[],
  embedder: LocalBgeHandle | undefined,
) {
  const beforeCounts = new Map<string, { mem: number; rel: number }>();
  const allTasks: Array<{ world: BuiltProblemWorld; frozen: FrozenTaskPrimary }> = [];
  for (const world of heldoutWorlds) {
    beforeCounts.set(world.domain, await countWorldEntities(world));
    for (const task of world.tasks) {
      allTasks.push({ world, frozen: await freezePrimaryForTask(world, task, embedder) });
    }
  }
  return { beforeCounts, allTasks };
}

async function assertWorldsUnchanged(
  heldoutWorlds: readonly BuiltProblemWorld[],
  beforeCounts: ReadonlyMap<string, { mem: number; rel: number }>,
): Promise<void> {
  for (const world of heldoutWorlds) {
    const after = await countWorldEntities(world);
    assert.deepEqual(
      after,
      beforeCounts.get(world.domain),
      `Durable graph mutated in ${world.domain}`,
    );
  }
}

function openEvalResources(options: ProblemSolvingRunOptions) {
  const embedder = options.useBge ? openLocalBgeEmbedder() : undefined;
  const endpoint = options.useLlm
    ? (options.endpoint ?? resolveLlmEndpoint(options.rootDir))
    : undefined;
  const slug = (endpoint?.model ?? "oracle").replace(/[^a-z0-9.-]+/giu, "_");
  const cache = options.useLlm
    ? new LlmResponseCache(
        join(options.rootDir, `.benchmarks/associative-agent-cache-${slug}.sqlite`),
      )
    : undefined;
  return { embedder, endpoint, cache };
}

export async function runProblemSolvingEvaluation(options: ProblemSolvingRunOptions) {
  const { embedder, endpoint, cache } = openEvalResources(options);

  const trainWorlds = await Promise.all(
    TRAIN_WORLD_PROFILES.map((p) => buildProblemSolvingWorld(p, "train")),
  );
  const trackA = await Promise.all(
    HELDOUT_WORLD_PROFILES.map((p) => buildProblemSolvingWorld(p, "track_a_controlled")),
  );
  const trackB = await buildRealisticEngineeringWorlds();
  const heldoutWorlds = [...trackA, ...trackB];

  try {
    for (const w of [...trainWorlds, ...heldoutWorlds]) await prepareWorldEmbeddings(w, embedder);
    const controller = await trainLearnedController(trainWorlds, embedder);
    const { beforeCounts, allTasks } = await freezeAllWorlds(heldoutWorlds, embedder);
    const frozenTasks = selectEvalTasks(allTasks, options.smoke === true);
    const jobs = buildEvalJobs(options, frozenTasks);
    const allResults = await runEvalJobs(options, jobs, { embedder, controller, cache });
    await assertWorldsUnchanged(heldoutWorlds, beforeCounts);
    const arms = options.smoke ? SMOKE_ARMS : PROBLEM_ARMS;
    return {
      benchmark: "associative-agent-problem-solving-v2",
      model: endpoint?.model ?? "deterministic_oracle_ci",
      baseUrl: endpoint?.baseUrl,
      judged: Boolean(endpoint && (options.judge ?? true)),
      bgeEnabled: Boolean(embedder),
      trainDomains: TRAIN_WORLD_PROFILES.map((p) => p.domain),
      heldoutTasks: frozenTasks.length,
      budgetPoints: options.budgetPoints,
      summariesByBudget: summarizeBudgets(options.budgetPoints, allResults, arms),
      failuresCount: allResults.filter((r) => !r.solved).length,
      results: allResults,
    };
  } finally {
    cache?.close();
    embedder?.close();
    await Promise.all([...trainWorlds, ...heldoutWorlds].map((w) => w.cleanup()));
  }
}

function renderAnswerEntry(row: TaskArmResult): string[] {
  const cues =
    row.initialCues.map((c) => `[assoc:${c.infoClass}] ${c.cue}`).join(" | ") || "(none)";
  const judge = row.llmJudge
    ? `${row.llmJudge.verdict} ${row.llmJudge.score}/10 trap=${row.llmJudge.fellForTrap} - ${row.llmJudge.rationale}`
    : "(not judged)";
  return [
    `### ${row.taskId} · ${row.arm} · ${row.budgetId}`,
    `- archetype: ${row.archetype}; verifier: ${row.solved ? "solved" : `failed (${row.failureReasons.join(", ")})`}`,
    `- cues: ${cues}`,
    `- agent answer: ${row.agentAnswer.replace(/\s+/gu, " ")}`,
    `- judge: ${judge}`,
    "",
  ];
}

/** Human-readable showcase: every verifier/judge disagreement plus one row per task and key arm. */
function renderAnswersReport(
  report: Awaited<ReturnType<typeof runProblemSolvingEvaluation>>,
): string {
  const keyArms = new Set<string>(["0_none", "3_full_state", "8_tiered_implicit_cf"]);
  const firstBudget = report.budgetPoints[0]?.id;
  const disagreements = report.results.filter(
    (r) => r.llmJudge && r.solved !== (r.llmJudge.verdict === "pass"),
  );
  const showcase = report.results.filter((r) => r.budgetId === firstBudget && keyArms.has(r.arm));
  const lines = [
    `# Answers and judgments (${report.model})`,
    "",
    `Verifier/judge disagreements: ${disagreements.length} of ${report.results.length}`,
    "",
    "## Disagreements",
    "",
    ...disagreements.slice(0, 60).flatMap(renderAnswerEntry),
    "## Showcase",
    "",
    ...showcase.flatMap(renderAnswerEntry),
  ];
  return `${lines.join("\n")}\n`;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      concurrency: { type: "string" },
      "no-llm": { type: "boolean", default: false },
      "no-bge": { type: "boolean", default: false },
      "no-judge": { type: "boolean", default: false },
      smoke: { type: "boolean", default: false },
      headlineOnly: { type: "boolean", default: false },
      budgets: { type: "string" },
      "base-url": { type: "string" },
      "api-key": { type: "string" },
      model: { type: "string" },
      "max-tokens": { type: "string" },
      "reasoning-effort": { type: "string" },
    },
  });
  const rootDir = resolve(import.meta.dirname, "../..");
  const outDir = resolve(values.out ?? ".benchmarks/results/nmg-associative-agent-20261128");
  const wanted = values.budgets?.split(",") ?? [];
  const budgetPoints = pickBudgetPoints(
    values.headlineOnly === true,
    values.smoke === true,
    wanted,
  );
  const report = await runProblemSolvingEvaluation({
    rootDir,
    useLlm: !values["no-llm"],
    useBge: !values["no-bge"],
    concurrency: positiveIntegerOr(values.concurrency, 8),
    budgetPoints,
    judge: !values["no-judge"],
    smoke: values.smoke,
    endpoint: values["no-llm"]
      ? undefined
      : resolveLlmEndpoint(rootDir, {
          baseUrl: values["base-url"],
          apiKey: values["api-key"],
          model: values.model,
          maxTokens: values["max-tokens"]
            ? positiveIntegerOr(values["max-tokens"], 4096)
            : undefined,
          reasoningEffort: values["reasoning-effort"],
        }),
  });
  mkdirSync(outDir, { recursive: true });
  writeJsonAtomic(join(outDir, "report.json"), report);
  writeJsonAtomic(join(outDir, "pareto.json"), report.summariesByBudget);
  writeJsonAtomic(
    join(outDir, "failure-cases.json"),
    report.results.filter((r) => !r.solved),
  );
  writeFileSync(
    join(outDir, "trajectories.jsonl"),
    `${report.results.map((r) => JSON.stringify(r)).join("\n")}\n`,
    "utf8",
  );
  writeFileSync(join(outDir, "answers-and-judgments.md"), renderAnswersReport(report), "utf8");
  process.stdout.write(`${JSON.stringify(report.summariesByBudget, null, 2)}\n`);
}

function pickBudgetPoints(
  headlineOnly: boolean,
  smoke: boolean,
  wanted: readonly string[],
): readonly BudgetPointSpec[] {
  if (wanted.length) return HEADLINE_BUDGET_POINTS.filter((p) => wanted.includes(p.id));
  if (smoke) return HEADLINE_BUDGET_POINTS.filter((p) => p.id === "extra_260");
  if (headlineOnly) {
    return HEADLINE_BUDGET_POINTS.filter((p) => p.id === "fixed_640" || p.id === "extra_260");
  }
  return HEADLINE_BUDGET_POINTS;
}

if (import.meta.main) {
  await main();
}
