import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { SharedScan } from "../../../src/compute/shared-scan.ts";
import test from "node:test";
import { boundary, seededRandom } from "../../helpers/boundaries.ts";
import { pairwise } from "../../helpers/combinations.ts";
import {
  DEFAULT_SEGMENT_CAPACITY,
  SegmentedVectorSoa,
} from "../../../src/compute/segmented-vector-soa.ts";
import { SIMD_MIN_DIMENSIONS, dotF32, normalizeF32 } from "../../../src/compute/vector-kernels.ts";

function seededVector(seed: number, dims: number): Float32Array {
  const out = new Float32Array(dims);
  for (let d = 0; d < dims; d++) {
    out[d] = Math.sin((seed + 1) * 0.73 + d * 0.19) + Math.cos((seed + 3) * 0.31 - d * 0.11);
  }
  return out;
}

test("SegmentedVectorSoa seals full segments into SIMD packed matrices and matches dotF32 scores", () => {
  const dims = 128;
  const total = 620; // 1 full sealed segment (512) + 1 unsealed tail (108)
  const soa = new SegmentedVectorSoa({ dimensions: dims, segmentCapacity: 512 });
  const unitRows = new Map<string, Float32Array>();
  const ids: string[] = [];

  for (let i = 0; i < total; i++) {
    const id = `m${i}`;
    const raw = seededVector(i, dims);
    assert.equal(soa.upsert(id, raw), true);
    unitRows.set(id, normalizeF32(raw));
    ids.push(id);
  }

  assert.equal(soa.aliveCount, total);
  assert.equal(soa.segmentCount, 2);

  // Full scan (packed + unsealed tail)
  const q = normalizeF32(seededVector(999, dims));
  const outAll = new Float64Array(ids.length);
  soa.scoreIds(q, ids, outAll);
  for (let i = 0; i < ids.length; i++) {
    const expected = dotF32(q, unitRows.get(ids[i]!)!);
    assert.ok(Math.abs(outAll[i]! - expected) < 1e-5);
  }

  // Sparse subset scan (< 40% of alive rows)
  const sparseIds = ids.slice(10, 40);
  const outSparse = new Float64Array(sparseIds.length);
  soa.scoreIds(q, sparseIds, outSparse);
  for (let i = 0; i < sparseIds.length; i++) {
    const expected = dotF32(q, unitRows.get(sparseIds[i]!)!);
    assert.ok(Math.abs(outSparse[i]! - expected) < 1e-5);
  }

  // Edge max query across packed + tail
  const edges = [
    { u: normalizeF32(seededVector(1001, dims)), muDot: 0.05 },
    { u: normalizeF32(seededVector(1002, dims)), muDot: -0.02 },
    { u: normalizeF32(seededVector(1003, dims)), muDot: 0.01 },
  ];
  const edgeOut = new Float64Array(ids.length);
  soa.scoreEdgesMax(edges, ids, edgeOut);
  for (let i = 0; i < ids.length; i++) {
    const row = unitRows.get(ids[i]!)!;
    const expected = Math.max(...edges.map(({ u, muDot }) => dotF32(row, u) - muDot));
    assert.ok(Math.abs(edgeOut[i]! - expected) < 1e-5);
  }
});

test("SegmentedVectorSoa incremental upsert/delete keeps mean, cosine, and aliveCount exact", () => {
  const dims = 128;
  const soa = new SegmentedVectorSoa({ dimensions: dims, segmentCapacity: 64 });
  const expectedUnits = new Map<string, Float32Array>();

  for (let i = 0; i < 80; i++) {
    const id = `row${i}`;
    const raw = seededVector(i, dims);
    soa.upsert(id, raw);
    expectedUnits.set(id, normalizeF32(raw));
  }
  soa.seal();

  // Overwrite an existing row in a sealed segment + delete another
  const updatedRaw = seededVector(555, dims);
  assert.equal(soa.upsert("row10", updatedRaw), true);
  expectedUnits.set("row10", normalizeF32(updatedRaw));
  assert.equal(soa.delete("row20"), true);
  assert.equal(soa.delete("row20"), false);
  expectedUnits.delete("row20");

  assert.equal(soa.aliveCount, 79);
  assert.equal(soa.has("row10"), true);
  assert.equal(soa.has("row20"), false);

  const gotMean = soa.computeMean();
  const naiveMean = new Float64Array(dims);
  for (const row of expectedUnits.values()) {
    for (let d = 0; d < dims; d++) naiveMean[d] = naiveMean[d]! + row[d]!;
  }
  for (let d = 0; d < dims; d++) {
    naiveMean[d] = naiveMean[d]! / expectedUnits.size;
    assert.ok(Math.abs(gotMean[d]! - naiveMean[d]!) < 1e-6);
  }

  const expectedCos = dotF32(expectedUnits.get("row10")!, expectedUnits.get("row30")!);
  assert.ok(Math.abs(soa.cosineBetween("row10", "row30") - expectedCos) < 1e-5);
  assert.equal(soa.cosineBetween("row20", "row30"), 0);
});

