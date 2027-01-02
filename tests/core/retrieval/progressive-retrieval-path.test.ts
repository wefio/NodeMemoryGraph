import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SqliteMemoryBackend } from "../../../src/backends/sqlite/sqlite-backend.ts";
import type { EvaluationTrace } from "../../../src/compute/evaluation-timing.ts";
import { MemoryEngine } from "../../../src/engine/engine.ts";
import { fitLocalLogOdds } from "../../../src/engine/operators/local-log-odds.ts";
import { removeTempDirectory } from "../../helpers/temp-directory.ts";
import { observeLexicalScans, setupProgressive } from "../../helpers/sqlite-vector-fixture.ts";

const DIMS = 384;
const MODEL = "prog-test-384";

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 0xffffffff;
  };
}

function makeUnitVector(rng: () => number, dims = DIMS): number[] {
  const vec = new Array<number>(dims);
  let normSq = 0;
  for (let i = 0; i < dims; i++) {
    const v = rng() * 2 - 1;
    vec[i] = v;
    normSq += v * v;
  }
  const inv = 1 / Math.sqrt(normSq);
  for (let i = 0; i < dims; i++) vec[i] = vec[i]! * inv;
  return vec;
}

function makeNearVector(base: readonly number[], rng: () => number, noise = 0.08): number[] {
  const vec = new Array<number>(base.length);
  let normSq = 0;
  for (let i = 0; i < base.length; i++) {
    const v = base[i]! + (rng() * 2 - 1) * noise;
    vec[i] = v;
    normSq += v * v;
  }
  const inv = 1 / Math.sqrt(normSq);
  for (let i = 0; i < base.length; i++) vec[i] = vec[i]! * inv;
  return vec;
}

function positiveMeanVector(
  anchor: readonly number[],
  base: readonly number[],
  alpha: number,
): number[] {
  const vec = new Array<number>(anchor.length);
  let normSq = 0;
  for (let i = 0; i < anchor.length; i++) {
    const v = alpha * anchor[i]! + (1 - alpha) * base[i]!;
    vec[i] = v;
    normSq += v * v;
  }
  const inv = 1 / Math.sqrt(normSq);
  for (let i = 0; i < anchor.length; i++) vec[i] = vec[i]! * inv;
  return vec;
}

async function seedCorpus(engine: MemoryEngine, backend: SqliteMemoryBackend) {
  const rng = makeRng(42);
  const queryVec = makeUnitVector(rng, DIMS);
  const count = 120;
  const items = [];
  const vectors: number[][] = [];
  for (let i = 0; i < count; i++) {
    const isTarget = i === 17 || i === 53 || i === 91;
    const isLexicalOnly = i === 77;
    const isPrivate = i === 18;
    const statement = isTarget
      ? `obsidian sundial calibration target ${i}`
      : isLexicalOnly
        ? `rare obsidian artifact note ${i}`
        : isPrivate
          ? `obsidian sundial calibration secret private ${i}`
          : `routine hallway log entry number ${i} about ordinary furniture`;
    items.push({
      statement,
      nodeName: isTarget ? "optics" : "log",
      ...(isPrivate ? { scope: { namespace: "private" } } : {}),
    });
    if (isTarget) vectors.push(makeNearVector(queryVec, rng, 0.04));
    else if (isPrivate) vectors.push(makeNearVector(queryVec, rng, 0.01));
    else if (isLexicalOnly) {
      const opp = queryVec.map((v) => -v);
      vectors.push(opp);
    } else
      vectors.push(positiveMeanVector(queryVec, makeUnitVector(rng, DIMS), 0.12 + (i % 7) * 0.04));
  }
  const saved = await engine.rememberMany(items);
  backend.vectorIndex.save(
    MODEL,
    saved.map(({ memory }) => ({
      id: memory.id,
      statement: memory.statement,
      text: memory.statement,
    })),
    vectors,
  );
  return {
    saved,
    queryVec,
    targetIds: [17, 53, 91].map((idx) => saved[idx]!.memory.id),
    privateId: saved[18]!.memory.id,
    lexicalId: saved[77]!.memory.id,
  };
}

