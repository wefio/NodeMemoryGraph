import assert from "node:assert/strict";
import { percentileNearestRank } from "../../scripts/lib/stats.ts";
import { scoreQuestion } from "./score.ts";
import type { DatasetSpec, EvalQuestion } from "./datasets.ts";

interface Page {
  previews: ReadonlyMap<string, string>;
  elapsed: number;
  bodyChars: number;
  chars: number;
}
type Search = (vector: number[]) => Promise<Page>;
type Seed = (id: string) => Promise<Float32Array>;

function rewrite(query: number[], seed: Float32Array) {
  assert.equal(query.length, seed.length);
  const q = Math.hypot(...query),
    d = Math.hypot(...seed);
  assert(q > 0 && d > 0);
  const v = query.map((x, i) => x / q + (0.5 * seed[i]!) / d);
  const norm = Math.hypot(...v);
  assert(Number.isFinite(norm) && norm > 0);
  return v.map((x) => x / norm);
}

function rank(
  page: Page,
  question: EvalQuestion,
  direction: DatasetSpec["direction"],
  exclude?: string,
) {
  assert(page.previews.size <= 20 && page.bodyChars <= 4096);
  return scoreQuestion(
    {
      ...question,
      candidates: Array.from(page.previews, ([id, s]) => (id === exclude ? [] : [s])),
    },
    direction,
  ).rankedGoldRanks;
}

function outcomes(ranks: (number | null)[], known: number, retained: boolean) {
  const other = ranks.flatMap((r, i) => (i !== known && r !== null ? [i] : []));
  return { other, retained };
}

export async function secondEvidenceTrial(
  dataset: string,
  question: EvalQuestion,
  direction: DatasetSpec["direction"],
  query: number[],
  baseline: Page,
  seed: Seed,
  search: Search,
) {
  const initial = rank(baseline, question, direction);
  if (initial.length < 2 || initial.filter((r) => r !== null).length !== 1) return;
  const known = initial.findIndex((r) => r !== null);
  const ids = [...baseline.previews.keys()];
  const correct = initial[known]! - 1;
  const records: Array<
    ReturnType<typeof outcomes> & {
      arm: number;
      newIds: number;
      rewriteMs: number;
      totalMs: number;
      httpMs: number;
      body: number;
      chars: number;
    }
  > = [];
  for (let repeat = 0; repeat < 3; repeat++) {
    for (let offset = 0; offset < 3; offset++) {
      const arm = (offset + repeat) % 3;
      const start = performance.now();
      const vector = arm === 0 ? query : rewrite(query, await seed(ids[arm === 1 ? 0 : correct]!));
      const rewriteMs = performance.now() - start;
      const page = await search(vector);
      const totalMs = performance.now() - start;
      const ranks = rank(page, question, direction);
      if (!arm) assert.deepEqual(ranks, initial);
      const otherRanks = rank(page, question, direction, ids[correct]);
      const fresh = rank(
        {
          ...page,
          previews: new Map([...page.previews].filter(([id]) => !baseline.previews.has(id))),
        },
        question,
        direction,
      );
      records.push({
        arm,
        ...outcomes(otherRanks, known, ranks[known] !== null),
        newIds: fresh.filter((r, i) => i !== known && r !== null).length,
        rewriteMs,
        totalMs,
        httpMs: page.elapsed,
        body: page.bodyChars,
        chars: page.chars,
      });
    }
  }
  const arms = Array.from({ length: 3 }, (_, i) => {
    const runs = records.filter((r) => r.arm === i);
    const first = runs[0]!;
    for (const r of runs) assert.deepEqual([r.other, r.retained], [first.other, first.retained]);
    return {
      ...first,
      rewriteMs: percentileNearestRank(
        runs.map((r) => r.rewriteMs),
        0.5,
      ),
      totalMs: percentileNearestRank(
        runs.map((r) => r.totalMs),
        0.5,
      ),
      httpMs: percentileNearestRank(
        runs.map((r) => r.httpMs),
        0.5,
      ),
    };
  });
  assert.equal(arms[0]!.other.length, 0);
  if (!correct) assert.deepEqual(arms[1]!.other, arms[2]!.other);
  return {
    dataset,
    id: question.id,
    known,
    correctRank: correct + 1,
    remaining: initial.length - 1,
    arms,
  };
}

type Trial = NonNullable<Awaited<ReturnType<typeof secondEvidenceTrial>>>;
export function summarizeTrials(trials: Trial[]) {
  assert(trials.length > 0);
  const remaining = trials.reduce((n, t) => n + t.remaining, 0);
  const arms = ["original", "top", "known"].map((name, i) => {
    const runs = trials.map((t) => t.arms[i]!);
    const gained = runs.reduce(
      (n, r, j) => n + r.other.filter((index) => !trials[j]!.arms[0]!.other.includes(index)).length,
      0,
    );
    const lost = runs.reduce(
      (n, r, j) => n + trials[j]!.arms[0]!.other.filter((index) => !r.other.includes(index)).length,
      0,
    );
    assert(gained <= remaining);
    return {
      name,
      gained,
      lost,
      bothHits: runs.filter((r) => r.other.length && r.retained).length,
      newDocumentHits: runs.reduce((n, r) => n + r.newIds, 0),
      questionsGained: runs.filter((r) => r.other.length).length,
      originalGoldLost: runs.filter((r) => !r.retained).length,
      meanBody: runs.reduce((n, r) => n + r.body, 0) / runs.length,
      rewriteP50: percentileNearestRank(
        runs.map((r) => r.rewriteMs),
        0.5,
      ),
      extraP50: i
        ? percentileNearestRank(
            runs.map((r) => r.totalMs),
            0.5,
          )
        : 0,
      totalMs: [0.5, 0.95].map((p) =>
        percentileNearestRank(
          trials.map((t) => t.arms[0]!.totalMs + (i ? t.arms[i]!.totalMs : 0)),
          p,
        ),
      ),
    };
  });
  return {
    questions: trials.length,
    remaining,
    correctFirst: trials.filter((t) => t.correctRank === 1).length,
    arms,
  };
}
