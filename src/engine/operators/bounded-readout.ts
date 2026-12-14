/**
 * A local residual in [-radius, radius] around each finite anchor.
 * All cross-row dependencies have already been evaluated. The public readout
 * adds a common shift based on the exact minimum, including non-winners.
 * Bounds certify finite values using the same rounded anchor addition as evaluate.
 */
export interface LocalReadout {
  readonly evaluate: (index: number) => number;
  readonly bounds?: { readonly anchors: Float64Array; readonly radius: number };
}

function validatePrefix(n: number, radius: number, k: number) {
  if (!Number.isSafeInteger(k) || k < 1 || k > n || !Number.isFinite(radius) || radius < 0)
    throw new RangeError("Invalid bounded readout");
}

export function boundedPrefix(
  { evaluate, bounds: { anchors, radius } }: Required<LocalReadout>,
  k: number,
  preserveMinimum = true,
) {
  const n = anchors.length;
  validatePrefix(n, radius, k);
  const order = Uint32Array.from(anchors.keys());
  order.sort((a, b) => anchors[a]! - anchors[b]!);
  const rows: { index: number; score: number }[] = [];
  // The optional score-changing recipe guarantees positive scores using
  // a conservative floor. It can change rounding ties and downstream gaps.
  let minimum = preserveMinimum ? Infinity : anchors[order[0]!]! - radius;
  let low = 0;
  // Establish the global shift first. Lower bounds increase along order.
  while (low < n && anchors[order[low]!]! - radius < minimum) {
    const index = order[low++]!;
    const score = evaluate(index);
    minimum = Math.min(minimum, score);
    rows.push({ index, score });
  }
  const shift = minimum < 1 ? 1 - minimum : 0;
  for (const row of rows) row.score += shift;
  // K exact witnesses suffice. Compare after the same rounded addition as
  // the full readout. A tie can still win via the original candidate index.
  let threshold = -Infinity;
  const witnesses: number[] = [];
  for (let pos = n - 1; pos >= low; pos--) {
    const index = order[pos]!;
    if (pos < n - k && anchors[index]! + radius + shift < threshold) break;
    const score = evaluate(index) + shift;
    if (score > threshold) witnesses.push(score);
    if (witnesses.length >= (threshold === -Infinity ? k : 2 * k)) {
      witnesses.sort((a, b) => b - a);
      witnesses.length = k;
      threshold = witnesses[k - 1]!;
    }
    rows.push({ index, score });
  }
  rows.sort((a, b) => b.score - a.score || a.index - b.index);
  return { shift, rows: rows.slice(0, k), evaluated: rows.length, minimumRows: low };
}

/** Apply the positive shift and stable input-order tie break in either plan. */
export function positiveReadout(
  readout: LocalReadout,
  size: number,
  k?: number,
  preserveMinimum = true,
) {
  const { bounds, evaluate } = readout;
  if (
    bounds &&
    k !== undefined &&
    Number.isSafeInteger(k) &&
    k > 0 &&
    size >= 128 &&
    k * 2 <= size &&
    bounds.anchors.length === size &&
    bounds.radius >= 0 &&
    bounds.radius < 1e12 &&
    bounds.anchors.every((x) => Math.abs(x) < 1e12)
  ) {
    return boundedPrefix({ bounds, evaluate }, k, preserveMinimum);
  }
  let minimum = Infinity;
  const rows = Array.from({ length: size }, (_, index) => {
    const score = evaluate(index);
    minimum = Math.min(minimum, score);
    return { index, score };
  });
  const shift = minimum < 1 ? 1 - minimum : 0;
  for (const row of rows) row.score += shift;
  rows.sort((a, b) => b.score - a.score || a.index - b.index);
  return { rows, evaluated: size, minimumRows: 0 };
}
