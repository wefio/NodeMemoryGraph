/** Cover all pairs of independent numeric axes without building the full product.
 * Extend existing rows cyclically for each new axis.
 * Each added row supplies a missing pair and preserves all earlier coverage.
 */
export function pairwise<T extends number[]>(...axes: { [K in keyof T]: readonly T[K][] }): T[] {
  if (!axes.length || axes.some((axis) => axis.length === 0)) return [];
  const rows: number[][] = axes[0]!.map((value) => [value]);
  for (let i = 1; i < axes.length; i++) {
    const axis = axes[i]!;
    rows.forEach((row, index) => row.push(axis[index % axis.length]!));
    for (let j = 0; j < i; j++) {
      for (const a of axes[j]!) {
        const covered = new Set(rows.filter((row) => row[j] === a).map((row) => row[i]));
        for (const b of axis) {
          if (covered.has(b)) continue;
          const row = axes.slice(0, i).map((values) => values[rows.length % values.length]!);
          row[j] = a;
          rows.push([...row, b]);
        }
      }
    }
  }
  return rows as T[];
}
