import { boundedPrefix, type LocalReadout } from "./bounded-readout.ts";
import { feedbackValues } from "./evidence-feedback.ts";
import type { RerankContext, ScoredRanking } from "./rerank-types.ts";

// Both plans accumulate in candidate order. Sorting all rows before reducing
// would introduce a dependence on otherwise unused scores through rounding.
function bonuses(context: RerankContext, head: readonly { index: number }[]) {
  if (!context.feedbackVectors) return;
  const seeds = new Set(head.slice(0, 3).map((row) => row.index));
  const values = feedbackValues(context.candidates, context.feedbackVectors, true, seeds);
  if (!values) return;
  context.trace?.count?.("feedbackRows", values.length);
  return values.map((x) => 0.5 * Math.max(-3, Math.min(3, x)));
}

type Row = { index: number; score: number };

function read(context: RerankContext, rows: Row[], bonus: Float64Array, k: number): ScoredRanking {
  const ranked = rows.map(({ index, score }) => ({
    index,
    base: score,
    score: score + bonus[index]!,
  }));
  ranked.sort((a, b) => b.score - a.score || b.base - a.base || a.index - b.index);
  return {
    scores: ranked
      .slice(0, k)
      .map(({ index, score }) => ({ id: context.candidates[index]!.id, score })),
  };
}

export function fullFeedback(context: RerankContext, rows: Row[]) {
  const bonus = bonuses(context, rows);
  if (bonus) return read(context, rows, bonus, rows.length);
}

export function feedbackPrefix(context: RerankContext, local: Required<LocalReadout>, k: number) {
  const { anchors, radius } = local.bounds;
  const cache = new Float64Array(anchors.length).fill(NaN);
  let count = 0;
  const evaluate = (i: number) => {
    if (Number.isNaN(cache[i]!)) {
      cache[i] = local.evaluate(i);
      count++;
    }
    return cache[i]!;
  };
  const head = boundedPrefix({ evaluate, bounds: local.bounds }, 3);
  // Incomplete vectors disable feedback for the whole pool. Keeping zero
  // bonuses lets the second pass reuse MLP rows from the first one.
  const bonus = bonuses(context, head.rows) ?? new Float64Array(anchors.length);
  // Preserve both rounded additions in order. Even equality after the shift
  // can matter because base score and original position resolve final ties.
  const lower = anchors.map(
    (x, i) => (Number.isNaN(cache[i]!) ? x - radius : cache[i]!) + head.shift + bonus[i]!,
  );
  const threshold = lower.sort()[lower.length - k]!;
  const rows: Row[] = [];
  for (let i = 0; i < anchors.length; i++) {
    const upper = Number.isNaN(cache[i]!) ? anchors[i]! + radius : cache[i]!;
    if (upper + head.shift + bonus[i]! < threshold) continue;
    rows.push({ index: i, score: evaluate(i) + head.shift });
  }
  const trace = context.trace?.count;
  trace?.("minimum", head.minimumRows);
  trace?.("feedbackHeadRows", head.evaluated);
  trace?.("feedbackFinalists", rows.length);
  trace?.("mlp", count);
  trace?.("featureRows", anchors.length);
  return read(context, rows, bonus, k);
}
