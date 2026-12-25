import { DEFAULT_SEGMENT_CAPACITY } from "../../compute/segmented-vector-soa.ts";
import type { ComputeOperator } from "../../compute/compute-graph.ts";
import { standardizeResponse, standardizeResponseInPlace } from "./response-readout.ts";
import type { RerankCandidate, RerankContext } from "./rerank-types.ts";

type IndexedTurn = { index: number; turn: number };

export function contiguousRuns(candidates: readonly RerankCandidate[]): IndexedTurn[][] {
  const groups = new Map<string, IndexedTurn[]>();
  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index]!;
    const turn = candidate.turnOrdinal;
    if (!candidate.sessionId || turn == null || !Number.isSafeInteger(turn)) continue;
    const turns = groups.get(candidate.sessionId);
    if (turns) turns.push({ index, turn });
    else groups.set(candidate.sessionId, [{ index, turn }]);
  }
  const runs: IndexedTurn[][] = [];
  for (const turns of groups.values()) {
    if (turns.length > 1) splitTurnsByGap(turns, runs);
  }
  return runs;
}

function splitTurnsByGap(turns: IndexedTurn[], runs: IndexedTurn[][]): void {
  turns.sort((left, right) => left.turn - right.turn);
  let start = 0;
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!.turn;
    const duplicate = turns[i - 1]?.turn === turn || turns[i + 1]?.turn === turn;
    if (duplicate || turns[i - 1]?.turn !== turn - 1) {
      if (i - start > 1) runs.push(turns.slice(start, i));
      start = duplicate ? i + 1 : i;
    }
  }
  if (turns.length - start > 1) runs.push(start === 0 ? turns : turns.slice(start));
}

function prefixSums(values: Float64Array): Float64Array {
  const sums = new Float64Array(values.length + 1);
  for (const [i, value] of values.entries()) sums[i + 1] = sums[i]! + value;
  return sums;
}

/** Emit one centered window at a time. Bounds use run order, while the
 * destination index follows candidate order. The last windows drain at the
 * run boundary and cannot see the next session or cross an ordinal gap. */
export function visitTurnWindows(
  run: readonly IndexedTurn[],
  radius: number,
  emit: (index: number, start: number, end: number, position: number) => void,
): void {
  for (let i = 0; i < run.length; i++) {
    emit(run[i]!.index, Math.max(0, i - radius), Math.min(run.length, i + radius + 1), i);
  }
}

const SIGNED_RADIUS = 16;

// A signed window spans 33 turns, hence 34 prefix boundaries. Delay each
// write until its right boundary arrives, then drain the tail at the run end.
function writeWindowKernels(
  run: readonly IndexedTurn[],
  columns: readonly Float64Array[],
  lexical: Float64Array,
  semantic: Float64Array,
  prefix: Float64Array,
) {
  const n = run.length;
  let vectorTotal = 0;
  for (let i = 0; i < n; i++) vectorTotal += semantic[run[i]!.index]!;
  const size = prefix.length;
  prefix[0] = 0;
  let read = 0;
  visitTurnWindows(run, SIGNED_RADIUS, (index, lo, hi, i) => {
    while (read < hi) {
      prefix[(read + 1) % size] = prefix[read % size]! + lexical[run[read]!.index]!;
      read++;
    }
    const before = Math.max(0, i - 8);
    const after = Math.min(n, i + 9);
    const left = prefix[i % size]!;
    const right = prefix[(i + 1) % size]!;
    columns[0]![index] = (left - prefix[before % size]!) / Math.max(1, i - before);
    columns[1]![index] = (prefix[after % size]! - right) / Math.max(1, after - i - 1);
    columns[5]![index] = (prefix[hi % size]! - right - (left - prefix[lo % size]!)) / (hi - lo - 1);
    columns[6]![index] = (vectorTotal - semantic[index]!) / (n - 1);
  });
}

