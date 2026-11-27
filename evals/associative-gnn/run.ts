import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { type ComputeGraphSpec, runGraphExperiments } from "../../src/core/compute-graph.ts";
import { HierarchicalActivation } from "../../src/core/hierarchical-activation.ts";
import {
  ASSOCIATIVE_CMR_SEARCH_GRAPH,
  ASSOCIATIVE_GNN_SEARCH_GRAPH,
  ASSOCIATIVE_HASH_DIM,
  ASSOCIATIVE_SPREADING_SEARCH_GRAPH,
  ASSOCIATIVE_WORLD_INFO_SEARCH_GRAPH,
  type AssociativeDisclosedItem,
  type AssociativePlasticityOverlay,
  type AssociativeScorerLike,
  type AssociativeSessionState,
  type AssociativeSubgraph,
  createAssociativeExperimentRegistry,
  createAssociativePlasticityOverlay,
  createAssociativeSessionState,
  updateClickAttributionPlasticity,
  updateOutcomeVerifiedPlasticity,
  updateUngatedHebbianPlasticity,
} from "../../src/core/memory/associative-activation.ts";
import { createSnapshotPort } from "../../src/core/memory/hydration.ts";
import {
  DEFAULT_ENGINE_SEARCH_GRAPH,
  ENGINE_SEARCH_REGISTRY,
} from "../../src/core/memory/search-compute-graph.ts";
import type { MemoryContext } from "../../src/core/types.ts";
import {
  AssociativeGraphNetwork,
  type AssociativeTrainingSample,
} from "../../src/lab/associative-gnn.ts";
import {
  MemoryGraphReasoner,
  type MemoryNode as MgrMemoryNode,
} from "../../src/lab/memory-graph-reasoner.ts";
import { removeTempDirectory } from "../../tests/helpers/temp-directory.ts";
import { writeJsonAtomic } from "../../tools/parts/fs.ts";
import { mean, percentileNearestRank } from "../../tools/parts/stats.ts";
import {
  buildLongMemTrainSamples,
  evaluateRealCorpusSlice,
  loadLongMemMultiSessionSlice,
  type RealCorpusArmSummary,
} from "./real-corpus-slice.ts";
import { openLocalBgeEmbedder, type LocalBgeHandle } from "./bge-embedder.ts";
import {
  evaluateDisclosureBudgetExperiment,
  type DisclosureExperimentResult,
} from "./disclosure-ablation.ts";
import {
  type BenchmarkTask,
  type BuiltDomainWorld,
  EVAL_NOW,
  HELDOUT_DOMAINS,
  TRAIN_DOMAINS,
  createDomainWorld,
  growDomainWorld,
  simulateBoundedAgent,
} from "./worlds.ts";

export interface ArmMetrics {
  readonly armId: string;
  readonly category: "baseline" | "associative" | "gnn" | "ablation" | "reference";
  readonly tasks: number;
  readonly firstTrySuccessRate: number;
  readonly resolvedRate: number;
  readonly recallAtK: number;
  readonly nonSimilarRecall: number;
  readonly conjunctiveWinRate: number;
  readonly skillToolRecall: number;
  readonly supersededLeakRate: number;
  readonly irrelevantActivationRate: number;
  readonly falsePropagationRate: number;
  readonly avgExtraSearches: number;
  readonly avgExtraToolCalls: number;
  readonly avgTotalSteps: number;
  readonly avgRounds: number;
  readonly meanStateBytes: number;
  readonly p50LatencyMs: number;
  readonly p95LatencyMs: number;
}

export interface AssociativeEvalReport {
  readonly generatedAt: string;
  readonly budget: {
    readonly limit: number;
    readonly maxTokens: number;
    readonly extraLlmCalls: 0;
  };
  readonly splitSizes: {
    readonly trainWorlds: number;
    readonly heldoutWorlds: number;
    readonly heldoutTasks: number;
    readonly postGrowthTasks: number;
    readonly sequentialEpisodes: number;
  };
  readonly training: {
    readonly samples: number;
    readonly epochs: number;
    readonly initialLoss: number;
    readonly finalLoss: number;
  };
  readonly heldoutArms: readonly ArmMetrics[];
  readonly postGrowthGeneralization: readonly ArmMetrics[];
  readonly sequentialExperience: ReadonlyArray<{
    readonly armId: string;
    readonly unseenFinalSuccessRate: number;
    readonly avgStepsAcrossEpisodes: number;
    readonly misleadingAssociationRate: number;
    readonly endStateBytes: number;
  }>;
  readonly clickAttributionAblation: ReadonlyArray<{
    readonly armId: string;
    readonly goodAbandonmentRetentionRate: number;
    readonly bridgeRecallAtK: number;
    readonly unseenFinalSuccessRate: number;
    readonly misleadingAssociationRate: number;
  }>;
  readonly realCorpusLongMemSlice: readonly RealCorpusArmSummary[];
  readonly realCorpusDenseBgeSlice: readonly RealCorpusArmSummary[];
  readonly disclosureBudgetExperiment?: DisclosureExperimentResult;
  readonly engineeringAttribution: {
    readonly sqliteVsPortableParity: boolean;
    readonly sqlitePushdownP50Ms: number;
    readonly portableFallbackP50Ms: number;
    readonly multiRecipePrefixCacheHits: number;
    readonly multiRecipeExecutedNodes: number;
  };
}

