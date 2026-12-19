import assert from "node:assert/strict";
import test from "node:test";
import { analyze } from "../../evals/retrieval/tensor-geometry.mts";

const sites: [number, number][] = [
  [0, 0],
  [3, 0],
  [0, 4],
];

test("a shared bit costs half the triangle perimeter, independent wires cost the perimeter", () => {
  const shared = analyze({ equation: "i,i->i", sizes: { i: 2 }, sites });
  assert.equal(shared.price, 6);
  assert.equal(shared.rankLower, 2n);
  assert.equal(shared.rankUpper, 2n);
  const triangle = analyze({
    equation: "qd,nd->qn",
    sizes: { q: 2, n: 2, d: 2 },
    sites,
    copies: [
      { label: "d", at: [1, 0] },
      { label: "d", at: [0, 4] },
    ],
  });
  assert.equal(triangle.price, 12);
  assert.equal(triangle.log2RankLowerEstimate, 2);
  assert.equal(triangle.rankLower, 4n);
  assert.equal(triangle.rankUpper, 8n);
  assert.deepEqual(
    triangle.copyDeltas.map((c) => c.delta),
    [0, 3],
  );
});

test("singleton query dot bank has matching rank bounds with large exact counters", () => {
  const r = analyze({
    equation: "qd,nd->qn",
    sizes: { q: 1, n: 2 ** 40, d: 2 ** 20 },
    sites: [
      [0, 0],
      [0, 0],
      [0, 0],
    ],
  });
  assert.equal(r.log2RankLowerEstimate, null);
  assert.equal(r.rankLower, 2n ** 60n);
  assert.equal(r.rankUpper, r.rankLower);
  assert.equal(r.schedules[0]!.adds, 2n ** 60n - 2n ** 40n);
});

test("dense propagation can contract after scoring with a smaller temporary", () => {
  const r = analyze({
    equation: "qd,nd,mn->qm",
    sizes: { q: 1, n: 128, d: 1024, m: 128 },
    sites: [...sites, [3, 4]],
    orders: [
      [0, 1, 2],
      [1, 2, 0],
    ],
  });
  assert.equal(r.span, 7);
  assert.deepEqual(
    r.schedules.map((s) => s.peakTemporaryElements),
    [128n, 131072n],
  );
  assert.deepEqual(
    r.schedules.map((s) => s.multiplies),
    [147456n, 16908288n],
  );
});

test("a shared label survives until its last consumer even with a scalar output", () => {
  const r = analyze({ equation: "i,i,i->", sizes: { i: 4 }, sites: [...sites, [1, 1]] });
  assert.equal(r.schedules[0]!.steps[0]!.result, "i");
  assert.equal(r.schedules[0]!.adds, 3n);
  assert.equal(r.price, 12);
});

test("reject inputs outside the supported coefficient tensor model", () => {
  const spec = { equation: "a,a->a", sizes: { a: 2 }, sites };
  for (const equation of ["a,a->b", "aa,a->a", "a,b->a", "a,a"])
    assert.throws(() => analyze({ ...spec, equation }));
  assert.throws(() => analyze({ ...spec, orders: [[0, 0]] }));
  assert.throws(() => analyze({ ...spec, sizes: { a: 0 } }));
  assert.throws(() =>
    analyze({
      ...spec,
      sites: [
        [0, 0],
        [0, 0],
        [0, 0.5],
      ],
    }),
  );
});

test("automatic search keeps undominated orders and skips symmetric first pairs", () => {
  const r = analyze({
    equation: "qd,nd,mn->qm",
    sizes: { q: 1, n: 128, d: 1024, m: 128 },
    sites: [...sites, [3, 4]],
    orders: "all",
  });
  assert.equal(r.schedules.length, 3);
  assert.deepEqual(r.paretoOrders, [[0, 1, 2]]);
});

test("arithmetic cut uses the shared-index coefficient rank, with exact integer rounding at zero norm error", () => {
  const problem = { equation: "nd,ed->ne", sizes: { n: 57598, d: 1024, e: 5 }, sites };
  const bound = (denominatorBits: number, congruenceBits: number, relativeError: number) =>
    analyze({ ...problem, arithmetic: { denominatorBits, congruenceBits, relativeError } })
      .arithmetic!;
  assert.equal("arithmetic" in analyze(problem), false);
  const r = 57598n * 1024n;
  assert.equal(bound(0, 1, 0).rankLower, r);
  assert.equal(bound(1, 2, 0).rankLower, (2n * r + 2n) / 3n);
  const approx = bound(0, 4, 0.6);
  assert.equal(approx.rankLower, undefined);
  assert.ok(Math.abs(approx.factorEstimate - 0.64 * (1 - Math.log2(1.75) / 4)) < 1e-14);
  assert.equal(bound(0, 1, 0.99).factorEstimate, 0);
  for (const [b, q, e] of [
    [-1, 2, 0],
    [0, 0, 0],
    [0, 1.2, 0],
    [0, 1, -1],
    [0, 1, 1],
    [0, 1, NaN],
  ] as const)
    assert.throws(() => bound(b, q, e));
});
