import assert from "node:assert/strict";
import { UnifiedRuntimeScheduler } from "../../src/compute/runtime/index.ts";
import { boundary } from "../helpers/boundaries.ts";
import { emptyCache } from "../helpers/empty-cache.ts";
import { scenario } from "../helpers/scenario.ts";

scenario("concurrent reads preserve admission limits and share SQLite projections", {
  cases: boundary(16, { label: "requests", neighbors: [-1, 1], domain: "positive-int" }),
  async unit({ value: count }) {
    for (const [options, expected] of [
      [{}, 4],
      [{ maxConcurrentReads: 0 }, count],
      [{ maxConcurrentReads: 2 }, 2],
    ] as const) {
      const scheduler = new UnifiedRuntimeScheduler(options);
      let peak = 0;
      let running = 0;
      try {
        await Promise.all(
          Array.from({ length: count }, () =>
            scheduler.runRead(
              async () => {
                peak = Math.max(peak, ++running);
                await new Promise<void>((resolve) => setImmediate(resolve));
                running--;
              },
              undefined,
              emptyCache(),
            ),
          ),
        );
        assert.equal(running, 0);
        assert.equal(peak, expected);
      } finally {
        await scheduler.close();
      }
    }
  },
  integration: {
    cases: (inputs) => inputs.filter((input) => input.kind === "at"),
    async run({ value: count }, t) {
      const { setup, model, doc, semantic } = await import("../helpers/sqlite-vector-fixture.ts");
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
      assert.notEqual(results[0]!.results[0]!.memory, results[2]!.results[0]!.memory);
    },
  },
  e2e: {
    exempt: "Snapshot sharing and active read counts are internal to one scheduler and backend.",
    evidence:
      "Unit measures peak reads under three policies. SQLite checks shared projections, separate result objects and agreement with serial searches.",
  },
});
