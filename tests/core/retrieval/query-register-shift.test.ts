import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  LOCAL_MEMORY_NAMESPACE,
  SqliteMemoryBackend,
} from "../../../src/backends/sqlite/sqlite-backend.ts";
import { MemoryEngine } from "../../../src/engine/engine.ts";
import {
  DEFAULT_REGISTER_SHIFT_ALPHA,
  DEFAULT_REGISTER_SHIFT_WARMUP,
  MIN_REGISTER_SHIFT_DOCS,
  OnlineQueryRegisterTracker,
  shiftQueryRegister,
} from "../../../src/engine/operators/query-register-shift.ts";
import { removeTempDirectory } from "../../helpers/temp-directory.ts";

function normalize(v: readonly number[]): number[] {
  let n2 = 0;
  for (const x of v) n2 += x * x;
  const inv = 1 / Math.sqrt(n2);
  return v.map((x) => x * inv);
}

function dot(a: readonly number[], b: readonly number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

function makeVec(dims: number, seed: number, bias: number): Float32Array {
  const out = new Float32Array(dims);
  for (let d = 0; d < dims; d++) {
    out[d] = d === 0 ? bias : Math.sin((seed + 1) * (d + 1) * 0.17);
  }
  let n2 = 0;
  for (let d = 0; d < dims; d++) n2 += out[d]! * out[d]!;
  const inv = 1 / Math.sqrt(n2);
  for (let d = 0; d < dims; d++) out[d] = out[d]! * inv;
  return out;
}

test("OnlineQueryRegisterTracker is strictly causal and applies linear cold-start warmup", () => {
  const tracker = new OnlineQueryRegisterTracker();
  const docMean = Float64Array.from([0.8, 0.2, 0.0, 0.0]);
  const q0 = normalize([0.1, 0.9, 0.1, 0.0]);

  // First query has zero prior history -> returned completely untouched.
  const first = tracker.shiftAndRecord("idx", q0, docMean);
  assert.deepEqual(first, q0);

  // Second query sees 1 prior query -> effAlpha = alpha * (1 / warmup).
  const q1 = normalize([0.1, 0.9, -0.1, 0.0]);
  const second = tracker.shiftAndRecord("idx", q1, docMean, {
    alpha: DEFAULT_REGISTER_SHIFT_ALPHA,
    warmup: DEFAULT_REGISTER_SHIFT_WARMUP,
  });
  const expected = shiftQueryRegister(
    q1,
    docMean,
    Float64Array.from(q0),
    DEFAULT_REGISTER_SHIFT_ALPHA * (1 / DEFAULT_REGISTER_SHIFT_WARMUP),
  );
  assert.equal(second.length, expected.length);
  for (let i = 0; i < second.length; i++) {
    assert.ok(Math.abs(second[i]! - expected[i]!) < 1e-12);
  }
  assert.ok(Math.abs(dot(second, second) - 1) < 1e-12);
  // Shifted query moves strictly closer to the document centroid along dim 0.
  assert.ok(second[0]! > q1[0]!);
});

test("shiftQueryRegister cancels register offset while preserving unit norm", () => {
  const docMean = Float64Array.from([0.7, 0.3, 0.0, 0.0]);
  const qMean = Float64Array.from([0.1, 0.9, 0.0, 0.0]);
  const rawQ = [0.2, 0.8, 0.2, 0.0];
  const shifted = shiftQueryRegister(rawQ, docMean, qMean, 0.3);
  assert.ok(Math.abs(dot(shifted, shifted) - 1) < 1e-12);
  assert.ok(dot(shifted, Array.from(docMean)) > dot(normalize(rawQ), Array.from(docMean)));

  // Zero alpha leaves input unchanged.
  assert.deepEqual(shiftQueryRegister(rawQ, docMean, qMean, 0), rawQ);
});

test("SqliteMemoryVectors.meanVector gates on MIN_REGISTER_SHIFT_DOCS and works in hybrid search", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-reg-shift-"));
  const dbPath = join(dir, "store.sqlite");
  const backend = new SqliteMemoryBackend(dbPath, LOCAL_MEMORY_NAMESPACE, false);
  const engine = new MemoryEngine(backend, () => "2026-06-01T00:00:00.000Z");
  const indexId = "bge-test-128";
  const dims = 128;
  try {
    // Store with fewer than MIN_REGISTER_SHIFT_DOCS -> meanVector returns undefined.
    const smallDocs = [];
    const smallVecs = [];
    for (let i = 0; i < 4; i++) {
      const saved = await engine.remember(
        { statement: `Early note number ${i} about alpine hiking.`, tier: 2, residence: "ltg" },
        `s-${i}`,
      );
      smallDocs.push({
        id: saved.memory.id,
        statement: saved.memory.statement,
        text: saved.memory.statement,
      });
      smallVecs.push(makeVec(dims, i, 2.0));
    }
    backend.vectorIndex.save(indexId, smallDocs, smallVecs);
    const vSmall = await backend.openRead();
    try {
      assert.equal(backend.vectorIndex.meanVector(vSmall, indexId, dims), undefined);
    } finally {
      await backend.closeRead(vSmall);
    }

    // Add enough docs to cross MIN_REGISTER_SHIFT_DOCS -> meanVector returns live centroid.
    const moreDocs = [];
    const moreVecs = [];
    for (let i = 4; i < MIN_REGISTER_SHIFT_DOCS + 4; i++) {
      const saved = await engine.remember(
        { statement: `Trail entry ${i} about alpine climbing gear.`, tier: 2, residence: "ltg" },
        `s-${i}`,
      );
      moreDocs.push({
        id: saved.memory.id,
        statement: saved.memory.statement,
        text: saved.memory.statement,
      });
      moreVecs.push(makeVec(dims, i, 2.0));
    }
    backend.vectorIndex.save(indexId, moreDocs, moreVecs);
    backend.vectorIndex.rebuildDerivedIndex();

    const vLarge = await backend.openRead();
    try {
      const mean = backend.vectorIndex.meanVector(vLarge, indexId, dims);
      assert.ok(mean);
      assert.equal(mean.length, dims);
      assert.ok(mean[0]! > 0.2);
    } finally {
      await backend.closeRead(vLarge);
    }

    // Default hybrid search without queryRegisterShift remains deterministic across repeats.
    const q = Array.from(makeVec(dims, 99, -1.0));
    const d1 = await engine.search(
      "alpine hiking",
      { limit: 5 },
      { indexId, vector: q, mode: "hybrid" },
    );
    const d2 = await engine.search(
      "alpine hiking",
      { limit: 5 },
      { indexId, vector: q, mode: "hybrid" },
    );
    assert.deepEqual(
      d1.results.map((r) => r.memory.id),
      d2.results.map((r) => r.memory.id),
    );

    // Explicit opt-in activates causal shift cleanly on consecutive hybrid queries.
    const r1 = await engine.search(
      "alpine hiking",
      { limit: 5, queryRegisterShift: true },
      { indexId, vector: q, mode: "hybrid" },
    );
    const r2 = await engine.search(
      "alpine climbing",
      { limit: 5, queryRegisterShift: true },
      { indexId, vector: q, mode: "hybrid" },
    );
    assert.ok(r1.results.length > 0);
    assert.ok(r2.results.length > 0);
  } finally {
    await backend.close();
    removeTempDirectory(dir);
  }
});
