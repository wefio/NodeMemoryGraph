import { matchQueryNeeds, type QueryNeeds } from "./query-coverage.ts";
import { lengthAwareSelection, standardizeResponse } from "./response-readout.ts";

interface CoverageCandidate {
  readonly statement: string;
  readonly combinedScore: number;
}

interface CoverageState {
  readonly sizes: readonly number[];
  readonly needs: readonly number[][];
  readonly gates: Float64Array;
  readonly densityCost: readonly number[];
  readonly unmet: Float64Array;
  readonly used: Uint8Array;
}

function findMarginalWinner(
  state: CoverageState,
  remaining: number,
  consumed: number,
  budget: number,
  penalty: number,
) {
  let winner = -1;
  let best = -Infinity;
  for (const [i, cost] of state.sizes.entries()) {
    if (state.used[i] || cost > remaining) continue;
    const marginal =
      state.gates[i]! * state.needs[i]!.reduce((sum, need) => sum + state.unmet[need]!, 0);
    const delta = ((consumed + cost) / budget) ** 2 - (consumed / budget) ** 2;
    const value = (marginal - penalty * delta) / state.densityCost[i]!;
    if (value > best) {
      winner = i;
      best = value;
    }
  }
  return { winner, best };
}

/** Noisy-OR marginal coverage with lexical needs, quadratic budget cost and optional backfill. */
export function selectExpectedCoverage<T extends CoverageCandidate>(
  ordered: readonly T[],
  query: string,
  budget: number,
  limit: number,
  options: {
    readonly matches?: QueryNeeds;
    readonly alpha: number;
    readonly penalty: number;
    readonly backfill: boolean;
    readonly lengthExponent?: number;
  },
): T[] {
  const statements = ordered.map(({ statement }) => statement);
  const { needs, count } = options.matches ?? matchQueryNeeds(statements, query);
  const fallback = (items: readonly T[], available: number, slots: number) =>
    lengthAwareSelection(
      items,
      ({ combinedScore }) => combinedScore,
      ({ statement }) => statement.length,
      available,
      options.lengthExponent ?? 1,
      slots,
    );
  if (!count || options.alpha <= 0) return fallback(ordered, budget, limit);
  const z = standardizeResponse(ordered.map(({ combinedScore }) => combinedScore));
  const state: CoverageState = {
    needs,
    sizes: statements.map(({ length }) => length),
    gates: z.map((value) => Math.min(1, options.alpha / (1 + Math.exp(-value)))),
    unmet: new Float64Array(count).fill(1 / count),
    used: new Uint8Array(ordered.length),
    densityCost: statements.map(
      ({ length }) => Math.max(1, length) ** (options.lengthExponent ?? 0),
    ),
  };
  const chosen: T[] = [];
  let consumed = 0;
  while (chosen.length < limit) {
    const { winner, best } = findMarginalWinner(
      state,
      budget - consumed,
      consumed,
      budget,
      options.penalty,
    );
    if (winner < 0) break;
    if (best <= 0 && chosen.length) {
      if (options.backfill) {
        chosen.push(
          ...fallback(
            ordered.filter((_, i) => !state.used[i]),
            budget - consumed,
            limit - chosen.length,
          ),
        );
      }
      break;
    }
    chosen.push(ordered[winner]!);
    state.used[winner] = 1;
    consumed += state.sizes[winner]!;
    for (const need of state.needs[winner]!)
      state.unmet[need] = state.unmet[need]! * (1 - state.gates[winner]!);
  }
  return chosen;
}

/** Greedy MMR on matched query terms. Redundancy is the largest Jaccard
 * overlap with one selected item. The complete candidate axis remains live. */
export function selectMmr<T extends CoverageCandidate>(
  ordered: readonly T[],
  query: string,
  budget: number,
  limit: number,
  exponent = 0,
  matches?: QueryNeeds,
): T[] {
  const { needs } =
    matches ??
    matchQueryNeeds(
      ordered.map((row) => row.statement),
      query,
    );
  const scores = standardizeResponse(ordered.map((row) => row.combinedScore)).map(
    (z) => 1 / (1 + Math.exp(-z)),
  );
  const redundancy = new Float64Array(ordered.length);
  const used = new Uint8Array(ordered.length);
  const costs = ordered.map((row) => Math.max(1, row.statement.length) ** exponent);
  const result: T[] = [];
  let remaining = budget;
  while (result.length < limit) {
    let best = -Infinity,
      winner = -1;
    for (let i = 0; i < ordered.length; i++) {
      if (used[i] || ordered[i]!.statement.length > remaining) continue;
      const gain = (0.8 * scores[i]! - 0.2 * redundancy[i]!) / costs[i]!;
      if (gain > best) {
        winner = i;
        best = gain;
      }
    }
    if (winner < 0) break;
    used[winner] = 1;
    const selected = ordered[winner]!;
    result.push(selected);
    remaining -= selected.statement.length;
    const hits = new Set(needs[winner]);
    if (!hits.size) continue;
    for (let i = 0; i < ordered.length; i++) {
      if (used[i] || ordered[i]!.statement.length > remaining) continue;
      let common = 0;
      for (const term of needs[i]!) if (hits.has(term)) common++;
      redundancy[i] = Math.max(redundancy[i]!, common / (hits.size + needs[i]!.length - common));
    }
  }
  return result;
}
