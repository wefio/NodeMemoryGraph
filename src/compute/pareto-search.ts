export interface ParetoParameterSpec {
  readonly name: string;
  readonly min: number;
  readonly max: number;
  readonly integer?: boolean;
  readonly scale?: "linear" | "log";
}

export interface ParetoObjectiveSpec<TMetrics> {
  readonly name: string;
  /** Objective value to maximize. Return negated values to minimize a cost metric. */
  readonly value: (metrics: TMetrics) => number;
}

export interface ParetoPoint<TMetrics> {
  readonly params: Readonly<Record<string, number>>;
  readonly metrics: TMetrics;
  readonly objectives: readonly number[];
  readonly rank: number;
  readonly crowdingDistance: number;
}

export interface ParetoGenerationSummary {
  readonly generation: number;
  readonly evaluations: number;
  readonly frontierSize: number;
  readonly bestObjectives: Readonly<Record<string, number>>;
}

export type ResolvedParetoSearchStrategy = "nsga2" | "motpe";
export type ParetoSearchStrategy = "auto" | ResolvedParetoSearchStrategy;

/**
 * When `strategy` is `"auto"` (the default), total evaluation budgets up to this
 * threshold use sample-efficient MOTPE; larger budgets use NSGA-II.
 */
export const AUTO_MOTPE_MAX_BUDGET = 120;

export function resolveParetoSearchStrategy(
  strategy: ParetoSearchStrategy | undefined,
  populationSize: number,
  generations: number,
): ResolvedParetoSearchStrategy {
  if (strategy === "nsga2" || strategy === "motpe") return strategy;
  return populationSize * (generations + 1) <= AUTO_MOTPE_MAX_BUDGET ? "motpe" : "nsga2";
}

export interface ParetoSearchOptions<TMetrics> {
  readonly parameters: readonly ParetoParameterSpec[];
  readonly objectives: readonly ParetoObjectiveSpec<TMetrics>[];
  readonly evaluate: (params: Readonly<Record<string, number>>) => TMetrics | Promise<TMetrics>;
  readonly strategy?: ParetoSearchStrategy;
  readonly motpeGamma?: number;
  readonly motpeCandidates?: number;
  readonly populationSize?: number;
  readonly generations?: number;
  readonly seed?: number;
  readonly initialCandidates?: ReadonlyArray<Readonly<Record<string, number>>>;
  readonly crossoverRate?: number;
  readonly mutationRate?: number;
  readonly sbxEta?: number;
  readonly mutationEta?: number;
  readonly onGeneration?: (summary: ParetoGenerationSummary) => void;
}

export interface TwoStageParetoSearchOptions<TScreenMetrics, TFullMetrics> {
  readonly parameters: readonly ParetoParameterSpec[];
  readonly screenObjectives: readonly ParetoObjectiveSpec<TScreenMetrics>[];
  readonly evaluateScreen: (
    params: Readonly<Record<string, number>>,
  ) => TScreenMetrics | Promise<TScreenMetrics>;
  readonly fullObjectives: readonly ParetoObjectiveSpec<TFullMetrics>[];
  readonly evaluateFull: (
    params: Readonly<Record<string, number>>,
  ) => TFullMetrics | Promise<TFullMetrics>;
  readonly strategy?: ParetoSearchStrategy;
  readonly motpeGamma?: number;
  readonly motpeCandidates?: number;
  readonly screenPopulationSize?: number;
  readonly screenGenerations?: number;
  readonly maxFullEvaluations?: number;
  readonly seed?: number;
  readonly initialCandidates?: ReadonlyArray<Readonly<Record<string, number>>>;
  readonly onScreenGeneration?: (summary: ParetoGenerationSummary) => void;
}

export interface TwoStageParetoSearchResult<TScreenMetrics, TFullMetrics> {
  readonly screen: ParetoSearchResult<TScreenMetrics>;
  readonly promoted: readonly ParetoPoint<TFullMetrics>[];
  readonly frontier: readonly ParetoPoint<TFullMetrics>[];
  readonly evaluations: {
    readonly screen: number;
    readonly full: number;
  };
}

