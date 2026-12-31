import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openMemoryBackend } from "../../../src/backends/open.ts";
import { SqliteMemoryBackend } from "../../../src/backends/sqlite/sqlite-backend.ts";
import { MemoryEngine } from "../../../src/engine/engine.ts";
import { removeTempDirectory } from "../../helpers/temp-directory.ts";
import {
  PROGRESSIVE_HOT_HEADER_BYTES,
  PROGRESSIVE_VECTOR_FORMAT_VERSION,
  ProgressiveBinaryMatrix,
  decodeHotBlob,
  encodeHotBlob,
  encodeProgressiveVector,
  paddedFwhtDimensions,
  reconstructProgressiveVector,
} from "../../../src/compute/progressive-vectors.ts";
import { dotF32, normalizeF32 } from "../../../src/compute/vector-kernels.ts";
import { SqliteProgressiveVectorStore } from "../../../src/backends/sqlite/sqlite-progressive-vectors.ts";

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

function randomUnitVector(rng: () => number, dimensions: number): Float32Array {
  const vec = new Float32Array(dimensions);
  for (let i = 0; i < dimensions; i++) {
    // Sum 3 uniform draws for a smooth bell-shaped distribution
    vec[i] = rng() + rng() + rng() - 1.5;
  }
  return normalizeF32(vec);
}

test("progressive FWHT codec: wire sizes and reconstruction RMSE (384d & 1024d)", () => {
  const rng = makeRng(0x51a9c3d1);
  const cases = [
    { dims: 384, padded: 512, hotBytes: 72, cold8: 448, cold4: 192 },
    { dims: 1024, padded: 1024, hotBytes: 136, cold8: 896, cold4: 384 },
  ] as const;

  for (const c of cases) {
    assert.equal(paddedFwhtDimensions(c.dims), c.padded);
    const query = randomUnitVector(rng, c.dims);
    let sqErr8 = 0;
    let sqErr4 = 0;
    const sampleCount = 64;

    for (let i = 0; i < sampleCount; i++) {
      const vec = randomUnitVector(rng, c.dims);
      const exactCos = dotF32(query, vec);

      const enc8 = encodeProgressiveVector(vec, 8);
      const blob8 = encodeHotBlob(enc8.hot);
      assert.equal(blob8.byteLength, c.hotBytes);
      assert.equal(blob8.byteLength, PROGRESSIVE_HOT_HEADER_BYTES + c.padded / 8);
      assert.equal(enc8.cold.planes.byteLength, c.cold8);
      const decHot8 = decodeHotBlob(blob8, c.dims, c.padded);
      assert.equal(decHot8.scale, enc8.hot.scale);
      assert.equal(decHot8.l1Norm, enc8.hot.l1Norm);
      assert.deepEqual(decHot8.signBits, enc8.hot.signBits);
      const rec8 = reconstructProgressiveVector(decHot8, enc8.cold);
      const err8 = dotF32(query, rec8) - exactCos;
      sqErr8 += err8 * err8;

      const enc4 = encodeProgressiveVector(vec, 4);
      assert.equal(enc4.cold.planes.byteLength, c.cold4);
      const rec4 = reconstructProgressiveVector(enc4.hot, enc4.cold);
      const err4 = dotF32(query, rec4) - exactCos;
      sqErr4 += err4 * err4;
    }

    const rmse8 = Math.sqrt(sqErr8 / sampleCount);
    const rmse4 = Math.sqrt(sqErr4 / sampleCount);
    assert.ok(rmse8 < 0.001, `dims=${c.dims} 8-bit RMSE too high: ${rmse8}`);
    assert.ok(rmse4 < 0.01, `dims=${c.dims} 4-bit RMSE too high: ${rmse4}`);
  }
});