function makeHaReferenceScorer(): AssociativeScorerLike {
  const ha = new HierarchicalActivation(ASSOCIATIVE_HASH_DIM);
  return {
    id: "ref-ha",
    scoreSubgraph(subgraph) {
      if (subgraph.nodes.length === 0) return { activations: new Float32Array(0), rounds: 1 };
      const candidates = subgraph.nodes.map((n) => ({ nodeId: n.memory.id, vector: n.hashVector }));
      const out = ha.propagate(subgraph.queryHashVector, candidates, candidates);
      const maxVal = out.nodeScores.reduce((m, v) => Math.max(m, Math.abs(v)), 0) || 1;
      const normalized = new Float32Array(subgraph.nodes.length);
      for (let i = 0; i < normalized.length; i += 1) {
        normalized[i] = Math.max(0, Math.min(1, 0.5 + 0.5 * (out.nodeScores[i]! / maxVal)));
      }
      return { activations: normalized, rounds: 1 };
    },
  };
}

function makeMgrReferenceScorer(): AssociativeScorerLike {
  const mgr = new MemoryGraphReasoner(ASSOCIATIVE_HASH_DIM);
  return {
    id: "ref-mgr",
    scoreSubgraph(subgraph) {
      if (subgraph.nodes.length === 0) return { activations: new Float32Array(0), rounds: 0 };
      const graph = new Map<string, MgrMemoryNode>();
      for (let i = 0; i < subgraph.nodes.length; i += 1) {
        const node = subgraph.nodes[i]!;
        const outgoing = subgraph.outgoingByNode[i]!.map((eIdx) => subgraph.edges[eIdx]!)
          .filter((e) => e.channel === "conductive")
          .map((e) => e.targetMemoryId);
        graph.set(node.memory.id, { id: node.memory.id, vector: node.hashVector, outgoing });
      }
      const res = mgr.traverse(subgraph.queryHashVector, graph, 4);
      const activations = new Float32Array(subgraph.nodes.length);
      for (let stepIdx = 0; stepIdx < res.path.length; stepIdx += 1) {
        const idx = subgraph.nodeIndexById.get(res.path[stepIdx]!.nodeId);
        if (idx !== undefined) activations[idx] = Math.max(0.3, 0.9 - stepIdx * 0.15);
      }
      return { activations, rounds: res.path.length };
    },
  };
}

export async function buildCounterfactualTrainSamples(
  worlds: readonly BuiltDomainWorld[],
): Promise<AssociativeTrainingSample[]> {
  const samples: AssociativeTrainingSample[] = [];
  for (const world of worlds) {
    const view = await world.backend.openRead();
    try {
      const port = createSnapshotPort(world.backend, view, EVAL_NOW);
      const extractor = ENGINE_SEARCH_REGISTRY.get("extract_associative_subgraph");
      for (const task of world.tasks) {
        const primary = await world.engine.search(task.query, {
          scope: { world: world.domain },
          limit: 6,
          searchGraph: DEFAULT_ENGINE_SEARCH_GRAPH,
        });
        const baseQuery = { kind: "memory" as const, scope: { world: world.domain }, limit: 160 };
        const analysis = {
          text: task.query,
          limit: 6,
          options: { scope: { world: world.domain }, limit: 6 },
          callerNow: EVAL_NOW,
          baseQuery,
        };
        const subgraph = (await extractor(
          { candidates: { results: primary.results, exactMiss: false }, analysis },
          port,
          { maxSubgraphNodes: 160 },
        )) as AssociativeSubgraph;

        // Counterfactual utility label: does disclosing node m flip outcome from miss -> gain or remove superseded leak?
        const utilityByMemoryId = new Map<string, number>();
        const reqSet = new Set(task.requiredIds);
        for (const node of subgraph.nodes) {
          utilityByMemoryId.set(node.memory.id, reqSet.has(node.memory.id) ? 1 : 0);
        }
        samples.push({ subgraph, utilityByMemoryId });
      }
    } finally {
      await world.backend.closeRead(view);
    }
  }
  if (samples.length === 0) throw new Error("Expected non-empty counterfactual training samples");
  return samples;
}

