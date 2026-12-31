import assert from "node:assert/strict";
import test from "node:test";
import { CreditBackpressureGate } from "../../src/compute/runtime/backpressure.ts";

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