test("progressive mode stores zero FP32 vectors and keeps indexer lifecycle consistent", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-prog-zero-"));
  const dbPath = join(dir, "mem.sqlite");
  const backend = new SqliteMemoryBackend(dbPath, "prog-zero", false, {
    storageMode: "progressive",
    progressiveCoarseK: 20,
    progressiveTotalBits: 8,
  });
  const engine = new MemoryEngine(backend);
  t.after(async () => {
    await backend.close();
    removeTempDirectory(dir);
  });

  const { saved } = await seedCorpus(engine, backend);
  assert.equal(backend.vectorIndex.has(MODEL), true);
  assert.equal(backend.vectorIndex.has(MODEL, DIMS), true);
  assert.equal(backend.vectorIndex.has(MODEL, 128), false);
  assert.deepEqual(backend.vectorIndex.stats(MODEL), { indexed: saved.length, pending: 0 });
  assert.equal(backend.vectorIndex.pending(MODEL, 10).length, 0);

  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const fp32Count = Number(ro.prepare("SELECT COUNT(*) AS n FROM nmg_memory_vectors").get()!.n);
    const hotCount = Number(
      ro.prepare("SELECT COUNT(*) AS n FROM nmg_progressive_vectors_hot").get()!.n,
    );
    const coldCount = Number(
      ro.prepare("SELECT COUNT(*) AS n FROM nmg_progressive_vectors_cold").get()!.n,
    );
    assert.equal(fp32Count, 0);
    assert.equal(hotCount, saved.length);
    assert.equal(coldCount, saved.length);
  } finally {
    ro.close();
  }

  const dropId = saved[0]!.memory.id;
  backend.vectorIndex.deleteForMemory(dropId);
  assert.deepEqual(backend.vectorIndex.stats(MODEL), { indexed: saved.length - 1, pending: 1 });
  const ro2 = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const coldCount = Number(
      ro2.prepare("SELECT COUNT(*) AS n FROM nmg_progressive_vectors_cold").get()!.n,
    );
    assert.equal(coldCount, saved.length - 1);
  } finally {
    ro2.close();
  }

  // Insert an orphan directly in hot/cold and ensure pruneOrphans clears it.
  const writer = new DatabaseSync(dbPath);
  try {
    writer
      .prepare(
        `INSERT INTO nmg_progressive_vectors_hot
          (namespace, model, slot, id, format_version, dimensions, padded_dims, total_bits, hot_blob)
         SELECT namespace, model, 99999, 'ghost-id', format_version, dimensions, padded_dims, total_bits, hot_blob
         FROM nmg_progressive_vectors_hot LIMIT 1`,
      )
      .run();
    writer
      .prepare(
        `INSERT INTO nmg_progressive_vectors_cold (namespace, model, slot, cold_blob)
         SELECT namespace, model, 99999, cold_blob
         FROM nmg_progressive_vectors_cold LIMIT 1`,
      )
      .run();
  } finally {
    writer.close();
  }
  backend.vectorIndex.pruneOrphans();
  const ro3 = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const hotCount = Number(
      ro3.prepare("SELECT COUNT(*) AS n FROM nmg_progressive_vectors_hot").get()!.n,
    );
    const coldCount = Number(
      ro3.prepare("SELECT COUNT(*) AS n FROM nmg_progressive_vectors_cold").get()!.n,
    );
    assert.equal(hotCount, saved.length - 1);
    assert.equal(coldCount, saved.length - 1);
  } finally {
    ro3.close();
  }
});