test("idle packing releases only derived bytes and restores exact scores on reuse", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dimensions = 128;
  const soa = new SegmentedVectorSoa({ dimensions, segmentCapacity: 64 });
  const ids = Array.from({ length: 128 }, (_, i) => String(i));
  ids.forEach((id, i) => assert.ok(soa.upsert(id, seededVector(i, dimensions))));
  soa.seal();
  const base = 2 * (64 * (dimensions * 4 + 9) + dimensions * 8);
  const q = normalizeF32(seededVector(333, dimensions));
  const score = () => {
    const result = new Float64Array(ids.length);
    soa.scoreIds(q, ids, result);
    return result;
  };
  assert.deepEqual(soa.residentBytes(), { total: base, packing: 0 });
  t.mock.timers.tick(20_000);
  const expected = score();
  const hot = soa.byteLength;
  assert.equal(hot, base + soa.residentBytes().packing);
  t.mock.timers.tick(20_000);
  assert.equal(soa.byteLength, hot);
  t.mock.timers.tick(10_001);
  // The optional native kernel may be unavailable. Only its packed copy expires.
  assert.equal(soa.byteLength, base);
  assert.deepEqual(score(), expected);
  assert.equal(soa.byteLength, hot);
  t.mock.timers.tick(30_001);
  assert.ok(soa.delete("0"));
  assert.ok(soa.upsert("next", q));
  assert.equal(soa.aliveCount, ids.length);
  assert.deepEqual(score().slice(1), expected.slice(1));
});

test("sealed tails trim flat storage without losing holes, scores or capacity on regrowth", () => {
  const dimensions = 128;
  const segmentCapacity = 130;
  const maxBytes = segmentCapacity * (4 * dimensions + 9) + 8 * dimensions;
  const soa = new SegmentedVectorSoa({ dimensions, segmentCapacity, maxBytes });
  const ids = Array.from({ length: segmentCapacity }, (_, i) => String(i));
  const append = (i: number) => assert.ok(soa.upsert(ids[i]!, seededVector(i, dimensions), i));
  for (let i = 0; i < 63; i++) append(i);
  soa.delete("1");
  const before = soa.getNormalizedRow("62")!.slice();
  soa.seal();
  assert.equal(soa.byteLength, maxBytes - (segmentCapacity - 64) * dimensions * 4);
  for (let i = 63; i < segmentCapacity; i++) {
    append(i);
    soa.seal();
    assert.ok(soa.byteLength <= maxBytes);
  }
  assert.equal(soa.byteLength, maxBytes);
  assert.deepEqual(soa.getNormalizedRow("62"), before);
  assert.equal(soa.has("1"), false);
  assert.ok(soa.upsert("new", seededVector(900, dimensions)));
  assert.deepEqual(soa.getNormalizedRow("62"), before);
  assert.equal(soa.upsert("overflow", seededVector(901, dimensions)), false);
});

