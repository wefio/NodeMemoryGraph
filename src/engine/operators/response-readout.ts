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
  for (let i = 0; i < size; i++) order[i] = i;
  for (let colIdx = 0; colIdx < columns.length; colIdx++) {
    if (colIdx === prefix?.length) prefix.write(snapshotReciprocalRank(sums, maxima, active));
    const column = columns[colIdx]!;
    order.sort((lhs, rhs) => column[rhs]! - column[lhs]!);
    if (!size || Math.abs(column[order[0]!]! - column[order[size - 1]!]!) <= 1e-12) continue;
    active++;
    let rank = 1;
    let prev = column[order[0]!]!;
    for (let i = 0; i < size; i++) {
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
