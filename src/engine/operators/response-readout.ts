/** Population standard deviation, with the same floor as the research readouts. */
export function responseScale(values: ArrayLike<number>) {
  let sum = 0;
  for (let i = 0; i < values.length; i++) sum += values[i]!;
  const mean = values.length ? sum / values.length : 0;
  let squared = 0;
  for (let i = 0; i < values.length; i++) squared += (values[i]! - mean) ** 2;
  return { mean, std: Math.sqrt(squared / Math.max(1, values.length)) };
}

export function standardizeResponse(values: ArrayLike<number>): Float64Array {
  const { mean, std } = responseScale(values);
  const n = values.length;
  const out = new Float64Array(n);
  const denom = Math.max(1e-6, std);
  for (let i = 0; i < n; i++) out[i] = (values[i]! - mean) / denom;
  return out;
}

function snapshotReciprocalRank(
  sums: Float64Array,
  maxima: Float64Array,
  active: number,
): Float64Array {
  if (!active) return sums.slice();
  const combined = new Float64Array(sums.length);
  for (let i = 0; i < sums.length; i++) combined[i] = sums[i]! / active + 0.5 * maxima[i]!;
  return standardizeResponse(combined);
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

/** Mean and maximum reciprocal ranks of nonconstant columns with competition ties. */
export function reciprocalRankResponse(
  columns: readonly Float64Array[],
  prefix?: { length: number; write: (response: Float64Array) => void },
): Float64Array {
  const size = columns[0]?.length ?? 0;
  const sums = new Float64Array(size);
  const maxima = new Float64Array(size);
  let active = 0;
  const order = new Int32Array(size);
  for (let colIdx = 0; colIdx < columns.length; colIdx++) {
    if (colIdx === prefix?.length) prefix.write(snapshotReciprocalRank(sums, maxima, active));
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
  const result = snapshotReciprocalRank(sums, maxima, active);
  if (prefix?.length === columns.length) prefix.write(result.slice());
  return result;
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
  const sizes = ordered.map(length);
  const indices = Array.from({ length: ordered.length }, (_, i) => i);
  if (exponent > 0) {
    const densities = lengthAwarePriorities(ordered.map(score), sizes, exponent);
    indices.sort((left, right) => densities[right]! - densities[left]! || left - right);
  }
  const selected: T[] = [];
  let remaining = budget;
  for (const index of indices) {
    if (selected.length >= limit) break;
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

export function fitTensorIdfColumn(column: Float64Array) {
  const n = column.length;
  if (!n) return undefined;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < n; i++) {
    const value = column[i]!;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  const span = max - min;
  if (span <= 1e-12) return undefined;
  const normalized = new Float64Array(n);
  let df = 0;
  for (let i = 0; i < n; i++) {
    const value = (column[i]! - min) / span;
    normalized[i] = value;
    df += value;
  }
  return { normalized, weight: Math.log((n + 1) / (df + 1)) };
}

/** PoolA from continuous tensor IDF on the supplied response coordinates. */
export function tensorIdfResponse(columns: readonly Float64Array[]): Float64Array {
  const out = new Float64Array(columns[0]?.length ?? 0);
  let weightSquared = 0;
  for (const column of columns) {
    const fitted = fitTensorIdfColumn(column);
    if (!fitted) continue;
    const { normalized, weight } = fitted;
    weightSquared += weight * weight;
    for (let i = 0; i < out.length; i++) out[i] = out[i]! + weight * normalized[i]!;
  }
  const norm = Math.sqrt(weightSquared);
  if (norm > 1e-12) {
    for (let i = 0; i < out.length; i++) out[i] = out[i]! / norm;
  }
  return out;
}
