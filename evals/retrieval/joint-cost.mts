import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { analyze } from "./tensor-geometry.mts";
import { contractEdges, type Supports } from "../../src/engine/operators/joint-match.ts";
import { percentileNearestRank } from "../../scripts/lib/stats.ts";

// Deliberately independent direct enumeration, small edges only.
export function direct(
  rows: Supports,
  edges: number[][],
  order: "pair" | "triple" | "bridge",
  z: Float64Array,
) {
  const out = new Float64Array(rows.length);
  for (const edge of edges) {
    if (edge.length < (order === "pair" ? 2 : 3)) continue;
    for (const i of edge) {
      const own = rows[i] ?? [];
      let witnesses = 0;
      for (const j of edge)
        if (j !== i) {
          for (const b of rows[j] ?? [])
            if (!own.includes(b)) {
              witnesses += order === "pair" ? 1 : partners(rows, edge, i, j, b, order, z);
            }
        }
      const den = (edge.length - 1) * (order === "pair" ? 1 : edge.length - 2);
      const mass = (own.length * witnesses) / den;
      out[i] = Math.max(out[i]!, mass / (1 + mass));
    }
  }
  return out;
}
function partners(
  rows: Supports,
  edge: number[],
  i: number,
  j: number,
  b: number,
  order: string,
  z: Float64Array,
) {
  let n = 0;
  for (const k of edge) {
    if (k === i || k === j) continue;
    if (order === "bridge") n += Number(z[k]! >= 1);
    else for (const c of rows[k] ?? []) if (c !== b && !rows[i]?.includes(c)) n++;
  }
  return n;
}

function costs(
  equation: string,
  sizes: Record<string, number>,
  orders: number[][] | "all" = "all",
) {
  const sites: [number, number][] = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
    [0, 2],
    [1, 2],
    [2, 0],
    [2, 1],
    [2, 2],
  ];
  const a = analyze({
    equation,
    sizes,
    sites: sites.slice(0, equation.split(",").length + 1),
    orders,
  });
  return {
    equation,
    price: a.price,
    rankLower: a.rankLower,
    pareto: a.paretoOrders,
    plans: a.schedules.map((s) => [s.order, s.multiplies + s.adds, s.peakTemporaryElements]),
  };
}

function measure(arms: Record<string, () => Float64Array>) {
  const times: Record<string, number[]> = {};
  const names = Object.keys(arms);
  const expected = arms[names[0]!]!();
  for (let r = 0; r < 27; r++)
    for (let a = 0; a < names.length; a++) {
      const key = names[(r + a) % names.length]!;
      const start = performance.now();
      const result = arms[key]!();
      const elapsed = performance.now() - start;
      assert.deepEqual(result, expected);
      if (r >= 6) (times[key] ??= []).push(elapsed);
    }
  return Object.fromEntries(names.map((k) => [k, percentileNearestRank(times[k]!, 0.5)]));
}

