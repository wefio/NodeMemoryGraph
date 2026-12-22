import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_REGISTER_SHIFT_ALPHA,
  DEFAULT_REGISTER_SHIFT_WARMUP,
  OnlineQueryRegisterTracker,
  shiftQueryRegister,
} from "../../../src/engine/operators/query-register-shift.ts";

function normalize(v: readonly number[]): number[] {
  let n2 = 0;
  for (const x of v) n2 += x * x;
  const inv = 1 / Math.sqrt(n2);
  return v.map((x) => x * inv);
}

function dot(a: readonly number[], b: readonly number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

test("OnlineQueryRegisterTracker is strictly causal and applies linear cold-start warmup", () => {
  const tracker = new OnlineQueryRegisterTracker();
  const docMean = Float64Array.from([0.8, 0.2, 0.0, 0.0]);
  const q0 = normalize([0.1, 0.9, 0.1, 0.0]);

  // First query has zero prior history -> returned completely untouched.
  const first = tracker.shiftAndRecord("idx", q0, docMean);
  assert.deepEqual(first, q0);

  // Second query sees 1 prior query -> effAlpha = alpha * (1 / warmup).
  const q1 = normalize([0.1, 0.9, -0.1, 0.0]);
  const second = tracker.shiftAndRecord("idx", q1, docMean, {
    alpha: DEFAULT_REGISTER_SHIFT_ALPHA,
    warmup: DEFAULT_REGISTER_SHIFT_WARMUP,
  });
  const expected = shiftQueryRegister(
    q1,
    docMean,
    Float64Array.from(q0),
    DEFAULT_REGISTER_SHIFT_ALPHA * (1 / DEFAULT_REGISTER_SHIFT_WARMUP),
  );
  assert.equal(second.length, expected.length);
  for (let i = 0; i < second.length; i++) {
    assert.ok(Math.abs(second[i]! - expected[i]!) < 1e-12);
  }
  assert.ok(Math.abs(dot(second, second) - 1) < 1e-12);
  // Shifted query moves strictly closer to the document centroid along dim 0.
  assert.ok(second[0]! > q1[0]!);
});

test("shiftQueryRegister cancels register offset while preserving unit norm", () => {
  const docMean = Float64Array.from([0.7, 0.3, 0.0, 0.0]);
  const qMean = Float64Array.from([0.1, 0.9, 0.0, 0.0]);
  const rawQ = [0.2, 0.8, 0.2, 0.0];
  const shifted = shiftQueryRegister(rawQ, docMean, qMean, 0.3);
  assert.ok(Math.abs(dot(shifted, shifted) - 1) < 1e-12);
  assert.ok(dot(shifted, Array.from(docMean)) > dot(normalize(rawQ), Array.from(docMean)));

  // Zero alpha leaves input unchanged.
  assert.deepEqual(shiftQueryRegister(rawQ, docMean, qMean, 0), rawQ);
});
