import assert from "node:assert/strict";
import test from "node:test";
import { ComputeMemoCache } from "../../../src/compute/compute-graph.ts";
import { DeferredReleaseQueue } from "../../../src/scheduler/orchestration/deferred-release.ts";

test("ComputeMemoCache preserves pinned entries across LRU eviction and reclaims overflow on unpin", () => {
  const cache = new ComputeMemoCache({ maxEntries: 2 });
  assert.equal(cache.set("k1", { v: 1 }), true);
  assert.equal(cache.pin("k1"), true);
  assert.equal(cache.pinCount("k1"), 1);
  assert.equal(cache.pinnedCount, 1);

  assert.equal(cache.set("k2", { v: 2 }), true);
  // k1 is oldest but pinned, so k2 must be evicted instead
  assert.equal(cache.set("k3", { v: 3 }), true);
  assert.equal(cache.get("k1").found, true);
  assert.equal(cache.get("k2").found, false);
  assert.equal(cache.get("k3").found, true);

  // Pin k3 too: inserting k4 causes temporary overflow since all entries are pinned
  assert.equal(cache.pin("k3"), true);
  assert.equal(cache.set("k4", { v: 4 }), true);
  assert.equal(cache.size, 3);

  // Unpinning k1 allows evictUnpinnedOverflow() to restore bounded capacity
  assert.equal(cache.unpin("k1"), true);
  assert.equal(cache.size, 2);
  assert.equal(cache.get("k1").found, false);
  assert.equal(cache.get("k3").found, true);
  assert.equal(cache.get("k4").found, true);
});

test("ComputeMemoCache getPinned returns idempotent unpin disposer and works with DeferredReleaseQueue", async () => {
  const cache = new ComputeMemoCache({ maxEntries: 1 });
  const queue = new DeferredReleaseQueue();

  assert.equal(cache.set("snap", { score: 42 }), true);
  const pinned = cache.getPinned("snap");
  assert.equal(pinned.found, true);
  assert.deepEqual(pinned.value, { score: 42 });
  assert.equal(cache.pinCount("snap"), 1);

  // Overfill cache while snap is pinned
  assert.equal(cache.set("other", { score: 7 }), true);
  assert.equal(cache.size, 2);

  // Defer unpinning until post-recall maintenance drains
  queue.enqueue("unpin:snap", () => pinned.unpin());
  assert.equal(cache.pinCount("snap"), 1);

  await queue.drain();
  // Repeated manual unpin call is idempotent
  pinned.unpin();
  assert.equal(cache.pinCount("snap"), 0);
  assert.equal(cache.size, 1);
  assert.equal(cache.get("other").found, true);
});
