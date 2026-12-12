/** Kernel-only probe. Compare identical row order, with all outputs materialized. */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { load } from "sqlite-vec";
import { httpHash } from "../../src/host/http/memory-http-protocol.ts";
import { cosineScorerWithNorm, normalizedDot } from "../../src/compute/vector.ts";
import {
  PackedVectorMatrix,
  squaredL2Norm,
  normalizeF32,
} from "../../src/compute/vector-kernels.ts";
import { percentileNearestRank } from "../../scripts/lib/stats.ts";
const [database, user] = process.argv.slice(2);
assert(database && user, "Pass an HTTP SQLite copy and a user id");
const db = new DatabaseSync(database, { readOnly: true, allowExtension: true });
load(db);
db.enableLoadExtension(false);
const n = 4096,
  d = 1024;
const ns = "http:" + httpHash(user);
const sql =
  " FROM nmg_memory_vectors WHERE namespace=? AND dimensions=1024 ORDER BY model,id LIMIT 4096";
const rows = db
  .prepare("SELECT vector" + sql)
  .all(ns)
  .map(({ vector }) => {
    assert(vector instanceof Uint8Array && vector.byteLength === 4 * d);
    return new Float32Array(vector.slice().buffer);
  });
assert.equal(rows.length, n);
const querySql = db.prepare("SELECT 1-vec_distance_cosine(vector,?) AS score" + sql);
const matrix = new Float32Array(n * d);
rows.forEach((r, i) => matrix.set(r, i * d));
const start = performance.now();
const norms = Float64Array.from(rows, squaredL2Norm);
const normMs = performance.now() - start;
const packStart = performance.now();
const packed = PackedVectorMatrix.fromNormalizedRows(matrix, n, d);
const packMs = performance.now() - packStart;
const timings = Array.from({ length: 4 }, () => [] as number[]);
const errors = [0, 0, 0, 0];
for (let i = 0; i < 36; i++) {
  const q = normalizeF32(rows[i * 103]!);
  const score = cosineScorerWithNorm(q);
  const qNorm = squaredL2Norm(q);
  const ops = [
    () => Float64Array.from(rows, (r) => score(r)),
    () => Float64Array.from(rows, (r, j) => score(r, norms[j])),
    () => {
      const out = new Float64Array(n);
      packed.scoreAll(q, out);
      for (let j = 0; j < n; j++) out[j] = normalizedDot(out[j]!, qNorm, norms[j]!);
      return out;
    },
    () => Float64Array.from(querySql.all(q, ns), (r) => Number(r.score)),
  ];
  const answers: Float64Array[] = [];
  for (let j = 0; j < 4; j++) {
    const k = (i + j) % 4;
    const from = performance.now();
    answers[k] = ops[k]!();
    const ms = performance.now() - from;
    if (i >= 4) timings[k]!.push(ms);
  }
  assert.deepEqual(answers[0], answers[1]);
  for (const [k, values] of answers.entries()) {
    assert.equal(values.length, n);
    for (const [j, v] of values.entries())
      errors[k] = Math.max(errors[k]!, Math.abs(v - answers[0]![j]!));
  }
}
db.close();
process.stdout.write(
  JSON.stringify(
    {
      n,
      d,
      normMs,
      packMs,
      packedBytes: packed.byteLength,
      arms: ["row", "norm", "packed", "sql"].map((id, i) => ({
        id,
        maxError: errors[i],
        ms: [0.5, 0.95, 0.99].map((p) => percentileNearestRank(timings[i]!, p)),
      })),
    },
    null,
    2,
  ),
);
