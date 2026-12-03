import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { cosineSimilarity } from "../../src/compute/vector.ts";
import {
  dotF32,
  normalizeF32,
  normalizeF32InPlace,
  PackedVectorMatrix,
} from "../../src/compute/vector-kernels.ts";

test("Float32 normalization returns the original norm and handles zero and invalid inputs", () => {
  const row = Float32Array.of(3, 4);
  assert.equal(normalizeF32InPlace(row), 5);
  assert.deepEqual(row, normalizeF32([3, 4]));
  assert.equal(normalizeF32InPlace(Float32Array.of(0)), 0);
  const invalid = Float32Array.of(3, NaN, Infinity);
  assert.ok(!Number.isFinite(normalizeF32InPlace(invalid)));
  assert.deepEqual(invalid, new Float32Array(3));
  assert.deepEqual(normalizeF32([]), new Float32Array(0));
  assert.equal(dotF32(row, Float32Array.of(0, 1)), row[1]);
  assert.throws(() => dotF32(row, new Float32Array(1)), RangeError);
});

function checkMatrix(Matrix: typeof PackedVectorMatrix) {
  const dimensions = 129;
  const rows = 64;
  const values = new Float32Array(dimensions * rows);
  const query = normalizeF32(Float32Array.from({ length: dimensions }, (_, i) => (i % 7) - 3));
  const referenceQuery = Array.from(query);
  const expected = Array.from({ length: rows }, (_, i) => {
    const row = values.subarray(i * dimensions, (i + 1) * dimensions);
    row.set(normalizeF32(Float32Array.from({ length: dimensions }, (_, j) => ((i * j) % 11) - 5)));
    return cosineSimilarity(referenceQuery, row);
  });
  const matrix = Matrix.fromNormalizedRows(values, rows, dimensions);
  const scores = new Float64Array(rows);
  matrix.scoreAll(query, scores);
  for (const [i, score] of scores.entries()) assert.ok(Math.abs(score - expected[i]!) <= 1e-6);
  for (const ids of [
    Int32Array.of(31, 0, 63, 0),
    Int32Array.from({ length: 42 }, (_, i) => 63 - i),
  ]) {
    const subset = new Float32Array(ids.length);
    matrix.scoreSubset(query, ids, subset);
    subset.forEach((score, i) => assert.ok(Math.abs(score - expected[ids[i]!]!) <= 1e-6));
  }
  assert.throws(
    () => matrix.scoreSubset(query, Int32Array.of(rows), new Float32Array(1)),
    RangeError,
  );
  assert.throws(() => matrix.scoreAll(Float32Array.of(0), scores), RangeError);
  return matrix.byteLength;
}

test("vector kernels use contiguous JS when the optional addon is unavailable", async () => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith("@numkong/")) throw new Error("Platform addon unavailable");
      return next(specifier, context);
    },
  });
  try {
    const url = new URL("../../src/compute/vector-kernels.ts?without-addon", import.meta.url);
    const fallback: typeof import("../../src/compute/vector-kernels.ts") = await import(url.href);
    assert.equal(checkMatrix(fallback.PackedVectorMatrix), 64 * (129 * 4 + 8));
    const row = new Float32Array(129).fill(2);
    assert.equal(fallback.dotF32(row, row), 516);
  } finally {
    hooks.deregister();
  }
});

test("packed vector scores match scalar cosine for a full matrix and sparse and dense subsets", () => {
  checkMatrix(PackedVectorMatrix);
});
