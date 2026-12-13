import type { ComputeOperator } from "../../compute/compute-graph.ts";
import { standardizeResponse } from "./response-readout.ts";
import type { RerankCandidate, RerankContext } from "./rerank-types.ts";

type IndexedTurn = { index: number; turn: number };

export function contiguousRuns(candidates: readonly RerankCandidate[]): IndexedTurn[][] {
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

function prefixSums(values: Float64Array): Float64Array {
  const sums = new Float64Array(values.length + 1);
  for (const [i, value] of values.entries()) sums[i + 1] = sums[i]! + value;
  return sums;
}

function windowKernels(lexical: Float64Array, semantic: Float64Array) {
  const n = lexical.length;
  const words = prefixSums(lexical);
  const vectorTotal = semantic.reduce((sum, value) => sum + value, 0);
  const past = new Float64Array(n);
  const future = new Float64Array(n);
  const signed = new Float64Array(n);
  const other = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const before = Math.max(0, i - 8);
    const after = Math.min(n, i + 9);
    past[i] = (words[i]! - words[before]!) / Math.max(1, i - before);
    future[i] = (words[after]! - words[i + 1]!) / Math.max(1, after - i - 1);
    const lo = Math.max(0, i - 16);
    const hi = Math.min(n, i + 17);
    signed[i] = (words[hi]! - words[i + 1]! - (words[i]! - words[lo]!)) / (hi - lo - 1);
    other[i] = (vectorTotal - semantic[i]!) / (n - 1);
  }
  return { past, future, signed, other };
}

function accumulateExponential(
  input: Float64Array,
  sums: Float64Array,
  masses: Float64Array,
  decay: number,
  step: 1 | -1,
): void {
  let sum = 0;
  let mass = 0;
  const start = step === 1 ? 0 : input.length - 1;
  for (let i = start; i >= 0 && i < input.length; i += step) {
    sums[i] = sums[i]! + sum;
    masses[i] = masses[i]! + mass;
    // Shift the window one turn. Every old coefficient gains a factor of decay.
    sum = decay * (sum + input[i]!);
    mass = decay * (mass + 1);
  }
}

function exponentialKernel(past: Float64Array, future: Float64Array, scale: number): Float64Array {
  const sums = new Float64Array(past.length);
  const masses = new Float64Array(past.length);
  const decay = Math.exp(-1 / scale);
  accumulateExponential(past, sums, masses, decay, 1);
  accumulateExponential(future, sums, masses, decay, -1);
  for (let i = 0; i < sums.length; i++) sums[i] = sums[i]! / masses[i]!;
  return sums;
}

function gaussianKernel(sigma: number) {
  const weights = [0];
  // Stop when the previous direct formula rounds the coefficient to exactly zero.
  for (let d = 1; ; d++) {
    const weight = Math.exp(-0.5 * (d / sigma) ** 2);
    if (weight === 0) break;
    weights.push(weight);
  }
  const taps = Float64Array.from(weights);
  return { taps, masses: prefixSums(taps) };
}

const GAUSSIAN_NARROW = gaussianKernel(3);
const GAUSSIAN_WIDE = gaussianKernel(12);

function symmetricConvolution(
  values: Float64Array,
  { taps, masses }: ReturnType<typeof gaussianKernel>,
): Float64Array {
  const output = new Float64Array(values.length);
  const radius = Math.min(taps.length - 1, values.length - 1);
  for (let d = 1; d <= radius; d++) {
    const weight = taps[d]!;
    for (let left = 0; left < values.length - d; left++) {
      const right = left + d;
      output[left] = output[left]! + weight * values[right]!;
      output[right] = output[right]! + weight * values[left]!;
    }
  }
  for (let i = 0; i < output.length; i++) {
    const mass =
      masses[Math.min(i, radius) + 1]! + masses[Math.min(values.length - i - 1, radius) + 1]!;
    output[i] = output[i]! / mass;
  }
  return output;
}

function evaluateRun(
  run: readonly IndexedTurn[],
  columns: readonly Float64Array[],
  lexical: Float64Array,
  semantic: Float64Array,
): void {
  const words = Float64Array.from(run, ({ index }) => lexical[index]!);
  const vectors = Float64Array.from(run, ({ index }) => semantic[index]!);
  const { past, future, signed, other } = windowKernels(words, vectors);
  const responses = [
    past,
    future,
    symmetricConvolution(words, GAUSSIAN_NARROW),
    symmetricConvolution(words, GAUSSIAN_WIDE),
    exponentialKernel(words, words, 20),
    signed,
    other,
    exponentialKernel(words, vectors, 8),
  ];
  for (const [k, column] of columns.entries()) {
    for (const [i, { index }] of run.entries()) column[index] = responses[k]![i]!;
  }
}

/** Candidate-aligned offset coordinates before their scalar readout. */
export function offsetResponseColumns(
  candidates: readonly RerankCandidate[],
  rawLexical: ArrayLike<number> = candidates.map(({ bm25 }) => bm25 ?? 0),
  rawSemantic: ArrayLike<number> = candidates.map(({ vectorScore }) => vectorScore ?? 0),
  runs = contiguousRuns(candidates),
): Float64Array[] {
  const columns = Array.from({ length: 8 }, () => new Float64Array(candidates.length));
  const lexical = standardizeResponse(rawLexical);
  const semantic = standardizeResponse(rawSemantic);
  for (const run of runs) evaluateRun(run, columns, lexical, semantic);
  return columns;
}

/** Masked signed-offset bank on the live lexical and vector response channels. */
export const offsetResponseOperator: ComputeOperator<RerankContext> = (_inputs, { candidates }) => {
  const standardized = offsetResponseColumns(candidates).map(standardizeResponse);
  return standardizeResponse(
    Float64Array.from(
      candidates,
      (_, i) =>
        standardized.reduce((sum, column) => sum + Math.max(0, column[i]!), 0) /
        standardized.length,
    ),
  );
};
