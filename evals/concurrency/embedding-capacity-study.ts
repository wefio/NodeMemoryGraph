import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { mean, percentileNearestRank } from "../../scripts/lib/stats.ts";
import { seededRandom } from "../../tests/helpers/boundaries.ts";
import { beijingCases } from "./embedding-beijing.ts";
import { scenarios, simulate, simulatePair, type Scenario } from "./embedding-sim.ts";

const cases = [...scenarios, ...beijingCases];
type Arm = "adaptive" | "passive" | "estimated" | "mixed";
type PhaseRow = ReturnType<typeof simulate>[number];

function run(scenario: Scenario, arm: Arm, seed: number) {
  const mode = arm === "mixed" ? "estimated" : arm;
  const config = { scenario, mode, cap: 24, seed };
  if (scenario === "bj-race") return simulatePair(config, arm === "mixed" ? "adaptive" : mode);
  return simulate(config);
}

// A race row spans two clients at the same time. Other rows span consecutive phases.
function measure(rows: readonly PhaseRow[], full: boolean) {
  const head = rows[0]!;
  const race = head.scenario === "bj-race";
  const sum = (f: (r: PhaseRow) => number) => rows.reduce((n, r) => n + f(r), 0);
  const seconds = race ? head.seconds : sum((r) => r.seconds);
  const tries = sum((r) => r.tries);
  const issued = sum((r) => r.attemptedTokens);
  const rate = sum((r) => r.docs) / seconds;
  const requestBudget = race ? seconds * 30 : sum((r) => r.requestBudget);
  const tokenBudget = race ? seconds * 20000 : sum((r) => r.tokenBudget);
  const qP95 = Math.max(...rows.map((r) => (full ? r.fullQP95 : r.qP95)));
  const perSecond = (k: "meanRps" | "meanTps" | "rpsMae" | "tpsMae") =>
    rows.some((r) => r[k] === null) ? null : sum((r) => r[k]! * r.seconds) / sum((r) => r.seconds);
  return {
    docsSec: rate,
    qP95,
    utilPct:
      100 * Math.max(sum((r) => r.ok) / requestBudget, sum((r) => r.acceptedTokens) / tokenBudget),
    pct429: (100 * sum((r) => r.rejects)) / tries,
    tries,
    rejects: sum((r) => r.rejects),
    issued,
    failures: sum((r) => r.failedItems),
    failedQueries: sum((r) => r.failedQueries),
    probes: sum((r) => r.probes),
    probe429: sum((r) => r.probe429),
    probePct: (100 * sum((r) => r.probes)) / tries,
    probeTokenPct: (100 * sum((r) => r.probeTokens)) / issued,
    learnedPct: (100 * sum((r) => r.learnedSeconds)) / sum((r) => r.seconds),
    meanRps: perSecond("meanRps"),
    meanTps: perSecond("meanTps"),
    rpsMae: perSecond("rpsMae"),
    tpsMae: perSecond("tpsMae"),
    firstDocsSec: race ? head.docs / seconds : null,
    slowerDocsSec: race ? Math.min(...rows.map((r) => r.docs)) / seconds : null,
    jain: race ? rate ** 2 / (2 * sum((r) => (r.docs / seconds) ** 2)) : null,
  };
}
type Measurement = ReturnType<typeof measure>;

function summarize(series: Measurement[]) {
  const keys = Object.keys(series[0]!) as (keyof Measurement)[];
  return Object.fromEntries(
    keys.map((k) => [k, series[0]![k] === null ? null : mean(series.map((v) => v[k]!))]),
  );
}

// Percentile bootstrap of seed-paired mean differences. No resampling of individual RPCs.
function interval(values: number[]) {
  const random = seededRandom(0x61721);
  const draws = Array.from({ length: 2000 }, () => {
    let sum = 0;
    for (let i = 0; i < values.length; i++) sum += values[Math.floor(random() * values.length)]!;
    return sum / values.length;
  });
  return {
    delta: mean(values),
    lo: percentileNearestRank(draws, 0.025),
    hi: percentileNearestRank(draws, 0.975),
    higher: values.filter((v) => v > 0).length,
    lower: values.filter((v) => v < 0).length,
  };
}

