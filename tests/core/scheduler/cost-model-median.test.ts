import assert from "node:assert/strict";
import test from "node:test";
import {
  ComputeCostModel,
  ResidualSlopeEstimator,
  SlidingMedianEstimator,
} from "../../../src/compute/runtime/index.ts";

test("SlidingMedianEstimator ignores isolated spikes while tracking genuine steady-state shifts", () => {
  const estimator = new SlidingMedianEstimator(5, 3);
  assert.equal(estimator.get(), undefined);

  estimator.update(10);
  estimator.update(12);
  assert.equal(estimator.get(), undefined);

  estimator.update(5_000);
  assert.equal(estimator.get(), 12);

  estimator.update(11);
  assert.equal(estimator.get(), 11.5);

  // Fill window with shifted steady-state latency around 50ms
  for (let i = 0; i < 5; i += 1) {
    estimator.update(48 + i);
  }
  assert.equal(estimator.get(), 50);
});

test("ResidualSlopeEstimator computes non-negative median slope across qualified buckets", () => {
  const slope = new ResidualSlopeEstimator(16, 3);
  for (const value of [0.1, 0.12, 0.11]) slope.update(4, value);
  for (const value of [0.2, 0.22, 100]) slope.update(6, value); // isolated 100 outlier ignored by bucket median 0.22
  assert.ok(slope.get() > 0 && slope.get() < 0.3, `unexpected slope ${slope.get()}`);

  const negative = new ResidualSlopeEstimator(16, 3);
  for (const value of [-2, -3, -4]) negative.update(4, value);
  assert.equal(negative.get(), 0);
});

test("ComputeCostModel estimate and estimateStageMs stay robust against GC/I/O spikes", () => {
  const model = new ComputeCostModel(0.5);
  assert.equal(model.estimateStageMs("recall.embedding", 125), 125);

  model.observe("recall.lexical", { cpuMs: 12, itemCount: 16 });
  model.observe("recall.lexical", { cpuMs: 14, itemCount: 16 });
  model.observe("recall.lexical", { cpuMs: 9_000, itemCount: 16 }); // spike

  const est = model.estimate("recall.lexical", undefined, 16);
  assert.ok(est.cpuMs >= 12 && est.cpuMs <= 20, `spike distorted cpuMs: ${est.cpuMs}`);
  assert.ok(est.totalMs >= 0);

  model.observeWait("recall.embedding", 20);
  model.observeWait("recall.embedding", 22);
  model.observeWait("recall.embedding", 8_000); // transient provider stall
  const stageMs = model.estimateStageMs("recall.embedding", 125);
  assert.ok(stageMs >= 20 && stageMs <= 30, `spike distorted stageMs: ${stageMs}`);

  // Stale timeout spikes clear immediately when resetWaitHistory records a healthy probe
  for (let i = 0; i < 4; i += 1) model.observeWait("recall.embedding", 4_500);
  assert.ok(model.estimateStageMs("recall.embedding", 125) > 4_000);
  model.resetWaitHistory("recall.embedding", 35);
  assert.equal(model.estimateStageMs("recall.embedding", 125), 35);
});