test("progressive retrieval matches FP32 top targets, materializes shortlist only, preserves global moments, and enforces scope", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-prog-search-"));
  const fp32Path = join(dir, "fp32.sqlite");
  const progPath = join(dir, "prog.sqlite");
  const fp32Backend = new SqliteMemoryBackend(fp32Path, "cmp-ns");
  const progBackend = new SqliteMemoryBackend(progPath, "cmp-ns", false, {
    storageMode: "progressive",
    progressiveCoarseK: 20,
    progressiveTotalBits: 8,
  });
  const fp32Engine = new MemoryEngine(fp32Backend);
  const progEngine = new MemoryEngine(progBackend);
  t.after(async () => {
    await fp32Backend.close();
    await progBackend.close();
    removeTempDirectory(dir);
  });

  const seededFp32 = await seedCorpus(fp32Engine, fp32Backend);
  const seededProg = await seedCorpus(progEngine, progBackend);
  const query = "obsidian sundial calibration";
  const semantic = { indexId: MODEL, vector: seededProg.queryVec, mode: "hybrid" as const };

  const fp32Res = (await fp32Engine.search(query, { limit: 10 }, semantic)).results;
  const progRes = (await progEngine.search(query, { limit: 10 }, semantic)).results;
  const fp32TopStatements = fp32Res.slice(0, 5).map((r) => r.memory.statement);
  const progTopStatements = progRes.slice(0, 5).map((r) => r.memory.statement);
  assert.deepEqual(new Set(progTopStatements.slice(0, 4)), new Set(fp32TopStatements.slice(0, 4)));
  assert.equal(progTopStatements[0], fp32TopStatements[0]);
  assert.ok(seededFp32.targetIds.every((id) => fp32Res.some((r) => r.memory.id === id)));
  assert.ok(seededProg.targetIds.every((id) => progRes.some((r) => r.memory.id === id)));

  // On-demand materialization + global Moments propagation.
  const view = await progBackend.openRead();
  try {
    const counters: Record<string, number> = {};
    const trace: EvaluationTrace = Object.assign(() => {}, {
      count(name: string, value: number) {
        counters[name] = value;
      },
    });
    const page = progBackend.allHybridCandidates(
      view,
      { kind: "memory", text: query },
      semantic,
      "hybrid",
      { trace },
    );
    assert.ok(page.globalVectorMoments);
    assert.ok(
      page.globalVectorMoments.count > page.candidates.length,
      `expected globalVectorMoments.count (${page.globalVectorMoments.count}) > materialized candidates (${page.candidates.length})`,
    );
    assert.ok(
      page.candidates.length < 40,
      `expected shortlisted materialization (< 40), got ${page.candidates.length}`,
    );
    assert.equal(counters.readCandidateRows, page.candidates.length);
    assert.ok(page.candidates.some((c) => c.entity.value.id === seededProg.lexicalId));

    // Verify fitLocalLogOdds actually uses globalVectorMoments.
    const vecArr = Float64Array.from([0.8, 0.7]);
    const lexArr = Float64Array.from([0, 0]);
    const localFn = fitLocalLogOdds(vecArr, lexArr);
    const globalFn = fitLocalLogOdds(vecArr, lexArr, { count: 100, mean: 0.1, m2: 1.0 });
    assert.notEqual(globalFn(0.8, 0), localFn(0.8, 0));

    // Verify excludeScope never leaks filtered rows from the progressive top-K.
    const scopedPage = progBackend.allHybridCandidates(
      view,
      { kind: "memory", text: query, excludeScope: { namespace: "private" } },
      semantic,
      "hybrid",
    );
    assert.equal(
      scopedPage.candidates.some((c) => c.entity.value.id === seededProg.privateId),
      false,
    );

    // Common token matching >100 memories must stay capped at coarseK + lexicalK while keeping globalLexicalMoments.
    const commonCounters: Record<string, number> = {};
    const commonTrace: EvaluationTrace = Object.assign(() => {}, {
      count(name: string, value: number) {
        commonCounters[name] = value;
      },
    });
    const commonPage = progBackend.allHybridCandidates(
      view,
      { kind: "memory", text: "routine entry" },
      semantic,
      "hybrid",
      { trace: commonTrace },
    );
    assert.ok(
      commonPage.candidates.length <= 40,
      `expected capped shortlist (<= 40) on common token, got ${commonPage.candidates.length}`,
    );
    assert.equal(commonCounters.readCandidateRows, commonPage.candidates.length);
    assert.ok(commonPage.globalLexicalMoments);
    assert.ok(commonPage.globalLexicalMoments.count > 100);
    assert.ok(commonPage.lexicalIds.length <= 20);

    // Verify fitLocalLogOdds honors globalLexicalMoments too.
    const lexVec = Float64Array.from([0.8, 0.7]);
    const lexArr2 = Float64Array.from([3.0, 1.0]);
    assert.notEqual(
      fitLocalLogOdds(lexVec, lexArr2, undefined, { count: 100, mean: 0.5, m2: 1.0 })(0.8, 3.0),
      fitLocalLogOdds(lexVec, lexArr2)(0.8, 3.0),
    );
  } finally {
    await progBackend.closeRead(view);
  }
});

test("progressive retrieval omits noisy 1-bit global moments when no truncation occurs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-prog-notrunc-"));
  const dbPath = join(dir, "mem.sqlite");
  const backend = new SqliteMemoryBackend(dbPath, "prog-notrunc", false, {
    storageMode: "progressive",
    progressiveCoarseK: 500,
    progressiveTotalBits: 8,
  });
  const engine = new MemoryEngine(backend);
  t.after(async () => {
    await backend.close();
    removeTempDirectory(dir);
  });

  const seeded = await seedCorpus(engine, backend);
  const semantic = { indexId: MODEL, vector: seeded.queryVec, mode: "hybrid" as const };
  const view = await backend.openRead();
  try {
    const page = backend.allHybridCandidates(
      view,
      { kind: "memory", text: "routine entry" },
      semantic,
      "hybrid",
    );
    assert.equal(page.candidates.length, seeded.saved.length);
    assert.equal(page.globalVectorMoments, undefined);
    assert.equal(page.globalLexicalMoments, undefined);

    // Repeated queries over small corpora reuse the cached full SegmentedVectorSoa.
    const page2 = backend.allHybridCandidates(
      view,
      { kind: "memory", text: "obsidian sundial" },
      semantic,
      "hybrid",
    );
    assert.ok(page.vectorSoa);
    assert.equal(page2.vectorSoa, page.vectorSoa);
  } finally {
    await backend.closeRead(view);
  }
});

