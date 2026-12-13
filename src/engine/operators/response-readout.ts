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
  return Float64Array.from(values, (value) => (value - mean) / Math.max(1e-6, std));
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
  const order = Array.from({ length: size }, (_, i) => i);
  // Snapshot the partial reduction before the next column, even when the
  // previous column was constant. Standardization must not mutate the sums.
  const read = () =>
    active
      ? standardizeResponse(sums.map((sum, i) => sum / active + 0.5 * maxima[i]!))
      : sums.slice();
  for (const [index, column] of columns.entries()) {
    if (index === prefix?.length) prefix.write(read());
    order.sort((lhs, rhs) => column[rhs]! - column[lhs]!);
    if (Math.abs(column[order[0]!]! - column[order.at(-1)!]!) <= 1e-12 || !size) continue;
    active++;
    let rank = 1;
    for (const [i, item] of order.entries()) {
      if (i > 0 && column[item] !== column[order[i - 1]!]) rank = i + 1;
      const rr = 1 / (60 + rank);
      sums[item] = sums[item]! + rr;
      maxima[item] = Math.max(maxima[item]!, rr);
    }
  }
  const result = read();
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
  let min = Infinity;
  let max = -Infinity;
  for (const value of column) {
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  if (!column.length || max - min <= 1e-12) return undefined;
  const normalized = column.map((value) => (value - min) / (max - min));
  const df = normalized.reduce((sum, value) => sum + value, 0);
  return { normalized, weight: Math.log((column.length + 1) / (df + 1)) };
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
  return norm > 1e-12 ? out.map((value) => value / norm) : out;
}