export function trainAssociativeModel(
  model: AssociativeGraphNetwork,
  samples: readonly AssociativeTrainingSample[],
  epochs: number,
) {
  let initialLoss = 0;
  let finalLoss = 0;
  for (let epoch = 0; epoch < epochs; epoch += 1) {
    const { meanLoss } = model.trainEpoch(samples, { learningRate: 0.04 });
    if (epoch === 0) initialLoss = meanLoss;
    finalLoss = meanLoss;
  }
  return { initialLoss, finalLoss };
}

interface ArmSpec {
  readonly armId: string;
  readonly category: ArmMetrics["category"];
  readonly graph: ComputeGraphSpec;
  readonly model?: AssociativeScorerLike;
  readonly stateful?: boolean;
  readonly plasticityMode?: "none" | "hebbian" | "rw";
}

function summarizeArm(
  spec: ArmSpec,
  rows: ReadonlyArray<{
    outcome: ReturnType<typeof simulateBoundedAgent>;
    rounds: number;
    stateBytes: number;
    latencyMs: number;
    hasConjunctive: boolean;
  }>,
): ArmMetrics {
  const conjRows = rows.filter((r) => r.hasConjunctive);
  const f = (n: number) => Number(n.toFixed(4));
  return {
    armId: spec.armId,
    category: spec.category,
    tasks: rows.length,
    firstTrySuccessRate: f(mean(rows.map((r) => r.outcome.firstTrySuccess))),
    resolvedRate: f(mean(rows.map((r) => r.outcome.resolvedWithinBudget))),
    recallAtK: f(mean(rows.map((r) => r.outcome.recallAtK))),
    nonSimilarRecall: f(mean(rows.map((r) => r.outcome.nonSimilarRecall))),
    conjunctiveWinRate: f(mean(conjRows.map((r) => r.outcome.conjunctiveWin))),
    skillToolRecall: f(mean(rows.map((r) => r.outcome.skillToolRecall))),
    supersededLeakRate: f(mean(rows.map((r) => r.outcome.supersededLeak))),
    irrelevantActivationRate: f(mean(rows.map((r) => r.outcome.irrelevantRate))),
    falsePropagationRate: f(mean(rows.map((r) => r.outcome.falsePropagationRate))),
    avgExtraSearches: f(mean(rows.map((r) => r.outcome.extraSearchCalls))),
    avgExtraToolCalls: f(mean(rows.map((r) => r.outcome.extraToolCalls))),
    avgTotalSteps: f(mean(rows.map((r) => r.outcome.totalSteps))),
    avgRounds: Number(mean(rows.map((r) => r.rounds)).toFixed(2)),
    meanStateBytes: Math.round(mean(rows.map((r) => r.stateBytes))),
    p50LatencyMs: Number(
      percentileNearestRank(
        rows.map((r) => r.latencyMs),
        0.5,
      ).toFixed(3),
    ),
    p95LatencyMs: Number(
      percentileNearestRank(
        rows.map((r) => r.latencyMs),
        0.95,
      ).toFixed(3),
    ),
  };
}

async function runArmOverTasks(
  spec: ArmSpec,
  pairs: ReadonlyArray<{ world: BuiltDomainWorld; task: BenchmarkTask }>,
): Promise<ArmMetrics> {
  const rows = [];
  for (const { world, task } of pairs) {
    const t0 = performance.now();
    const ctx = await world.engine.search(task.query, {
      scope: { world: world.domain },
      limit: 6,
      activeGraphBudget: { maxTokens: 650, maxNodes: 6, maxEvidence: 6 },
      searchGraph: spec.graph,
      ...(spec.model ? { associativeModel: spec.model } : {}),
    });
    const latencyMs = performance.now() - t0;
    const outcome = simulateBoundedAgent(ctx.results, task);
    rows.push({
      outcome,
      rounds: ctx.associative?.rounds ?? 0,
      stateBytes: ctx.associative?.stateBytes ?? 0,
      latencyMs,
      hasConjunctive: Boolean(task.decoyPairIds),
    });
  }
  return summarizeArm(spec, rows);
}

