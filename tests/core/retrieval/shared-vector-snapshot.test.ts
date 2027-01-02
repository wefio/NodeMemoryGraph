import assert from "node:assert/strict";
import test from "node:test";
import {
  ProgressiveBinaryMatrix,
  encodeProgressiveVector,
} from "../../../src/compute/progressive-vectors.ts";
import { SegmentedVectorSoa } from "../../../src/compute/segmented-vector-soa.ts";

function makeVec(seed: number, dims: number): Float32Array {
  const vec = new Float32Array(dims);
  let sum = 0;
  for (let d = 0; d < dims; d++) {
    const x = Math.sin(seed * 0.17 + d * 0.31) + Math.cos(seed * 0.07 - d * 0.11);
    vec[d] = x;
    sum += x * x;
  }
  const inv = 1 / Math.sqrt(sum);
  for (let d = 0; d < dims; d++) vec[d] *= inv;
  return vec;
}

test("SegmentedVectorSoa shared snapshot preserves exact scores and reuses SharedArrayBuffers", () => {
  const dims = 256;
  const rows = 64;
  const soa = new SegmentedVectorSoa({ dimensions: dims, segmentCapacity: 40, shared: true });
  const ids: string[] = [];
  for (let i = 0; i < rows; i++) {
    const id = `m${i}`;
    ids.push(id);
    assert.equal(soa.upsert(id, makeVec(i + 1, dims), 1_700_000_000_000 + i * 1000), true);
  }
  soa.seal();

  const snapshot = soa.exportSharedSnapshot();
  assert.ok(snapshot.segments.length >= 2);
  for (const seg of snapshot.segments) {
    if (!seg) continue;
    assert.ok(seg.flat.buffer instanceof SharedArrayBuffer);
    assert.ok(seg.alive.buffer instanceof SharedArrayBuffer);
    assert.ok(seg.eventTimes.buffer instanceof SharedArrayBuffer);
    assert.ok(seg.sumVec.buffer instanceof SharedArrayBuffer);
    if (seg.packedBuffer) assert.ok(seg.packedBuffer instanceof SharedArrayBuffer);
  }

  const hydrated = SegmentedVectorSoa.fromSharedSnapshot(snapshot);
  const hydratedSnapshot = hydrated.exportSharedSnapshot();
  assert.equal(hydratedSnapshot.segments[0]!.flat.buffer, snapshot.segments[0]!.flat.buffer);
  assert.equal(hydratedSnapshot.segments[0]!.packedBuffer, snapshot.segments[0]!.packedBuffer);

  const query = makeVec(999, dims);
  const outA = new Float64Array(rows);
  const outB = new Float64Array(rows);
  soa.scoreIds(query, ids, outA);
  hydrated.scoreIds(query, ids, outB);
  assert.deepEqual(Array.from(outB), Array.from(outA));

  const meanA = soa.computeMean();
  const meanB = hydrated.computeMean();
  assert.deepEqual(Array.from(meanB), Array.from(meanA));
});

test("ProgressiveBinaryMatrix shared snapshot preserves exact scores and reuses SharedArrayBuffers", () => {
  const dims = 256;
  const rows = 48;
  const codes = Array.from(
    { length: rows },
    (_, i) => encodeProgressiveVector(makeVec(i + 11, dims), 8).hot,
  );
  const slots = Int32Array.from({ length: rows }, (_, i) => i * 2);
  const matrix = ProgressiveBinaryMatrix.fromHotCodes(codes, slots, Infinity, true);
  const snapshot = matrix.exportSharedSnapshot();

  assert.ok(snapshot.signBits.buffer instanceof SharedArrayBuffer);
  assert.ok(snapshot.scales.buffer instanceof SharedArrayBuffer);
  assert.ok(snapshot.l1Norms.buffer instanceof SharedArrayBuffer);
  assert.ok(snapshot.slots.buffer instanceof SharedArrayBuffer);
  assert.ok(snapshot.docPopcounts.buffer instanceof SharedArrayBuffer);
  if (snapshot.packedBuffer) assert.ok(snapshot.packedBuffer instanceof SharedArrayBuffer);

  const hydrated = ProgressiveBinaryMatrix.fromSharedSnapshot(snapshot);
  const hydratedSnapshot = hydrated.exportSharedSnapshot();
  assert.equal(hydratedSnapshot.signBits.buffer, snapshot.signBits.buffer);
  assert.equal(hydratedSnapshot.packedBuffer, snapshot.packedBuffer);

  const query = makeVec(777, dims);
  const scoresA = new Float32Array(rows);
  const scoresB = new Float32Array(rows);
  const momA = matrix.scoreAll(query, scoresA);
  const momB = hydrated.scoreAll(query, scoresB);
  assert.deepEqual(Array.from(scoresB), Array.from(scoresA));
  assert.deepEqual(momB, momA);
});
