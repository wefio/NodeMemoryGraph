import assert from "node:assert/strict";
import test from "node:test";
import { findParetoOptimalGraphs, runParetoSearch } from "../../src/compute/compute-graph.ts";

test("runParetoSearch finds the non-dominated convex Schaffer frontier", async () => {
  const result = await runParetoSearch({
    parameters: [{ name: "x", min: -1, max: 3 }],
    objectives: [
      { name: "nearZero", value: (m: { x: number }) => -(m.x ** 2) },
      { name: "nearTwo", value: (m: { x: number }) => -((m.x - 2) ** 2) },
    ],
    evaluate: ({ x }) => ({ x: x! }),
    populationSize: 24,
    generations: 20,
    seed: 7,
  });

  assert.ok(result.frontier.length >= 10);
  for (const point of result.frontier) {
    assert.ok(point.params.x! >= -0.02 && point.params.x! <= 2.02);
    assert.equal(point.rank, 0);
  }
  const xs = result.frontier.map((p) => p.params.x!);
  assert.ok(Math.min(...xs) < 0.15);
  assert.ok(Math.max(...xs) > 1.85);
  // Every frontier point must remain non-dominated under findParetoOptimalGraphs.
  const verified = findParetoOptimalGraphs(result.frontier, [
    (p) => p.objectives[0]!,
    (p) => p.objectives[1]!,
  ]);
  assert.equal(verified.length, result.frontier.length);
});

test("runParetoSearch is deterministic by seed, honors initialCandidates, and memoizes duplicates", async () => {
  let evalCount = 0;
  const spec = {
    parameters: [
      { name: "a", min: 1, max: 4, integer: true },
      { name: "b", min: 0.1, max: 1.0 },
    ],
    objectives: [
      { name: "objA", value: (m: { a: number; b: number }) => m.a - m.b },
      { name: "objB", value: (m: { a: number; b: number }) => m.b - 0.1 * m.a },
    ],
    initialCandidates: [{ a: 4, b: 0.1 }],
    populationSize: 8,
    generations: 5,
    seed: 99,
  };

  const first = await runParetoSearch({
    ...spec,
    evaluate: ({ a, b }) => {
      evalCount += 1;
      return { a: a!, b: b! };
    },
  });
  const second = await runParetoSearch({
    ...spec,
    evaluate: ({ a, b }) => ({ a: a!, b: b! }),
  });

  assert.equal(first.evaluations, evalCount);
  assert.deepEqual(first.frontier, second.frontier);
  assert.ok(first.frontier.some((p) => p.params.a === 4 && Math.abs(p.params.b! - 0.1) < 1e-6));
});

test("runParetoSearch respects log-scale and integer bounds", async () => {
  const result = await runParetoSearch({
    parameters: [
      { name: "k", min: 2, max: 64, scale: "log" },
      { name: "steps", min: 1, max: 10, integer: true },
    ],
    objectives: [
      { name: "highK", value: (m: { k: number; steps: number }) => m.k - m.steps },
      { name: "highSteps", value: (m: { k: number; steps: number }) => m.steps - 0.05 * m.k },
    ],
    evaluate: ({ k, steps }) => ({ k: k!, steps: steps! }),
    populationSize: 12,
    generations: 6,
    seed: 123,
  });

  assert.equal(result.history.length, 6);
  for (const point of result.population) {
    assert.ok(point.params.k! >= 2 && point.params.k! <= 64);
    assert.ok(Number.isInteger(point.params.steps!));
    assert.ok(point.params.steps! >= 1 && point.params.steps! <= 10);
  }
});

test("runParetoSearch supports async evaluation, generation hooks, and input validation", async () => {
  const generationsSeen: number[] = [];
  const result = await runParetoSearch({
    parameters: [{ name: "w", min: 0, max: 1 }],
    objectives: [
      { name: "up", value: (m: { v: number }) => m.v },
      { name: "down", value: (m: { v: number }) => 1 - m.v },
    ],
    evaluate: async ({ w }) => ({ v: w! }),
    populationSize: 6,
    generations: 3,
    onGeneration: (summary) => generationsSeen.push(summary.generation),
  });

  assert.deepEqual(generationsSeen, [1, 2, 3]);
  assert.ok(result.frontier.length > 0);
  await assert.rejects(
    runParetoSearch({
      parameters: [{ name: "badLog", min: 0, max: 10, scale: "log" }],
      objectives: [{ name: "x", value: () => 1 }],
      evaluate: () => ({}),
    }),
    /requires min > 0/,
  );
});