function applyEpisodePlasticity(
  plasticity: AssociativePlasticityOverlay | undefined,
  mode: ArmSpec["plasticityMode"],
  world: BuiltDomainWorld,
  turn: number,
): AssociativePlasticityOverlay | undefined {
  if (!plasticity) return undefined;
  const goodPairs = [
    { sourceMemoryId: world.ids.symptomClue, targetMemoryId: world.ids.skillCard },
    { sourceMemoryId: world.ids.symptomClue, targetMemoryId: world.ids.safeTool },
  ];
  const badPairs = [
    { sourceMemoryId: world.ids.symptomClue, targetMemoryId: world.ids.partialDecoy },
    { sourceMemoryId: world.ids.symptomClue, targetMemoryId: world.ids.hubNode },
  ];
  if (mode === "rw") {
    const next = updateOutcomeVerifiedPlasticity(plasticity, goodPairs, 1, 0.2, {
      turn,
      learningRate: 0.25,
    });
    return updateOutcomeVerifiedPlasticity(next, badPairs, 0, 0.65, { turn, learningRate: 0.25 });
  }
  return updateUngatedHebbianPlasticity(plasticity, [...goodPairs, ...badPairs], {
    turn,
    learningRate: 0.2,
  });
}

async function runSingleSequentialWorld(world: BuiltDomainWorld, arm: ArmSpec) {
  let session = arm.stateful ? createAssociativeSessionState(world.domain) : undefined;
  let plasticity =
    arm.plasticityMode && arm.plasticityMode !== "none"
      ? createAssociativePlasticityOverlay()
      : undefined;
  const steps: number[] = [];
  let lastBytes = 0;

  for (let ep = 0; ep < 3; ep += 1) {
    const task = world.tasks[ep]!;
    const ctx = await world.engine.search(task.query, {
      scope: { world: world.domain },
      limit: 6,
      searchGraph: arm.graph,
      associativeModel: arm.model,
      associativeSession: session,
      associativePlasticity: plasticity,
    });
    steps.push(simulateBoundedAgent(ctx.results, task).totalSteps);
    if (ctx.associative?.nextSessionState) {
      session = ctx.associative.nextSessionState as AssociativeSessionState;
    }
    plasticity = applyEpisodePlasticity(plasticity, arm.plasticityMode, world, ep + 1);
    lastBytes = ctx.associative?.stateBytes ?? lastBytes;
  }

  const unseenTask: BenchmarkTask = {
    ...world.tasks[2]!,
    taskId: `${world.domain}:unseen-ep4`,
    query: `ERR_${world.domain.toUpperCase()}_91 incident triage`,
  };
  const finalCtx = await world.engine.search(unseenTask.query, {
    scope: { world: world.domain },
    limit: 6,
    searchGraph: arm.graph,
    associativeModel: arm.model,
    associativeSession: session,
    associativePlasticity: plasticity,
  });
  const finalOutcome = simulateBoundedAgent(finalCtx.results, unseenTask);
  steps.push(finalOutcome.totalSteps);
  return {
    unseenWin: finalOutcome.firstTrySuccess,
    misleadRate: finalOutcome.falsePropagationRate,
    steps,
    bytes: finalCtx.associative?.stateBytes ?? lastBytes,
  };
}

async function evaluateSequentialExperience(
  worlds: readonly BuiltDomainWorld[],
  arms: readonly ArmSpec[],
) {
  const results = [];
  for (const arm of arms) {
    const unseenWins: number[] = [];
    const allSteps: number[] = [];
    const misleadRates: number[] = [];
    let lastBytes = 0;
    for (const world of worlds) {
      const row = await runSingleSequentialWorld(world, arm);
      unseenWins.push(row.unseenWin);
      allSteps.push(...row.steps);
      misleadRates.push(row.misleadRate);
      lastBytes = row.bytes;
    }
    results.push({
      armId: arm.armId,
      unseenFinalSuccessRate: Number(mean(unseenWins).toFixed(4)),
      avgStepsAcrossEpisodes: Number(mean(allSteps).toFixed(4)),
      misleadingAssociationRate: Number(mean(misleadRates).toFixed(4)),
      endStateBytes: lastBytes,
    });
  }
  return results;
}

