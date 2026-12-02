import assert from "node:assert/strict";
import test from "node:test";
import {
  ResourceLockManager,
  ResourceUnavailableError,
  UnifiedRuntimeScheduler,
} from "../../src/compute/runtime/index.ts";

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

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