test("SegmentedVectorSoa enforces maxBytes cleanly and preserves scores across explicit seal()", () => {
  const dims = 128;
  // One 64-row segment uses ~33 KiB; cap at 50 KiB allows 1 segment but refuses a 2nd.
  const soa = new SegmentedVectorSoa({
    dimensions: dims,
    segmentCapacity: 64,
    maxBytes: 50 * 1024,
  });
  for (let i = 0; i < 64; i++) {
    assert.equal(soa.upsert(`r${i}`, seededVector(i, dims)), true);
  }
  assert.equal(soa.upsert("overflow", seededVector(99, dims)), false);
  assert.equal(soa.aliveCount, 64);

  // Separate unsealed vs sealed score parity on <512 rows (>=32 rows)
  const bulk = new SegmentedVectorSoa({ dimensions: dims, segmentCapacity: 512 });
  const ids: string[] = [];
  for (let i = 0; i < 48; i++) {
    const id = `b${i}`;
    bulk.upsert(id, seededVector(i + 10, dims));
    ids.push(id);
  }
  const q = normalizeF32(seededVector(777, dims));
  const beforeSeal = new Float64Array(ids.length);
  const afterSeal = new Float64Array(ids.length);
  bulk.scoreIds(q, ids, beforeSeal);
  bulk.seal();
  bulk.scoreIds(q, ids, afterSeal);
  for (let i = 0; i < ids.length; i++) {
    assert.ok(Math.abs(beforeSeal[i]! - afterSeal[i]!) < 1e-5);
  }
});

test("SegmentedVectorSoa Chunk Zone Map filters time windows and scoreCrossSessionEdgesMax excludes same session", () => {
  const dims = 128;
  const soa = new SegmentedVectorSoa({ dimensions: dims, segmentCapacity: 64 });
  const ids: string[] = [];
  const sessions: (string | null)[] = [];
  const unitRows = new Map<string, Float32Array>();

  // Seg 0: times 1000..1063, Seg 1: times 5000..5063, Seg 2 (tail): one unknown time + 9000..
  for (let i = 0; i < 140; i++) {
    const id = `z${i}`;
    const raw = seededVector(i + 20, dims);
    const t = i < 64 ? 1000 + i : i < 128 ? 5000 + (i - 64) : i === 128 ? undefined : 9000 + i;
    const sess = i % 3 === 0 ? "s0" : i % 3 === 1 ? "s1" : "s2";
    soa.upsert(id, raw, t);
    unitRows.set(id, normalizeF32(raw));
    ids.push(id);
    sessions.push(sess);
  }
  soa.seal();

  // Window [4900, 5010] skips Seg 0 completely and retains Seg 1 [5000..5010] plus unknown-time row z128
  const filtered = soa.filterIdsByTimeWindow(ids, 4900, 5010);
  const expectedFiltered = [...Array.from({ length: 11 }, (_, k) => `z${64 + k}`), "z128"];
  assert.deepEqual(filtered, expectedFiltered);

  // Cross-session edges excluding s0 and s1 (note: if all edges exclude s0? Here e0=s0, e1=s1, e2=s2 so every row sees 2 edges;
  // plus also test all-excluded rows via a single s0 edge!)
  const singleEdge = [{ u: normalizeF32(seededVector(800, dims)), muDot: 0.03, sessionId: "s0" }];
  const out = new Float64Array(ids.length);
  const hasCross = new Uint8Array(ids.length);
  soa.scoreCrossSessionEdgesMax(singleEdge, ids, sessions, out, hasCross);
  let matchedSum = 0;
  let matchedCount = 0;
  for (let i = 0; i < ids.length; i++) {
    if (sessions[i] === "s0") {
      assert.equal(hasCross[i], 0);
    } else {
      assert.equal(hasCross[i], 1);
      const expected = dotF32(unitRows.get(ids[i]!)!, singleEdge[0]!.u) - singleEdge[0]!.muDot;
      assert.ok(Math.abs(out[i]! - expected) < 1e-5);
      matchedSum += out[i]!;
      matchedCount++;
    }
  }
  const expectedMean = matchedSum / matchedCount;
  for (let i = 0; i < ids.length; i++) {
    if (sessions[i] === "s0") assert.ok(Math.abs(out[i]! - expectedMean) < 1e-5);
  }
});