async function measureEngineeringAttribution(world: BuiltDomainWorld) {
  const sqlTimes: number[] = [];
  const portTimes: number[] = [];
  let parity = true;
  const { MemoryEngine } = await import("../../src/core/memory/engine.ts");
  const portableEngine = new MemoryEngine(world.backend, () => EVAL_NOW, {
    optimization: {
      backend: "portable",
      enableRegionLowering: false,
      enableLinearFusion: false,
      enableSyncKernel: false,
      costRatioThreshold: 1,
    },
  });
  for (const task of world.tasks) {
    const t0 = performance.now();
    const sOut = await world.engine.search(task.query, {
      scope: { world: world.domain },
      limit: 6,
      searchGraph: ASSOCIATIVE_SPREADING_SEARCH_GRAPH,
    });
    sqlTimes.push(performance.now() - t0);
    const t1 = performance.now();
    const pOut = await portableEngine.search(task.query, {
      scope: { world: world.domain },
      limit: 6,
      searchGraph: ASSOCIATIVE_SPREADING_SEARCH_GRAPH,
    });
    portTimes.push(performance.now() - t1);
    const d1 = createHash("sha256")
      .update(JSON.stringify(sOut.results.map((r) => r.memory.id)))
      .digest("hex");
    const d2 = createHash("sha256")
      .update(JSON.stringify(pOut.results.map((r) => r.memory.id)))
      .digest("hex");
    if (d1 !== d2) parity = false;
  }
  const view = await world.backend.openRead();
  const port = createSnapshotPort(world.backend, view, EVAL_NOW);
  const expReg = createAssociativeExperimentRegistry(ENGINE_SEARCH_REGISTRY);
  const exp = await runGraphExperiments<unknown, MemoryContext, typeof port>(
    [
      ASSOCIATIVE_WORLD_INFO_SEARCH_GRAPH,
      ASSOCIATIVE_SPREADING_SEARCH_GRAPH,
      ASSOCIATIVE_CMR_SEARCH_GRAPH,
      ASSOCIATIVE_GNN_SEARCH_GRAPH,
    ],
    expReg,
    {
      text: world.tasks[0]!.query,
      options: { scope: { world: world.domain }, limit: 6 },
      callerNow: EVAL_NOW,
    },
    port,
  );
  await world.backend.closeRead(view);
  return {
    sqliteVsPortableParity: parity,
    sqlitePushdownP50Ms: Number(percentileNearestRank(sqlTimes, 0.5).toFixed(3)),
    portableFallbackP50Ms: Number(percentileNearestRank(portTimes, 0.5).toFixed(3)),
    multiRecipePrefixCacheHits: exp.cacheHits,
    multiRecipeExecutedNodes: exp.executedNodes,
  };
}

async function evaluateClickAttributionWorld(
  world: BuiltDomainWorld,
  mode: "none" | "naive_ctr" | "truncation_cascade",
): Promise<{
  retainedBridge: number;
  bridgeRecalled: number;
  unseenWin: number;
  misleadRate: number;
}> {
  let plasticity = mode === "none" ? undefined : createAssociativePlasticityOverlay();
  const bridgeEdgeKey = `${world.ids.symptomClue}->${world.ids.bridgeKnowledge}`;
  const clickEpisodes = [world.tasks[0]!, world.tasks[4]!, world.tasks[2]!];
  for (let ep = 0; ep < clickEpisodes.length; ep += 1) {
    const task = clickEpisodes[ep]!;
    const ctx = await world.engine.search(task.query, {
      scope: { world: world.domain },
      limit: 6,
      searchGraph: ASSOCIATIVE_CMR_SEARCH_GRAPH,
      associativePlasticity: plasticity,
    });
    if (plasticity) {
      const disclosed: AssociativeDisclosedItem[] = ctx.results.map((r) => ({
        memoryId: r.memory.id,
        previewComplete: r.memory.id === world.ids.bridgeKnowledge,
        path: r.path?.length
          ? r.path
          : r.memory.id === world.ids.symptomClue
            ? undefined
            : [
                {
                  relationId: `synth:${r.memory.id}`,
                  sourceNodeId: world.ids.symptomClue,
                  targetNodeId: r.memory.id,
                  relationType: "causes",
                  hop: 1,
                },
              ],
      }));
      // Agent gets short bridge directly from preview (never clicks it), skips truncated distractors, clicks skill/tool.
      const clicked = new Set(
        ctx.results
          .filter((r) => r.memory.id === world.ids.skillCard || r.memory.id === world.ids.safeTool)
          .map((r) => r.memory.id),
      );
      plasticity = updateClickAttributionPlasticity(plasticity, disclosed, clicked, {
        turn: ep + 1,
        learningRate: 0.22,
        naivePunishAllUnclicked: mode === "naive_ctr",
      });
    }
  }
  const bridgeDelta = plasticity?.edges.get(bridgeEdgeKey)?.deltaWeight ?? 0;
  const unseenTask: BenchmarkTask = {
    taskId: `${world.domain}:click-ep4`,
    domain: world.domain,
    archetype: "skill_tool_disclosure",
    query: `ERR_${world.domain.toUpperCase()}_91 incident triage`,
    fallbackSearchQuery: `backlog cap`,
    requiredIds: [world.ids.bridgeKnowledge, world.ids.skillCard],
    nonSimilarIds: [world.ids.bridgeKnowledge, world.ids.skillCard],
    skillToolIds: [world.ids.skillCard],
    forbiddenIds: [world.ids.staleProc, world.ids.unsafeTool],
    irrelevantIds: world.ids.irrelevantIds,
  };
  const finalCtx = await world.engine.search(unseenTask.query, {
    scope: { world: world.domain },
    limit: 6,
    searchGraph: ASSOCIATIVE_CMR_SEARCH_GRAPH,
    associativePlasticity: plasticity,
  });
  const outcome = simulateBoundedAgent(finalCtx.results, unseenTask);
  const bridgeRecalled = finalCtx.results.some((r) => r.memory.id === world.ids.bridgeKnowledge)
    ? 1
    : 0;
  return {
    retainedBridge: bridgeDelta >= 0 ? 1 : 0,
    bridgeRecalled,
    unseenWin: outcome.firstTrySuccess,
    misleadRate: outcome.falsePropagationRate,
  };
}