test("default storageMode='auto' uses zero-FP32 progressive on new DBs and full vector API parity", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-prog-auto-new-"));
  const dbPath = join(dir, "mem.sqlite");
  const backend = new SqliteMemoryBackend(dbPath, "auto-new");
  const engine = new MemoryEngine(backend);
  t.after(async () => {
    await backend.close();
    removeTempDirectory(dir);
  });

  const seeded = await seedCorpus(engine, backend);
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(Number(ro.prepare("SELECT COUNT(*) AS n FROM nmg_memory_vectors").get()!.n), 0);
    assert.equal(
      Number(ro.prepare("SELECT COUNT(*) AS n FROM nmg_progressive_vectors_hot").get()!.n),
      seeded.saved.length,
    );
  } finally {
    ro.close();
  }

  const view = await backend.openRead();
  try {
    const vecCandidates = backend.vectorIndex.candidates(
      view,
      { kind: "memory", limit: 5 },
      { indexId: MODEL, vector: seeded.queryVec, mode: "vector" },
    );
    assert.equal(vecCandidates.length, 5);
    const idSet = new Set(vecCandidates.map((c) => c.entity.value.id));
    assert.ok(seeded.targetIds.some((id) => idSet.has(id)));

    const vecs = backend.vectorIndex.vectorsForIds(view, seeded.targetIds, MODEL, DIMS);
    assert.equal(vecs.size, seeded.targetIds.length);
    for (const id of seeded.targetIds) assert.equal(vecs.get(id)?.length, DIMS);

    const mean = backend.vectorIndex.meanVector(view, MODEL, DIMS);
    assert.ok(mean && mean.length === DIMS);

    const hybridPage = backend.hybridCandidates(
      view,
      { kind: "memory", text: "obsidian sundial", limit: 10 },
      { indexId: MODEL, vector: seeded.queryVec, mode: "hybrid" },
    );
    assert.ok(hybridPage.candidates.length > 0);
  } finally {
    await backend.closeRead(view);
  }
});

test("default storageMode='auto' preserves FP32 mode when legacy nmg_memory_vectors rows exist", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-prog-auto-legacy-"));
  const dbPath = join(dir, "mem.sqlite");
  const writer = new SqliteMemoryBackend(dbPath, "auto-legacy", false, { storageMode: "fp32" });
  const writerEngine = new MemoryEngine(writer);
  const saved = await writerEngine.rememberMany([
    { statement: "legacy amber compass bearing", nodeName: "nav" },
    { statement: "legacy slate sextant reading", nodeName: "nav" },
  ]);
  const v0 = Array<number>(16).fill(0);
  v0[0] = 1;
  const v1 = Array<number>(16).fill(0);
  v1[1] = 1;
  writer.vectorIndex.save(
    "legacy-model",
    saved.map(({ memory }) => ({
      id: memory.id,
      statement: memory.statement,
      text: memory.statement,
    })),
    [v0, v1],
  );
  await writer.close();

  const reopened = new SqliteMemoryBackend(dbPath, "auto-legacy");
  t.after(async () => {
    await reopened.close();
    removeTempDirectory(dir);
  });
  assert.equal(reopened.vectorIndex.has("legacy-model", 16), true);
  const view = await reopened.openRead();
  try {
    const vecs = reopened.vectorIndex.vectorsForIds(
      view,
      [saved[0]!.memory.id],
      "legacy-model",
      16,
    );
    assert.equal(vecs.get(saved[0]!.memory.id)?.[0], 1);
  } finally {
    await reopened.closeRead(view);
  }
});

