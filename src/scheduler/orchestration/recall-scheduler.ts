import type { ComputeCostModel } from "../../compute/runtime/cost-model.ts";
import type { UnifiedRuntimeScheduler } from "../../compute/runtime/scheduler.ts";
import type { MemoryGateDecision, MemorySearchResult } from "../../engine/types.ts";
import { DeferredReleaseQueue, type DeferredMaintenanceTask } from "./deferred-release.ts";
import { decideMemoryLoad } from "./gate.ts";
import { AUTOMATIC_RECALL_BUDGET_MS } from "./recall-budget.ts";
import { RecallContextPolicy } from "./recall-context-policy.ts";
import { SessionRecallFlow } from "./session-recall-flow.ts";
import { SessionRecallTrial, type SessionRecallPreparation } from "./session-recall.ts";

export type RecallTier = "skip" | "lexical_fast" | "hybrid_ann" | "deep_graph";

export interface RecallScheduleInput {
  readonly sessionId?: string;
  readonly projectDir: string;
  readonly query: string;
  readonly autoRecall?: boolean;
  readonly budgetMs?: number;
  readonly requestedLimit?: number;
  readonly requestedGraphHops?: number;
  readonly qppScore?: number;
  readonly gateOverride?: MemoryGateDecision;
  readonly alreadyScheduled?: boolean;
  readonly sourceTurn?: number;
  readonly enforceFlow?: boolean;
}

export interface RecallScheduleDecision {
  readonly tier: RecallTier;
  readonly gate: MemoryGateDecision;
  readonly effectiveQuery: string;
  readonly retrievalMode?: "fts5" | "hybrid";
  readonly limit: number;
  readonly graphHops: number;
  readonly budgetMs: number;
  readonly estimatedMs: number;
  readonly expectedGain: number;
  readonly reason: string;
  readonly flowBlockReason: string | null;
  readonly preparation?: SessionRecallPreparation;
}

export interface RecallSchedulerOptions {
  readonly sessionRecall?: SessionRecallTrial;
  readonly contextPolicy?: RecallContextPolicy;
  readonly flow?: SessionRecallFlow;
  readonly costModel?: ComputeCostModel;
  readonly deferredRelease?: DeferredReleaseQueue;
  readonly probeInterval?: number;
}

const STAGE_BASELINES_MS = {
  lexical: 15,
  embedding: 125,
  graphExpand: 100,
} as const;

interface TierEvaluation {
  readonly tier: Exclude<RecallTier, "skip">;
  readonly estimatedMs: number;
  readonly expectedGain: number;
  readonly utility: number;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function estimateTierLatencies(costModel?: ComputeCostModel): Record<RecallTier, number> {
  const lexical = costModel
    ? costModel.estimateStageMs("recall.lexical", STAGE_BASELINES_MS.lexical)
    : STAGE_BASELINES_MS.lexical;
  const embedding = costModel
    ? costModel.estimateStageMs("recall.embedding", STAGE_BASELINES_MS.embedding)
    : STAGE_BASELINES_MS.embedding;
  const graphExpand = costModel
    ? costModel.estimateStageMs("recall.graph_expand", STAGE_BASELINES_MS.graphExpand)
    : STAGE_BASELINES_MS.graphExpand;
  return {
    skip: 0,
    lexical_fast: lexical,
    hybrid_ann: lexical + embedding,
    deep_graph: lexical + embedding + graphExpand,
  };
}

function evaluateTiers(
  gate: MemoryGateDecision,
  budgetMs: number,
  qppScore: number | undefined,
  requestedGraphHops: number | undefined,
  latencies: Record<RecallTier, number>,
): { selected: TierEvaluation; degraded: boolean } {
  const uncertainty = 1 - clamp01(qppScore ?? 0.5);
  const hops = requestedGraphHops ?? gate.graphHops;
  const hopNeed = gate.mode === "retrieve" || hops > 0 ? 1 : 0;
  const candidates: Array<{ tier: Exclude<RecallTier, "skip">; baseGain: number }> = [
    { tier: "lexical_fast", baseGain: 0.42 + 0.1 * clamp01(qppScore ?? 0.5) },
    { tier: "hybrid_ann", baseGain: 0.78 + 0.18 * uncertainty },
    { tier: "deep_graph", baseGain: hopNeed > 0 ? 0.96 + 0.25 * uncertainty : 0.74 },
  ];
  const budgetScale = Math.max(50, budgetMs);
  const scored: TierEvaluation[] = candidates.map(({ tier, baseGain }) => {
    const estimatedMs = latencies[tier];
    const expectedGain = gate.confidence * baseGain;
    const utility = expectedGain / (1 + 0.6 * (estimatedMs / budgetScale));
    return { tier, estimatedMs, expectedGain, utility };
  });
  const feasible = scored.filter((entry) => entry.estimatedMs <= budgetMs);
  if (feasible.length === 0) {
    return { selected: scored[0]!, degraded: true };
  }
  feasible.sort((a, b) => b.utility - a.utility || a.estimatedMs - b.estimatedMs);
  const selected = feasible[0]!;
  const degraded =
    selected.tier === "lexical_fast" && scored.some((entry) => entry.estimatedMs > budgetMs);
  return { selected, degraded };
}

function tierToRetrievalMode(tier: RecallTier): "fts5" | "hybrid" | undefined {
  if (tier === "skip") return undefined;
  return tier === "lexical_fast" ? "fts5" : "hybrid";
}

function resolveTierGraphHops(
  tier: RecallTier,
  gate: MemoryGateDecision,
  requestedGraphHops?: number,
): number {
  if (tier === "skip" || tier === "lexical_fast") return 0;
  if (tier === "deep_graph") return Math.max(1, requestedGraphHops ?? gate.graphHops);
  return requestedGraphHops ?? gate.graphHops;
}

/**
 * Unified pure-decision recall scheduler (inspired by DeepInfer SchedulerOutputs).
 * Composes session recall cues, multi-turn context policy, and per-turn flow guard
 * into a single immutable RecallScheduleDecision consumed by execution callers.
 */
export class RecallScheduler {
  readonly sessionRecall: SessionRecallTrial;
  readonly contextPolicy: RecallContextPolicy;
  readonly flow: SessionRecallFlow;
  readonly costModel?: ComputeCostModel;
  readonly deferredRelease: DeferredReleaseQueue;
  private readonly probeInterval: number;
  private degradedStreak = 0;