test("SegmentedVectorSoa resolveIds reuses segment buckets across mean, edge, cross, and pair cosine", () => {
  const dims = 128;
  const soa = new SegmentedVectorSoa({ dimensions: dims, segmentCapacity: 64 });
  const ids: string[] = [];
  const sessions: (string | null)[] = [];
  for (let i = 0; i < 140; i++) {
    const id = `r${i}`;
    soa.upsert(id, seededVector(i + 50, dims));
    ids.push(id);
    sessions.push(i % 2 === 0 ? "a" : "b");
  }
  soa.seal();

  // Subset includes all of Seg 0 (sumVec fast path), partial Seg 1, and skips Seg 2.
  const subset = [...ids.slice(0, 64), ...ids.slice(64, 74)];
  const subsetSessions = [...sessions.slice(0, 64), ...sessions.slice(64, 74)];
  const lookup = soa.resolveIds(subset);
  assert.equal(lookup.allPresent, true);
  assert.equal(lookup.resolvedCount, subset.length);

  // Mean parity vs explicit scalar mean over subset
  const resolvedMean = soa.computeMeanResolved(lookup);
  const directMean = soa.computeMean(subset);
  const scalarMean = new Float64Array(dims);
  for (const id of subset) {
    const row = soa.getNormalizedRow(id)!;
    for (let d = 0; d < dims; d++) scalarMean[d] = scalarMean[d]! + row[d]!;
  }
  for (let d = 0; d < dims; d++) {
    assert.ok(Math.abs(resolvedMean[d]! - scalarMean[d]! / subset.length) < 1e-12);
    assert.ok(Math.abs(directMean[d]! - resolvedMean[d]!) < 1e-12);
  }

  // ScoreIds / scoreEdgesMax / scoreCrossSessionEdgesMax / cosineBetween parity
  const q = normalizeF32(seededVector(901, dims));
  const outA = new Float64Array(subset.length);
  const outB = new Float64Array(subset.length);
  soa.scoreIdsResolved(q, lookup, outA);
  soa.scoreIds(q, subset, outB);
  assert.deepEqual(outA, outB);

  const edges = [
    { u: normalizeF32(seededVector(902, dims)), muDot: 0.01 },
    { u: normalizeF32(seededVector(903, dims)), muDot: 0.02 },
  ];
  soa.scoreEdgesMaxResolved(edges, lookup, outA);
  soa.scoreEdgesMax(edges, subset, outB);
  assert.deepEqual(outA, outB);

  const crossEdges = [{ u: normalizeF32(seededVector(904, dims)), muDot: 0.01, sessionId: "a" }];
  const hasA = new Uint8Array(subset.length);
  const hasB = new Uint8Array(subset.length);
  soa.scoreCrossSessionEdgesMaxResolved(crossEdges, lookup, subsetSessions, outA, hasA);
  soa.scoreCrossSessionEdgesMax(crossEdges, subset, subsetSessions, outB, hasB);
  assert.deepEqual(outA, outB);
  assert.deepEqual(hasA, hasB);

  for (let i = 1; i < 20; i++) {
    assert.ok(
      Math.abs(
        soa.cosineBetweenResolved(lookup, i, i - 1) - soa.cosineBetween(subset[i]!, subset[i - 1]!),
      ) < 1e-12,
    );
  }
});

test("SegmentedVectorSoa computeMeanResolved complement-sum matches dense segment with deletions", () => {
  const dims = 128;
  const soa = new SegmentedVectorSoa({ dimensions: dims, segmentCapacity: 64 });
  const ids: string[] = [];
  for (let i = 0; i < 64; i++) {
    const id = `c${i}`;
    soa.upsert(id, seededVector(i + 200, dims));
    ids.push(id);
  }
  // Delete 4 rows, then take 50 of the remaining 60 (> half -> triggers complement-sum path)
  for (const delId of ["c2", "c17", "c33", "c58"]) soa.delete(delId);
  soa.seal();
  const subset = ids.filter((id) => !["c2", "c17", "c33", "c58"].includes(id)).slice(0, 50);
  const resolvedMean = soa.computeMeanResolved(soa.resolveIds(subset));
  const scalarMean = new Float64Array(dims);
  for (const id of subset) {
    const row = soa.getNormalizedRow(id)!;
    for (let d = 0; d < dims; d++) scalarMean[d] = scalarMean[d]! + row[d]!;
  }
  for (let d = 0; d < dims; d++) {
    assert.ok(Math.abs(resolvedMean[d]! - scalarMean[d]! / subset.length) < 1e-12);
  }
});

function assertNear(actual: Float64Array, expected: Float64Array, tolerance = 1e-5) {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < actual.length; i++) {
    assert.ok(Math.abs(actual[i]! - expected[i]!) < tolerance, `mismatch at ${i}`);
  }
}

