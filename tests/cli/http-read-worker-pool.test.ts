import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteMemoryBackend } from "../../src/backends/sqlite/sqlite-backend.ts";
import { MemoryEngine } from "../../src/engine/engine.ts";
import { HttpReadWorkerPool } from "../../src/host/http/http-read-worker-pool.ts";
import { HttpMemoryService } from "../../src/host/http/memory-http-service.ts";
import type { EmbeddingClient } from "../../src/providers/embedding-provider.ts";

const DIMS = 128;
const INDEX_ID = "test-embed-128";

function makeVec(seed: number): number[] {
  const vec = new Array<number>(DIMS);
  let sum = 0;
  for (let d = 0; d < DIMS; d++) {
    const x = Math.sin(seed * 0.19 + d * 0.27) + Math.cos(seed * 0.05 - d * 0.13);
    vec[d] = x;
    sum += x * x;
  }
  const inv = 1 / Math.sqrt(sum);
  for (let d = 0; d < DIMS; d++) vec[d] = vec[d]! * inv;
  return vec;
}

function makeFakeClient(querySeed: number, warmQueries: readonly string[] = []): EmbeddingClient {
  const seen = new Set<string>(warmQueries);
  return {
    model: INDEX_ID,
    indexId: INDEX_ID,
    profile: "test",
    batchSize: 16,
    async embed(texts: string[]) {
      return texts.map((_, i) => makeVec(querySeed + i));
    },
    async embedDocuments(texts: string[]) {
      return texts.map((_, i) => makeVec(querySeed + i));
    },
    async embedQueries(texts: string[], options) {
      if (texts.every((t) => seen.has(t))) options?.onQueryCacheHit?.();
      for (const t of texts) seen.add(t);
      return texts.map(() => makeVec(querySeed));
    },
  };
}