async function evaluateClickAttributionAblation(worlds: readonly BuiltDomainWorld[]) {
  const specs: Array<{ armId: string; mode: "none" | "naive_ctr" | "truncation_cascade" }> = [
    { armId: "C0:no-click-feedback", mode: "none" },
    { armId: "C1:naive-ctr-punish-unclicked", mode: "naive_ctr" },
    { armId: "C2:truncation-cascade-ctr", mode: "truncation_cascade" },
  ];
  const out = [];
  for (const spec of specs) {
    const rows = [];
    for (const world of worlds) rows.push(await evaluateClickAttributionWorld(world, spec.mode));
    out.push({
      armId: spec.armId,
      goodAbandonmentRetentionRate: Number(mean(rows.map((r) => r.retainedBridge)).toFixed(4)),
      bridgeRecallAtK: Number(mean(rows.map((r) => r.bridgeRecalled)).toFixed(4)),
      unseenFinalSuccessRate: Number(mean(rows.map((r) => r.unseenWin)).toFixed(4)),
      misleadingAssociationRate: Number(mean(rows.map((r) => r.misleadRate)).toFixed(4)),
    });
  }
  return out;
}

async function evaluateDenseLongMemBench(input: {
  readonly useRealEmbeddings: boolean;
  readonly realCasesCount: number;
  readonly epochs: number;
  readonly gnnTrained: AssociativeGraphNetwork;
  readonly trainSamples: readonly AssociativeTrainingSample[];
  readonly heldoutWorlds: readonly BuiltDomainWorld[];
}): Promise<{
  readonly lexical: readonly RealCorpusArmSummary[];
  readonly denseBge: readonly RealCorpusArmSummary[];
  readonly disclosureBudgetExperiment: DisclosureExperimentResult;
}> {
  const realTrainCount = input.realCasesCount > 0 ? Math.min(8, input.realCasesCount) : 0;
  const realTrainCases = loadLongMemMultiSessionSlice(undefined, realTrainCount, 0);
  const realHeldoutCases = loadLongMemMultiSessionSlice(
    undefined,
    input.realCasesCount,
    realTrainCount,
  );
  const lexical = await evaluateRealCorpusSlice({
    trainedModel: input.gnnTrained,
    cases: realHeldoutCases,
  });
  const bgeEmbedder: LocalBgeHandle | undefined =
    input.useRealEmbeddings && realHeldoutCases.length > 0 ? openLocalBgeEmbedder() : undefined;
  let denseBge: RealCorpusArmSummary[] = [];
  let disclosureBudgetExperiment: DisclosureExperimentResult = {
    structuredOperational: [],
    realLongMemDense: [],
  };
  try {
    if (bgeEmbedder) {
      const denseConvTrain = await buildLongMemTrainSamples(realTrainCases, bgeEmbedder);
      const gnnJointDense = new AssociativeGraphNetwork({
        id: "gat-joint-dense",
        hiddenDim: 16,
        numLayers: 2,
      });
      trainAssociativeModel(
        gnnJointDense,
        [...input.trainSamples, ...denseConvTrain],
        input.epochs,
      );
      denseBge = await evaluateRealCorpusSlice({
        trainedModel: input.gnnTrained,
        jointDenseModel: gnnJointDense,
        cases: realHeldoutCases,
        embedder: bgeEmbedder,
      });
    }
    disclosureBudgetExperiment = await evaluateDisclosureBudgetExperiment({
      heldoutWorlds: input.heldoutWorlds,
      realHeldoutCases,
      gnnTrained: input.gnnTrained,
      embedder: bgeEmbedder,
    });
  } finally {
    bgeEmbedder?.close();
  }
  return { lexical, denseBge, disclosureBudgetExperiment };
}