test("flat rows displace packing under pressure without changing any score path", () => {
  const dimensions = 128;
  const segmentCapacity = 64;
  const full = new SegmentedVectorSoa({ dimensions, segmentCapacity });
  const ids = Array.from({ length: segmentCapacity * 4 }, (_, i) => String(i));
  full.upsert("0", seededVector(0, dimensions));
  const maxBytes = 4 * full.byteLength;
  const tight = new SegmentedVectorSoa({ dimensions, segmentCapacity, maxBytes });
  for (const id of ids) {
    const row = seededVector(Number(id), dimensions);
    if (id !== "0") full.upsert(id, row);
    assert.ok(tight.upsert(id, row));
    assert.ok(tight.byteLength <= maxBytes);
    if (id === "64") assert.equal(tight.byteLength, maxBytes / 2);
  }
  tight.seal();
  full.seal();
  assert.equal(tight.byteLength, maxBytes);
  assert.equal(full.byteLength, maxBytes);
  assertNear(tight.computeMean(), full.computeMean(), 1e-12);
  const q = normalizeF32(seededVector(551, dimensions));
  const edges = [
    { u: q, muDot: 0.1, sessionId: "a" },
    { u: normalizeF32(seededVector(552, dimensions)), muDot: -0.02, sessionId: "b" },
  ];
  const sessions = ids.map((_, i) => (i % 2 ? "a" : "b"));
  const a = new Float64Array(ids.length);
  const b = new Float64Array(ids.length);
  tight.scoreIds(q, ids, a);
  full.scoreIds(q, ids, b);
  assertNear(a, b);
  const ta = tight.resolveIds(ids);
  const fb = full.resolveIds(ids);
  tight.scoreEdgesMaxResolved(edges, ta, a);
  full.scoreEdgesMaxResolved(edges, fb, b);
  assertNear(a, b);
  const flags = new Uint8Array(ids.length);
  tight.scoreCrossSessionEdgesMaxResolved(edges, ta, sessions, a, flags);
  full.scoreCrossSessionEdgesMaxResolved(edges, fb, sessions, b, flags);
  assertNear(a, b);
});

test("page pressure drops partial packing even when a few copies would fit", () => {
  const dimensions = 1024,
    segmentCapacity = 512;
  const page = segmentCapacity * (dimensions * 4 + 9) + dimensions * 8;
  const soa = new SegmentedVectorSoa({
    dimensions,
    segmentCapacity,
    maxBytes: 5 * page + page / 2,
  });
  const ids = Array.from({ length: 4 * segmentCapacity }, (_, i) => String(i));
  const q = normalizeF32(seededVector(100, dimensions));
  ids.forEach((id, i) => {
    assert.ok(soa.upsert(id, seededVector(i, dimensions)));
    if (i === segmentCapacity * 2 - 1) {
      soa.seal();
      soa.scoreIds(q, ids.slice(0, i + 1), new Float64Array(i + 1));
    }
  });
  soa.seal();
  const scores = new Float64Array(ids.length);
  soa.scoreIds(q, ids, scores);
  assert.deepEqual(soa.residentBytes(), { total: 4 * page, packing: 0 });
  assert.ok(Math.abs(scores[100]! - 1) < 1e-5);
  soa.releasePacking();
  soa.seal();
  soa.scoreIds(q, ids, scores);
  assert.equal(soa.byteLength, 4 * page);
});

