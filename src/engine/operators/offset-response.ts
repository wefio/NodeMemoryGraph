import type { ComputeOperator } from "../../compute/compute-graph.ts";
import { standardizeResponse } from "./response-readout.ts";
import type { RerankCandidate, RerankContext } from "./rerank-types.ts";

type IndexedTurn = { index: number; turn: number };

function contiguousRuns(candidates: readonly RerankCandidate[]): IndexedTurn[][] {
  const groups = new Map<string, IndexedTurn[]>();
  for (const [index, candidate] of candidates.entries()) {
    const turn = candidate.turnOrdinal;
    if (!candidate.sessionId || turn == null || !Number.isSafeInteger(turn)) continue;
    const turns = groups.get(candidate.sessionId) ?? [];
    turns.push({ index, turn });
    groups.set(candidate.sessionId, turns);
  }
  const runs: IndexedTurn[][] = [];
  for (const turns of groups.values()) {
    runs.push(...splitTurnsByGap(turns));
  }
  return runs;
}

function splitTurnsByGap(turns: IndexedTurn[]): IndexedTurn[][] {
  turns.sort((left, right) => left.turn - right.turn);
  const runs: IndexedTurn[][] = [];
  let run: IndexedTurn[] = [];
  for (const [i, turn] of turns.entries()) {
    const unique = turns[i - 1]?.turn !== turn.turn && turns[i + 1]?.turn !== turn.turn;
    if (!unique || run.at(-1)?.turn !== turn.turn - 1) {
      if (run.length > 1) runs.push(run);
      run = [];
    }
    if (unique) run.push(turn);
  }
  if (run.length > 1) runs.push(run);
  return runs;
}

type Tap = readonly [lexical: number, semantic: number];

function offsetTaps(offset: number): Tap[] {
  const d = Math.abs(offset);
  const past = offset < 0;
  const future = offset > 0;
  const decay = Math.exp(-d / 8);
  return [
    [Number(past && d <= 8), 0],
    [Number(future && d <= 8), 0],
    [Math.exp(-0.5 * (d / 3) ** 2), 0],
    [Math.exp(-0.5 * (d / 12) ** 2), 0],
    [Math.exp(-d / 20), 0],
    [d <= 16 ? Math.sign(offset) : 0, 0],
    [0, 1],
    [past ? decay : 0, future ? decay : 0],
  ];
}

function evaluateRun(
  run: readonly IndexedTurn[],
  columns: readonly Float64Array[],
  lexical: Float64Array,
  semantic: Float64Array,
) {
  const taps = Array.from({ length: 2 * run.length - 1 }, (_, i) => offsetTaps(i - run.length + 1));
  for (const [i, target] of run.entries()) {
    const sums = new Float64Array(columns.length);
    const masses = new Float64Array(columns.length);
    for (const [j, source] of run.entries()) {
      if (i === j) continue;
      for (const [k, [word, vector]] of taps[j - i + run.length - 1]!.entries()) {
        sums[k] = sums[k]! + word * lexical[source.index]! + vector * semantic[source.index]!;
        masses[k] = masses[k]! + Math.abs(word) + Math.abs(vector);
      }
    }
    for (const [k, column] of columns.entries()) {
      column[target.index] = masses[k]! > 0 ? sums[k]! / masses[k]! : 0;
    }
  }
}

/** Masked signed-offset bank on the live lexical and vector response channels. */
export const offsetResponseOperator: ComputeOperator<RerankContext> = (_inputs, { candidates }) => {
  const columns = Array.from({ length: 8 }, () => new Float64Array(candidates.length));
  const lexical = standardizeResponse(candidates.map(({ bm25 }) => bm25 ?? 0));
  const semantic = standardizeResponse(candidates.map(({ vectorScore }) => vectorScore ?? 0));
  for (const run of contiguousRuns(candidates)) evaluateRun(run, columns, lexical, semantic);
  const standardized = columns.map(standardizeResponse);
  return standardizeResponse(
    Float64Array.from(
      candidates,
      (_, i) =>
        standardized.reduce((sum, column) => sum + Math.max(0, column[i]!), 0) / columns.length,
    ),
  );
};