export interface ParetoSearchResult<TMetrics> {
  readonly strategy: ResolvedParetoSearchStrategy;
  readonly frontier: readonly ParetoPoint<TMetrics>[];
  readonly population: readonly ParetoPoint<TMetrics>[];
  readonly history: readonly ParetoGenerationSummary[];
  readonly evaluations: number;
}

interface EvaluatedIndividual<TMetrics> {
  readonly unit: readonly number[];
  readonly key: string;
  readonly params: Readonly<Record<string, number>>;
  readonly metrics: TMetrics;
  readonly objectives: readonly number[];
  rank: number;
  crowdingDistance: number;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp01(value: number): number {
  return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

function validateParameterSpec(param: ParetoParameterSpec, seen: Set<string>): void {
  if (!param.name || seen.has(param.name)) {
    throw new RangeError(`Duplicate or empty parameter name: ${param.name}`);
  }
  seen.add(param.name);
  if (!Number.isFinite(param.min) || !Number.isFinite(param.max) || param.min > param.max) {
    throw new RangeError(`Invalid bounds for parameter '${param.name}'`);
  }
  if (param.scale === "log" && param.min <= 0) {
    throw new RangeError(`Log-scale parameter '${param.name}' requires min > 0`);
  }
}

function validateMotpeOptions(gamma: number, numCandidates: number): void {
  if (!Number.isFinite(gamma) || gamma <= 0 || gamma >= 1) {
    throw new RangeError("motpeGamma must be a finite number in (0, 1)");
  }
  if (!Number.isInteger(numCandidates) || numCandidates < 4) {
    throw new RangeError("motpeCandidates must be an integer >= 4");
  }
}

function validateSpec<TMetrics>(options: ParetoSearchOptions<TMetrics>): void {
  if (!options.parameters.length)
    throw new RangeError("Pareto search requires at least 1 parameter");
  if (!options.objectives.length)
    throw new RangeError("Pareto search requires at least 1 objective");
  const seen = new Set<string>();
  for (const param of options.parameters) validateParameterSpec(param, seen);
  const pop = options.populationSize ?? 24;
  const gens = options.generations ?? 16;
  if (!Number.isInteger(pop) || pop < 4) {
    throw new RangeError("populationSize must be an integer >= 4");
  }
  if (!Number.isInteger(gens) || gens < 1) {
    throw new RangeError("generations must be an integer >= 1");
  }
  validateMotpeOptions(options.motpeGamma ?? 0.25, options.motpeCandidates ?? 24);
}

function decodeValue(unit: number, spec: ParetoParameterSpec): number {
  const u = clamp01(unit);
  if (spec.min === spec.max) return spec.min;
  const raw =
    spec.scale === "log"
      ? spec.min * Math.pow(spec.max / spec.min, u)
      : spec.min + u * (spec.max - spec.min);
  if (!spec.integer) return raw;
  return Math.min(spec.max, Math.max(spec.min, Math.round(raw)));
}

function encodeValue(value: number, spec: ParetoParameterSpec): number {
  if (spec.min === spec.max) return 0.5;
  const clamped = Math.min(spec.max, Math.max(spec.min, value));
  if (spec.scale === "log") {
    return clamp01(Math.log(clamped / spec.min) / Math.log(spec.max / spec.min));
  }
  return clamp01((clamped - spec.min) / (spec.max - spec.min));
}

function decodeParams(
  unit: readonly number[],
  specs: readonly ParetoParameterSpec[],
): { params: Record<string, number>; key: string } {
  const params: Record<string, number> = {};
  const parts: Array<string | number> = [];
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]!;
    const val = decodeValue(unit[i]!, spec);
    params[spec.name] = val;
    parts.push(spec.integer ? val : Number(val.toPrecision(9)));
  }
  return { params, key: JSON.stringify(parts) };
}

function encodeCandidate(
  candidate: Readonly<Record<string, number>>,
  specs: readonly ParetoParameterSpec[],
): number[] {
  return specs.map((spec) => {
    const raw = candidate[spec.name];
    return typeof raw === "number" && Number.isFinite(raw) ? encodeValue(raw, spec) : 0.5;
  });
}

