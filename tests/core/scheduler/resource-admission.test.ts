import assert from "node:assert/strict";
import test from "node:test";
import { reserveReadWorkspace } from "../../../src/compute/runtime/scheduler.ts";
import { latch } from "../../helpers/latch.ts";
import { emptyCache } from "../../helpers/empty-cache.ts";
import { boundaries } from "../../helpers/boundaries.ts";
import {
  ResidentMemoryBudget,
  ResourceLockManager,
  ResourceUnavailableError,
  UnifiedRuntimeScheduler,
} from "../../../src/compute/runtime/index.ts";

test("ResourceLockManager returns OK, LATER, and NEVER admission verdicts", () => {
  const locks = new ResourceLockManager();

  assert.equal(locks.checkAdmission({ reads: ["db-main"] }).status, "OK");
  const writer = locks.tryAcquireWithStatus({ writes: ["db-main"] });
  assert.equal(writer.status, "OK");

  const blocked = locks.tryAcquireWithStatus({ reads: ["db-main"] });
  assert.deepEqual(blocked, { status: "LATER", blockedBy: "db-main" });

  writer.release();
  locks.setMaxReaders("db-main", 1);
  const reader1 = locks.tryAcquireWithStatus({ reads: ["db-main"] });
  assert.equal(reader1.status, "OK");
  assert.equal(locks.tryAcquireWithStatus({ reads: ["db-main"] }).status, "LATER");
  reader1.release();

  locks.setMaxReaders("db-main", 0);
  const zeroCap = locks.tryAcquireWithStatus({ reads: ["db-main"] });
  assert.equal(zeroCap.status, "NEVER");

  locks.setMaxReaders("index-a", 4);
  locks.retire("index-a");
  const retired = locks.tryAcquireWithStatus({ reads: ["index-a"] });
  assert.equal(retired.status, "NEVER");
  locks.restore("index-a");
  assert.equal(locks.checkAdmission({ reads: ["index-a"] }).status, "OK");
});

test("ResourceLockManager withResources fast-fails on NEVER initially and while waiting", async () => {
  const locks = new ResourceLockManager();
  locks.retire("closed-store");

  await assert.rejects(
    locks.withResources({ reads: ["closed-store"] }, async () => "never"),
    (err: unknown) =>
      err instanceof ResourceUnavailableError && err.reason === "resource_retired:closed-store",
  );

  const writerEntered = latch();
  const releaseWriter = latch();
  const holder = locks.withResources({ writes: ["hot-store"] }, async () => {
    writerEntered.resolve();
    await releaseWriter.promise;
    return "written";
  });
  await writerEntered.promise;

  const waiter = locks.withResources({ reads: ["hot-store"] }, async () => "read");
  locks.retire("hot-store");

  await assert.rejects(
    waiter,
    (err: unknown) =>
      err instanceof ResourceUnavailableError && err.reason === "resource_retired:hot-store",
  );
  releaseWriter.resolve();
  assert.equal(await holder, "written");
});

test("UnifiedRuntimeScheduler fast-fails runTask immediately on NEVER without waiting for timeoutMs", async () => {
  const locks = new ResourceLockManager();
  const scheduler = new UnifiedRuntimeScheduler({ locks });
  locks.retire("retired-shard");

  const startedAt = performance.now();
  try {
    await assert.rejects(
      scheduler.runTask(() => "ok", {
        resources: { reads: ["retired-shard"] },
        timeoutMs: 5_000,
      }),
      (err: unknown) =>
        err instanceof ResourceUnavailableError && err.reason === "resource_retired:retired-shard",
    );
    const elapsedMs = performance.now() - startedAt;
    assert.ok(elapsedMs < 250, `expected immediate fast-fail, got ${elapsedMs}ms`);
  } finally {
    await scheduler.close();
  }
});

test("scan reservations admit two and four lanes at exact byte thresholds", async () => {
  // The first lane is free. Each additional lane costs 100 bytes.
  for (const bytes of boundaries(1, 100, 200, 300)) {
    const expected = bytes < 100 ? 1 : bytes < 300 ? 2 : 4;
    const remainingWidth = bytes >= 200 && bytes < 300 ? 2 : 1;
    const budget = new ResidentMemoryBudget(bytes);
    const request = () => budget.withScanWidth(4, 100, async (width) => width);
    assert.equal(budget.scanCapacity(4, 100), expected);
    await budget.withScanWidth(4, 100, async (width) => {
      assert.equal(width, expected, `budget ${bytes}`);
      assert.equal(await request(), remainingWidth, `competing request at ${bytes} bytes`);
    });
    assert.equal(await request(), expected, `after release at ${bytes} bytes`);
  }
});

test("shared scan reservations shrink competing batches and recover after failure", async () => {
  const budget = new ResidentMemoryBudget(300);
  const request = () => budget.withScanWidth(9, 100, async (granted) => granted);
  await assert.rejects(
    budget.withScanWidth(9, 100, async (width) => {
      assert.equal(width, 4);
      assert.equal(await request(), 1);
      throw new Error("scan failed");
    }),
    /scan failed/,
  );
  assert.equal(await request(), 4);
  assert.equal(budget.scanCapacity(3, 100), 2);
  assert.equal(budget.scanCapacity(9, 151), 2);
  assert.equal(budget.scanCapacity(9, 301), 1);
});