test("empty pages release base and packed bytes and reuse indices without moving survivors", () => {
  const soa = new SegmentedVectorSoa({ dimensions: 128, segmentCapacity: 32 });
  const ids = Array.from({ length: 64 }, (_, i) => String(i));
  for (const id of ids) soa.upsert(id, seededVector(Number(id), 128), Number(id));
  soa.seal();
  assert.equal(soa.segmentCount, 2);
  const q = normalizeF32(seededVector(42, 128));
  soa.scoreIds(q, ids, new Float64Array(ids.length));
  const before = soa.byteLength;
  const kept = ids.slice(32);
  const scores = new Float64Array(32);
  soa.scoreIds(q, kept, scores);
  for (const id of ids.slice(0, 32)) assert.ok(soa.delete(id));
  assert.equal(soa.segmentCount, 1);
  assert.equal(soa.byteLength, before / 2);
  soa.seal();
  assertNear(soa.computeMean(), soa.computeMean(kept), 1e-12);
  assert.deepEqual(soa.filterIdsByTimeWindow(ids, 31, 33), ["32", "33"]);
  soa.upsert("later", q, 100);
  assert.deepEqual([...soa.resolveIds(["32", "later"]).segIdxOf], [1, 0]);
  const after = new Float64Array(32);
  soa.scoreIds(q, kept, after);
  assert.deepEqual(after, scores);
  assert.ok(Math.abs(soa.cosineBetween("later", "32") - scores[0]!) < 1e-5);
  soa.delete("34");
  soa.upsert("unknown", q);
  soa.compact();
  assert.deepEqual([...soa.resolveIds(["32", "later", "unknown"]).segIdxOf], [0, 0, 1]);
  assert.deepEqual(soa.filterIdsByTimeWindow([...ids, "later", "unknown"], 99, 100), [
    "later",
    "unknown",
  ]);
  for (const id of [...kept, "later", "unknown"]) soa.delete(id);
  assert.equal(soa.segmentCount, 0);
  assert.equal(soa.byteLength, 0);
  assert.ok(soa.upsert("new", q, 5));
  assert.equal(soa.segmentCount, 1);
});

test("budget pressure compacts holes during churn, including overwrites at exact capacity", () => {
  const dimensions = 8;
  const segmentCapacity = 8;
  const maxBytes = 3 * (segmentCapacity * (dimensions * 4 + 9) + dimensions * 8);
  const soa = new SegmentedVectorSoa({ dimensions, segmentCapacity, maxBytes });
  const ids = Array.from({ length: 24 }, (_, i) => String(i));
  for (let round = 0; round < 12; round++) {
    const live = round < 10 ? ids.slice(0, 16) : ids;
    const expected = new Float64Array(dimensions);
    for (let i = 0; i < live.length; i++) {
      const index = (i * 7) % live.length;
      const time = round * 100 + index;
      const row = seededVector(time, dimensions);
      assert.ok(soa.upsert(live[index]!, row, time));
      assert.ok(soa.byteLength <= maxBytes);
      const unit = normalizeF32(row);
      for (let d = 0; d < dimensions; d++) expected[d] = expected[d]! + unit[d]! / live.length;
    }
    assert.equal(soa.aliveCount, live.length);
    assert.equal(soa.byteLength, (soa.segmentCount * maxBytes) / 3);
    assertNear(soa.computeMean(), expected, 1e-12);
    assert.deepEqual(soa.filterIdsByTimeWindow(ids, round * 100 + 4, round * 100 + 7), [
      "4",
      "5",
      "6",
      "7",
    ]);
    for (const id of live)
      assert.deepEqual(
        soa.getNormalizedRow(id),
        normalizeF32(seededVector(round * 100 + Number(id), dimensions)),
      );
  }
  assert.equal(soa.upsert("overflow", seededVector(10, dimensions)), false);
  assert.equal(soa.aliveCount, 24);
});

test("five scalar anchors preserve each dot reduction and candidate order", () => {
  for (const dimensions of [128, 131, 384, 1024]) {
    const soa = new SegmentedVectorSoa({ dimensions, segmentCapacity: 512 });
    for (let i = 0; i < 11; i++) soa.upsert(String(i), seededVector(i, dimensions));
    const ids = ["9", "2", "missing", "10", "2", "0"];
    const lookup = soa.resolveIds(ids);
    const edges = Array.from({ length: 5 }, (_, i) => ({
      u: normalizeF32(seededVector(41 + i, dimensions)),
      muDot: i === 2 ? NaN : 1 + i / 100,
    }));
    const expected = Float64Array.from(ids, (id) => {
      const row = soa.getNormalizedRow(id);
      if (!row) return 0;
      return Math.max(
        ...edges
          .filter((e) => Number.isFinite(e.muDot))
          .map(({ u, muDot }) => {
            const lanes = [0, 0, 0, 0];
            row.forEach((x, i) => {
              const lane = i < dimensions - (dimensions % 4) ? i % 4 : 0;
              lanes[lane] = lanes[lane]! + x * u[i]!;
            });
            return lanes[0]! + lanes[1]! + (lanes[2]! + lanes[3]!) - muDot;
          }),
      );
    });
    const out = new Float64Array(lookup.count);
    soa.scoreEdgesMaxResolved(edges, lookup, out);
    assert.deepEqual(out, expected);
  }
});

