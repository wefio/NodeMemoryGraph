import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MemoryEngine } from "../../src/engine/engine.ts";
import {
  DrrNamespaceScheduler,
  PiggybackBackfillCoordinator,
  planPiggybackBatch,
} from "../../src/host/http/embedding-piggyback-batcher.ts";
import { LocalBackendPool } from "../../src/host/http/local-memory-http.ts";
import { HttpMemoryService } from "../../src/host/http/memory-http-service.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";

test("DrrNamespaceScheduler balances heavy and light tenants by token deficit", () => {
  const drr = new DrrNamespaceScheduler(1000);
  const candidates = [
    { namespace: "heavy", pending: 5, avgChars: 4000 },
    { namespace: "light", pending: 5, avgChars: 100 },
  ];
  const first = drr.selectNext(candidates);
  assert.equal(first, "light");
  drr.charge("light", 100);
  // Charge heavy massively so light gets served again next round.
  drr.charge("heavy", 3500);
  assert.equal(drr.selectNext(candidates), "light");
});

test("planPiggybackBatch fills spare slots with short docs without lengthening padding", () => {
  const primary = [
    { namespace: "a", doc: { id: "a1", statement: "x", text: "x".repeat(300) } },
    { namespace: "a", doc: { id: "a2", statement: "y", text: "y".repeat(120) } },
  ];
  const candidates = [
    { namespace: "b", doc: { id: "b-huge", statement: "h", text: "h".repeat(900) } },
    { namespace: "b", doc: { id: "b-s1", statement: "s1", text: "s".repeat(50) } },
    { namespace: "c", doc: { id: "c-s2", statement: "s2", text: "t".repeat(100) } },
    { namespace: "d", doc: { id: "d-s3", statement: "s3", text: "u".repeat(250) } },
  ];
  const plan = planPiggybackBatch(primary, candidates, { batchSize: 4 });
  assert.equal(plan.piggybackedCount, 2);
  assert.deepEqual(
    plan.batch.map((item) => item.doc.id),
    ["a1", "a2", "b-s1", "c-s2"],
  );
});

test("PiggybackBackfillCoordinator embeds urgent + short cold docs in one isolated call", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nmg-piggyback-"));
  const dbPath = join(dir, "memory.sqlite");
  const calls: string[][] = [];
  const fakeClient = {
    indexId: "pb-v1",
    providerIdentity: "pb-provider",
    model: "pb-model",
    profile: "plain" as const,
    batchSize: 5,
    async embed(texts: string[]) {
      return texts.map(() => [1, 0, 0]);
    },
    async embedDocuments(texts: string[]) {
      calls.push([...texts]);
      return texts.map((_, i) => [1, i * 0.01, 0]);
    },
    async embedQueries(texts: string[]) {
      return texts.map(() => [1, 0, 0]);
    },
  };
  let coordinator!: PiggybackBackfillCoordinator;
  const pool = new LocalBackendPool(
    dbPath,
    8,
    (backend) => new HttpMemoryService(new MemoryEngine(backend), fakeClient),
  );
  coordinator = new PiggybackBackfillCoordinator({
    databasePath: dbPath,
    client: fakeClient,
    withBackend: (namespace, fn) => pool.withBackend(namespace, (backend) => fn(backend)),
  });
  t.after(async () => {
    await pool.closeAll();
    removeTempDirectory(dir);
  });

  // Seed namespace B with 2 short docs and 1 oversized doc (> padding ceiling).
  await pool.withBackend("ns-b", async (backend) => {
    const engine = new MemoryEngine(backend);
    await engine.remember({ statement: "short b1" });
    await engine.remember({ statement: "short b2" });
    await engine.remember({ statement: "huge ".repeat(300) });
  });
  // Seed namespace A with 2 urgent docs.
  await pool.withBackend("ns-a", async (backend) => {
    const engine = new MemoryEngine(backend);
    await engine.remember({ statement: "urgent primary a1" });
    await engine.remember({ statement: "urgent primary a2" });
    const pendingA = backend.vectorIndex!.pending(fakeClient.indexId, 10);
    await coordinator.embedBatch(
      "ns-a",
      backend.vectorIndex!,
      pendingA,
      new AbortController().signal,
    );
    assert.deepEqual(backend.vectorIndex!.stats(fakeClient.indexId), { indexed: 2, pending: 0 });
  });

  // Exactly 1 HTTP batch call containing A's 2 docs + B's 2 short docs (huge doc skipped).
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.length, 4);
  assert.equal(coordinator.snapshot().totalPiggybacked, 2);
  assert.equal(coordinator.snapshot().batchesAugmented, 1);

  // Namespace B got its 2 short vectors strictly in its own namespace; huge doc stays pending.
  await pool.withBackend("ns-b", async (backend) => {
    assert.deepEqual(backend.vectorIndex!.stats(fakeClient.indexId), { indexed: 2, pending: 1 });
  });
});
