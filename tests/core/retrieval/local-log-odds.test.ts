import assert from "node:assert/strict";
import test from "node:test";
import { rankLocalLogOdds } from "../../../src/engine/operators/local-log-odds.ts";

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
