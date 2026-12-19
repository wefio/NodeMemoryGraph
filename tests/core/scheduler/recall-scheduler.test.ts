import assert from "node:assert/strict";
import test from "node:test";
import { ComputeCostModel } from "../../../src/compute/runtime/cost-model.ts";
import {
  DEFAULT_LOCAL_AUTO_RECALL_BUDGET_MS,
  DEFAULT_REMOTE_AUTO_RECALL_BUDGET_MS,
  createEmbeddingClientFromEnv,
  resolveDefaultAutoRecallBudgetMs,
} from "../../../src/providers/embedding-provider.ts";
import { RecallScheduler } from "../../../src/scheduler/orchestration/recall-scheduler.ts";
import { SessionRecallFlow } from "../../../src/scheduler/orchestration/session-recall-flow.ts";

test("RecallScheduler plans skip, lexical_fast, hybrid_ann, and deep_graph tiers", () => {
  const scheduler = new RecallScheduler();

  const skipped = scheduler.planRecall({
    projectDir: "/repo",
    query: "hello",
  });
  assert.equal(skipped.tier, "skip");
  assert.equal(skipped.limit, 0);
  assert.equal(skipped.graphHops, 0);
  assert.equal(skipped.retrievalMode, undefined);

  const fastLexical = scheduler.planRecall({
    projectDir: "/repo",
    query: "remember our architecture decision",
    budgetMs: 40,
  });
  assert.equal(fastLexical.tier, "lexical_fast");
  assert.equal(fastLexical.retrievalMode, "fts5");
  assert.equal(fastLexical.graphHops, 0);

  const deepGraph = scheduler.planRecall({
    projectDir: "/repo",
    query: "remember our architecture decision",
    budgetMs: 850,
  });
  assert.equal(deepGraph.tier, "deep_graph");
  assert.equal(deepGraph.retrievalMode, "hybrid");
  assert.equal(deepGraph.graphHops, 1);

  const hybridCue = scheduler.planRecall({
    projectDir: "/repo",
    query: "which should i choose for auth middleware",
    budgetMs: 850,
  });
  assert.equal(hybridCue.tier, "hybrid_ann");
  assert.equal(hybridCue.retrievalMode, "hybrid");
});

test("RecallScheduler rewrites automatic continuation queries and cleans session state", () => {
  const scheduler = new RecallScheduler();
  scheduler.observeTurn(
    "s1",
    "Investigate the scheduler watermark bug in NodeMemoryGraph",
    "/repo",
  );
  scheduler.observeTurn("s1", "继续", "/repo");

  const planned = scheduler.planRecall({
    sessionId: "s1",
    projectDir: "/repo",
    query: "继续",
    autoRecall: true,
    gateOverride: {
      mode: "cue",
      confidence: 0.75,
      reason: "session_recall_hint",
      maxTier: 3,
      limit: 5,
      graphHops: 0,
    },
  });
  assert.match(planned.effectiveQuery, /scheduler watermark bug/);

  scheduler.clearSession("s1");
  const afterClear = scheduler.planRecall({
    sessionId: "s1",
    projectDir: "/repo",
    query: "继续",
    autoRecall: true,
  });
  assert.equal(afterClear.effectiveQuery, "继续");
});

test("RecallScheduler honors SessionRecallFlow when enforceFlow is enabled", () => {
  const flow = new SessionRecallFlow(1, 2, 4, 2);
  const scheduler = new RecallScheduler({ flow });
  flow.beginTurn("s2", "turn-1");
  assert.equal(flow.allowSearch("s2"), true);

  // Without enforceFlow, blockReason is surfaced in the decision without mutating behavior
  const advisory = scheduler.planRecall({
    sessionId: "s2",
    projectDir: "/repo",
    query: "remember architecture",
  });
  assert.equal(advisory.flowBlockReason, "evidence_progression_required");
  assert.notEqual(advisory.tier, "skip");

  const enforced = scheduler.planRecall({
    sessionId: "s2",
    projectDir: "/repo",
    query: "remember architecture",
    enforceFlow: true,
  });
  assert.equal(enforced.tier, "skip");
  assert.equal(enforced.reason, "evidence_progression_required");
  assert.equal(enforced.limit, 0);
});

