import assert from "node:assert/strict";
import test from "node:test";
import { ComputeCostModel } from "../../src/compute/runtime/cost-model.ts";
import {
  StageTimer,
  executeOverlappedRecall,
} from "../../src/scheduler/orchestration/recall-pipeline.ts";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("StageTimer records stages, subtracts overlap savings, and feeds ComputeCostModel", async () => {
  const timer = new StageTimer();
  const costModel = new ComputeCostModel();

  await timer.measure("lexical", async () => {
    await delay(10);
  });
  timer.record("embedding", 40);
  timer.recordOverlapSaved(8);

  const snap = timer.snapshot();
  assert.ok((snap.stages.lexical ?? 0) >= 5);
  assert.equal(snap.stages.embedding, 40);
  assert.equal(snap.overlapSavedMs, 8);
  assert.ok(Math.abs(snap.totalMs - (snap.stages.lexical! + 40 - 8)) < 1e-6);

  timer.feedCostModel(costModel);
  assert.ok((costModel.getStats("recall.lexical")?.emaCpuMs ?? 0) >= 5);
  assert.equal(costModel.estimate("recall.embedding", undefined, 1).waitMs, 40);
});

test("executeOverlappedRecall overlaps lexical pre-search with slow/fallback embedding and skips hybridSearch", async () => {
  const timer = new StageTimer();
  const costModel = new ComputeCostModel();
  let hybridCalled = false;
  let lexicalFinishedAt = 0;

  const startedAt = performance.now();
  const result = await executeOverlappedRecall<{ semantic?: number[]; reason?: string }, string>({
    overlapLexical: true,
    timer,
    costModel,
    embed: async () => {
      await delay(45);
      return { reason: "automatic_recall_embedding_deadline" };
    },
    hasSemantic: (emb) => Boolean(emb.semantic),
    lexicalSearch: async () => {
      await delay(15);
      lexicalFinishedAt = performance.now() - startedAt;
      return "lexical-hit";
    },
    hybridSearch: async () => {
      hybridCalled = true;
      return "hybrid-hit";
    },
    onFallback: (lexicalResult, emb) => `${lexicalResult}:${emb.reason}`,
  });

  const snap = timer.snapshot();
  assert.equal(result, "lexical-hit:automatic_recall_embedding_deadline");
  assert.equal(hybridCalled, false);
  assert.ok(
    lexicalFinishedAt < 40,
    `expected lexical to finish during embed wait (${lexicalFinishedAt}ms)`,
  );
  assert.ok(
    snap.overlapSavedMs >= 5,
    `expected positive overlap savings, got ${snap.overlapSavedMs}ms`,
  );
});

test("executeOverlappedRecall runs hybridSearch when embedding returns semantic vector", async () => {
  const timer = new StageTimer();
  let lexicalRan = false;
  let hybridRanWith: number[] | undefined;

  const result = await executeOverlappedRecall<{ semantic?: number[] }, string>({
    overlapLexical: true,
    timer,
    embed: async () => ({ semantic: [0.1, 0.2, 0.3] }),
    hasSemantic: (emb) => Boolean(emb.semantic),
    lexicalSearch: async () => {
      lexicalRan = true;
      return "lexical";
    },
    hybridSearch: async (emb) => {
      hybridRanWith = emb.semantic;
      return "hybrid-ok";
    },
  });

  assert.equal(result, "hybrid-ok");
  assert.equal(lexicalRan, true);
  assert.deepEqual(hybridRanWith, [0.1, 0.2, 0.3]);
});
