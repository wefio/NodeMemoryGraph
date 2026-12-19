/** Coefficient tensors of dense multilinear contractions only. See Theorem 1.1
 * and Proposition 5.2, Euclidean geometry in the asymptotic spectrum of tensors.
 * Each distinct label is one independent diagonal, including at the output. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

type Point = [number, number];
type ArithmeticError = {
  denominatorBits: number;
  congruenceBits: number;
  relativeError: number;
};
type Problem = {
  arithmetic?: ArithmeticError;
  equation: string;
  sizes: Record<string, number>;
  sites: Point[];
  orders?: number[][] | "all";
  copies?: { label: string; at: Point }[];
};

function checkPoint(p: Point) {
  assert(
    Array.isArray(p) && p.length === 2 && p.every((x) => Number.isInteger(x) && Math.abs(x) <= 1e6),
    "Use planar integer coordinates within ±1000000",
  );
}

// Integer orientation is exact at these coordinate bounds. Distances and
// logarithms are floating point estimates, never pruning certificates.
function chain(points: Point[]) {
  const hull: Point[] = [];
  for (const p of points) {
    while (hull.length >= 2) {
      const a = hull.at(-2)!;
      const b = hull.at(-1)!;
      if ((b[0] - a[0]) * (p[1] - a[1]) > (p[0] - a[0]) * (b[1] - a[1])) break;
      hull.pop();
    }
    hull.push(p);
  }
  return hull.slice(0, -1);
}

function width(points: Point[]) {
  const sorted = [...points].sort(([x, y], [u, v]) => x - u || y - v);
  const hull = [...chain(sorted), ...chain(sorted.reverse())];
  let perimeter = 0;
  for (const [i, p] of hull.entries()) {
    const q = hull[(i + 1) % hull.length]!;
    perimeter += Math.hypot(p[0] - q[0], p[1] - q[1]);
  }
  return perimeter / 2;
}

function parse({ equation, sizes, sites }: Problem) {
  assert(
    typeof equation === "string" && /^[a-zA-Z]+(?:,[a-zA-Z]+)+->[a-zA-Z]*$/.test(equation),
    "Expected explicit labels such as qd,nd->qn",
  );
  const [left, output] = equation.split("->") as [string, string];
  const inputs = left.split(",");
  const axes = [...inputs, output];
  assert(
    Array.isArray(sites) && sites.length === axes.length && sites.length <= 12,
    "Provide one site per operand and one for the output, up to 12 total",
  );
  for (const p of sites) checkPoint(p);
  for (const row of axes)
    assert(new Set(row).size === row.length, "Repeated axes within one operand are unsupported");
  assert(
    [...output].every((x) => left.includes(x)),
    "Unknown output label",
  );
  const labels = [...new Set(inputs.join(""))].map((label) => {
    const size = sizes[label]!;
    assert(Number.isSafeInteger(size) && size > 0, "Invalid size for " + label);
    const members = axes.flatMap((row, i) => (row.includes(label) ? [i] : []));
    assert(members.length >= 2, "Reduce private axes first");
    const span = width(members.map((i) => sites[i]!));
    return { label, size, members, span, price: span * Math.log2(size) };
  });
  return { inputs, output, labels };
}

// Each crossing label contributes one independent full-rank identity.
// Fix the output side to avoid enumerating complementary cuts twice.
function strongestCut(n: number, labels: ReturnType<typeof parse>["labels"]) {
  let lower = 1n;
  let mask = 0;
  for (let cut = 1; cut < 2 ** n; cut++) {
    let rank = 1n;
    for (const { members, size } of labels) {
      const side = (i: number) => (cut >> i) & 1;
      if (members.some((i) => side(i) !== side(members[0]!))) rank *= BigInt(size);
    }
    if (rank > lower) {
      lower = rank;
      mask = cut;
    }
  }
  return {
    rankLower: lower,
    cutInputs: Array.from({ length: n }, (_, i) => i).filter((i) => (mask >> i) & 1),
  };
}

// Arithmetic tensor geometry, "Rank under a norm error and a divisible error".
// Y = Z + G + E with Z on the dyadic grid and G divisible by 2^q.
// Only the zero-norm-error case is rounded to an exact integer lower bound.
function arithmeticCut(
  rank: bigint,
  { denominatorBits: b, congruenceBits: q, relativeError: eps }: ArithmeticError,
) {
  assert(Number.isSafeInteger(b) && b >= 0, "Expected nonnegative integer denominatorBits");
  assert(Number.isSafeInteger(q) && q >= 1, "Expected positive integer congruenceBits");
  assert(Number.isFinite(eps) && eps >= 0 && eps < 1, "Expected relativeError in [0,1)");
  const retained = (1 - eps) * (1 + eps);
  const penalty = Math.log1p(eps / Math.sqrt(retained)) / Math.LN2;
  const factorEstimate = Math.max(0, (retained * (q - penalty)) / (q + b));
  if (eps !== 0) return { factorEstimate };
  const divisor = BigInt(q) + BigInt(b);
  return { factorEstimate, rankLower: (rank * BigInt(q) + divisor - 1n) / divisor };
}

// Left-deep binary contraction. A label survives until its last use.
// Keep the current temporary alive while writing the next one.
function schedule(order: number[], inputs: string[], output: string, sizes: Problem["sizes"]) {
  assert(
    Array.isArray(order) &&
      order.length === inputs.length &&
      inputs.every((_, i) => order.includes(i)),
    "Each order must permute the input indices",
  );
  const elements = (row: string) => [...row].reduce((n, x) => n * BigInt(sizes[x]!), 1n);
  let live = inputs[order[0]!]!;
  let temporary = 0n,
    peakTemporary = 0n,
    multiplies = 0n,
    adds = 0n;
  const steps = [];
  for (let i = 1; i < order.length; i++) {
    const right = inputs[order[i]!]!;
    const union = [...new Set(live + right)];
    const needed =
      output +
      order
        .slice(i + 1)
        .map((j) => inputs[j])
        .join("");
    const result = union.filter((x) => needed.includes(x)).join("");
    const products = elements(union.join(""));
    const count = elements(result);
    const next = i === order.length - 1 ? 0n : count;
    if (temporary + next > peakTemporary) peakTemporary = temporary + next;
    steps.push({
      left: live,
      right,
      result,
      elements: count,
      multiplies: products,
      adds: products - count,
    });
    multiplies += products;
    adds += products - count;
    live = result;
    temporary = next;
  }
  return { order, multiplies, adds, peakTemporaryElements: peakTemporary, steps };
}

function permutations(indices: number[]): number[][] {
  if (!indices.length) return [[]];
  return indices.flatMap((i) =>
    permutations(indices.filter((j) => j !== i)).map((rest) => [i, ...rest]),
  );
}

function plans(
  inputs: string[],
  output: string,
  sizes: Problem["sizes"],
  orders: Problem["orders"],
) {
  const indices = inputs.map((_, i) => i);
  assert(orders !== "all" || inputs.length <= 6, "Automatic search supports up to six inputs");
  // Swapping the first two operands has identical arithmetic and live sizes.
  const choices =
    orders === "all" ? permutations(indices).filter((p) => p[0]! < p[1]!) : (orders ?? [indices]);
  assert(Array.isArray(choices) && choices.length, "Expected non-empty orders");
  return choices.map((order) => schedule(order, inputs, output, sizes));
}

export function analyze(problem: Problem) {
  const { inputs, output, labels } = parse(problem);
  const { sites, sizes, orders, copies = [] } = problem;
  const cut = strongestCut(inputs.length, labels);
  const schedules = plans(inputs, output, sizes, orders);
  const price = labels.reduce((s, l) => s + l.price, 0);
  const span = width(sites);
  const copyDeltas = copies.map(({ label, at }) => {
    checkPoint(at);
    const l = labels.find((x) => x.label === label);
    assert(l, "Unknown copy label");
    const enlarged = width([...l.members.map((i) => sites[i]!), at]);
    return { label, at, delta: Math.max(0, enlarged - l.span) * Math.log2(l.size) };
  });
  return {
    equation: problem.equation,
    sites,
    labels,
    price,
    span,
    copyDeltas,
    log2RankLowerEstimate: span ? price / span : null,
    ...cut,
    ...(problem.arithmetic === undefined
      ? {}
      : { arithmetic: arithmeticCut(cut.rankLower, problem.arithmetic) }),
    rankUpper: labels.reduce((n, l) => n * BigInt(l.size), 1n),
    paretoOrders: schedules
      .filter(
        (a) =>
          !schedules.some((b) => {
            const costA = a.multiplies + a.adds,
              costB = b.multiplies + b.adds;
            return (
              costB <= costA &&
              b.peakTemporaryElements <= a.peakTemporaryElements &&
              (costB < costA || b.peakTemporaryElements < a.peakTemporaryElements)
            );
          }),
      )
      .map((s) => s.order),
    schedules,
  };
}

if (import.meta.main) {
  const path = process.argv[2];
  assert(path, "Pass a JSON file or - for stdin");
  const report = analyze(JSON.parse(readFileSync(path === "-" ? 0 : path, "utf8")));
  process.stdout.write(
    JSON.stringify(report, (_, x) => (typeof x === "bigint" ? String(x) : x), 2) + "\n",
  );
}
