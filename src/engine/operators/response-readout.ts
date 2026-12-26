import { DEFAULT_SEGMENT_CAPACITY } from "../../compute/segmented-vector-soa.ts";

// Keep numeric reductions in one loop and preserve candidate order.
export function responseMean(values: ArrayLike<number>) {
  let sum = 0;
  for (let i = 0; i < values.length; i++) sum += values[i]!;
  return values.length ? sum / values.length : 0;
}

/** Population statistics, with a separate centered pass for numerical stability. */
export function responseScale(values: ArrayLike<number>) {
  const mean = responseMean(values);
  let squared = 0;
  for (let i = 0; i < values.length; i++) squared += (values[i]! - mean) ** 2;
  return { mean, std: Math.sqrt(squared / Math.max(1, values.length)) };
}

export function standardizeResponse(values: ArrayLike<number>): Float64Array {
  return writeStandardized(values, new Float64Array(values.length));
}

/** Only for private buffers after the last consumer of the raw response. */
export function standardizeResponseInPlace(values: Float64Array): Float64Array {
  return writeStandardized(values, values);
}

export function standardizeWithScale(values: Float64Array) {
  const scale = responseScale(values);
  return { z: writeStandardized(values, new Float64Array(values.length), scale), std: scale.std };
}

function writeStandardized(
  values: ArrayLike<number>,
  out: Float64Array,
  { mean, std } = responseScale(values),
): Float64Array {
  const n = values.length;
  const denom = Math.max(1e-6, std);
  for (let i = 0; i < n; i++) out[i] = (values[i]! - mean) / denom;
  return out;
}

function finishReciprocalRank(
  sums: Float64Array,
  maxima: Float64Array,
  active: number,
): Float64Array {
  if (!active) return sums;
  for (let i = 0; i < sums.length; i++) sums[i] = sums[i]! / active + 0.5 * maxima[i]!;
  return standardizeResponseInPlace(sums);
}

function insertionSortDesc(order: Int32Array, lo: number, hi: number, column: Float64Array): void {
  for (let i = lo + 1; i <= hi; i++) {
    const key = order[i]!;
    const keyVal = column[key]!;
    let j = i - 1;
    while (j >= lo && column[order[j]!]! < keyVal) {
      order[j + 1] = order[j]!;
      j--;
    }
    order[j + 1] = key;
  }
}

function medianOfThreeDesc(
  order: Int32Array,
  lo: number,
  hi: number,
  column: Float64Array,
): number {
  const mid = (lo + hi) >> 1;
  const a = column[order[lo]!]!;
  const b = column[order[mid]!]!;
  const c = column[order[hi]!]!;
  if (a > b !== a > c) return lo;
  if (b > a !== b > c) return mid;
  return hi;
}

function sortIndicesDesc(order: Int32Array, len: number, column: Float64Array): void {
  if (len <= 1) return;
  const stackLo = [0];
  const stackHi = [len - 1];
  while (stackLo.length > 0) {
    const lo = stackLo.pop()!;
    const hi = stackHi.pop()!;
    if (hi - lo <= 24) {
      insertionSortDesc(order, lo, hi, column);
      continue;
    }
    const pIdx = medianOfThreeDesc(order, lo, hi, column);
    const pivot = column[order[pIdx]!]!;
    let lt = lo;
    let i = lo;
    let gt = hi;
    while (i <= gt) {
      const val = column[order[i]!]!;
      if (val > pivot) {
        const tmp = order[lt]!;
        order[lt] = order[i]!;
        order[i] = tmp;
        lt++;
        i++;
      } else if (val < pivot) {
        const tmp = order[i]!;
        order[i] = order[gt]!;
        order[gt] = tmp;
        gt--;
      } else {
        i++;
      }
    }
    if (lt - 1 - lo > hi - (gt + 1)) {
      if (lo < lt - 1) {
        stackLo.push(lo);
        stackHi.push(lt - 1);
      }
      if (gt + 1 < hi) {
        stackLo.push(gt + 1);
        stackHi.push(hi);
      }
    } else {
      if (gt + 1 < hi) {
        stackLo.push(gt + 1);
        stackHi.push(hi);
      }
      if (lo < lt - 1) {
        stackLo.push(lo);
        stackHi.push(lt - 1);
      }
    }
  }
}

