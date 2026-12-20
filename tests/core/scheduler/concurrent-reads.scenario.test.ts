import assert from "node:assert/strict";
import { UnifiedRuntimeScheduler } from "../../../src/compute/runtime/index.ts";
import { boundary } from "../../helpers/boundaries.ts";
import { latch } from "../../helpers/latch.ts";
import { emptyCache } from "../../helpers/empty-cache.ts";
import { scenario } from "../../helpers/scenario.ts";

scenario("concurrent reads preserve admission limits and share SQLite projections", {
  cases: boundary(16, { label: "requests", neighbors: [-1, 1], domain: "positive-int" }),
  async unit({ value: count }) {
    for (const [options, expected] of [
      [{}, 4],
      [{ maxConcurrentReads: 0 }, count],
      [{ maxConcurrentReads: 2 }, 2],
    ] as const) {
      const scheduler = new UnifiedRuntimeScheduler(options);
      const full = latch(),
        replacement = latch();
      const releaseOne = latch(),
        releaseRest = latch();
      let started = 0,
        running = 0,
        peak = 0;
      const reads = Array.from({ length: count }, () =>
        scheduler.runRead(
          async () => {
            const position = ++started;
            peak = Math.max(peak, ++running);
            if (position === expected) full.resolve();
            if (position === expected + 1) replacement.resolve();
            await (position === 1 ? releaseOne : releaseRest).promise;
            running--;
          },
          undefined,
          emptyCache(),
        ),
      );
      try {
        await full.promise;
        assert.equal(started, expected);
        assert.equal(scheduler.activeCounts.activeReads, expected);
        releaseOne.resolve();
        if (count > expected) {
          await replacement.promise;
          assert.equal(started, expected + 1);
          assert.equal(running, expected);
        }
      } finally {
        releaseOne.resolve();
        releaseRest.resolve();
        await Promise.all(reads).finally(() => scheduler.close());
      }
      assert.equal(started, count);
      assert.equal(running, 0);
      assert.equal(peak, expected);
    }
  },
  integration: {
    // Check both partial tails as well as the exact four-lane grouping.
    async run({ value: count }, t) {
      const { setup, model, doc, semantic } =
        await import("../../helpers/sqlite-vector-fixture.ts");
      const { backend, engine } = setup(t);
      const records = await Promise.all(
        ["orchard", "winter"].map(
          async (term) =>
            (await engine.remember({ statement: term + " signal", nodeName: term })).memory,
        ),
      );
      const directions = [Array(128).fill(1), Array(128).fill(-1)];
      backend.vectorIndex.save(
        model,
        records.map((r) => doc(r)),
        directions,
      );
      const search = (i: number) =>
        engine.search(
          i % 2 ? "winter" : "orchard",
          { limit: 1 },
          { ...semantic, vector: directions[i % 2]! },
        );
      const expected = [(await search(0)).results, (await search(1)).results];
      assert.notEqual(expected[0]![0]!.memory.id, expected[1]![0]!.memory.id);
      const pages = t.mock.method(backend, "allHybridCandidates");
      const results = await Promise.all(Array.from({ length: count }, (_, i) => search(i)));
      const views = pages.mock.calls.map((call) => call.result!);
      assert.equal(views.length, count);
      assert.ok(views[0]!.vectorSoa);
      assert.equal(new Set(views.map((page) => page.vectorSoa)).size, 1);
      assert.equal(new Set(views.map((page) => page.candidates[0]!.entity.value)).size, 1);
      results.forEach((result, i) => assert.deepEqual(result.results, expected[i % 2]));
      const memories = results.map((result) => result.results[0]!.memory);
      assert.equal(new Set(memories).size, count);
      // Change the last response so a solo tail cannot corrupt a full group or the snapshot.
      const tail = memories[count - 1]!;
      tail.statement = "changed";
      tail.scope.group = "changed";
      tail.markers.push({ kind: "extra" });
      tail.evidenceIds.push("extra");
      for (let i = 0; i < count - 1; i++) assert.deepEqual(results[i]!.results, expected[i % 2]);
      assert.deepEqual((await search(count - 1)).results, expected[(count - 1) % 2]);
    },
  },
  e2e: {
    exempt: "Snapshot sharing and active read counts are internal to one scheduler and backend.",
    evidence:
      "Unit checks admission before and after releasing one reader. Integration mutates the last response and compares peers and a fresh SQLite read with serial results.",
  },
});