function shuffledPerm(length: number, rng: () => number): number[] {
  const order = Array.from({ length }, (_, index) => index);
  for (let i = length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  return order;
}

function sampleInitialUnits(
  popSize: number,
  specs: readonly ParetoParameterSpec[],
  rng: () => number,
  initialCandidates?: ReadonlyArray<Readonly<Record<string, number>>>,
): number[][] {
  const units: number[][] = [];
  for (const cand of initialCandidates ?? []) {
    if (units.length >= popSize) break;
    units.push(encodeCandidate(cand, specs));
  }
  const remain = popSize - units.length;
  if (remain <= 0) return units;
  const cols = specs.map(() => shuffledPerm(remain, rng));
  for (let row = 0; row < remain; row += 1) {
    units.push(specs.map((_, col) => (cols[col]![row]! + rng()) / remain));
  }
  return units;
}

function dominatesObj(a: readonly number[], b: readonly number[]): boolean {
  let better = false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]! < b[i]!) return false;
    if (a[i]! > b[i]!) better = true;
  }
  return better;
}

function assignParetoRanks<TMetrics>(items: EvaluatedIndividual<TMetrics>[]): number[][] {
  const n = items.length;
  const dominatedBy: number[][] = Array.from({ length: n }, () => []);
  const domCount = new Array<number>(n).fill(0);
  const fronts: number[][] = [[]];

  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      const oi = items[i]!.objectives;
      const oj = items[j]!.objectives;
      if (dominatesObj(oi, oj)) {
        dominatedBy[i]!.push(j);
        domCount[j]! += 1;
      } else if (dominatesObj(oj, oi)) {
        dominatedBy[j]!.push(i);
        domCount[i]! += 1;
      }
    }
    if (domCount[i] === 0) {
      items[i]!.rank = 0;
      fronts[0]!.push(i);
    }
  }

  for (let f = 0; f < fronts.length && fronts[f]!.length > 0; f += 1) {
    const nextFront: number[] = [];
    for (const i of fronts[f]!) {
      for (const j of dominatedBy[i]!) {
        domCount[j]! -= 1;
        if (domCount[j] === 0) {
          items[j]!.rank = f + 1;
          nextFront.push(j);
        }
      }
    }
    if (nextFront.length > 0) fronts.push(nextFront);
  }
  return fronts;
}

function assignCrowdingDistances<TMetrics>(
  items: EvaluatedIndividual<TMetrics>[],
  fronts: readonly number[][],
  objCount: number,
): void {
  for (const front of fronts) {
    for (const idx of front) items[idx]!.crowdingDistance = 0;
    if (front.length <= 2) {
      for (const idx of front) items[idx]!.crowdingDistance = Number.POSITIVE_INFINITY;
      continue;
    }
    for (let m = 0; m < objCount; m += 1) {
      const sorted = [...front].sort((a, b) => items[a]!.objectives[m]! - items[b]!.objectives[m]!);
      items[sorted[0]!]!.crowdingDistance = Number.POSITIVE_INFINITY;
      items[sorted[sorted.length - 1]!]!.crowdingDistance = Number.POSITIVE_INFINITY;
      const minV = items[sorted[0]!]!.objectives[m]!;
      const maxV = items[sorted[sorted.length - 1]!]!.objectives[m]!;
      const span = maxV - minV;
      if (span <= 0) continue;
      for (let i = 1; i < sorted.length - 1; i += 1) {
        const prev = items[sorted[i - 1]!]!.objectives[m]!;
        const next = items[sorted[i + 1]!]!.objectives[m]!;
        items[sorted[i]!]!.crowdingDistance += (next - prev) / span;
      }
    }
  }
}

function tournamentPick<TMetrics>(
  pop: readonly EvaluatedIndividual<TMetrics>[],
  rng: () => number,
): EvaluatedIndividual<TMetrics> {
  const a = pop[Math.floor(rng() * pop.length)]!;
  const b = pop[Math.floor(rng() * pop.length)]!;
  if (a.rank !== b.rank) return a.rank < b.rank ? a : b;
  if (a.crowdingDistance !== b.crowdingDistance) {
    return a.crowdingDistance > b.crowdingDistance ? a : b;
  }
  return rng() < 0.5 ? a : b;
}

