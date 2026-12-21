import assert from "node:assert/strict";
import test from "node:test";

import {
  dotTailStrided,
  resolvePrefixDims,
  selectTopKIndices,
} from "../../../src/compute/mrl-two-stage.ts";
import { SegmentedVectorSoa } from "../../../src/compute/segmented-vector-soa.ts";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeMrlVector(
  rng: () => number,
  dims: number,
  base?: Float32Array,
  noise = 0.08,
): Float32Array {
  const v = new Float32Array(dims);
  let n2 = 0;
  for (let d = 0; d < dims; d++) {
    // Matryoshka-style energy decay across dimensions.
    const decay = 1 / Math.sqrt(1 + d / 64);
    const g = (rng() + rng() + rng() - 1.5) * 2;
    const val = base ? base[d]! + g * noise * decay : g * decay;
    v[d] = val;
    n2 += val * val;
  }
  const inv = 1 / Math.sqrt(n2);
  for (let d = 0; d < dims; d++) v[d] = v[d]! * inv;
  return v;
}

function bruteForceTopK(
  soa: SegmentedVectorSoa,
  ids: readonly string[],
  query: Float32Array,
  k: number,
): { idx: number[]; scores: number[] } {
  const lookup = soa.resolveIds(ids);
  const full = new Float64Array(ids.length);
  soa.scoreIdsResolved(query, lookup, full);
  const entries = ids
    .map((_, i) => ({ i, s: full[i]! }))
    .filter((_, i) => lookup.segIdxOf[i]! >= 0)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .slice(0, k);
  return { idx: entries.map((e) => e.i), scores: entries.map((e) => e.s) };
}

test("resolvePrefixDims selects defaults and validates explicit bounds", () => {
  assert.equal(resolvePrefixDims(1024), 256);
  assert.equal(resolvePrefixDims(512), 128);
  assert.equal(resolvePrefixDims(256), 64);
  assert.equal(resolvePrefixDims(128), 0);
  assert.equal(resolvePrefixDims(1024, 64), 64);
  assert.throws(() => resolvePrefixDims(128, 8), RangeError);
  assert.throws(() => resolvePrefixDims(128, 128), RangeError);
});

test("prefix + dotTailStrided matches full dot product within 1e-5", () => {
  const rng = mulberry32(1);
  const dims = 1024;
  const prefixDims = 256;
  const doc = makeMrlVector(rng, dims);
  const query = makeMrlVector(rng, dims);
  let full = 0;
  let prefix = 0;
  for (let d = 0; d < dims; d++) {
    const prod = doc[d]! * query[d]!;
    full += prod;
    if (d < prefixDims) prefix += prod;
  }
  const tail = dotTailStrided(doc, 0, query, prefixDims, dims);
  assert.ok(Math.abs(prefix + tail - full) < 1e-5);
});

test("selectTopKIndices returns the exact k largest indices", () => {
  const scores = Float64Array.from([0.2, 0.9, 0.1, 0.7, 0.9, 0.3]);
  const top = [...selectTopKIndices(scores, scores.length, 3)].sort((a, b) => a - b);
  assert.deepEqual(top, [1, 3, 4]);
});

test("topKExact matches exhaustive Top-K identically across segments, holes, and k values", () => {
  const rng = mulberry32(42);
  const dims = 512;
  const soa = new SegmentedVectorSoa({ dimensions: dims, segmentCapacity: 128 });
  const ids: string[] = [];
  const centroids = Array.from({ length: 16 }, () => makeMrlVector(rng, dims));
  for (let i = 0; i < 600; i++) {
    const id = `m${i}`;
    ids.push(id);
    soa.upsert(id, makeMrlVector(rng, dims, centroids[i % centroids.length], 0.12));
  }
  // Leave deleted holes inside multiple segments.
  for (let i = 0; i < 600; i += 11) soa.delete(`m${i}`);
  soa.seal();

  const lookup = soa.resolveIds(ids);
  const query = makeMrlVector(rng, dims, centroids[3], 0.05);
  for (const k of [1, 10, 50, 999]) {
    const exact = bruteForceTopK(soa, ids, query, k);
    const pruned = soa.topKExact(query, lookup, k, { prefixDims: 128 });
    assert.equal(pruned.count, exact.idx.length);
    assert.deepEqual([...pruned.candIdx], exact.idx);
    for (let i = 0; i < pruned.count; i++) {
      assert.ok(Math.abs(pruned.scores[i]! - exact.scores[i]!) < 1e-5);
    }
    if (k <= 20) {
      assert.ok(
        pruned.stage2Evaluated < lookup.resolvedCount,
        `expected pruning at k=${k}, evaluated ${pruned.stage2Evaluated}/${lookup.resolvedCount}`,
      );
    }
  }
});

test("topKTwoStage evaluates only shortlist tail dots, handles mutations, and achieves >=0.99 recall on MRL vectors", () => {
  const rng = mulberry32(7);
  const dims = 1024;
  const soa = new SegmentedVectorSoa({ dimensions: dims, segmentCapacity: 256 });
  const ids: string[] = [];
  const centroids = Array.from({ length: 24 }, () => makeMrlVector(rng, dims));
  for (let i = 0; i < 2000; i++) {
    const id = `doc-${i}`;
    ids.push(id);
    soa.upsert(id, makeMrlVector(rng, dims, centroids[i % centroids.length], 0.25));
  }
  soa.seal();
  const lookup = soa.resolveIds(ids);

  const k = 20;
  const shortlist = 160;
  let hits = 0;
  let total = 0;
  for (let q = 0; q < 20; q++) {
    const query = makeMrlVector(rng, dims, centroids[q % centroids.length], 0.12);
    const truth = bruteForceTopK(soa, ids, query, k);
    const approx = soa.topKTwoStage(query, lookup, k, {
      prefixDims: 256,
      shortlistSize: shortlist,
    });
    assert.equal(approx.count, k);
    assert.equal(approx.stage2Evaluated, shortlist);
    const truthSet = new Set(truth.idx);
    for (let i = 0; i < approx.count; i++) {
      if (truthSet.has(approx.candIdx[i]!)) hits++;
      total++;
    }
  }
  assert.ok(hits / total >= 0.99, `expected >=0.99 recall, got ${hits / total}`);

  // Mutation + releasePacking safety.
  const bytesWithPrefix = soa.byteLength;
  soa.releasePacking();
  assert.ok(soa.byteLength <= bytesWithPrefix);

  const hot = makeMrlVector(rng, dims, centroids[0], 0.01);
  soa.upsert("doc-new", hot);
  const updatedIds = [...ids, "doc-new"];
  const updatedLookup = soa.resolveIds(updatedIds);
  const after = soa.topKTwoStage(hot, updatedLookup, 10, { prefixDims: 256, shortlistSize: 64 });
  assert.equal(updatedIds[after.candIdx[0]!], "doc-new");
  assert.ok(Math.abs(after.scores[0]! - 1) < 1e-5);
});