  constructor(options: RecallSchedulerOptions = {}) {
    this.sessionRecall = options.sessionRecall ?? new SessionRecallTrial();
    this.contextPolicy = options.contextPolicy ?? new RecallContextPolicy();
    this.flow = options.flow ?? new SessionRecallFlow();
    this.costModel = options.costModel;
    this.deferredRelease = options.deferredRelease ?? new DeferredReleaseQueue();
    this.probeInterval = Math.max(1, Math.floor(options.probeInterval ?? 16));
  }

  planRecall(input: RecallScheduleInput): RecallScheduleDecision {
    const budgetMs = Math.max(1, input.budgetMs ?? AUTOMATIC_RECALL_BUDGET_MS);
    const gate = input.gateOverride ?? decideMemoryLoad(input.query);
    const effectiveQuery =
      input.autoRecall && input.sessionId
        ? this.contextPolicy.automaticQuery(input.sessionId, input.projectDir, input.query)
        : input.query;
    const flowBlockReason =
      input.sessionId && !input.autoRecall ? this.flow.searchBlockReason(input.sessionId) : null;

    if (input.enforceFlow && flowBlockReason !== null) {
      return {
        tier: "skip",
        gate,
        effectiveQuery,
        limit: 0,
        graphHops: 0,
        budgetMs,
        estimatedMs: 0,
        expectedGain: 0,
        reason: flowBlockReason,
        flowBlockReason,
      };
    }

    if (gate.mode === "none") {
      return {
        tier: "skip",
        gate,
        effectiveQuery,
        limit: 0,
        graphHops: 0,
        budgetMs,
        estimatedMs: 0,
        expectedGain: 0,
        reason: gate.reason,
        flowBlockReason,
      };
    }

    const latencies = estimateTierLatencies(this.costModel);
    const { selected, degraded } = evaluateTiers(
      gate,
      budgetMs,
      input.qppScore,
      input.requestedGraphHops,
      latencies,
    );
    const resolved = this.applyRecoveryProbe(selected, degraded, gate.reason);
    const tier = resolved.tier;
    const limit = input.requestedLimit ?? gate.limit;
    const graphHops = resolveTierGraphHops(tier, gate, input.requestedGraphHops);
    return {
      tier,
      gate,
      effectiveQuery,
      retrievalMode: tierToRetrievalMode(tier),
      limit,
      graphHops,
      budgetMs,
      estimatedMs: resolved.estimatedMs,
      expectedGain: selected.expectedGain,
      reason: resolved.reason,
      flowBlockReason,
    };
  }

  private applyRecoveryProbe(
    selected: TierEvaluation,
    degraded: boolean,
    defaultReason: string,
  ): { readonly tier: RecallTier; readonly estimatedMs: number; readonly reason: string } {
    if (!degraded) {
      this.degradedStreak = 0;
      return { tier: selected.tier, estimatedMs: selected.estimatedMs, reason: defaultReason };
    }
    this.degradedStreak += 1;
    if (this.degradedStreak >= this.probeInterval) {
      this.degradedStreak = 0;
      return {
        tier: "hybrid_ann",
        estimatedMs: selected.estimatedMs,
        reason: "embedding_recovery_probe",
      };
    }
    return {
      tier: selected.tier,
      estimatedMs: selected.estimatedMs,
      reason: "budget_degraded_to_lexical",
    };
  }

  observeTurn(sessionId: string, prompt: string, projectDir: string): void {
    this.contextPolicy.observe(sessionId, prompt, projectDir);
  }

  rankResults(
    sessionId: string,
    projectDir: string,
    query: string,
    results: readonly MemorySearchResult[],
  ): MemorySearchResult[] {
    return this.contextPolicy.rank(sessionId, projectDir, query, results);
  }

  clearSession(sessionId: string): void {
    this.contextPolicy.clear(sessionId);
    this.sessionRecall.clear(sessionId);
    this.flow.clear(sessionId);
  }

  deferMaintenance(key: string, task: DeferredMaintenanceTask): void {
    this.deferredRelease.enqueue(key, task);
  }

  flushMaintenance(scheduler?: UnifiedRuntimeScheduler): number {
    return this.deferredRelease.flush(scheduler ? { scheduler } : undefined);
  }

  drainMaintenance(): Promise<void> {
    return this.deferredRelease.drain();
  }
}
