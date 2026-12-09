import { matchQueryNeeds } from "./query-coverage.ts";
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
    readonly alpha: number;
    readonly penalty: number;
    readonly backfill: boolean;
    readonly lengthExponent?: number;
  },
): T[] {
  const statements = ordered.map(({ statement }) => statement);
  const { needs, count } = matchQueryNeeds(statements, query);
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