test("ProgressiveBinaryMatrix: NumKong u1 native vs scalar parity, RMSE, moments, and tie-breaking", () => {
  const rng = makeRng(0x2f6e2b1);
  const rows = 256;

  for (const dims of [384, 1024]) {
    const vectors = Array.from({ length: rows }, () => randomUnitVector(rng, dims));
    const hotCodes = vectors.map((v) => encodeProgressiveVector(v, 8).hot);
    const slots = Int32Array.from({ length: rows }, (_, i) => i * 3 + 10);
    const matrix = ProgressiveBinaryMatrix.fromHotCodes(hotCodes, slots);
    const query = randomUnitVector(rng, dims);

    const nativeOut = new Float64Array(rows);
    const scalarOut = new Float64Array(rows);
    const nativeMoments = matrix.scoreAll(query, nativeOut);
    const scalarMoments = matrix.scoreAll(query, scalarOut, { forceScalar: true });

    let sqErr = 0;
    for (let i = 0; i < rows; i++) {
      assert.ok(
        Math.abs(nativeOut[i]! - scalarOut[i]!) < 1e-5,
        `dims=${dims} row=${i} native=${nativeOut[i]} scalar=${scalarOut[i]}`,
      );
      const diff = nativeOut[i]! - dotF32(query, vectors[i]!);
      sqErr += diff * diff;
    }
    const rmse = Math.sqrt(sqErr / rows);
    assert.ok(rmse < 0.04, `dims=${dims} 1-bit RaBitQ RMSE too high: ${rmse}`);

    // Verify Welford moments over positive scores match exact calculation
    assert.equal(nativeMoments.count, scalarMoments.count);
    assert.ok(Math.abs(nativeMoments.mean - scalarMoments.mean) < 1e-9);
    assert.ok(Math.abs(nativeMoments.m2 - scalarMoments.m2) < 1e-9);
    const pos = Array.from(nativeOut).filter((x) => x > 0);
    assert.equal(nativeMoments.count, pos.length);
    if (pos.length > 0) {
      const mean = pos.reduce((a, b) => a + b, 0) / pos.length;
      const m2 = pos.reduce((a, b) => a + (b - mean) ** 2, 0);
      assert.ok(Math.abs(nativeMoments.mean - mean) < 1e-9);
      assert.ok(Math.abs(nativeMoments.m2 - m2) < 1e-9);
    }

    // Verify deterministic topK ordering (score DESC, slot ASC)
    const top = matrix.topK(query, 20);
    assert.equal(top.slots.length, 20);
    assert.equal(top.scores.length, 20);
    for (let i = 1; i < top.scores.length; i++) {
      const prevScore = top.scores[i - 1]!;
      const curScore = top.scores[i]!;
      assert.ok(
        prevScore > curScore || (prevScore === curScore && top.slots[i - 1]! < top.slots[i]!),
      );
    }
  }

  // Tie-breaking with identical hot codes and non-monotonic slot numbers
  const identical = randomUnitVector(rng, 1024);
  const code = encodeProgressiveVector(identical, 8).hot;
  const tiedMatrix = ProgressiveBinaryMatrix.fromHotCodes(
    [code, code, code],
    new Int32Array([42, 7, 19]),
  );
  const tiedTop = tiedMatrix.topK(identical, 3, { forceScalar: true });
  assert.deepEqual([...tiedTop.slots], [7, 19, 42]);
});