test("shared vector scores match scalar dots across segment, SIMD and lane boundaries", () => {
  const adjacent = (center: number, label: string) =>
    boundary(center, { label, neighbors: [-1, 1], domain: "positive-int" }).map(
      (input) => input.value,
    );
  const cases = pairwise(
    adjacent(DEFAULT_SEGMENT_CAPACITY, "rows"),
    [...adjacent(SIMD_MIN_DIMENSIONS, "dimensions"), ...adjacent(512, "dimensions")],
    [2, 3, 4],
    [0, 1],
  );
  // Exercise the second rollover without multiplying all dimension and lane combinations.
  for (const rows of adjacent(2 * DEFAULT_SEGMENT_CAPACITY, "rows"))
    cases.push([rows, SIMD_MIN_DIMENSIONS, 4, 0]);
  for (const [rows, dimensions, width, reverse] of cases) {
    const random = seededRandom(rows * 65537 + dimensions);
    const vector = () => Float32Array.from({ length: dimensions }, () => random() * 2 - 1);
    const soa = new SegmentedVectorSoa({ dimensions });
    const ids = Array.from({ length: rows }, (_, i) => String(i));
    for (const id of ids) assert.ok(soa.upsert(id, vector()));
    if (reverse) ids.reverse();
    const columns = Array.from({ length: width }, () => ({
      queries: [{ u: normalizeF32(vector()), muDot: 0 }],
      out: new Float64Array(rows),
    }));
    soa.scoreShared(soa.resolveIds(ids), columns);
    for (const [lane, { queries, out }] of columns.entries()) {
      const query = queries[0]!.u;
      for (const [i, id] of ids.entries()) {
        const row = soa.getNormalizedRow(id)!;
        let dot = 0;
        for (let d = 0; d < dimensions; d++) dot += row[d]! * query[d]!;
        assert.ok(
          Math.abs(out[i]! - dot) < 1e-12,
          `rows=${rows} dims=${dimensions} width=${width} reverse=${reverse} lane=${lane} id=${id}`,
        );
      }
    }
  }
});

test("shared vector and anchor scans preserve packed, sparse and missing row scores", () => {
  const dimensions = 128;
  const soa = new SegmentedVectorSoa({ dimensions, segmentCapacity: 64 });
  const ids = Array.from({ length: 73 }, (_, i) => String(i));
  ids.forEach((id, i) => soa.upsert(id, seededVector(i, dimensions)));
  soa.delete("5");
  for (const selected of [ids, ["7", "missing", "4", "7", "65"]]) {
    const lookup = soa.resolveIds(selected);
    for (const width of [2, 3, 4])
      for (const size of [1, 5]) {
        const columns = Array.from({ length: width }, (_, i) => ({
          queries: Array.from({ length: size }, (_, j) => ({
            u: normalizeF32(seededVector(i * 5 + j, dimensions)),
            muDot: size === 1 ? 0 : j / 13,
          })),
          out: new Float64Array(selected.length),
        }));
        soa.scoreShared(lookup, columns);
        for (const { queries, out } of columns) {
          const expected = new Float64Array(selected.length);
          if (size === 1) soa.scoreIdsResolved(queries[0]!.u, lookup, expected);
          else soa.scoreEdgesMaxResolved(queries, lookup, expected);
          assert.deepEqual(out, expected);
        }
      }
  }
});