test("high-selectivity pre-filtering retains all rare-scope matches, sets shortlisted accurately, and de-biases 1-bit variance", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-prog-prefilter-"));
  const dbPath = join(dir, "mem.sqlite");
  const backend = new SqliteMemoryBackend(dbPath, "prefilter-ns", false, {
    storageMode: "progressive",
    progressiveCoarseK: 20,
    progressiveTotalBits: 8,
  });
  const engine = new MemoryEngine(backend);
  t.after(async () => {
    await backend.close();
    removeTempDirectory(dir);
  });

  const rng = makeRng(123);
  const queryVec = makeUnitVector(rng, DIMS);
  const items = [];
  const vectors: number[][] = [];
  for (let i = 0; i < 120; i++) {
    const isRare = i >= 115;
    items.push({
      statement: `entry item ${i} general log`,
      nodeName: isRare ? "rare" : "other",
      scope: { tag: isRare ? "rare" : "other" },
    });
    vectors.push(
      isRare
        ? positiveMeanVector(queryVec, makeUnitVector(rng, DIMS), 0.15)
        : makeNearVector(queryVec, rng, 0.02),
    );
  }
  const saved = await engine.rememberMany(items);
  backend.vectorIndex.save(
    MODEL,
    saved.map(({ memory }) => ({
      id: memory.id,
      statement: memory.statement,
      text: memory.statement,
    })),
    vectors,
  );
  const rareIds = saved.slice(115).map((s) => s.memory.id);
  const semantic = { indexId: MODEL, vector: queryVec, mode: "hybrid" as const };

  const view = await backend.openRead();
  try {
    // High-selectivity filter must return all 5 rare memories even though coarseK=20 < 115 decoys.
    const rarePage = backend.allHybridCandidates(
      view,
      { kind: "memory", text: "unrelated-token-xyz", scope: { tag: "rare" } },
      semantic,
      "hybrid",
    );
    assert.equal(rarePage.candidates.length, 5);
    assert.equal(rarePage.shortlisted, undefined);
    const gotIds = new Set(rarePage.candidates.map((c) => c.entity.value.id));
    for (const id of rareIds) assert.ok(gotIds.has(id));

    // Unfiltered query with coarseK=20 on 120 rows must set shortlisted=true and positive de-biased m2.
    const fullPage = backend.allHybridCandidates(
      view,
      { kind: "memory", text: "unrelated-token-xyz" },
      semantic,
      "hybrid",
    );
    assert.equal(fullPage.shortlisted, true);
    assert.equal(fullPage.candidates.length, 20);
    assert.ok(fullPage.globalVectorMoments && fullPage.globalVectorMoments.m2 > 0);
  } finally {
    await backend.closeRead(view);
  }
});

test("progressive mode stores and scores MaxP sub-chunks without FP32 tables and purges on delete", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-prog-chunks-"));
  const dbPath = join(dir, "mem.sqlite");
  const backend = new SqliteMemoryBackend(dbPath, "chunks-ns");
  const engine = new MemoryEngine(backend);
  t.after(async () => {
    await backend.close();
    removeTempDirectory(dir);
  });

  const saved = await engine.rememberMany([
    { statement: "long multi-section calibration document alpha", nodeName: "doc" },
  ]);
  const memory = saved[0]!.memory;
  const rng = makeRng(777);
  const queryVec = makeUnitVector(rng, DIMS);
  const orthVec = makeUnitVector(rng, DIMS);
  // Make primary orthogonal-ish and chunkIndex=0 strongly aligned with queryVec.
  backend.vectorIndex.save(
    MODEL,
    [
      { id: memory.id, statement: memory.statement, text: memory.statement },
      { id: memory.id, statement: memory.statement, text: "chunk 0", chunkIndex: 0 },
    ],
    [orthVec, queryVec],
  );

  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(
      Number(ro.prepare("SELECT COUNT(*) AS n FROM nmg_memory_vector_chunks").get()!.n),
      0,
    );
    assert.equal(
      Number(ro.prepare("SELECT COUNT(*) AS n FROM nmg_progressive_vector_chunks").get()!.n),
      1,
    );
  } finally {
    ro.close();
  }

  const view = await backend.openRead();
  try {
    const scores = backend.vectorIndex.scoresFor(view, [memory.id], {
      indexId: MODEL,
      vector: queryVec,
      mode: "hybrid",
    });
    const combined = scores.get(memory.id)!;
    assert.ok(
      combined > 0.7 && combined < 0.99,
      `expected damped 0.8*MaxP + 0.2*AvgP score in (0.7, 0.99), got ${combined}`,
    );
  } finally {
    await backend.closeRead(view);
  }

  backend.vectorIndex.deleteForMemory(memory.id);
  const ro2 = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(
      Number(ro2.prepare("SELECT COUNT(*) AS n FROM nmg_progressive_vector_chunks").get()!.n),
      0,
    );
  } finally {
    ro2.close();
  }
});

