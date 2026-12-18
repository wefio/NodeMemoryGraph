import assert from "node:assert/strict";
import test from "node:test";
import { boundaries, seededRandom } from "../helpers/boundaries.ts";
import { pairwise } from "../helpers/combinations.ts";

test("size boundaries clip, sort and deduplicate adjacent points", () => {
  assert.deepEqual(boundaries(4, 0, 1, 4), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(boundaries(512), [511, 512, 513]);
  assert.throws(() => boundaries(1.5), RangeError);
});

test("fixed seeds replay the same stream independently", () => {
  const a = seededRandom(42),
    b = seededRandom(42);
  const draws = [a(), a(), a()];
  assert.deepEqual(draws, [b(), b(), b()]);
  assert.notEqual(draws[0], draws[1]);
});

test("generated cases cover every pair of legal values without a full product", () => {
  const axes = [boundaries(512), [2, 3, 4], [127, 128, 129, 512], [0, 1]] as const;
  const cases = pairwise(...axes);
  assert.deepEqual(pairwise(...axes), cases);
  assert.deepEqual(pairwise([1], [], [2]), []);
  assert.deepEqual(pairwise([1, 2]), [[1], [2]]);
  assert.ok(cases.length < axes.reduce((size, axis) => size * axis.length, 1));
  assert.equal(new Set(cases.map((row) => row.join(","))).size, cases.length);
  for (const [i, left] of axes.entries()) {
    assert.ok(cases.every((row) => left.some((value) => row[i] === value)));
    for (const [j, right] of axes.entries()) {
      if (i >= j) continue;
      for (const a of left)
        for (const b of right)
          assert.ok(
            cases.some((row) => row[i] === a && row[j] === b),
            `axes ${i},${j}: ${a},${b}`,
          );
    }
  }
});