test("RecallScheduler degrades to lexical_fast when observed embedding latency exceeds budget", () => {
  const costModel = new ComputeCostModel();
  for (const ms of [12, 14, 13]) costModel.observe("recall.lexical", { cpuMs: ms });
  for (const ms of [300, 320, 310]) costModel.observeWait("recall.embedding", ms);

  const scheduler = new RecallScheduler({ costModel });
  const degraded = scheduler.planRecall({
    projectDir: "/repo",
    query: "remember our architecture decision",
    budgetMs: 200,
  });
  assert.equal(degraded.tier, "lexical_fast");
  assert.equal(degraded.retrievalMode, "fts5");
  assert.equal(degraded.reason, "budget_degraded_to_lexical");

  // With healthy embedding latency and sufficient budget, deep tiers remain selected
  const healthyModel = new ComputeCostModel();
  for (const ms of [10, 12, 11]) healthyModel.observe("recall.lexical", { cpuMs: ms });
  for (const ms of [40, 45, 42]) healthyModel.observeWait("recall.embedding", ms);
  for (const ms of [50, 55, 52]) healthyModel.observe("recall.graph_expand", { cpuMs: ms });
  const healthyScheduler = new RecallScheduler({ costModel: healthyModel });
  const upgraded = healthyScheduler.planRecall({
    projectDir: "/repo",
    query: "remember our architecture decision",
    budgetMs: 850,
  });
  assert.equal(upgraded.tier, "deep_graph");
  assert.equal(upgraded.retrievalMode, "hybrid");
  assert.ok(upgraded.expectedGain > degraded.expectedGain);
});

test("RecallScheduler emits periodic recovery probes while degraded and restores hybrid when healthy", () => {
  const costModel = new ComputeCostModel();
  for (const ms of [12, 13, 14]) costModel.observe("recall.lexical", { cpuMs: ms });
  for (const ms of [300, 310, 305]) costModel.observeWait("recall.embedding", ms);

  const scheduler = new RecallScheduler({ costModel, probeInterval: 3 });
  const input = {
    projectDir: "/repo",
    query: "remember our architecture decision",
    budgetMs: 200,
  };

  assert.equal(scheduler.planRecall(input).reason, "budget_degraded_to_lexical");
  assert.equal(scheduler.planRecall(input).reason, "budget_degraded_to_lexical");

  // Third consecutive degraded turn triggers an embedding_recovery_probe
  const probe = scheduler.planRecall(input);
  assert.equal(probe.tier, "hybrid_ann");
  assert.equal(probe.retrievalMode, "hybrid");
  assert.equal(probe.reason, "embedding_recovery_probe");

  // Once healthy samples pull the median back below budget, normal hybrid/deep tiers resume
  for (let i = 0; i < 6; i += 1) costModel.observeWait("recall.embedding", 20);
  const restored = scheduler.planRecall({ ...input, budgetMs: 300 });
  assert.notEqual(restored.reason, "budget_degraded_to_lexical");
  assert.equal(restored.retrievalMode, "hybrid");
});

test("resolveDefaultAutoRecallBudgetMs distinguishes local vs remote providers and keeps 1-2s external embedding hybrid", () => {
  assert.equal(
    resolveDefaultAutoRecallBudgetMs("openai", {
      NMG_EMBED_BASE_URL: "http://127.0.0.1:8080/v1",
    }),
    DEFAULT_LOCAL_AUTO_RECALL_BUDGET_MS,
  );
  assert.equal(
    resolveDefaultAutoRecallBudgetMs("openai", {
      NMG_EMBED_BASE_URL: "https://api.openai.com/v1",
    }),
    DEFAULT_REMOTE_AUTO_RECALL_BUDGET_MS,
  );
  assert.equal(
    resolveDefaultAutoRecallBudgetMs("gemini", {}),
    DEFAULT_REMOTE_AUTO_RECALL_BUDGET_MS,
  );
  assert.equal(resolveDefaultAutoRecallBudgetMs("jina", {}), DEFAULT_REMOTE_AUTO_RECALL_BUDGET_MS);
  assert.equal(
    resolveDefaultAutoRecallBudgetMs("cloudflare", {}),
    DEFAULT_REMOTE_AUTO_RECALL_BUDGET_MS,
  );
  assert.equal(
    resolveDefaultAutoRecallBudgetMs("openai", {
      NMG_EMBED_BASE_URL: "http://127.0.0.1:8080/v1",
      NMG_EMBED_AUTO_RECALL_BUDGET_MS: "1800",
    }),
    1_800,
  );

  const client = createEmbeddingClientFromEnv({
    NMG_EMBED_PROVIDER: "openai",
    NMG_EMBED_BASE_URL: "https://api.example.com/v1",
    NMG_EMBED_API_KEY: "test-key",
    NMG_EMBED_DIMENSIONS: "8",
  });
  assert.equal(client?.defaultAutoRecallBudgetMs, DEFAULT_REMOTE_AUTO_RECALL_BUDGET_MS);

  // Under remote default budget (2500ms), 1.5s-1.8s external embedding remains hybrid/deep
  const costModel = new ComputeCostModel();
  for (const ms of [12, 14, 13]) costModel.observe("recall.lexical", { cpuMs: ms });
  for (const ms of [1_500, 1_750, 1_600]) costModel.observeWait("recall.embedding", ms);
  const scheduler = new RecallScheduler({ costModel });
  const planned = scheduler.planRecall({
    projectDir: "/repo",
    query: "remember our architecture decision",
    budgetMs: client?.defaultAutoRecallBudgetMs,
  });
  assert.equal(planned.retrievalMode, "hybrid");
  assert.notEqual(planned.tier, "lexical_fast");
});