test("progressive lexical reuse runs one primary FTS cursor and preserves the entire ranked page", async (t) => {
  const { engine, backend } = setupProgressive(t);
  const { queryVec } = await seedCorpus(engine, backend);
  const semantic = { indexId: MODEL, vector: queryVec, mode: "hybrid" as const };
  const text = "routine hallway";
  const options = { limit: 10 };
  const baseline = await engine.search(text, options, semantic);
  let scans = 0;
  observeLexicalScans(t, () => scans++);
  const precomputedProgressiveLexical = await engine.precomputeProgressiveLexical(text, options);
  assert.ok(precomputedProgressiveLexical);
  assert.equal(scans, 1);
  const prepared = { ...semantic, precomputedProgressiveLexical };
  for (let i = 0; i < 2; i++) {
    const reused = await engine.search(text, options, prepared);
    assert.deepEqual(reused.results, baseline.results);
    assert.equal(scans, 1, "reusing a handle must neither rescan nor add the NEAR bonus twice");
  }
  const other = await engine.search("sundial", options, prepared);
  assert.equal(scans, 2);
  assert.deepEqual(other.results, (await engine.search("sundial", options, semantic)).results);
});

test("progressive lexical precomputation validates filters and reads a later write on the same query", async (t) => {
  const { engine, backend } = setupProgressive(t);
  const { queryVec, privateId } = await seedCorpus(engine, backend);
  const semantic = { indexId: MODEL, vector: queryVec, mode: "hybrid" as const };
  const text = "obsidian";
  const options = { excludeScope: { namespace: "private" }, limit: 10 };
  let scans = 0;
  observeLexicalScans(t, () => scans++);
  const precomputedProgressiveLexical = await engine.precomputeProgressiveLexical(text, options);
  assert.ok(precomputedProgressiveLexical);
  const prepared = { ...semantic, precomputedProgressiveLexical };
  const filtered = await engine.search(text, options, prepared);
  assert.equal(scans, 1);
  assert.ok(filtered.results.length > 0);
  assert.ok(!filtered.results.some(({ memory }) => memory.id === privateId));
  assert.deepEqual(filtered.results, (await engine.search(text, options, semantic)).results);
  const changed = { scope: options.excludeScope, limit: 10 };
  const priv = await engine.search(text, changed, prepared);
  assert.equal(scans, 3, "changing the scope requires a new scan");
  assert.equal(priv.results[0]?.memory.id, privateId);
  assert.deepEqual(priv.results, (await engine.search(text, changed, semantic)).results);

  const { memory } = await engine.remember({ statement: "obsidian", nodeName: "mineral" });
  const after = await engine.search(text, options, prepared);
  assert.equal(scans, 5, "the original filter still requires a new scan after a commit");
  assert.ok(after.results.some((row) => row.memory.id === memory.id));
  assert.deepEqual(after.results, (await engine.search(text, options, semantic)).results);
});

