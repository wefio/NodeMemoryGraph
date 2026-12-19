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