// Precompute both directions' masses up to the exact Float64 fixed point.
// Once a step leaves mass unchanged, every later step has the same inputs.
function exponentialKernel(scale: number) {
  const decay = Math.exp(-1 / scale);
  const weights = [0];
  let value = 0;
  while (true) {
    const next = decay * (value + 1);
    if (next === value) break;
    weights.push(next);
    value = next;
  }
  const masses = Float64Array.from(weights);
  return { decay, mass: (distance: number) => masses[Math.min(distance, masses.length - 1)]! };
}

const LEXICAL_DECAY = exponentialKernel(20);
const CROSS_DECAY = exponentialKernel(8);

function writeExponentialPair(
  run: readonly IndexedTurn[],
  words: Float64Array,
  semantic: Float64Array,
  columns: readonly Float64Array[],
) {
  const same = columns[4]!;
  const mixed = columns[7]!;
  let a = 0;
  let b = 0;
  for (let i = 0; i < run.length; i++) {
    const index = run[i]!.index;
    same[index] = a;
    mixed[index] = b;
    a = LEXICAL_DECAY.decay * (a + words[index]!);
    b = CROSS_DECAY.decay * (b + words[index]!);
  }
  a = 0;
  b = 0;
  for (let i = run.length - 1; i >= 0; i--) {
    const index = run[i]!.index;
    const right = run.length - 1 - i;
    same[index] = (same[index]! + a) / (LEXICAL_DECAY.mass(i) + LEXICAL_DECAY.mass(right));
    mixed[index] = (mixed[index]! + b) / (CROSS_DECAY.mass(i) + CROSS_DECAY.mass(right));
    a = LEXICAL_DECAY.decay * (a + words[index]!);
    b = CROSS_DECAY.decay * (b + semantic[index]!);
  }
}

function gaussianKernel(sigma: number) {
  const weights = [0];
  // Stop once weights fall below IEEE-754 Float64 epsilon relative to total mass >= 1.
  for (let d = 1; ; d++) {
    const weight = Math.exp(-0.5 * (d / sigma) ** 2);
    if (weight < 1e-17) break;
    weights.push(weight);
  }
  const taps = Float64Array.from(weights);
  return { taps, masses: prefixSums(taps) };
}

const GAUSSIAN_NARROW = gaussianKernel(3);
const GAUSSIAN_WIDE = gaussianKernel(12);
const NARROW_RADIUS = GAUSSIAN_NARROW.taps.length - 1;
const WIDE_RADIUS = GAUSSIAN_WIDE.taps.length - 1;

// Compute narrow and wide Gaussian convolutions in one pass, keeping left-before-right order.
function writeFusedGaussians(
  run: readonly IndexedTurn[],
  values: Float64Array,
  origin: number,
  start: number,
  end: number,
  narrowOut: Float64Array,
  wideOut: Float64Array,
): void {
  const nTaps = GAUSSIAN_NARROW.taps;
  const nMass = GAUSSIAN_NARROW.masses;
  const wTaps = GAUSSIAN_WIDE.taps;
  const wMass = GAUSSIAN_WIDE.masses;
  const maxD = WIDE_RADIUS;
  for (let i = start; i < end; i++) {
    const center = i - origin;
    const wLeft = Math.min(i, maxD);
    const wRight = Math.min(run.length - 1 - i, maxD);
    const nLeft = Math.min(i, NARROW_RADIUS);
    const nRight = Math.min(run.length - 1 - i, NARROW_RADIUS);
    const wPaired = Math.min(wLeft, wRight);
    let nSum = 0;
    let wSum = 0;
    for (let d = 1; d <= wPaired; d++) {
      const lv = values[center - d]!;
      const rv = values[center + d]!;
      const wt = wTaps[d]!;
      wSum += wt * lv;
      wSum += wt * rv;
      if (d <= NARROW_RADIUS) {
        const nt = nTaps[d]!;
        nSum += nt * lv;
        nSum += nt * rv;
      }
    }
    for (let d = wPaired + 1; d <= wLeft; d++) {
      const lv = values[center - d]!;
      wSum += wTaps[d]! * lv;
      if (d <= nLeft) nSum += nTaps[d]! * lv;
    }
    for (let d = wPaired + 1; d <= wRight; d++) {
      const rv = values[center + d]!;
      wSum += wTaps[d]! * rv;
      if (d <= nRight) nSum += nTaps[d]! * rv;
    }
    const rowIdx = run[i]!.index;
    narrowOut[rowIdx] = nSum / (nMass[nLeft + 1]! + nMass[nRight + 1]!);
    wideOut[rowIdx] = wSum / (wMass[wLeft + 1]! + wMass[wRight + 1]!);
  }
}

