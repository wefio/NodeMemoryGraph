import type { ComputeCostModel } from "../../compute/runtime/cost-model.ts";
import type { MemoryGateDecision, MemorySearchResult } from "../../engine/types.ts";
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
}

const DEFAULT_STAGE_ESTIMATE_MS: Readonly<Record<RecallTier, number>> = {
  skip: 0,
  lexical_fast: 15,
  hybrid_ann: 140,
  deep_graph: 240,
};

function selectInitialTier(
  gate: MemoryGateDecision,
  budgetMs: number,
  requestedGraphHops?: number,
): RecallTier {
  if (gate.mode === "none") return "skip";
  if (budgetMs < 60) return "lexical_fast";
  const hops = requestedGraphHops ?? gate.graphHops;
  if (gate.mode === "retrieve" && hops > 0 && budgetMs >= DEFAULT_STAGE_ESTIMATE_MS.deep_graph) {
    return "deep_graph";
  }
  return "hybrid_ann";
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

  constructor(options: RecallSchedulerOptions = {}) {
    this.sessionRecall = options.sessionRecall ?? new SessionRecallTrial();
    this.contextPolicy = options.contextPolicy ?? new RecallContextPolicy();
    this.flow = options.flow ?? new SessionRecallFlow();
    this.costModel = options.costModel;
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

    const tier = selectInitialTier(gate, budgetMs, input.requestedGraphHops);
    const limit = tier === "skip" ? 0 : (input.requestedLimit ?? gate.limit);
    const graphHops = resolveTierGraphHops(tier, gate, input.requestedGraphHops);
    return {
      tier,
      gate,
      effectiveQuery,
      retrievalMode: tierToRetrievalMode(tier),
      limit,
      graphHops,
      budgetMs,
      estimatedMs: DEFAULT_STAGE_ESTIMATE_MS[tier],
      expectedGain: tier === "skip" ? 0 : gate.confidence,
      reason: gate.reason,
      flowBlockReason,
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
}