test("shared anchors restore permutations and isolate incompatible or incomplete rows", async () => {
  const dimensions = 128;
  const soa = new SegmentedVectorSoa({ dimensions, segmentCapacity: 64 });
  for (let i = 0; i < 66; i++) {
    const row = new Float32Array(dimensions);
    row[i] = 1;
    soa.upsert(String(i), row);
  }
  const scan = new SharedScan([[], []]);
  async function lane(ids: string[], bias: number) {
    const out = new Float64Array(ids.length);
    const queries = Array.from({ length: 5 }, (_, k) => ({
      u: Float32Array.from({ length: dimensions }, (_, i) => i + bias - Math.abs(k - (i % 5))),
      muDot: 0,
    }));
    const width = await scan.anchors({ soa, lookup: soa.resolveIds(ids), queries, out });
    assert.deepEqual(
      out,
      Float64Array.from(ids, (id) => (id === "missing" ? 0 : Number(id) + bias)),
    );
    return width;
  }
  const pair = (a: string[], b: string[]) => Promise.all([lane(a, 1), lane(b, 10)]);
  assert.deepEqual(await pair(["0", "65", "1"], ["1", "0", "65"]), [2, 2]);
  assert.deepEqual(await pair(["0", "65", "1"], ["2", "0", "65"]), [1, 1]);
  assert.deepEqual(await pair(["0", "missing"], ["missing", "0"]), [1, 1]);
  assert.equal(await lane(["65"], 3), 1);
});

test("native shared scans pack queries once and reuse the score tile across full segments", (t) => {
  const require = createRequire(import.meta.url);
  let native: {
    dotsPack: (...args: unknown[]) => unknown;
    dotsPacked: (...args: unknown[]) => void;
  };
  try {
    native = require(`@numkong/${process.platform}-${process.arch}`);
  } catch (error) {
    if (
      ["MODULE_NOT_FOUND", "ERR_DLOPEN_DISABLED"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      return t.skip("Optional NumKong addon unavailable");
    throw error;
  }
  const dimensions = 1024;
  const soa = new SegmentedVectorSoa({ dimensions, segmentCapacity: 512 });
  const ids = Array.from({ length: 1043 }, (_, i) => String(i));
  ids.forEach((id, i) => soa.upsert(id, seededVector(i, dimensions)));
  soa.seal();
  const lookup = soa.resolveIds(ids);
  const pack = t.mock.method(native, "dotsPack");
  const score = t.mock.method(native, "dotsPacked");
  for (const size of [1, 5]) {
    const width = 4 * size;
    const columns = Array.from({ length: 4 }, (_, i) => ({
      queries: Array.from({ length: size }, (_, j) => ({
        u: normalizeF32(seededVector(i * size + j, dimensions)),
        muDot: 0,
      })),
      out: new Float64Array(ids.length),
    }));
    soa.scoreShared(lookup, columns);
    assert.deepEqual(
      pack.mock.calls.map((c) => c.arguments.slice(1, 3)),
      [[width, dimensions]],
    );
    const calls = score.mock.calls.map((c) => c.arguments);
    assert.deepEqual(
      calls.map((args) => args.slice(3, 6)),
      [
        [512, width, dimensions],
        [512, width, dimensions],
      ],
    );
    assert.equal(calls[0]![1], calls[1]![1]);
    assert.equal(calls[0]![2], calls[1]![2]);
    assert.equal((calls[0]![2] as Float64Array).length, 512 * width);
    assert.equal(soa.residentBytes().packing, 0);
    pack.mock.resetCalls();
    score.mock.resetCalls();
  }
});

test("dense query packing reuses flat rows without growing resident storage", () => {
  const dimensions = 1024;
  const soa = new SegmentedVectorSoa({
    dimensions,
    segmentCapacity: 512,
    maxBytes: 7 * 1024 * 1024,
  });
  const ids = Array.from({ length: 1043 }, (_, i) => String(i));
  ids.forEach((id, i) => assert.ok(soa.upsert(id, seededVector(i, dimensions))));
  const selected = [...ids.reverse(), "missing", "33"];
  const lookup = soa.resolveIds(selected);
  const before = soa.residentBytes();
  for (const width of [2, 4])
    for (const size of [1, 5]) {
      const columns = Array.from({ length: width }, (_, i) => ({
        queries: Array.from({ length: size }, (_, j) => ({
          u: normalizeF32(seededVector(i * size + j, dimensions)),
          muDot: j === 3 ? NaN : j / 13,
        })),
        out: new Float64Array(selected.length),
      }));
      soa.scoreShared(lookup, columns);
      for (const { queries, out } of columns) {
        const expected = new Float64Array(out.length);
        soa.scoreEdgesMaxResolved(queries, lookup, expected);
        for (let i = 0; i < out.length; i++) assert.ok(Math.abs(out[i]! - expected[i]!) < 1e-12);
      }
    }
  assert.deepEqual(soa.residentBytes(), before);
});
