type Axis = {
  label: string;
  unit?: string;
  domain?: "integer" | "nonnegative-int" | "positive-int";
};

function point(
  value: number,
  axis: Axis,
  kind: "below" | "at" | "above" | "start" | "sample" | "end",
) {
  const min =
    axis.domain === "positive-int"
      ? 1
      : axis.domain === "nonnegative-int"
        ? 0
        : Number.MIN_SAFE_INTEGER;
  if (!Number.isSafeInteger(value) || value < min)
    throw new RangeError(`${axis.label}: invalid ${axis.domain ?? "integer"} input ${value}`);
  return { value, kind, label: axis.label, unit: axis.unit };
}

/** Explicit integer offsets in the caller's unit. Never clip invalid neighbors. */
export function boundary(center: number, options: Axis & { neighbors?: readonly number[] }) {
  return [...new Set([0, ...(options.neighbors ?? [])])]
    .sort((a, b) => a - b)
    .map((delta) => {
      if (!Number.isSafeInteger(delta)) throw new RangeError("Expected an integer offset");
      return point(center + delta, options, delta < 0 ? "below" : delta > 0 ? "above" : "at");
    });
}

/** Inclusive endpoints, even when the final step is short. Sample indices without expanding the interval. */
export function range(
  start: number,
  end: number,
  options: Axis & {
    mode: "all" | "boundary+sample";
    step?: number;
    max?: number;
  },
) {
  const { step = 1, max = 32, mode } = options;
  if (mode !== "all" && mode !== "boundary+sample") throw new RangeError("Choose a range mode");
  const span = end - start;
  if (!Number.isSafeInteger(span) || span < 0 || !Number.isSafeInteger(step) || step < 1)
    throw new RangeError(`${options.label}: invalid interval or step`);
  const last = Math.ceil(span / step);
  if (!Number.isSafeInteger(max) || max < (last ? 2 : 1) || (mode === "all" && last >= max))
    throw new RangeError(`${options.label}: required inputs exceed max`);
  const count = Math.min(last + 1, max);
  return Array.from({ length: count }, (_, i) => {
    if (!i) return point(start, options, "start");
    if (i === count - 1) return point(end, options, "end");
    const index = Math.floor((i * last) / (count - 1));
    return point(start + index * step, options, "sample");
  });
}

/** Adjacent legal sizes for nonnegative integer axes. Include 1 to exercise empty inputs. */
export function boundaries(...points: number[]): number[] {
  const sizes = new Set<number>();
  for (const point of points) {
    if (!Number.isSafeInteger(point) || point < 0)
      throw new RangeError("Expected a nonnegative integer boundary");
    for (const n of [point - 1, point, point + 1])
      if (n >= 0 && Number.isSafeInteger(n)) sizes.add(n);
  }
  return [...sizes].sort((a, b) => a - b);
}

/** Local reproducible stream. Start each case with its own seed. */
export function seededRandom(seed: number) {
  return () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 2 ** 32;
}