test("single-pass unfiltered progressive FTS preserves vector-shortlist BM25, NEAR bonus, and global moments", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-prog-singlepass-"));
  const dbPath = join(dir, "mem.sqlite");
  const backend = new SqliteMemoryBackend(dbPath, "singlepass-ns", false, {
    storageMode: "progressive",
    progressiveCoarseK: 10,
    progressiveTotalBits: 8,
  });
  const engine = new MemoryEngine(backend);
  t.after(async () => {
    await backend.close();
    removeTempDirectory(dir);
  });

  const rng = makeRng(2026);
  const queryVec = makeUnitVector(rng, DIMS);
  const filler = Array.from({ length: 18 }, (_, i) => `filler${i}`).join(" ");
  const inputs: Array<{ statement: string; nodeName: string }> = [
    { statement: `alpha omega adjacent match`, nodeName: "adj" },
    { statement: `alpha ${filler} omega distant match`, nodeName: "dist" },
    { statement: `alpha ${filler} ${filler} weak match`, nodeName: "vec-only" },
  ];
  for (let i = 0; i < 27; i++) {
    inputs.push({ statement: `alpha omega routine entry ${i}`, nodeName: "bulk" });
  }
  const saved = await engine.rememberMany(inputs);
  const vectors = saved.map((_, i) => (i === 2 ? queryVec : makeUnitVector(rng, DIMS)));
  backend.vectorIndex.save(
    MODEL,
    saved.map((item) => ({
      id: item.memory.id,
      statement: item.memory.statement,
      text: item.memory.statement,
    })),
    vectors,
  );

  const adjId = saved[0]!.memory.id;
  const distId = saved[1]!.memory.id;
  const vecOnlyId = saved[2]!.memory.id;
  const view = await backend.openRead();
  try {
    const page = backend.allHybridCandidates(
      view,
      { kind: "memory", text: "alpha omega" },
      { indexId: MODEL, vector: queryVec, mode: "hybrid" },
      "hybrid",
    );
    assert.ok(page.globalLexicalMoments);
    assert.equal(page.shortlisted, true);
    assert.equal(page.lexicalIds.length, 10);
    assert.equal(page.lexicalIds.includes(vecOnlyId), false);
    assert.ok(page.vectorIds.includes(vecOnlyId));

    const query = { kind: "memory" as const, text: "alpha omega" };
    const precomputedProgressiveLexical = backend.precomputeProgressiveLexical(view, query);
    assert.ok(precomputedProgressiveLexical);
    const reused = backend.allHybridCandidates(view, query, {
      indexId: MODEL,
      vector: queryVec,
      mode: "hybrid",
      precomputedProgressiveLexical,
    });
    assert.deepEqual(reused.globalLexicalMoments, page.globalLexicalMoments);
    assert.deepEqual(reused.lexicalIds, page.lexicalIds);
    assert.deepEqual(reused.candidates, page.candidates);

    const ro = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const agg = ro
        .prepare(
          `SELECT COUNT(*) AS c, AVG(-rank) AS m, SUM(rank * rank) AS s2
           FROM nmg_memory_fts WHERE nmg_memory_fts MATCH ? AND rank < 0`,
        )
        .get('"alpha" OR "omega"') as { c: number; m: number; s2: number };
      const expectedM2 = Math.max(0, agg.s2 - agg.c * agg.m * agg.m);
      assert.equal(page.globalLexicalMoments.count, agg.c);
      assert.ok(Math.abs(page.globalLexicalMoments.mean - agg.m) < 1e-9);
      assert.ok(Math.abs(page.globalLexicalMoments.m2 - expectedM2) < 1e-9);

      const vecOnlyRow = ro
        .prepare(
          `SELECT -f.rank AS s FROM nmg_memory_fts f
           JOIN nmg_memory_fts_rows r ON r.fts_rowid = f.rowid
           WHERE nmg_memory_fts MATCH ? AND r.namespace = ? AND r.key = ?`,
        )
        .get('"alpha" OR "omega"', "singlepass-ns", `memory:${vecOnlyId}`) as { s: number };
      const vecOnlyCand = page.candidates.find((c) => c.entity.value.id === vecOnlyId);
      assert.ok(vecOnlyCand);
      assert.ok(
        Math.abs(vecOnlyCand.bm25 - vecOnlyRow.s) < 1e-9,
        `expected vecOnly BM25 ${vecOnlyRow.s}, got ${vecOnlyCand.bm25}`,
      );

      // NEAR bonus: adjacent "alpha omega" must outscore distant "alpha ... omega".
      const adjCand = page.candidates.find((c) => c.entity.value.id === adjId);
      const distCand = page.candidates.find((c) => c.entity.value.id === distId);
      const adjRaw = ro
        .prepare(
          `SELECT -f.rank AS s FROM nmg_memory_fts f
           JOIN nmg_memory_fts_rows r ON r.fts_rowid = f.rowid
           WHERE nmg_memory_fts MATCH ? AND r.namespace = ? AND r.key = ?`,
        )
        .get('"alpha" OR "omega"', "singlepass-ns", `memory:${adjId}`) as { s: number };
      assert.ok(adjCand && adjCand.bm25 > adjRaw.s, "expected NEAR bonus on adjacent match");
      if (distCand) assert.ok(adjCand.bm25 > distCand.bm25);
    } finally {
      ro.close();
    }
  } finally {
    await backend.closeRead(view);
  }
});