const HALO = WIDE_RADIUS;
const MAX_OFFSET_SCRATCH = 524_288;
let sharedWordsScratch = new Float64Array(0);
const sharedPrefixScratch = new Float64Array(2 * SIGNED_RADIUS + 2);

function borrowWordsScratch(size: number): Float64Array {
  if (size <= sharedWordsScratch.length) return sharedWordsScratch;
  const buf = new Float64Array(size);
  if (size <= MAX_OFFSET_SCRATCH) sharedWordsScratch = buf;
  return buf;
}

// Gather a contiguous tile with both halos. Boundaries clip at the run,
// never at a tile boundary. Both kernels share one local gather and one pass.
function writeGaussianPair(
  run: readonly IndexedTurn[],
  lexical: Float64Array,
  columns: readonly Float64Array[],
  words: Float64Array,
) {
  const narrowOut = columns[2]!;
  const wideOut = columns[3]!;
  for (let start = 0; start < run.length; start += DEFAULT_SEGMENT_CAPACITY) {
    const end = Math.min(run.length, start + DEFAULT_SEGMENT_CAPACITY);
    const origin = Math.max(0, start - HALO);
    const limit = Math.min(run.length, end + HALO);
    for (let i = origin; i < limit; i++) words[i - origin] = lexical[run[i]!.index]!;
    writeFusedGaussians(run, words, origin, start, end, narrowOut, wideOut);
  }
}

/** Inputs are candidate-aligned z-scores. Scratch is private to this call,
 * reused across runs, and only the current run's prefix is valid. */
export function standardizedOffsetColumns(
  lexical: Float64Array,
  semantic: Float64Array,
  runs: ReturnType<typeof contiguousRuns>,
): Float64Array[] {
  const columns = Array.from({ length: 8 }, () => new Float64Array(lexical.length));
  if (!runs.length) return columns;
  const longest = runs.reduce((n, run) => Math.max(n, run.length), 0);
  const words = borrowWordsScratch(Math.min(longest, DEFAULT_SEGMENT_CAPACITY + 2 * HALO));
  const prefix = sharedPrefixScratch;
  for (const run of runs) {
    writeWindowKernels(run, columns, lexical, semantic, prefix);
    writeExponentialPair(run, lexical, semantic, columns);
    writeGaussianPair(run, lexical, columns, words);
  }
  return columns;
}

/** Candidate-aligned offset coordinates before their scalar readout. */
export function offsetResponseColumns(
  candidates: readonly RerankCandidate[],
  rawLexical: ArrayLike<number> = candidates.map(({ bm25 }) => bm25 ?? 0),
  rawSemantic: ArrayLike<number> = candidates.map(({ vectorScore }) => vectorScore ?? 0),
  runs = contiguousRuns(candidates),
): Float64Array[] {
  return standardizedOffsetColumns(
    standardizeResponse(rawLexical),
    standardizeResponse(rawSemantic),
    runs,
  );
}

/** Masked signed-offset bank on the live lexical and vector response channels. */
export const offsetResponseOperator: ComputeOperator<RerankContext> = (_inputs, { candidates }) => {
  const standardized = offsetResponseColumns(candidates).map(standardizeResponseInPlace);
  return standardizeResponseInPlace(
    Float64Array.from(
      candidates,
      (_, i) =>
        standardized.reduce((sum, column) => sum + Math.max(0, column[i]!), 0) /
        standardized.length,
    ),
  );
};