test("snapshot scheduling trims idle packing across namespaces before LRU projections", async () => {
  const budget = new ResidentMemoryBudget(100);
  const request = () => budget.withScanWidth(4, 10, async (width) => width);
  const scheduler = new UnifiedRuntimeScheduler({ residentMemory: budget, maxConcurrentReads: 2 });
  const dropped: string[] = [];
  function cache(id: string) {
    const usage = { packing: 0, candidates: 0, vectors: 0 };
    return {
      usage,
      residentBytes: () => ({ ...usage }),
      releaseResident(tier: keyof typeof usage) {
        dropped.push(id + "." + tier);
        usage[tier] = 0;
      },
    };
  }
  const a = cache("a"),
    b = cache("b"),
    c = cache("c");
  const load = (entry: typeof a) =>
    scheduler.runRead(
      async () => {
        Object.assign(entry.usage, { packing: 10, candidates: 15, vectors: 25 });
      },
      undefined,
      entry,
    );
  await load(a);
  await load(b);
  await scheduler.runRead(async () => {}, undefined, a);
  await load(c);
  assert.deepEqual(dropped, [
    "b.packing",
    "a.packing",
    "c.packing",
    "b.candidates",
    "a.candidates",
  ]);
  assert.equal(budget.snapshot().total, 90);
  // Ten bytes remain after eviction. Only one extra lane fits.
  assert.equal(await request(), 2);
  const gate = latch(),
    started = latch();
  const active = scheduler.runRead(
    async () => {
      a.usage.vectors = 150;
      started.resolve();
      await gate.promise;
      throw new Error("failed read");
    },
    undefined,
    a,
  );
  await started.promise;
  await scheduler.runRead(async () => {}, undefined, c);
  assert.equal(budget.snapshot().pinned, 150);
  assert.equal(await request(), 1);
  assert.equal(a.usage.vectors, 150);
  gate.resolve();
  await assert.rejects(active, /failed read/);
  assert.equal(budget.snapshot().total, 0);
  assert.equal(await request(), 4);
});

test("busy snapshot owners do not block other backends, descendants or error recovery", async () => {
  const scheduler = new UnifiedRuntimeScheduler({ maxConcurrentReads: 2 });
  const a = emptyCache(),
    b = emptyCache();
  const started = latch(),
    release = latch();
  let queued = false,
    waited = -1;
  const first = scheduler.runRead(
    async () => {
      await scheduler.runRead(async () => {}, undefined, a);
      await scheduler.runTask(() => {}, { resources: { reads: ["child"] } });
      started.resolve();
      await release.promise;
      throw new Error("reader failed");
    },
    undefined,
    a,
  );
  try {
    await started.promise;
    const second = scheduler.runRead(
      async () => {
        queued = true;
      },
      (ms) => {
        waited = ms;
      },
      a,
    );
    await scheduler.runRead(
      async () => {
        assert.equal(scheduler.activeCounts.activeReads, 2);
      },
      undefined,
      b,
    );
    const before = queued;
    release.resolve();
    await assert.rejects(first, /reader failed/);
    await second;
    assert.equal(before, false);
    assert.ok(queued && waited > 0);
  } finally {
    release.resolve();
    await scheduler.close();
  }
});

test("idle trim waits for the final pin and gives competing owners priority", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const budget = new ResidentMemoryBudget(10, 1000);
  let vectors = 20;
  const cache = {
    residentBytes: () => ({ packing: 0, candidates: 0, vectors }),
    releaseResident: () => {
      vectors = 0;
    },
  };
  await budget.use(cache, async () => {});
  t.mock.timers.tick(900);
  await budget.use(cache, async () => {
    t.mock.timers.tick(2000);
    assert.equal(vectors, 20);
  });
  t.mock.timers.tick(999);
  assert.equal(vectors, 20);
  t.mock.timers.tick(1);
  assert.equal(vectors, 0);
  vectors = 20;
  await budget.use(cache, async () => {});
  await budget.use(emptyCache(), async () => assert.equal(vectors, 0));
});

test("read workspace limits concurrent scan width and releases after a failed nested read", async () => {
  const budget = new ResidentMemoryBudget(300);
  const scheduler = new UnifiedRuntimeScheduler({ residentMemory: budget, maxConcurrentReads: 2 });
  const owner = emptyCache();
  await assert.rejects(
    scheduler.runRead(
      async () => {
        reserveReadWorkspace(120);
        await scheduler.runRead(
          async () => {
            reserveReadWorkspace(100);
          },
          undefined,
          owner,
        );
        assert.equal(budget.workspaceBytes, 220);
        assert.equal(budget.scanCapacity(4, 100), 1);
        throw new Error("read failed");
      },
      undefined,
      owner,
    ),
    /read failed/,
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(budget.workspaceBytes, 0);
  assert.equal(budget.scanCapacity(4, 100), 4);
});