test("multi-namespace progressive DB falls back safely without cross-namespace lexical leakage", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-prog-multins-"));
  const dbPath = join(dir, "mem.sqlite");
  const backendA = new SqliteMemoryBackend(dbPath, "ns-a", false, {
    storageMode: "progressive",
    progressiveCoarseK: 5,
    progressiveTotalBits: 8,
  });
  const backendB = new SqliteMemoryBackend(dbPath, "ns-b", false, {
    storageMode: "progressive",
    progressiveCoarseK: 5,
    progressiveTotalBits: 8,
  });
  const engineA = new MemoryEngine(backendA);
  const engineB = new MemoryEngine(backendB);
  t.after(async () => {
    await backendA.close();
    await backendB.close();
    removeTempDirectory(dir);
  });

  const rng = makeRng(4242);
  const queryVec = makeUnitVector(rng, DIMS);
  const savedB = await engineB.rememberMany(
    Array.from({ length: 10 }, (_, i) => ({
      statement: `quantum beacon quantum beacon quantum beacon foreign ${i}`,
      nodeName: "foreign",
    })),
  );
  backendB.vectorIndex.save(
    MODEL,
    savedB.map((item) => ({
      id: item.memory.id,
      statement: item.memory.statement,
      text: item.memory.statement,
    })),
    savedB.map(() => makeUnitVector(rng, DIMS)),
  );

  const savedA = await engineA.rememberMany(
    Array.from({ length: 3 }, (_, i) => ({
      statement: `quantum beacon local note ${i}`,
      nodeName: "local",
    })),
  );
  const localIds = new Set(savedA.map((item) => item.memory.id));
  backendA.vectorIndex.save(
    MODEL,
    savedA.map((item) => ({
      id: item.memory.id,
      statement: item.memory.statement,
      text: item.memory.statement,
    })),
    savedA.map(() => makeNearVector(queryVec, rng, 0.05)),
  );

  const view = await backendA.openRead();
  try {
    const page = backendA.allHybridCandidates(
      view,
      { kind: "memory", text: "quantum beacon" },
      { indexId: MODEL, vector: queryVec, mode: "hybrid" },
      "hybrid",
    );
    assert.equal(page.candidates.length, 3);
    for (const c of page.candidates) {
      assert.ok(localIds.has(c.entity.value.id));
    }
    assert.equal(page.lexicalIds.length, 3);
    for (const id of page.lexicalIds) {
      assert.ok(localIds.has(id));
    }
    const query = { kind: "memory" as const, text: "beacon" };
    const semantic = { indexId: MODEL, vector: queryVec, mode: "hybrid" as const };
    const before = backendA.allHybridCandidates(view, query, semantic);
    let scans = 0;
    observeLexicalScans(t, () => scans++);
    const precomputedProgressiveLexical = backendA.precomputeProgressiveLexical(view, query);
    assert.ok(precomputedProgressiveLexical);
    const prepared = { ...semantic, precomputedProgressiveLexical };
    assert.deepEqual(
      backendA.allHybridCandidates(view, query, prepared).candidates,
      before.candidates,
    );
    assert.equal(scans, 1);

    // A foreign write changes the database-wide BM25 statistics without bumping A's head.
    await engineB.remember({
      statement: "a longer unrelated foreign note about the mineral inventory",
    });
    const next = await backendA.openRead();
    try {
      assert.equal(next.revision, view.revision);
      const refreshed = backendA.allHybridCandidates(next, query, prepared);
      assert.equal(scans, 2);
      assert.notEqual(refreshed.candidates[0]!.bm25, before.candidates[0]!.bm25);
      assert.deepEqual(
        refreshed.candidates,
        backendA.allHybridCandidates(next, query, semantic).candidates,
      );
    } finally {
      await backendA.closeRead(next);
    }
  } finally {
    await backendA.closeRead(view);
  }
});

test("medium progressive corpus (coarseK < N <= 2048) preserves shortlisting while reusing fullSoa, whiteningSoa, and projection caches", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-prog-medcache-"));
  const dbPath = join(dir, "mem.sqlite");
  const backend = new SqliteMemoryBackend(dbPath, "medcache-ns", false, {
    storageMode: "progressive",
    progressiveCoarseK: 20,
    progressiveTotalBits: 8,
  });
  const engine = new MemoryEngine(backend);
  t.after(async () => {
    await backend.close();
    removeTempDirectory(dir);
  });

  const rng = makeRng(9090);
  const queryVec = makeUnitVector(rng, DIMS);
  const saved = await engine.rememberMany(
    Array.from({ length: 60 }, (_, i) => ({
      statement: `unique_tok_${i} routine calibration memo ${i}`,
      nodeName: "memo",
    })),
  );
  backend.vectorIndex.save(
    MODEL,
    saved.map((item) => ({
      id: item.memory.id,
      statement: item.memory.statement,
      text: item.memory.statement,
    })),
    saved.map(() => makeUnitVector(rng, DIMS)),
  );

  const view = await backend.openRead();
  try {
    const page1 = backend.allHybridCandidates(
      view,
      { kind: "memory", text: "routine calibration" },
      { indexId: MODEL, vector: queryVec, mode: "hybrid" },
      "hybrid",
    );
    const page2 = backend.allHybridCandidates(
      view,
      { kind: "memory", text: "memo 12" },
      { indexId: MODEL, vector: queryVec, mode: "hybrid" },
      "hybrid",
    );
    assert.equal(page1.shortlisted, true);
    assert.ok(page1.candidates.length <= 40);
    assert.ok(page1.vectorSoa);
    assert.equal(page2.vectorSoa, page1.vectorSoa);
    assert.equal(page1.whiteningSoa, page1.vectorSoa);
    assert.equal(page2.whiteningSoa, page1.vectorSoa);
    assert.ok(page1.normalizedStatements && page1.normalizedStatements.size === 60);
    assert.ok(backend.residentBytes().candidates > 0);
  } finally {
    await backend.closeRead(view);
  }
});
