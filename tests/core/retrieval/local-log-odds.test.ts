import assert from "node:assert/strict";
import test from "node:test";
import {
  fitLocalLogOdds,
  fitLocalLogOddsFromMoments,
  mergeMoments,
  positiveMoments,
  rankLocalLogOdds,
} from "../../../src/engine/operators/local-log-odds.ts";

test("rankLocalLogOdds degrades monotonically to log1p(bm25) without sign inversion when vectors are absent", () => {
  const candidates = [
    { id: "zero-a", vectorScore: 0, bm25: 0 },
    { id: "pos-low", vectorScore: 0, bm25: 0.2 },
    { id: "pos-mid", vectorScore: 0, bm25: 1.5 },
    { id: "pos-high", vectorScore: 0, bm25: 8.0 },
    { id: "zero-b", vectorScore: 0, bm25: 0 },
  ];
  const ranked = rankLocalLogOdds(candidates, (row) => row);
  assert.deepEqual(
    ranked.map((row) => row.candidate.id),
    ["pos-high", "pos-mid", "pos-low", "zero-a", "zero-b"],
  );
  assert.equal(ranked[0]!.score, Math.log1p(8.0));
  assert.equal(ranked[2]!.score, Math.log1p(0.2));
  assert.equal(ranked[3]!.score, 0);
  assert.ok(ranked[2]!.score > ranked[3]!.score);
});

test("rankLocalLogOdds preserves 3:1 calibrated fusion when vectors are present", () => {
  const candidates = [
    { id: "vec-only", vectorScore: 0.9, bm25: 0 },
    { id: "both-strong", vectorScore: 0.85, bm25: 4.0 },
    { id: "low-both", vectorScore: 0.2, bm25: 0.5 },
  ];
  const ranked = rankLocalLogOdds(candidates, (row) => row);
  assert.equal(ranked[0]!.candidate.id, "both-strong");
  assert.ok(ranked[0]!.score > ranked[1]!.score);
  assert.ok(ranked[1]!.score > ranked[2]!.score);
});

test("positive moments merge unequal segments and ignore missing or nonpositive scores", () => {
  const empty = positiveMoments(Float64Array.of(0, -1, NaN));
  const a = positiveMoments(Float64Array.of(1, 3, 0));
  const b = positiveMoments(Float64Array.of(8));
  assert.deepEqual(empty, { count: 0, mean: 0, m2: 0 });
  assert.deepEqual(mergeMoments(empty, a), a);
  assert.deepEqual(mergeMoments(a, empty), a);
  assert.deepEqual(mergeMoments(a, b), { count: 3, mean: 4, m2: 26 });
  assert.deepEqual(mergeMoments(b, a), mergeMoments(a, b));
});

test("global fusion centers skewed positive channels on their means with population scale", () => {
  const vector = Float64Array.of(1, 3, 8, 0, -1);
  const lexical = Float64Array.of(0, 2, 2, 8, 0);
  const score = fitLocalLogOdds(vector, lexical);
  const merged = (xs: Float64Array) =>
    mergeMoments(positiveMoments(xs.subarray(0, 2)), positiveMoments(xs.subarray(2)));
  const segmented = fitLocalLogOddsFromMoments(merged(vector), merged(lexical));
  const sigma = Math.sqrt(26 / 3);
  const lexSigma = Math.sqrt(8 + 1e-4);
  const expected = Math.SQRT2 * (0.75 * (4 / sigma) - 0.25 * (2 / lexSigma));
  for (const f of [score, segmented]) {
    assert.ok(Math.abs(f(8, 2) - expected) < 1e-12);
    assert.ok(Math.abs(f(-1, 0) + 5 / sigma) < 1e-12);
  }
});

test("constant positive channels subtract their means and empty vector segments use lexical fallback", () => {
  const constant = positiveMoments(Float64Array.of(0.3, 0.3, 0.3));
  const singleton = positiveMoments(Float64Array.of(7));
  const score = fitLocalLogOddsFromMoments(mergeMoments(constant, constant), singleton);
  const expectedPrior = Math.log(7 / 2);
  assert.ok(Math.abs(score(0.3, 7) - Math.SQRT2 * 0.25 * expectedPrior) < 1e-12);
  assert.equal(score(0, 0), -0.3);
  assert.ok(Math.abs(score(0.3, 8) - Math.SQRT2 * 0.25 * (1 / 0.01 + expectedPrior)) < 1e-12);
  const empty = positiveMoments(new Float64Array());
  const fallback = fitLocalLogOddsFromMoments(empty, singleton);
  assert.equal(fallback(-1, 7), Math.log1p(7));
  assert.equal(fallback(0, 0), 0);
});

test("D3S preserves rare exact hits smoothly without boosting high-frequency terms", () => {
  const vecPool = { count: 1000, mean: 0.4, m2: 10 };
  const rareZero = fitLocalLogOddsFromMoments(vecPool, { count: 1, mean: 5, m2: 0 });
  const rareScore = rareZero(0.4, 5);
  assert.ok(rareScore > 1.0, `expected strong positive rare-hit score, got ${rareScore}`);

  // Continuity between m2=0 and tiny non-zero variance (no cliff jump).
  const tiedZero = fitLocalLogOddsFromMoments(vecPool, { count: 2, mean: 5, m2: 0 });
  const tiedTiny = fitLocalLogOddsFromMoments(vecPool, { count: 2, mean: 5, m2: 1e-12 });
  assert.ok(Math.abs(tiedZero(0.4, 5) - tiedTiny(0.4, 5)) < 1e-6);

  // Full-corpus high-frequency term (n === N) receives zero selectivity prior.
  const common = fitLocalLogOddsFromMoments(vecPool, { count: 1000, mean: 2, m2: 1000 });
  assert.equal(common(0.4, 2), 0);
});

test("nearby large scores retain their spread even when the mean rounds to an endpoint", () => {
  const a = 2 ** 52;
  const direct = positiveMoments(Float64Array.of(a + 1, a));
  assert.equal(direct.m2, 0.5);
  assert.deepEqual(
    direct,
    mergeMoments(positiveMoments(Float64Array.of(a + 1)), positiveMoments(Float64Array.of(a))),
  );
});