function sbxPair(
  p1: readonly number[],
  p2: readonly number[],
  eta: number,
  crossoverRate: number,
  rng: () => number,
): [number[], number[]] {
  const c1 = [...p1];
  const c2 = [...p2];
  if (rng() > crossoverRate) return [c1, c2];
  for (let i = 0; i < p1.length; i += 1) {
    const y1 = Math.min(p1[i]!, p2[i]!);
    const y2 = Math.max(p1[i]!, p2[i]!);
    if (rng() > 0.5 || y2 - y1 <= 1e-12) continue;
    const u = rng();
    const betaq =
      u <= 0.5 ? Math.pow(2 * u, 1 / (eta + 1)) : Math.pow(1 / (2 * (1 - u)), 1 / (eta + 1));
    const v1 = clamp01(0.5 * (y1 + y2 - betaq * (y2 - y1)));
    const v2 = clamp01(0.5 * (y1 + y2 + betaq * (y2 - y1)));
    if (rng() < 0.5) {
      c1[i] = v1;
      c2[i] = v2;
    } else {
      c1[i] = v2;
      c2[i] = v1;
    }
  }
  return [c1, c2];
}

function mutateUnit(
  unit: number[],
  eta: number,
  mutationRate: number,
  rng: () => number,
): number[] {
  for (let i = 0; i < unit.length; i += 1) {
    if (rng() > mutationRate) continue;
    const u = rng();
    const delta =
      u < 0.5 ? Math.pow(2 * u, 1 / (eta + 1)) - 1 : 1 - Math.pow(2 * (1 - u), 1 / (eta + 1));
    unit[i] = clamp01(unit[i]! + delta);
  }
  return unit;
}

function sortAndTrim<TMetrics>(
  pool: EvaluatedIndividual<TMetrics>[],
  popSize: number,
  objCount: number,
): EvaluatedIndividual<TMetrics>[] {
  const unique: EvaluatedIndividual<TMetrics>[] = [];
  const duplicates: EvaluatedIndividual<TMetrics>[] = [];
  const seen = new Set<string>();
  for (const item of pool) {
    if (seen.has(item.key)) duplicates.push(item);
    else {
      seen.add(item.key);
      unique.push(item);
    }
  }
  const fronts = assignParetoRanks(unique);
  assignCrowdingDistances(unique, fronts, objCount);
  unique.sort((a, b) => a.rank - b.rank || b.crowdingDistance - a.crowdingDistance);
  if (unique.length >= popSize) return unique.slice(0, popSize);
  const selected = [...unique];
  for (const dup of duplicates) {
    if (selected.length >= popSize) break;
    dup.rank = Number.MAX_SAFE_INTEGER;
    dup.crowdingDistance = 0;
    selected.push(dup);
  }
  return selected;
}

function summarizeGeneration<TMetrics>(
  generation: number,
  evaluations: number,
  pop: readonly EvaluatedIndividual<TMetrics>[],
  objectives: readonly ParetoObjectiveSpec<TMetrics>[],
): ParetoGenerationSummary {
  const frontier = pop.filter((item) => item.rank === 0);
  const bestObjectives: Record<string, number> = {};
  for (let m = 0; m < objectives.length; m += 1) {
    bestObjectives[objectives[m]!.name] = Math.max(...pop.map((item) => item.objectives[m]!));
  }
  return { generation, evaluations, frontierSize: frontier.length, bestObjectives };
}

function toPublicPoint<TMetrics>(item: EvaluatedIndividual<TMetrics>): ParetoPoint<TMetrics> {
  return {
    params: Object.freeze({ ...item.params }),
    metrics: item.metrics,
    objectives: Object.freeze([...item.objectives]),
    rank: item.rank,
    crowdingDistance: item.crowdingDistance,
  };
}

const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);