function compare(a: Measurement[], b: Measurement[]) {
  const diff = (k: "docsSec" | "qP95" | "pct429" | "rejects" | "tries") =>
    interval(a.map((v, i) => v[k] - b[i]![k]));
  return {
    docsSec: diff("docsSec"),
    qP95: diff("qP95"),
    pct429: diff("pct429"),
    rejects: diff("rejects"),
    tries: diff("tries"),
  };
}

export function study(scenario: Scenario, seeds: number[]) {
  assert.ok(seeds.length, "Expected paired seeds");
  const collect = (arm: Arm) => seeds.map((seed) => run(scenario, arm, seed));
  const race = scenario === "bj-race";
  const raw = {
    adaptive: collect("adaptive"),
    passive: collect("passive"),
    estimated: collect("estimated"),
    mixed: race ? collect("mixed") : undefined,
  };
  const first = raw.adaptive[0]!;
  const windows = [
    "all",
    ...(race || first.length === 1 ? [] : first.map((r) => String(r.fromSec))),
  ];
  const results = windows.map((window, i) => {
    const read = (rows: readonly PhaseRow[]) => measure(i === 0 ? rows : [rows[i - 1]!], i === 0);
    const baseline = raw.adaptive.map(read);
    const passive = raw.passive.map(read);
    const estimated = raw.estimated.map(read);
    const mixed = raw.mixed?.map(read);
    return {
      scenario,
      window,
      adaptive: summarize(baseline),
      passive: summarize(passive),
      estimated: summarize(estimated),
      mixed: mixed && summarize(mixed),
      vsLocal: compare(estimated, baseline),
      vsPassive: compare(estimated, passive),
      mixedVsLocal: mixed && compare(mixed, baseline),
    };
  });
  return { scenario, results, raw };
}

function main() {
  const { values } = parseArgs({
    options: {
      seed: { type: "string", default: "1001" },
      seeds: { type: "string", default: "32" },
      scenario: { type: "string" },
      json: { type: "boolean" },
    },
  });
  const start = Number(values.seed);
  const count = Number(values.seeds);
  assert.ok(Number.isSafeInteger(count) && count > 0 && count <= 1024, "Expected --seeds 1..1024");
  assert.ok(
    values.seed?.trim() && Number.isSafeInteger(start) && start >= 0 && start + count <= 2 ** 32,
    "Invalid seed range",
  );
  const chosen = cases.filter((s) => values.scenario === undefined || values.scenario === s);
  assert.ok(chosen.length, `Expected --scenario ${cases.join("|")}`);
  const seeds = Array.from({ length: count }, (_, i) => start + i);
  const reports = chosen.map((s) => study(s, seeds));
  const meta = {
    input: "synthetic/text-embedding-v4",
    at: new Date().toISOString(),
    scenarios: reports.length,
    windows: reports.reduce((n, r) => n + r.results.length, 0),
    cap: 24,
    p95Unit: "ms",
    comparison: "paired mean changes, 95% percentile intervals over 2,000 seed resamples",
  };
  if (values.json) return console.log(JSON.stringify({ meta, seeds, reports }));
  console.log(meta);
  console.log(
    `Paired seeds ${start}..${seeds.at(-1)}. Mean of per-run P95 (ms), worst client for a race.`,
  );
  console.table(
    reports.flatMap((r) =>
      r.results.flatMap((row) =>
        (["adaptive", "passive", "estimated", "mixed"] as const).flatMap((arm) => {
          const v = row[arm];
          if (!v) return [];
          const keys = [
            "docsSec",
            "utilPct",
            "qP95",
            "pct429",
            "probes",
            "probe429",
            "probePct",
            "probeTokenPct",
            "failures",
            "rpsMae",
            "tpsMae",
            "jain",
          ];
          const metrics = Object.fromEntries(keys.map((k) => [k, v[k]?.toFixed(3) ?? "—"]));
          return [{ scenario: r.scenario, window: row.window, arm, ...metrics }];
        }),
      ),
    ),
  );
}

if (import.meta.main) main();