test("HttpReadWorkerPool matches inline search and handles writes on progressive vectors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-rw-progressive-"));
  const dbPath = join(dir, "memory.sqlite");
  const namespace = "http:tenant-a";
  const backend = new SqliteMemoryBackend(
    dbPath,
    namespace,
    false,
    { storageMode: "progressive", sharedVectors: true },
    true,
    true,
  );
  const engine = new MemoryEngine(backend);
  const pool = new HttpReadWorkerPool({
    databasePath: dbPath,
    workerCount: 2,
    disableCandidateProjection: true,
  });
  const client = makeFakeClient(42, ["coffee meeting tokyo", "quantum-zeppelin milestone"]);
  const inlineService = new HttpMemoryService(engine, client, {
    namespace,
    asyncBackfill: false,
  });
  const workerService = new HttpMemoryService(engine, client, {
    namespace,
    asyncBackfill: false,
    readWorkerPool: pool,
  });

  try {
    const docs = Array.from({ length: 40 }, (_, i) => ({
      statement: `Topic alpha-${i % 5} note ${i}: coffee meeting tokyo design latency cache`,
      sourceActor: "user" as const,
      memoryType: "event" as const,
      sessionId: `s${i % 4}`,
    }));
    const saved = await engine.rememberMany(docs);
    backend.vectorIndex.save(
      INDEX_ID,
      saved.map((rec) => ({
        id: rec.memory.id,
        statement: rec.memory.statement,
        text: rec.memory.statement,
      })),
      saved.map((_, i) => makeVec(i + 1)),
    );

    const inlineRes = await inlineService.searchSingleClause("coffee meeting tokyo", 10);
    const [w1, w2] = await Promise.all([
      workerService.searchSingleClause("coffee meeting tokyo", 10),
      workerService.searchSingleClause("coffee meeting tokyo", 10),
    ]);

    assert.equal(w1.raw.retrieval?.mode, inlineRes.raw.retrieval?.mode);
    assert.deepEqual(
      w1.raw.results.map((r) => r.memory.id),
      inlineRes.raw.results.map((r) => r.memory.id),
    );
    assert.deepEqual(
      w2.raw.results.map((r) => r.memory.id),
      inlineRes.raw.results.map((r) => r.memory.id),
    );
    for (let i = 0; i < inlineRes.raw.results.length; i++) {
      assert.ok(
        Math.abs(w1.raw.results[i]!.combinedScore - inlineRes.raw.results[i]!.combinedScore) < 1e-6,
      );
    }

    const syncsBefore = pool.stats().sharedSyncs;
    assert.ok(syncsBefore >= 1 && syncsBefore <= 2, `Expected 1..2 syncs, got ${syncsBefore}`);

    // Repeated searches reuse the already-synced SharedArrayBuffer snapshot without resending.
    await workerService.searchSingleClause("coffee meeting tokyo", 10);
    await workerService.searchSingleClause("coffee meeting tokyo", 10);
    assert.ok(pool.stats().sharedSyncs <= 2);

    // Writing a new vector invalidates the old snapshot and publishes a new immutable version.
    const added = await engine.remember({
      statement: "Unique quantum-zeppelin milestone recorded after warmup",
      sourceActor: "user",
      memoryType: "event",
      sessionId: "s-new",
    });
    backend.vectorIndex.save(
      INDEX_ID,
      [
        {
          id: added.memory.id,
          statement: added.memory.statement,
          text: added.memory.statement,
        },
      ],
      [makeVec(42)],
    );

    const beforeWriteSyncs = pool.stats().sharedSyncs;
    const after = await workerService.searchSingleClause("quantum-zeppelin milestone", 10);
    assert.ok(after.raw.results.some((r) => r.memory.id === added.memory.id));
    assert.ok(pool.stats().sharedSyncs > beforeWriteSyncs);
  } finally {
    await pool.close();
    await backend.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HttpReadWorkerPool handles AbortSignal for queued requests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-rw-abort-"));
  const dbPath = join(dir, "memory.sqlite");
  const backend = new SqliteMemoryBackend(dbPath, "http:abort", false, { sharedVectors: true });
  const pool = new HttpReadWorkerPool({
    databasePath: dbPath,
    workerCount: 1,
    disableCandidateProjection: true,
  });
  try {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      pool.search({
        namespace: "http:abort",
        text: "hello",
        options: { limit: 5 },
        signal: controller.signal,
      }),
      (err: Error) => err.name === "AbortError",
    );
  } finally {
    await pool.close();
    await backend.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HttpReadWorkerPool shares fullSoa across multiple namespaces with 2 workers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-rw-multi-ns-"));
  const dbPath = join(dir, "memory.sqlite");
  const namespaces = Array.from({ length: 6 }, (_, i) => `http:ns-${i}`);
  const backends = namespaces.map(
    (ns) =>
      new SqliteMemoryBackend(
        dbPath,
        ns,
        false,
        { storageMode: "progressive", sharedVectors: true },
        true,
        true,
      ),
  );
  const engines = backends.map((b) => new MemoryEngine(b));
  const pool = new HttpReadWorkerPool({
    databasePath: dbPath,
    workerCount: 2,
    disableCandidateProjection: true,
  });
  const queryText = "shared vector pool checkpoint";
  const client = makeFakeClient(77, [queryText]);
  const inlineServices = engines.map(
    (engine, i) =>
      new HttpMemoryService(engine, client, {
        namespace: namespaces[i]!,
        asyncBackfill: false,
      }),
  );
  const workerServices = engines.map(
    (engine, i) =>
      new HttpMemoryService(engine, client, {
        namespace: namespaces[i]!,
        asyncBackfill: false,
        readWorkerPool: pool,
      }),
  );

  try {
    for (let nsIdx = 0; nsIdx < namespaces.length; nsIdx++) {
      const engine = engines[nsIdx]!;
      const backend = backends[nsIdx]!;
      const saved = await engine.rememberMany(
        Array.from({ length: 20 }, (_, i) => ({
          statement: `ns-${nsIdx} item ${i}: shared vector pool checkpoint test`,
          sourceActor: "user" as const,
          memoryType: "event" as const,
        })),
      );
      backend.vectorIndex.save(
        INDEX_ID,
        saved.map((rec) => ({
          id: rec.memory.id,
          statement: rec.memory.statement,
          text: rec.memory.statement,
        })),
        saved.map((_, i) => makeVec(nsIdx * 100 + i + 1)),
      );
      const view = await backend.openRead();
      try {
        const state = backend.vectorIndex.exportSharedReadState(view, INDEX_ID, DIMS);
        assert.ok(state?.progressive.fullSoa);
        const seg0 = state.progressive.fullSoa.segments.find(Boolean);
        assert.ok(seg0?.flat.buffer instanceof SharedArrayBuffer);
      } finally {
        await backend.closeRead(view);
      }
    }

    const inlineResults = await Promise.all(
      inlineServices.map((svc) => svc.searchSingleClause(queryText, 10)),
    );
    const workerResults = await Promise.all(
      workerServices.map((svc) => svc.searchSingleClause(queryText, 10)),
    );

    for (let i = 0; i < namespaces.length; i++) {
      assert.equal(workerResults[i]!.raw.retrieval?.mode, inlineResults[i]!.raw.retrieval?.mode);
      assert.deepEqual(
        workerResults[i]!.raw.results.map((r) => r.memory.id),
        inlineResults[i]!.raw.results.map((r) => r.memory.id),
      );
      for (let j = 0; j < inlineResults[i]!.raw.results.length; j++) {
        assert.ok(
          Math.abs(
            workerResults[i]!.raw.results[j]!.combinedScore -
              inlineResults[i]!.raw.results[j]!.combinedScore,
          ) < 1e-6,
        );
      }
    }

    const syncs = pool.stats().sharedSyncs;
    assert.ok(syncs >= namespaces.length && syncs <= namespaces.length * 2);

    // Pre-warm both workers for namespaces[1..5], then write to namespaces[0] ONLY.
    // Connection-wide total_changes / data_version bumps must not churn unchanged namespaces.
    for (let round = 0; round < 3; round++) {
      await Promise.all(
        workerServices.slice(1).map((svc) => svc.searchSingleClause(queryText, 10)),
      );
    }
    const syncsBeforeNs0Write = pool.stats().sharedSyncs;
    assert.ok(syncsBeforeNs0Write <= namespaces.length * 2);

    const added = await engines[0]!.remember({
      statement: "ns-0 extra write: shared vector pool checkpoint test",
      sourceActor: "user",
      memoryType: "event",
    });
    backends[0]!.vectorIndex.save(
      INDEX_ID,
      [
        {
          id: added.memory.id,
          statement: added.memory.statement,
          text: added.memory.statement,
        },
      ],
      [makeVec(9001)],
    );

    const unchangedBefore = pool.stats().sharedSyncs;
    for (let round = 0; round < 3; round++) {
      await Promise.all(
        workerServices.slice(1).map((svc) => svc.searchSingleClause(queryText, 10)),
      );
    }
    // At most the initial sync for any ns[1..5] slot not yet visited by both workers; never > 2 * N.
    assert.ok(pool.stats().sharedSyncs <= namespaces.length * 2);
    assert.equal(pool.stats().sharedSyncs, unchangedBefore);
  } finally {
    await pool.close();
    for (const backend of backends) await backend.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