function assignRankedRange(
  order: Int32Array,
  count: number,
  column: Float64Array,
  sums: Float64Array,
  maxima: Float64Array,
): void {
  let rank = 1;
  let prev = column[order[0]!]!;
  for (let i = 0; i < count; i++) {
    const item = order[i]!;
    const cur = column[item]!;
    if (i > 0 && cur !== prev) {
      rank = i + 1;
      prev = cur;
    }
    const rr = 1 / (60 + rank);
    sums[item] = sums[item]! + rr;
    if (rr > maxima[item]!) maxima[item] = rr;
  }
}

function scanColumnRange(column: Float64Array, size: number) {
  let min = column[0]!;
  let max = min;
  let nonZero = 0;
  for (let i = 0; i < size; i++) {
    const v = column[i]!;
    if (v < min) min = v;
    if (v > max) max = v;
    if (v !== 0) nonZero++;
  }
  return { min, max, nonZero };
}

function accumulateSparseColumn(
  column: Float64Array,
  order: Int32Array,
  sums: Float64Array,
  maxima: Float64Array,
): void {
  const size = column.length;
  let nz = 0;
  for (let i = 0; i < size; i++) {
    if (column[i]! > 0) order[nz++] = i;
  }
  sortIndicesDesc(order, nz, column);
  assignRankedRange(order, nz, column, sums, maxima);
  const zeroRr = 1 / (60 + nz + 1);
  for (let i = 0; i < size; i++) {
    if (column[i]! === 0) {
      sums[i] = sums[i]! + zeroRr;
      if (zeroRr > maxima[i]!) maxima[i] = zeroRr;
    }
  }
}

function accumulateDenseColumn(
  column: Float64Array,
  order: Int32Array,
  sums: Float64Array,
  maxima: Float64Array,
): void {
  const size = column.length;
  for (let i = 0; i < size; i++) order[i] = i;
  sortIndicesDesc(order, size, column);
  assignRankedRange(order, size, column, sums, maxima);
}

/** Private to one evaluation. The arrays must not alias any input column. */
export class RankScratch {
  readonly order: Int32Array;
  readonly maxima: Float64Array;
  constructor(size: number) {
    this.order = new Int32Array(size);
    this.maxima = new Float64Array(size);
  }
}

/** Mean and maximum reciprocal ranks of nonconstant columns with competition ties. */
export function reciprocalRankResponse(
  columns: readonly Float64Array[],
  prefix?: { length: number; write: (response: Float64Array) => void },
  scratch?: RankScratch,
): Float64Array {
  const size = columns[0]?.length ?? 0;
  const sums = new Float64Array(size);
  const { maxima, order } = scratch ?? new RankScratch(size);
  if (maxima.length !== size) throw new RangeError("Rank scratch size mismatch");
  if (scratch) maxima.fill(0);
  let active = 0;
  for (let colIdx = 0; colIdx < columns.length; colIdx++) {
    if (colIdx === prefix?.length) prefix.write(finishReciprocalRank(sums.slice(), maxima, active));
    const column = columns[colIdx]!;
    if (size === 0) continue;
    const { min, max, nonZero } = scanColumnRange(column, size);
    if (Math.abs(max - min) <= 1e-12) continue;
    active++;
    if (min === 0 && nonZero * 2 < size) {
      accumulateSparseColumn(column, order, sums, maxima);
    } else {
      accumulateDenseColumn(column, order, sums, maxima);
    }
  }
  const result = finishReciprocalRank(sums, maxima, active);
  if (prefix?.length === columns.length) prefix.write(result.slice());
  return result;
}

/** Exact upper bound on how many items with the given lengths can fit within budget. */
export function maxItemsFittingBudget(
  lengths: readonly number[],
  budget: number,
  limit = lengths.length,
): number {
  if (!(budget > 0) || lengths.length === 0 || limit <= 0) return 0;
  let minLen = Infinity;
  for (const len of lengths) {
    if (len < minLen) minLen = len;
  }
  if (minLen > 0 && Math.floor(budget / minLen) >= limit) return limit;
  const sorted = lengths.slice().sort((a, b) => a - b);
  let used = 0;
  let count = 0;
  for (const len of sorted) {
    if (count >= limit || used + len > budget) break;
    used += len;
    count += 1;
  }
  return count;
}

