import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  LOCAL_MEMORY_NAMESPACE,
  SqliteMemoryBackend,
} from "../../src/backends/sqlite/sqlite-backend.ts";
import { MemoryEngine } from "../../src/engine/engine.ts";
import { MIN_REGISTER_SHIFT_DOCS } from "../../src/engine/operators/query-register-shift.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";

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