// The fixture has four disjoint support templates. Its rank factorization
// is exact and supplied up front, with no rank assumption on real corpora.
function benchmark() {
  const i = 1024,
    e = 64,
    t = 32,
    r = 4;
  const edges = Array.from({ length: e }, (_, g) =>
    Array.from({ length: i / e }, (_, k) => g * (i / e) + k),
  );
  const templates = Array.from({ length: r }, (_, k) => [k, k + r, k + 2 * r, k + 3 * r]);
  const rows = Array.from({ length: i }, (_, j) => templates[j % r]!);
  const z = Float64Array.from(rows, (_, j) => Number(j % 5 === 0));
  const counts: Record<string, number> = {};
  contractEdges(rows, t, edges, "triple", z, (k, n) => (counts[k] = n));
  const joint = Object.fromEntries(
    (["pair", "triple", "bridge"] as const).map((mode) => [
      mode,
      measure({
        enumerate: () => direct(rows, edges, mode, z),
        sparse: () => contractEdges(rows, t, edges, mode, z),
      }),
    ]),
  );
  const weight = (b: number) => b + 1;
  const project = (row: number[]) => row.reduce((sum, b) => sum + weight(b), 0);
  const reduce = (values: Float64Array) =>
    Float64Array.from(edges, (edge) => edge.reduce((s, j) => s + values[j]!, 0));
  const projection = measure({
    featureFirst: () => reduce(Float64Array.from(rows, project)),
    edgeFirst: () =>
      Float64Array.from(edges, (edge) => {
        const histogram = new Float64Array(t);
        for (const j of edge) for (const b of rows[j]!) histogram[b] = histogram[b]! + 1;
        return histogram.reduce((sum, n, b) => sum + n * weight(b), 0);
      }),
    factored: () => {
      const values = Float64Array.from(templates, project);
      return Float64Array.from(edges, (edge) => edge.reduce((sum, j) => sum + values[j % r]!, 0));
    },
  });
  return {
    i,
    e,
    t,
    r,
    // H_ej H_ek X_jb X_kc (1-X_ib) (1-X_ic) [j!=k] [b!=c].
    // Dense independent operands only. Sparse repeated values break that model.
    witnesses: costs("ej,ek,jb,kc,ib,ic,jk,bc->ei", { e, i, j: i, k: i, b: t, c: t }, [
      [0, 1, 2, 3, 4, 5, 6, 7],
      [0, 2, 6, 1, 3, 7, 4, 5],
      [2, 4, 7, 0, 6, 1, 3, 5],
    ]),
    dense: costs("ei,it,t->e", { e, i, t }),
    factored: costs("ei,ir,rt,t->e", { e, i, r, t }),
    counts,
    joint,
    projection,
    peakRssKiB: process.resourceUsage().maxRSS,
  };
}
type Query = [string, string, (number | null)[]];
type Profile = { arms: string[]; corpora: Record<string, Query[][]> };
function compare(pairs: [Query, Query][]) {
  let gained = 0,
    lost = 0,
    hits = 0,
    labels = 0,
    multi = 0,
    distinct = 0,
    complete = 0,
    secondGains = 0,
    secondLosses = 0;
  for (const [before, after] of pairs) {
    assert.equal(before[0], after[0]);
    assert.equal(before[1], after[1]);
    const a = before[2],
      b = after[2];
    assert.equal(a.length, b.length);
    labels += a.length;
    const ranks = new Set<number>();
    for (const [i, r] of b.entries()) {
      if (r === null) {
        if (a[i] !== null) lost++;
        continue;
      }
      hits++;
      ranks.add(r);
      if (a[i] === null) gained++;
    }
    if (b.length > 1) {
      multi++;
      const prev = new Set(a.filter((r) => r !== null)).size;
      secondGains += Number(prev === 1 && ranks.size >= 2);
      secondLosses += Number(prev >= 2 && ranks.size === 1);
      distinct += Number(ranks.size >= 2);
      complete += Number(!b.includes(null));
    }
  }
  return {
    questions: pairs.length,
    hits,
    labels,
    gained,
    lost,
    multi,
    distinct,
    complete,
    secondGains,
    secondLosses,
  };
}
function paired(path: string, omit?: string, control = "http-body") {
  const load = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Profile;
  const p = load(path),
    prior = omit && omit !== "-" ? load(omit) : undefined;
  const baseline = p.arms.indexOf(control);
  assert(baseline >= 0, "Missing control " + control);
  return Object.fromEntries(
    p.arms.map((id, index) => {
      const pairs: [Query, Query][] = [];
      for (const [name, runs] of Object.entries(p.corpora)) {
        const excluded = new Set(prior?.corpora[name]?.[0]?.map((q) => q[0]));
        const initial = runs[baseline]!,
          arm = runs[index]!;
        assert.equal(initial.length, arm.length);
        initial.forEach((q, j) => {
          if (!excluded.has(q[0])) pairs.push([q, arm[j]!]);
        });
      }
      // Explicit reasoning labels only. Keep this diagnostic outside the graph.
      const indirect = pairs.filter(([q]) =>
        ["multi_session_reasoning", "Multi-hop Inference", "multi-session"].includes(q[1]),
      );
      return [id, { overall: compare(pairs), indirect: compare(indirect) }];
    }),
  );
}
if (import.meta.main)
  process.stdout.write(
    JSON.stringify(
      process.argv[2] ? paired(process.argv[2], process.argv[3], process.argv[4]) : benchmark(),
      (_, x) => (typeof x === "bigint" ? String(x) : x),
      2,
    ) + "\n",
  );
