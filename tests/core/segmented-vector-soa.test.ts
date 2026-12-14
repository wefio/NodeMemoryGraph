import assert from "node:assert/strict";
import test from "node:test";
import { SegmentedVectorSoa } from "../../src/compute/segmented-vector-soa.ts";
import { dotF32, normalizeF32 } from "../../src/compute/vector-kernels.ts";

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