test("SqliteProgressiveVectorStore: two-table round-trip, slot reuse on update, and delete purge", () => {
  const db = new DatabaseSync(":memory:");
  const store = new SqliteProgressiveVectorStore(db, "ns-alpha");
  const model = "test-model-1024";
  const rng = makeRng(0x88aa1122);
  const dims = 1024;
  const count = 64;

  const entries = Array.from({ length: count }, (_, i) => ({
    id: `mem-${i}`,
    vector: randomUnitVector(rng, dims),
  }));
  assert.equal(store.upsertBatch(model, entries, 8), count);
  assert.equal(store.count(model), count);

  const schemaRow = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'nmg_progressive_vectors_%' ORDER BY name",
    )
    .all() as Array<{ name: string }>;
  assert.deepEqual(
    schemaRow.map((r) => r.name),
    ["nmg_progressive_vectors_cold", "nmg_progressive_vectors_hot"],
  );
  const metaRow = db
    .prepare(
      "SELECT format_version, dimensions, padded_dims, total_bits, length(hot_blob) AS hlen FROM nmg_progressive_vectors_hot LIMIT 1",
    )
    .get() as {
    format_version: number;
    dimensions: number;
    padded_dims: number;
    total_bits: number;
    hlen: number;
  };
  assert.equal(metaRow.format_version, PROGRESSIVE_VECTOR_FORMAT_VERSION);
  assert.equal(metaRow.dimensions, 1024);
  assert.equal(metaRow.padded_dims, 1024);
  assert.equal(metaRow.total_bits, 8);
  assert.equal(metaRow.hlen, 136);
  const coldRow = db
    .prepare("SELECT length(cold_blob) AS clen FROM nmg_progressive_vectors_cold LIMIT 1")
    .get() as { clen: number };
  assert.equal(coldRow.clen, 896);

  const snap = store.loadHotMatrix(model);
  assert.ok(snap);
  assert.equal(snap.matrix.rows, count);
  assert.equal(snap.totalBits, 8);

  const query = entries[17]!.vector;
  const top = snap.matrix.topK(query, 10);
  const targetSlot = snap.slots[17]!;
  assert.equal(top.slots[0], targetSlot);

  const patches = store.fetchColdPatches(model, top.slots);
  assert.equal(patches.size, top.slots.length);
  const reconstructed = store.reconstructSlots(model, snap, top.slots);
  assert.equal(reconstructed.size, top.slots.length);
  const recTarget = reconstructed.get(targetSlot)!;
  assert.ok(
    dotF32(recTarget, query) > 0.9999,
    "8-bit reconstructed self-cosine should exceed 0.9999",
  );

  // Updating an existing ID reuses its slot and updates both hot and cold blobs
  const replacement = randomUnitVector(rng, dims);
  store.upsertBatch(model, [{ id: "mem-17", vector: replacement }], 8);
  assert.equal(store.count(model), count);
  const snap2 = store.loadHotMatrix(model)!;
  assert.equal(snap2.slots[17], targetSlot);
  const recUpdated = store.reconstructSlots(model, snap2, [targetSlot]).get(targetSlot)!;
  assert.ok(dotF32(recUpdated, replacement) > 0.9999);

  // Deleting IDs purges rows from both hot and cold tables
  assert.equal(store.deleteIds(model, ["mem-0", "mem-17", "missing-id"]), 2);
  assert.equal(store.count(model), count - 2);
  const coldCount = (
    db
      .prepare(
        "SELECT COUNT(*) AS n FROM nmg_progressive_vectors_cold WHERE namespace=? AND model=?",
      )
      .get("ns-alpha", model) as { n: number }
  ).n;
  assert.equal(Number(coldCount), count - 2);
  assert.equal(store.fetchColdPatches(model, [targetSlot]).size, 0);

  db.close();
});

test("ProgressiveBinaryMatrix.topK min-heap matches full sort across ties, masks, and bounds", () => {
  const rng = makeRng(20261226);
  const dims = 64;
  const rows = 512;
  const sharedVec = randomUnitVector(rng, dims);
  const codes = Array.from(
    { length: rows },
    (_, i) =>
      // Inject frequent identical vectors to force exact score ties.
      encodeProgressiveVector(i % 7 === 0 ? sharedVec : randomUnitVector(rng, dims), 8).hot,
  );
  // Permute slot IDs in non-monotonic order to exercise tie-breaking by ascending slot.
  const slots = Int32Array.from({ length: rows }, (_, i) => (i * 97 + 13) % 10000);
  const matrix = ProgressiveBinaryMatrix.fromHotCodes(codes, slots);
  const query = randomUnitVector(rng, dims);
  const allScores = new Float32Array(rows);
  matrix.scoreAll(query, allScores);

  const expectedTop = (k: number, allowedMask?: Uint8Array) => {
    const idxs: number[] = [];
    for (let i = 0; i < rows; i++) {
      if (!allowedMask || allowedMask[i] === 1) idxs.push(i);
    }
    idxs.sort((a, b) => allScores[b]! - allScores[a]! || slots[a]! - slots[b]!);
    const take = Math.max(0, Math.min(k, idxs.length));
    return {
      slots: idxs.slice(0, take).map((i) => slots[i]!),
      scores: idxs.slice(0, take).map((i) => allScores[i]!),
    };
  };

  // k === 0
  const zero = matrix.topK(query, 0);
  assert.equal(zero.slots.length, 0);
  assert.equal(zero.scores.length, 0);

  // Regular k with exact ties
  const top37 = matrix.topK(query, 37);
  const exp37 = expectedTop(37);
  assert.deepEqual(Array.from(top37.slots), exp37.slots);
  assert.deepEqual(Array.from(top37.scores), exp37.scores);

  // k >= rows
  const topAll = matrix.topK(query, rows + 50);
  const expAll = expectedTop(rows + 50);
  assert.deepEqual(Array.from(topAll.slots), expAll.slots);
  assert.deepEqual(Array.from(topAll.scores), expAll.scores);

  // allowedMask filtering
  const mask = new Uint8Array(rows);
  for (let i = 0; i < rows; i++) if (i % 5 === 0) mask[i] = 1;
  const masked = matrix.topK(query, 25, { allowedMask: mask });
  const expMasked = expectedTop(25, mask);
  assert.deepEqual(Array.from(masked.slots), expMasked.slots);
  assert.deepEqual(Array.from(masked.scores), expMasked.scores);
});