function normal01(rng: () => number): number {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function kdeBandwidth(values: readonly number[]): number {
  const n = values.length;
  if (n < 2) return 0.25;
  let mean = 0;
  for (const v of values) mean += v;
  mean /= n;
  let variance = 0;
  for (const v of values) {
    const d = v - mean;
    variance += d * d;
  }
  const std = Math.sqrt(variance / n);
  if (!(std > 1e-6)) return 0.25;
  return Math.min(0.35, Math.max(0.05, 1.06 * std * Math.pow(n, -0.2)));
}

function kdeLogDensity(x: number, samples: readonly number[], bw: number): number {
  const norm = INV_SQRT_2PI / bw;
  let sum = 1; // uniform prior component prevents underflow in unexplored regions
  for (const s of samples) {
    const z = (x - s) / bw;
    sum += norm * Math.exp(-0.5 * z * z);
  }
  return Math.log(Math.max(sum / (samples.length + 1), 1e-18));
}

function splitMotpePop<TMetrics>(
  observed: readonly EvaluatedIndividual<TMetrics>[],
  gamma: number,
  objCount: number,
): { good: EvaluatedIndividual<TMetrics>[]; bad: EvaluatedIndividual<TMetrics>[] } {
  const cloned = observed.map((item) => ({ ...item }));
  const fronts = assignParetoRanks(cloned);
  assignCrowdingDistances(cloned, fronts, objCount);
  cloned.sort((a, b) => a.rank - b.rank || b.crowdingDistance - a.crowdingDistance);
  const k = Math.min(cloned.length - 1, Math.max(2, Math.ceil(cloned.length * gamma)));
  return { good: cloned.slice(0, k), bad: cloned.slice(k) };
}

function buildDimStats<TMetrics>(
  items: readonly EvaluatedIndividual<TMetrics>[],
  dims: number,
): { samples: number[][]; bw: number[] } {
  const samples = Array.from({ length: dims }, (_, d) => items.map((item) => item.unit[d]!));
  const bw = samples.map((col) => kdeBandwidth(col));
  return { samples, bw };
}

function sampleMotpeCandidate(
  goodUnits: readonly (readonly number[])[],
  dims: number,
  goodBw: readonly number[],
  rng: () => number,
): number[] {
  if (rng() < 0.1) return Array.from({ length: dims }, () => rng());
  const anchor = goodUnits[Math.floor(rng() * goodUnits.length)]!;
  return anchor.map((val, d) => clamp01(val + goodBw[d]! * normal01(rng)));
}

function scoreMotpeCandidate(
  unit: readonly number[],
  goodStats: { samples: number[][]; bw: number[] },
  badStats: { samples: number[][]; bw: number[] },
): number {
  let score = 0;
  for (let d = 0; d < unit.length; d += 1) {
    const x = unit[d]!;
    score +=
      kdeLogDensity(x, goodStats.samples[d]!, goodStats.bw[d]!) -
      kdeLogDensity(x, badStats.samples[d]!, badStats.bw[d]!);
  }
  return score;
}

function pickNextMotpeUnit(
  goodUnits: readonly (readonly number[])[],
  dims: number,
  goodStats: { samples: number[][]; bw: number[] },
  badStats: { samples: number[][]; bw: number[] },
  numCandidates: number,
  unavailable: ReadonlySet<string>,
  specs: readonly ParetoParameterSpec[],
  rng: () => number,
): { unit: number[]; key: string } {
  let bestFresh: { unit: number[]; key: string; score: number } | undefined;
  let bestAny: { unit: number[]; key: string; score: number } | undefined;
  for (let i = 0; i < numCandidates; i += 1) {
    const unit = sampleMotpeCandidate(goodUnits, dims, goodStats.bw, rng);
    const { key } = decodeParams(unit, specs);
    const score = scoreMotpeCandidate(unit, goodStats, badStats);
    if (!bestAny || score > bestAny.score) bestAny = { unit, key, score };
    if (!unavailable.has(key) && (!bestFresh || score > bestFresh.score)) {
      bestFresh = { unit, key, score };
    }
  }
  const chosen = bestFresh ?? bestAny!;
  return { unit: chosen.unit, key: chosen.key };
}

function proposeMotpeBatch<TMetrics>(
  observed: readonly EvaluatedIndividual<TMetrics>[],
  popSize: number,
  objCount: number,
  gamma: number,
  numCandidates: number,
  seenKeys: ReadonlySet<string>,
  specs: readonly ParetoParameterSpec[],
  rng: () => number,
): number[][] {
  const dims = specs.length;
  const { good, bad } = splitMotpePop(observed, gamma, objCount);
  const goodStats = buildDimStats(good, dims);
  const badStats = buildDimStats(bad, dims);
  const goodUnits = good.map((item) => item.unit);
  const unavailable = new Set(seenKeys);
  const batch: number[][] = [];
  for (let slot = 0; slot < popSize; slot += 1) {
    const next = pickNextMotpeUnit(
      goodUnits,
      dims,
      goodStats,
      badStats,
      numCandidates,
      unavailable,
      specs,
      rng,
    );
    unavailable.add(next.key);
    batch.push(next.unit);
  }
  return batch;
}

function proposeNsga2Batch<TMetrics>(
  population: readonly EvaluatedIndividual<TMetrics>[],
  popSize: number,
  crossoverRate: number,
  mutationRate: number,
  sbxEta: number,
  mutationEta: number,
  rng: () => number,
): number[][] {
  const offspringUnits: number[][] = [];
  while (offspringUnits.length < popSize) {
    const p1 = tournamentPick(population, rng);
    const p2 = tournamentPick(population, rng);
    const [c1, c2] = sbxPair(p1.unit, p2.unit, sbxEta, crossoverRate, rng);
    offspringUnits.push(mutateUnit(c1, mutationEta, mutationRate, rng));
    if (offspringUnits.length < popSize) {
      offspringUnits.push(mutateUnit(c2, mutationEta, mutationRate, rng));
    }
  }
  return offspringUnits;
}

function appendUniqueObserved<TMetrics>(
  observed: EvaluatedIndividual<TMetrics>[],
  observedKeys: Set<string>,
  batch: readonly EvaluatedIndividual<TMetrics>[],
): void {
  for (const item of batch) {
    if (observedKeys.has(item.key)) continue;
    observedKeys.add(item.key);
    observed.push(item);
  }
}

function evaluateObjectives<TMetrics>(
  metrics: TMetrics,
  objectives: readonly ParetoObjectiveSpec<TMetrics>[],
): number[] {
  return objectives.map((obj) => {
    const score = obj.value(metrics);
    if (!Number.isFinite(score)) {
      throw new RangeError(`Non-finite objective '${obj.name}' value: ${String(score)}`);
    }
    return score;
  });
}

/**
 * Multi-objective optimizer supporting `"auto"` (budget-driven default: MOTPE when
 * `populationSize * (generations + 1) <= AUTO_MOTPE_MAX_BUDGET`, else NSGA-II),
 * explicit `"motpe"`, and explicit `"nsga2"` over continuous, integer, or log-scaled parameters.
 */
export async function runParetoSearch<TMetrics>(
  options: ParetoSearchOptions<TMetrics>,
): Promise<ParetoSearchResult<TMetrics>> {
  validateSpec(options);
  const motpeGamma = options.motpeGamma ?? 0.25;
  const motpeCandidates = options.motpeCandidates ?? 24;
  const popSize = options.populationSize ?? 24;
  const generations = options.generations ?? 16;
  const strategy = resolveParetoSearchStrategy(options.strategy, popSize, generations);
  const crossoverRate = options.crossoverRate ?? 0.9;
  const mutationRate = options.mutationRate ?? 1 / options.parameters.length;
  const sbxEta = options.sbxEta ?? 12;
  const mutationEta = options.mutationEta ?? 16;
  const rng = mulberry32(options.seed ?? 0x5eed1234);

  const cache = new Map<
    string,
    { params: Record<string, number>; metrics: TMetrics; objectives: number[] }
  >();
  const evaluateUnit = async (unit: readonly number[]): Promise<EvaluatedIndividual<TMetrics>> => {
    const { params, key } = decodeParams(unit, options.parameters);
    let entry = cache.get(key);
    if (!entry) {
      const metrics = await options.evaluate({ ...params });
      const objectives = evaluateObjectives(metrics, options.objectives);
      entry = { params, metrics, objectives };
      cache.set(key, entry);
    }
    return {
      unit,
      key,
      params: entry.params,
      metrics: entry.metrics,
      objectives: entry.objectives,
      rank: 0,
      crowdingDistance: 0,
    };
  };

  const evaluateBatch = (units: readonly (readonly number[])[]) =>
    Promise.all(units.map(evaluateUnit));
  const initialUnits = sampleInitialUnits(
    popSize,
    options.parameters,
    rng,
    options.initialCandidates,
  );
  const initialEval = await evaluateBatch(initialUnits);
  const observed: EvaluatedIndividual<TMetrics>[] = [];
  const observedKeys = new Set<string>();
  appendUniqueObserved(observed, observedKeys, initialEval);
  let population = sortAndTrim(initialEval, popSize, options.objectives.length);
  const history: ParetoGenerationSummary[] = [];

  for (let gen = 1; gen <= generations; gen += 1) {
    const offspringUnits =
      strategy === "motpe" && observed.length >= 4
        ? proposeMotpeBatch(
            observed,
            popSize,
            options.objectives.length,
            motpeGamma,
            motpeCandidates,
            observedKeys,
            options.parameters,
            rng,
          )
        : proposeNsga2Batch(
            population,
            popSize,
            crossoverRate,
            mutationRate,
            sbxEta,
            mutationEta,
            rng,
          );
    const offspring = await evaluateBatch(offspringUnits);
    appendUniqueObserved(observed, observedKeys, offspring);
    population = sortAndTrim([...population, ...offspring], popSize, options.objectives.length);
    const summary = summarizeGeneration(gen, cache.size, population, options.objectives);
    history.push(summary);
    options.onGeneration?.(summary);
  }

  const publicPop = population.map(toPublicPoint);
  const frontier = publicPop
    .filter((item) => item.rank === 0)
    .sort((a, b) => b.objectives[0]! - a.objectives[0]!);
  return { strategy, frontier, population: publicPop, history, evaluations: cache.size };
}

function selectPromotedPoints<TMetrics>(
  frontier: readonly ParetoPoint<TMetrics>[],
  maxFullEvaluations: number | undefined,
): readonly ParetoPoint<TMetrics>[] {
  if (maxFullEvaluations === undefined || frontier.length <= maxFullEvaluations) return frontier;
  return [...frontier]
    .sort((a, b) => b.crowdingDistance - a.crowdingDistance)
    .slice(0, maxFullEvaluations);
}

/**
 * Two-stage multi-fidelity Pareto search:
 * Stage 1 screens broadly with `evaluateScreen` (defaulting to MOTPE for low budgets);
 * Stage 2 promotes the rank-0 screening frontier (optionally capped by `maxFullEvaluations`)
 * to `evaluateFull` and computes the final non-dominated frontier on full metrics.
 */
export async function runTwoStageParetoSearch<TScreenMetrics, TFullMetrics>(
  options: TwoStageParetoSearchOptions<TScreenMetrics, TFullMetrics>,
): Promise<TwoStageParetoSearchResult<TScreenMetrics, TFullMetrics>> {
  const maxFull = options.maxFullEvaluations;
  if (maxFull !== undefined && (!Number.isInteger(maxFull) || maxFull < 1)) {
    throw new RangeError("maxFullEvaluations must be an integer >= 1");
  }
  const screen = await runParetoSearch({
    parameters: options.parameters,
    objectives: options.screenObjectives,
    evaluate: options.evaluateScreen,
    strategy: options.strategy ?? "auto",
    motpeGamma: options.motpeGamma,
    motpeCandidates: options.motpeCandidates,
    populationSize: options.screenPopulationSize,
    generations: options.screenGenerations,
    seed: options.seed,
    initialCandidates: options.initialCandidates,
    onGeneration: options.onScreenGeneration,
  });
  const toPromote = selectPromotedPoints(screen.frontier, maxFull);
  const fullItems: EvaluatedIndividual<TFullMetrics>[] = await Promise.all(
    toPromote.map(async (point) => {
      const unit = encodeCandidate(point.params, options.parameters);
      const { params, key } = decodeParams(unit, options.parameters);
      const metrics = await options.evaluateFull({ ...params });
      const objectives = evaluateObjectives(metrics, options.fullObjectives);
      return { unit, key, params, metrics, objectives, rank: 0, crowdingDistance: 0 };
    }),
  );
  const fronts = assignParetoRanks(fullItems);
  assignCrowdingDistances(fullItems, fronts, options.fullObjectives.length);
  fullItems.sort((a, b) => a.rank - b.rank || b.crowdingDistance - a.crowdingDistance);
  const promoted = fullItems.map(toPublicPoint);
  const frontier = promoted
    .filter((item) => item.rank === 0)
    .sort((a, b) => b.objectives[0]! - a.objectives[0]!);
  return {
    screen,
    promoted,
    frontier,
    evaluations: { screen: screen.evaluations, full: promoted.length },
  };
}
