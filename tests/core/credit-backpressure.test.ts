import assert from "node:assert/strict";
import test from "node:test";
import { CreditBackpressureGate } from "../../src/compute/runtime/backpressure.ts";
import { HttpBackpressureController } from "../../src/host/http/http-backpressure.ts";

test("CreditBackpressureGate enforces FIFO credit pacing and caps retained credits", async () => {
  const gate = new CreditBackpressureGate({ initialBurst: 4, maxCredits: 6 });
  const first = await gate.acquire(3, 500);
  assert.deepEqual(first, { acquired: true, waitedMs: 0 });
  assert.equal(gate.snapshot().credits, 1);

  const order: string[] = [];
  const w1 = gate.acquire(3, 500).then((res) => {
    order.push("w1");
    return res;
  });
  const w2 = gate.acquire(2, 500).then((res) => {
    order.push("w2");
    return res;
  });

  // Releasing 2 credits gives 3 total -> wakes w1 (FIFO) first, not w2.
  gate.release(2);
  const r1 = await w1;
  assert.equal(r1.acquired, true);
  assert.deepEqual(order, ["w1"]);

  // Releasing 2 more wakes w2.
  gate.release(2);
  const r2 = await w2;
  assert.equal(r2.acquired, true);
  assert.deepEqual(order, ["w1", "w2"]);

  // Excess releases are capped at maxCredits.
  gate.release(100);
  assert.equal(gate.snapshot().credits, 6);
});

test("CreditBackpressureGate times out and aborts cleanly without throwing", async () => {
  const gate = new CreditBackpressureGate({ initialBurst: 0, maxCredits: 4 });
  const timedOut = await gate.acquire(2, 30);
  assert.equal(timedOut.acquired, false);
  assert.equal(gate.snapshot().totalTimeouts, 1);
  assert.equal(gate.snapshot().waiters, 0);

  const controller = new AbortController();
  const waiting = gate.acquire(2, 5000, controller.signal);
  setTimeout(() => controller.abort(), 15);
  const aborted = await waiting;
  assert.equal(aborted.acquired, false);
  assert.equal(gate.snapshot().totalTimeouts, 2);
  assert.equal(gate.snapshot().waiters, 0);
});

test("HttpBackpressureController applies RED linear early 429 between 50% and 100% of hard limit", async () => {
  let sample = 0;
  const controller = new HttpBackpressureController({
    softGlobalPending: 1000,
    softNamespacePending: 1000,
    hardGlobalPending: 100,
    earlyRejectRatio: 0.5,
    random: () => sample,
  });

  // Below 50%: never rejects even with random() = 0.
  sample = 0;
  assert.equal(
    (await controller.beforeAdd({ globalPending: 49, namespacePending: 0, messageCount: 1 }))
      .action,
    "allow",
  );

  // At 75% (midpoint of [50, 100)): probability = 0.5.
  sample = 0.49;
  const early = await controller.beforeAdd({
    globalPending: 75,
    namespacePending: 0,
    messageCount: 1,
  });
  assert.equal(early.action, "reject");
  assert.equal(early.retryAfterSeconds, 5);
  assert.equal(early.early, true);
  assert.equal(early.congestion, "red");

  sample = 0.51;
  assert.equal(
    (await controller.beforeAdd({ globalPending: 75, namespacePending: 0, messageCount: 1 }))
      .action,
    "allow",
  );

  // At 100%: always rejects even with random() = 0.9999.
  sample = 0.9999;
  const hard = await controller.beforeAdd({
    globalPending: 100,
    namespacePending: 0,
    messageCount: 1,
  });
  assert.equal(hard.action, "reject");
  assert.equal(hard.retryAfterSeconds, 5);
  assert.equal(hard.congestion, "red");

  assert.equal(controller.snapshot().earlyRejectedCount, 1);
  assert.equal(controller.snapshot().rejectedCount, 2);
});