test("SqliteMemoryVectors preserves reconstructedCache across append-only save and clears on delete", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-prog-cache-carry-"));
  const backend = (await openMemoryBackend({
    kind: "sqlite",
    path: join(dir, "memory.sqlite"),
    namespace: "prog-carry",
    vectorOptions: { storageMode: "progressive" },
  })) as SqliteMemoryBackend;
  t.after(async () => {
    await backend.close();
    removeTempDirectory(dir);
  });

  const model = "carry-model-64";
  const rng = makeRng(0x55aa3311);
  const dims = 64;
  const query = Array.from(randomUnitVector(rng, dims));
  const engine = new MemoryEngine(backend);

  const [m1, m2] = await engine.rememberMany([
    { statement: "alpha carry one" },
    { statement: "beta carry two" },
  ]);
  backend.vectorIndex.save(
    model,
    [
      { id: m1!.memory.id, statement: m1!.memory.statement, text: m1!.memory.statement },
      { id: m2!.memory.id, statement: m2!.memory.statement, text: m2!.memory.statement },
    ],
    [randomUnitVector(rng, dims), randomUnitVector(rng, dims)],
  );

  const reconstructedSlots: number[][] = [];
  const orig = SqliteProgressiveVectorStore.prototype.reconstructSlots;
  t.mock.method(
    SqliteProgressiveVectorStore.prototype,
    "reconstructSlots",
    function (
      this: SqliteProgressiveVectorStore,
      m: string,
      snap: Parameters<typeof orig>[1],
      slots: Parameters<typeof orig>[2],
      db?: Parameters<typeof orig>[3],
    ) {
      reconstructedSlots.push(Array.from(slots));
      return orig.call(this, m, snap, slots, db);
    },
  );

  const view1 = await backend.openRead();
  backend.vectorIndex.coarseScreenProgressive(
    view1,
    { indexId: model, vector: query, mode: "hybrid" },
    [],
  );
  assert.equal(reconstructedSlots.length, 1);
  assert.equal(reconstructedSlots[0]!.length, 2);

  // Append-only save for m3: m1 and m2 must remain cached and NOT be reconstructed again.
  const [m3] = await engine.rememberMany([{ statement: "gamma carry three" }]);
  backend.vectorIndex.save(
    model,
    [{ id: m3!.memory.id, statement: m3!.memory.statement, text: m3!.memory.statement }],
    [randomUnitVector(rng, dims)],
  );
  reconstructedSlots.length = 0;
  const view2 = await backend.openRead();
  backend.vectorIndex.coarseScreenProgressive(
    view2,
    { indexId: model, vector: query, mode: "hybrid" },
    [],
  );
  assert.equal(reconstructedSlots.length, 1);
  assert.equal(
    reconstructedSlots[0]!.length,
    1,
    `expected only newly appended slot reconstructed, got ${JSON.stringify(reconstructedSlots[0])}`,
  );

  // Deleting a memory invalidates the cache so remaining slots are reconstructed.
  await backend.deleteMemories([m3!.memory.id]);
  reconstructedSlots.length = 0;
  const view3 = await backend.openRead();
  backend.vectorIndex.coarseScreenProgressive(
    view3,
    { indexId: model, vector: query, mode: "hybrid" },
    [],
  );
  assert.equal(reconstructedSlots.length, 1);
  assert.equal(reconstructedSlots[0]!.length, 2);
});
