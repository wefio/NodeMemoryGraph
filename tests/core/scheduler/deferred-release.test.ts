import assert from "node:assert/strict";
import test from "node:test";
import { UnifiedRuntimeScheduler } from "../../../src/compute/runtime/scheduler.ts";
import { DeferredReleaseQueue } from "../../../src/scheduler/orchestration/deferred-release.ts";
import { RecallScheduler } from "../../../src/scheduler/orchestration/recall-scheduler.ts";

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("DeferredReleaseQueue coalesces pending tasks by key and runs only the latest", async () => {
  const queue = new DeferredReleaseQueue();
  const seen: string[] = [];

  queue.enqueue("session:s1", () => {
    seen.push("stale");
  });
  queue.enqueue("session:s1", () => {
    seen.push("latest");
  });
  queue.enqueue("session:s2", () => {
    seen.push("s2");
  });

  assert.equal(queue.pendingCount, 2);
  assert.equal(queue.flush(), 2);
  assert.equal(queue.pendingCount, 0);
  await queue.drain();
  assert.deepEqual(seen, ["latest", "s2"]);
  assert.equal(queue.inFlightCount, 0);
});

test("DeferredReleaseQueue prevents concurrent re-entry for the same key and drains re-queued work", async () => {
  const queue = new DeferredReleaseQueue();
  const entered = latch();
  const releaseFirst = latch();
  const events: string[] = [];
  let concurrent = false;
  let active = 0;

  queue.enqueue("key-1", async () => {
    active += 1;
    if (active > 1) concurrent = true;
    events.push("first-start");
    entered.resolve();
    await releaseFirst.promise;
    events.push("first-end");
    active -= 1;
  });

  assert.equal(queue.flush(), 1);
  await entered.promise;

  // Re-enqueue while key-1 is in-flight: flush() must not dispatch a concurrent second run
  queue.enqueue("key-1", () => {
    active += 1;
    if (active > 1) concurrent = true;
    events.push("second");
    active -= 1;
  });
  assert.equal(queue.flush(), 0);
  assert.equal(queue.pendingCount, 1);
  assert.equal(queue.inFlightCount, 1);

  releaseFirst.resolve();
  await queue.drain();
  assert.equal(concurrent, false);
  assert.deepEqual(events, ["first-start", "first-end", "second"]);
});

test("DeferredReleaseQueue isolates task failures and supports UnifiedRuntimeScheduler and flushSync", async () => {
  const errors: string[] = [];
  const executed: string[] = [];
  const queue = new DeferredReleaseQueue({
    onError: (key, err) => errors.push(`${key}:${(err as Error).message}`),
  });

  queue.enqueue("sync-fail", () => {
    throw new Error("boom");
  });
  queue.enqueue("sync-ok", () => {
    executed.push("sync-ok");
  });
  queue.flushSync();
  assert.deepEqual(errors, ["sync-fail:boom"]);
  assert.deepEqual(executed, ["sync-ok"]);

  const scheduler = new UnifiedRuntimeScheduler();
  const recallScheduler = new RecallScheduler();
  const observedBg: boolean[] = [];
  try {
    recallScheduler.deferMaintenance("bg-task", () => {
      observedBg.push(scheduler.activeCounts.background > 0);
    });
    assert.equal(recallScheduler.flushMaintenance(scheduler), 1);
    await recallScheduler.drainMaintenance();
    assert.deepEqual(observedBg, [true]);
  } finally {
    await scheduler.close();
  }
});