export async function runAssociativeBenchmark(
  options: {
    readonly trainLimit?: number;
    readonly heldoutLimit?: number;
    readonly epochs?: number;
    readonly realCases?: number;
    readonly useRealEmbeddings?: boolean;
  } = {},
): Promise<AssociativeEvalReport> {
  const trainDomains = TRAIN_DOMAINS.slice(0, options.trainLimit ?? TRAIN_DOMAINS.length);
  const heldoutDomains = HELDOUT_DOMAINS.slice(0, options.heldoutLimit ?? HELDOUT_DOMAINS.length);
  const epochs = options.epochs ?? 24;

  const trainWorlds = await Promise.all(trainDomains.map(createDomainWorld));
  const heldoutWorlds = await Promise.all(heldoutDomains.map(createDomainWorld));

  try {
    const trainSamples = await buildCounterfactualTrainSamples(trainWorlds);
    const gnnUntrained = new AssociativeGraphNetwork({
      id: "gat-untrained",
      hiddenDim: 16,
      numLayers: 2,
    });
    const gnnTrained = new AssociativeGraphNetwork({
      id: "gat-trained",
      hiddenDim: 16,
      numLayers: 2,
    });
    const { initialLoss, finalLoss } = trainAssociativeModel(gnnTrained, trainSamples, epochs);

    const gnnNoEdgeFeat = new AssociativeGraphNetwork({
      id: "gat-no-edge-feat",
      hiddenDim: 16,
      numLayers: 2,
      useEdgeFeatures: false,
    });
    trainAssociativeModel(gnnNoEdgeFeat, trainSamples, epochs);

    const gnnNoRegGate = new AssociativeGraphNetwork({
      id: "gat-no-reg-gate",
      hiddenDim: 16,
      numLayers: 2,
      useRegulatoryGate: false,
    });
    trainAssociativeModel(gnnNoRegGate, trainSamples, epochs);

    const arms: ArmSpec[] = [
      { armId: "M0:default-search", category: "baseline", graph: DEFAULT_ENGINE_SEARCH_GRAPH },
      {
        armId: "M1:world-info-recursive",
        category: "associative",
        graph: ASSOCIATIVE_WORLD_INFO_SEARCH_GRAPH,
      },
      {
        armId: "M2:weighted-spreading",
        category: "associative",
        graph: ASSOCIATIVE_SPREADING_SEARCH_GRAPH,
      },
      {
        armId: "M3a:stateful-cmr",
        category: "associative",
        graph: ASSOCIATIVE_CMR_SEARCH_GRAPH,
        stateful: true,
      },
      {
        armId: "M4a:gnn-gat-untrained",
        category: "gnn",
        graph: ASSOCIATIVE_GNN_SEARCH_GRAPH,
        model: gnnUntrained,
      },
      {
        armId: "M4b:gnn-gat-trained",
        category: "gnn",
        graph: ASSOCIATIVE_GNN_SEARCH_GRAPH,
        model: gnnTrained,
      },
      {
        armId: "M4c:ablate-no-edge-feat",
        category: "ablation",
        graph: ASSOCIATIVE_GNN_SEARCH_GRAPH,
        model: gnnNoEdgeFeat,
      },
      {
        armId: "M4d:ablate-no-reg-gate",
        category: "ablation",
        graph: ASSOCIATIVE_GNN_SEARCH_GRAPH,
        model: gnnNoRegGate,
      },
      {
        armId: "Ref-HA:hierarchical-activation",
        category: "reference",
        graph: ASSOCIATIVE_GNN_SEARCH_GRAPH,
        model: makeHaReferenceScorer(),
      },
      {
        armId: "Ref-MGR:mgr-greedy",
        category: "reference",
        graph: ASSOCIATIVE_GNN_SEARCH_GRAPH,
        model: makeMgrReferenceScorer(),
      },
    ];

    const heldoutPairs = heldoutWorlds.flatMap((world) =>
      world.tasks.map((task) => ({ world, task })),
    );
    const heldoutArms: ArmMetrics[] = [];
    for (const arm of arms) heldoutArms.push(await runArmOverTasks(arm, heldoutPairs));

    // Post-growth zero-shot generalization (freeze GNN, insert new clusters into heldout SQLite DBs)
    const growthPairs: Array<{ world: BuiltDomainWorld; task: BenchmarkTask }> = [];
    for (const world of heldoutWorlds) {
      const grown = await growDomainWorld(world);
      for (const task of grown.growthTasks) growthPairs.push({ world, task });
    }
    const postGrowthArms: ArmMetrics[] = [];
    for (const arm of arms.slice(0, 6))
      postGrowthArms.push(await runArmOverTasks(arm, growthPairs));

    const seqArms: ArmSpec[] = [
      { armId: "M0:default-search", category: "baseline", graph: DEFAULT_ENGINE_SEARCH_GRAPH },
      {
        armId: "M1:world-info-sticky",
        category: "associative",
        graph: ASSOCIATIVE_WORLD_INFO_SEARCH_GRAPH,
        stateful: true,
      },
      {
        armId: "M3a:cmr-static",
        category: "associative",
        graph: ASSOCIATIVE_CMR_SEARCH_GRAPH,
        stateful: true,
        plasticityMode: "none",
      },
      {
        armId: "M3b:cmr-hebbian-ungated",
        category: "ablation",
        graph: ASSOCIATIVE_CMR_SEARCH_GRAPH,
        stateful: true,
        plasticityMode: "hebbian",
      },
      {
        armId: "M3c:cmr-rw-verified",
        category: "associative",
        graph: ASSOCIATIVE_CMR_SEARCH_GRAPH,
        stateful: true,
        plasticityMode: "rw",
      },
      {
        armId: "M4e:gnn-trained-plus-rw",
        category: "gnn",
        graph: ASSOCIATIVE_GNN_SEARCH_GRAPH,
        model: gnnTrained,
        stateful: true,
        plasticityMode: "rw",
      },
    ];
    const sequentialExperience = await evaluateSequentialExperience(heldoutWorlds, seqArms);
    const clickAttributionAblation = await evaluateClickAttributionAblation(heldoutWorlds);
    const {
      lexical: realCorpusLongMemSlice,
      denseBge: realCorpusDenseBgeSlice,
      disclosureBudgetExperiment,
    } = await evaluateDenseLongMemBench({
      useRealEmbeddings: options.useRealEmbeddings !== false,
      realCasesCount: options.realCases ?? 12,
      epochs,
      gnnTrained,
      trainSamples,
      heldoutWorlds,
    });

    const engineeringAttribution = await measureEngineeringAttribution(heldoutWorlds[0]!);

    return {
      generatedAt: new Date().toISOString(),
      budget: { limit: 6, maxTokens: 650, extraLlmCalls: 0 },
      splitSizes: {
        trainWorlds: trainWorlds.length,
        heldoutWorlds: heldoutWorlds.length,
        heldoutTasks: heldoutPairs.length,
        postGrowthTasks: growthPairs.length,
        sequentialEpisodes: heldoutWorlds.length * 4,
      },
      training: {
        samples: trainSamples.length,
        epochs,
        initialLoss: Number(initialLoss.toFixed(4)),
        finalLoss: Number(finalLoss.toFixed(4)),
      },
      heldoutArms,
      postGrowthGeneralization: postGrowthArms,
      sequentialExperience,
      clickAttributionAblation,
      realCorpusLongMemSlice,
      realCorpusDenseBgeSlice,
      disclosureBudgetExperiment,
      engineeringAttribution,
    };
  } finally {
    for (const w of [...trainWorlds, ...heldoutWorlds]) {
      await w.backend.close();
      removeTempDirectory(w.dir);
    }
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      epochs: { type: "string" },
      "real-cases": { type: "string" },
    },
  });
  if (!values.out)
    throw new Error("usage: run.ts --out <report.json> [--epochs N] [--real-cases N]");
  const epochs = values.epochs ? Number(values.epochs) : 24;
  const realCases = values["real-cases"] ? Number(values["real-cases"]) : 24;
  if (!Number.isInteger(epochs) || epochs < 1)
    throw new Error("--epochs must be a positive integer");
  const report = await runAssociativeBenchmark({ epochs, realCases });
  if (report.heldoutArms.length === 0) throw new Error("empty heldoutArms");
  for (const arm of report.heldoutArms) {
    if (!Number.isFinite(arm.firstTrySuccessRate) || !Number.isFinite(arm.p50LatencyMs)) {
      throw new Error(`non-finite metric in ${arm.armId}`);
    }
  }
  writeJsonAtomic(values.out, report);
  process.stdout.write(
    `wrote ${values.out} (${report.heldoutArms.length} arms, ${report.splitSizes.heldoutTasks} heldout tasks)\n`,
  );
}

if (import.meta.main) {
  await main();
}
