import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runAssociativeBenchmark } from "../../evals/associative-gnn/run.ts";

test("Associative GNN & spreading benchmark slice executes with finite isolated metrics and parity", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-assoc-smoke-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const report = await runAssociativeBenchmark({
    trainLimit: 2,
    heldoutLimit: 2,
    epochs: 8,
    realCases: 0,
    useRealEmbeddings: false,
  });
  const smokePath = join(dir, "report.json");
  writeFileSync(smokePath, JSON.stringify(report), "utf8");
  const parsed = JSON.parse(readFileSync(smokePath, "utf8")) as typeof report;

  assert.equal(parsed.budget.extraLlmCalls, 0);
  assert.equal(parsed.splitSizes.trainWorlds, 2);
  assert.equal(parsed.splitSizes.heldoutWorlds, 2);
  assert.ok(parsed.heldoutArms.length >= 8);
  assert.ok(parsed.training.finalLoss <= parsed.training.initialLoss);
  assert.equal(parsed.engineeringAttribution.sqliteVsPortableParity, true);
  assert.ok(parsed.engineeringAttribution.multiRecipePrefixCacheHits >= 9);

  for (const arm of parsed.heldoutArms) {
    assert.ok(Number.isFinite(arm.firstTrySuccessRate));
    assert.ok(Number.isFinite(arm.nonSimilarRecall));
    assert.ok(Number.isFinite(arm.p50LatencyMs));
  }
});