/** Length-density and first-fit packing from the lightweight production study. */
export function lengthAwareSelection<T>(
  ordered: readonly T[],
  score: (item: T) => number,
  length: (item: T) => number,
  budget: number,
  exponent: number,
  limit = ordered.length,
): T[] {
  if (ordered.length === 0 || limit <= 0 || budget < 0) return [];
  const sizes = ordered.map(length);
  let minCost = Infinity;
  for (const cost of sizes) {
    if (cost < minCost) minCost = cost;
  }
  if (minCost > budget) return [];
  const indices = Array.from({ length: ordered.length }, (_, i) => i);
  if (exponent > 0) {
    const densities = lengthAwarePriorities(ordered.map(score), sizes, exponent);
    indices.sort((left, right) => densities[right]! - densities[left]! || left - right);
  }
  const selected: T[] = [];
  let remaining = budget;
  for (const index of indices) {
    if (selected.length >= limit || remaining < minCost) break;
    const cost = sizes[index]!;
    if (cost > remaining) continue;
    remaining -= cost;
    selected.push(ordered[index]!);
  }
  return selected;
}

export function lengthAwarePriorities(
  scores: readonly number[],
  sizes: readonly number[],
  exponent: number,
) {
  return standardizeResponse(scores).map(
    (value, i) =>
      Math.exp(Math.max(-4, Math.min(4, value))) / Math.pow(Math.max(1, sizes[i]!), exponent),
  );
}

/** Fit over the whole query frame. Keep the original summation order even across blocks. */
function tensorIdfRange(column: Float64Array, observed?: Uint8Array) {
  let min = Infinity,
    max = -Infinity,
    count = 0;
  for (let i = 0; i < column.length; i++) {
    if (observed && !observed[i]) continue;
    const value = column[i]!;
    if (value < min) min = value;
    if (value > max) max = value;
    count++;
  }
  const span = max - min;
  if (!count || span <= 1e-12) return undefined;
  return { min, span, count };
}

function tensorWeight(
  column: Float64Array,
  range: NonNullable<ReturnType<typeof tensorIdfRange>>,
  observed?: Uint8Array,
  normalized?: Float64Array,
) {
  const { min, span, count } = range;
  let df = 0;
  for (let i = 0; i < column.length; i++) {
    if (observed && !observed[i]) continue;
    const value = (column[i]! - min) / span;
    if (normalized) normalized[i] = value;
    df += value;
  }
  return Math.log((count + 1) / (df + 1));
}

export function tensorIdfStats(column: Float64Array, observed?: Uint8Array) {
  const range = tensorIdfRange(column, observed);
  if (!range) return undefined;
  return { min: range.min, span: range.span, weight: tensorWeight(column, range, observed) };
}

/** Only consumers that reuse individual coordinates need a normalized column. */
export function fitTensorIdfColumn(column: Float64Array) {
  const range = tensorIdfRange(column);
  if (!range) return undefined;
  const normalized = new Float64Array(column.length);
  return { normalized, weight: tensorWeight(column, range, undefined, normalized) };
}

/** PoolA from continuous tensor IDF on the supplied response coordinates. */
export function tensorIdfResponse(columns: readonly Float64Array[]): Float64Array {
  const out = new Float64Array(columns[0]?.length ?? 0);
  const active = [];
  let weightSquared = 0;
  for (const column of columns) {
    const fit = tensorIdfStats(column);
    if (!fit) continue;
    active.push({ column, ...fit });
    weightSquared += fit.weight * fit.weight;
  }
  const norm = Math.sqrt(weightSquared);
  // Candidate order can differ from physical SoA order. Only reuse the block size.
  for (let start = 0; start < out.length; start += DEFAULT_SEGMENT_CAPACITY) {
    const end = Math.min(start + DEFAULT_SEGMENT_CAPACITY, out.length);
    for (const { column, min, span, weight } of active) {
      for (let i = start; i < end; i++) {
        out[i] = out[i]! + weight * ((column[i]! - min) / span);
      }
    }
    if (norm > 1e-12) {
      for (let i = start; i < end; i++) out[i] = out[i]! / norm;
    }
  }
  return out;
}
