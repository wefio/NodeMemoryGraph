import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { normalize } from "../../src/core/memory-normalization.ts";
import { extractAssociativeNodeMeta } from "../../src/core/memory/associative-activation.ts";
import type { MemoryEngine } from "../../src/core/memory/engine.ts";
import type { MemorySearchResult } from "../../src/core/types.ts";
import { renderSearchHeaders } from "../../src/integration/search-tool.ts";
import { removeTempDirectory } from "../../tests/helpers/temp-directory.ts";
import { writeJsonAtomic } from "../../scripts/lib/fs.ts";
import { requirePositiveInteger } from "../../scripts/lib/numbers.ts";
import { mean, percentileNearestRank } from "../../scripts/lib/stats.ts";
import { buildExplorationCases, type ExplorationCase } from "./evidence-expansion-worlds.ts";
import {
  ABLATIONS,
  BUDGET,
  Exploration,
  evidenceLocator,
  freezePrimary,
  intervention,
  primaryFingerprint,
  type Ablation,
  type FrozenPrimary,
} from "./evidence-expansion.ts";
import {
  ACTIONS,
  actionMask,
  fitPolicyTree,
  predictAction,
  type Action,
  type PolicyTree,
  type TrainingState,
} from "./policy-tree.ts";
import {
  createDeterministicDomainWorld,
  HELDOUT_DOMAINS,
  simulateBoundedAgent,
  TRAIN_DOMAINS,
  type BuiltDomainWorld,
} from "./worlds.ts";

const FIXTURE = "adaptive-association-v1";
const ARMS = ["primary", "one_hop", "fixed_cascade", "learned"] as const;
type Arm = (typeof ARMS)[number];
type Models = ReadonlyMap<string, PolicyTree>;
export const REWARD = {
  success: 100000,
  newGold: 10000,
  read: -3000,
  discovery: -1500,
  topology: -2500,
  char: -2,
};

function applicable(query: string) {
  const corpus = normalize(query);
  return ({ memory }: MemorySearchResult) => {
    const guard = memory.markers.find(({ kind }) => kind === "eval_applicability");
    if (!guard) return true;
    const phrase = guard.attributes?.queryPhrase;
    assert.ok(typeof phrase === "string" && normalize(phrase));
    return corpus.includes(normalize(phrase));
  };
}

function candidates(state: Exploration) {
  const corpus = normalize(state.activationContext());
  const matches = (phrase: string) => corpus.includes(normalize(phrase));
  return [...state.candidates.values()].map((hit) => {
    const { requireAllTriggers, excludeTriggers } = extractAssociativeNodeMeta(
      hit.memory,
      hit.node,
    );
    return {
      hit,
      guards: requireAllTriggers.length,
      eligible: requireAllTriggers.every(matches) && !excludeTriggers.some(matches),
    };
  });
}

function readState(state: Exploration, propagated: boolean) {
  const all = candidates(state);
  const pending = all.filter(({ hit }) => state.pending(hit.memory.id));
  const admissible = pending.filter(({ eligible }) => eligible);
  const neighbor = admissible.find(({ guards }) => guards === 0)?.hit;
  const latest = [...state.opened.values()].at(-1);
  const locator = Boolean(latest && evidenceLocator(latest));
  const convergent = admissible.filter(({ guards }) => guards > 1).length;
  const legal: Action[] = ["stop"];
  if (state.canRead()) {
    if (neighbor) legal.push("neighbor");
    if (!propagated && (admissible.length > 0 || state.canDiscover())) legal.push("propagate");
    if (latest && state.canDiscover() && (locator || !state.explored.has(latest.memory.id))) {
      legal.push("follow");
    }
  }
  return {
    legal,
    neighbor,
    latest,
    expansionSeeds: all.filter(({ eligible }) => eligible).map(({ hit }) => hit.memory.id),
    features: {
      pending: pending.length,
      admissible: admissible.length,
      convergent,
      locator: Number(locator),
      remainingReads: BUDGET.exactReads - state.opened.size,
      remainingDiscovery: BUDGET.discoveryCalls - state.discoveryCalls,
      seedCount: state.seeds.length,
      seedProcedures: state.seeds.filter(({ node }) => node.kind === "procedure").length,
      neighborScore: neighbor?.combinedScore ?? 0,
    },
  };
}

type Observation = ReturnType<typeof readState>;

async function propagate(state: Exploration, view: Observation) {
  for (const id of view.expansionSeeds) await state.expand(id);
  const admissible = new Map(
    candidates(state)
      .filter(({ eligible }) => eligible)
      .map(({ hit, guards }) => [hit.memory.id, guards]),
  );
  const ranked = await state.activeCandidates();
  return (
    ranked.find((id) => (admissible.get(id) ?? 0) > 0) ?? ranked.find((id) => admissible.has(id))
  );
}

async function follow(state: Exploration, latest: MemorySearchResult) {
  const existing = new Set(state.candidates.keys());
  await state.follow(latest);
  return candidates(state).find(({ hit, eligible }) => eligible && !existing.has(hit.memory.id))
    ?.hit.memory.id;
}

async function apply(action: Exclude<Action, "stop">, state: Exploration, view: Observation) {
  const id =
    action === "neighbor"
      ? view.neighbor!.memory.id
      : action === "propagate"
        ? await propagate(state, view)
        : await follow(state, view.latest!);
  if (id) await state.read(id);
  return Boolean(id);
}

function fixedAction({ legal, features }: Observation, arm: Arm): Action {
  if (arm === "primary") return "stop";
  if (arm === "one_hop") return legal.includes("neighbor") ? "neighbor" : "stop";
  if (features.locator && legal.includes("follow")) return "follow";
  if (features.convergent && legal.includes("propagate")) return "propagate";
  return legal.find((action) => action !== "stop") ?? "stop";
}

function score(state: Exploration, fixture: ExplorationCase, primary: FrozenPrimary) {
  const ids = state.disclosed.map(({ memory }) => memory.id);
  const gold = ids.filter((id) => fixture.task.requiredIds.includes(id));
  const outcome = simulateBoundedAgent(
    [...primary.page.results, ...state.disclosed],
    fixture.task,
    false,
  );
  const utility =
    outcome.firstTrySuccess * REWARD.success +
    gold.length * REWARD.newGold +
    state.opened.size * REWARD.read +
    state.discoveryCalls * REWARD.discovery +
    state.topologyReads * REWARD.topology +
    state.evidenceChars * REWARD.char;
  return { ids, gold, outcome, utility };
}

async function collectTraining(
  state: Exploration,
  fixture: ExplorationCase,
  primary: FrozenPrimary,
  rows: Map<string, TrainingState[]>,
  propagated = false,
): Promise<number> {
  const view = readState(state, propagated);
  const values: TrainingState["values"] = { stop: score(state, fixture, primary).utility };
  for (const action of view.legal) {
    if (action === "stop") continue;
    const branch = state.fork(primary);
    const advanced = await apply(action, branch, view);
    values[action] = advanced
      ? await collectTraining(branch, fixture, primary, rows, propagated || action === "propagate")
      : score(branch, fixture, primary).utility;
  }
  if (view.legal.length > 1) {
    const mask = actionMask(view.legal);
    const group = rows.get(mask) ?? [];
    // Remove the score already earned at the fork so labels reflect only future gains and cost.
    const future = Object.fromEntries(
      Object.entries(values).map(([action, value]) => [action, value - values.stop]),
    );
    group.push({ features: view.features, values: { ...future, stop: 0 } });
    rows.set(mask, group);
  }
  return Math.max(values.stop, ...Object.values(values));
}

function decision(view: Observation, arm: Arm, models: Models): Action {
  if (arm !== "learned") return fixedAction(view, arm);
  const model = models.get(actionMask(view.legal));
  return model
    ? predictAction(model, view.features, view.legal)
    : fixedAction(view, "fixed_cascade");
}

function initialize(
  engine: MemoryEngine,
  fixture: ExplorationCase,
  primary: FrozenPrimary,
  ablation: Ablation,
) {
  return new Exploration(
    engine,
    fixture.scope,
    fixture.task.query,
    primary,
    intervention(fixture, ablation),
    applicable(fixture.task.query),
  );
}

async function trial(
  engine: MemoryEngine,
  fixture: ExplorationCase,
  primary: FrozenPrimary,
  arm: Arm,
  ablation: Ablation,
  repeat: number,
  models: Models,
) {
  const start = performance.now();
  const state = initialize(engine, fixture, primary, ablation);
  const actions: Action[] = [];
  if (arm !== "primary") await state.initialHop();
  while (arm !== "primary") {
    const view = readState(state, actions.includes("propagate"));
    const action = decision(view, arm, models);
    assert.ok(view.legal.includes(action));
    actions.push(action);
    if (action === "stop" || !(await apply(action, state, view))) break;
  }
  const extraMs = arm === "primary" ? 0 : performance.now() - start;
  assert.equal(
    primaryFingerprint(primary.page, renderSearchHeaders(primary.page)),
    primary.fingerprint,
  );
  assert.ok(state.opened.size <= BUDGET.exactReads);
  assert.ok(state.discoveryCalls <= BUDGET.discoveryCalls);
  assert.ok(state.evidenceChars <= BUDGET.supplementChars);
  assert.ok(state.candidates.size <= BUDGET.candidateNodes);
  assert.ok(state.disclosed.length <= BUDGET.supplementRecords);
  const { ids, gold, outcome, utility } = score(state, fixture, primary);
  return {
    taskId: fixture.task.taskId,
    domain: fixture.task.domain,
    suite: fixture.suite,
    archetype: fixture.control ?? fixture.task.archetype,
    arm,
    ablation,
    repeat,
    actions,
    primaryFingerprint: primary.fingerprint,
    primaryIds: primary.ids,
    excludedPrimaryIds: primary.excludedIds,
    supplementalIds: ids,
    goldIds: gold,
    diagnosis: outcome.firstTrySuccess,
    forbidden: outcome.supersededLeak,
    utility,
    reachedD: fixture.chain ? ids.includes(fixture.chain.d) : null,
    reads: state.opened.size,
    discovery: state.discoveryCalls,
    topology: state.topologyReads,
    chars: state.evidenceChars,
    extraMs,
    totalMs: primary.latencyMs + extraMs,
    trace: state.traces,
  };
}

type Trial = Awaited<ReturnType<typeof trial>>;

async function policyCases(world: BuiltDomainWorld, index: number) {
  const fixtures: ExplorationCase[] = await buildExplorationCases(world, index);
  const versions = fixtures.find(({ task }) => task.archetype === "stale_supersession")!;
  const control = (
    name: NonNullable<ExplorationCase["control"]>,
    query: string,
    required: string,
  ): ExplorationCase => ({
    ...versions,
    control: name,
    task: {
      ...versions.task,
      taskId: `${world.domain}:${name}`,
      query,
      requiredIds: [required],
      forbiddenIds: [world.ids.staleProc],
    },
  });
  return [
    ...fixtures,
    control(
      "direct_control",
      `updated drain sequence replaces restart for queue saturation ${world.domain}`,
      world.ids.activeProc,
    ),
    control("exception_control", `${versions.task.query} approved bypass`, world.ids.exceptionTrap),
  ];
}

async function withCases(
  domains: readonly string[],
  visit: (engine: MemoryEngine, fixture: ExplorationCase, primary: FrozenPrimary) => Promise<void>,
) {
  for (const [index, domain] of domains.entries()) {
    const world = await createDeterministicDomainWorld(domain, FIXTURE, {
      conditionExceptions: true,
    });
    try {
      for (const fixture of await policyCases(world, index)) {
        const primary = await freezePrimary(world.engine, fixture, applicable(fixture.task.query));
        await visit(world.engine, fixture, primary);
      }
    } finally {
      await world.backend.close();
      removeTempDirectory(world.dir);
    }
  }
}

async function validateCases(domains: readonly string[], repeats: number, models: Models) {
  const cases: ExplorationCase[] = [];
  const trials: Trial[] = [];
  await withCases(domains, async (engine, fixture, primary) => {
    cases.push(fixture);
    for (const ablation of fixture.chain ? ABLATIONS : (["full"] as const)) {
      for (let repeat = 0; repeat < repeats; repeat += 1) {
        for (let offset = 0; offset < ARMS.length; offset += 1) {
          const arm = ARMS[(repeat + offset) % ARMS.length]!;
          trials.push(await trial(engine, fixture, primary, arm, ablation, repeat, models));
        }
      }
    }
  });
  assert.equal(cases.length, domains.length * 10);
  assert.equal(trials.length, domains.length * (8 + 2 * ABLATIONS.length) * ARMS.length * repeats);
  return { cases, trials };
}

function summarize(rows: readonly Trial[]) {
  const quality = rows.filter(({ repeat }) => repeat === 0);
  return {
    tasks: quality.length,
    timingSamples: rows.length,
    diagnosis: quality.reduce((sum, row) => sum + row.diagnosis, 0),
    forbidden: quality.reduce((sum, row) => sum + row.forbidden, 0),
    reachedD: quality.filter((row) => row.reachedD).length,
    addedGold: mean(quality.map(({ goldIds }) => goldIds.length)),
    meanReads: mean(quality.map(({ reads }) => reads)),
    meanDiscoveries: mean(quality.map(({ discovery }) => discovery)),
    meanUtility: mean(quality.map(({ utility }) => utility)) / REWARD.success,
    p50ExtraMs: percentileNearestRank(
      rows.map(({ extraMs }) => extraMs),
      0.5,
    ),
    p95ExtraMs: percentileNearestRank(
      rows.map(({ extraMs }) => extraMs),
      0.95,
    ),
    p95TotalMs: percentileNearestRank(
      rows.map(({ totalMs }) => totalMs),
      0.95,
    ),
    actions: Object.fromEntries(
      ACTIONS.map((a) => [a, quality.filter(({ actions }) => actions.includes(a)).length]),
    ),
  };
}

function group(trials: readonly Trial[]) {
  const strata = new Map<string, Trial[]>();
  const add = (name: string, row: Trial) => {
    const rows = strata.get(name) ?? [];
    rows.push(row);
    strata.set(name, rows);
  };
  for (const row of trials) {
    const { suite, archetype, ablation, arm } = row;
    add(`${suite === "heldout" ? archetype : suite}/${ablation}/${arm}`, row);
    if (suite === "heldout" && !archetype.endsWith("_control")) add(`operational/full/${arm}`, row);
  }
  return Object.fromEntries([...strata].map(([name, rows]) => [name, summarize(rows)]));
}

export async function runAdaptivePolicy(options: {
  trainDomains: number;
  heldoutDomains: number;
  repeats: number;
}) {
  const trainDomains: readonly string[] = TRAIN_DOMAINS.slice(0, options.trainDomains);
  const heldoutDomains: readonly string[] = HELDOUT_DOMAINS.slice(0, options.heldoutDomains);
  assert.ok(trainDomains.length > 0 && trainDomains.length === options.trainDomains);
  assert.ok(heldoutDomains.length > 0 && heldoutDomains.length === options.heldoutDomains);
  assert.ok(heldoutDomains.every((domain) => !trainDomains.includes(domain)));
  assert.ok(Number.isInteger(options.repeats) && options.repeats > 0);
  const states = new Map<string, TrainingState[]>();
  await withCases(trainDomains, async (engine, fixture, primary) => {
    const state = initialize(engine, fixture, primary, "full");
    await state.initialHop();
    await collectTraining(state, fixture, primary, states);
  });
  const models = new Map([...states].map(([mask, rows]) => [mask, fitPolicyTree(rows)]));
  assert.ok(models.size > 0);
  const { cases, trials } = await validateCases(heldoutDomains, options.repeats, models);
  return {
    generatedAt: new Date().toISOString(),
    revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    dirty: execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim() !== "",
    fixture: FIXTURE,
    trainDomains,
    heldoutDomains,
    budget: BUDGET,
    reward: REWARD,
    llmCalls: 0,
    repeats: options.repeats,
    trainingStates: Object.fromEntries([...states].map(([mask, rows]) => [mask, rows.length])),
    models: Object.fromEntries(models),
    byTask: group(trials),
    cases,
    trials,
  };
}

type Report = Awaited<ReturnType<typeof runAdaptivePolicy>>;

function summary(report: Report) {
  return [
    "# Adaptive associative retrieval in held-out synthetic domains",
    "",
    `${report.trainDomains.length} training domains, ${report.heldoutDomains.length} held-out domains, ${report.repeats} timed repeats. Diagnosis counts full labeled evidence without forbidden evidence. The timer starts at the frozen primary.`,
    "",
    "| Task / intervention / arm | Diagnosis | D reached | Added gold / task | Reads | Discoveries | Added p50 ms | Added p95 ms |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...Object.entries(report.byTask).map(
      ([name, row]) =>
        `| ${name} | ${row.diagnosis}/${row.tasks} | ${row.reachedD} | ${row.addedGold.toFixed(2)} | ${row.meanReads.toFixed(2)} | ${row.meanDiscoveries.toFixed(2)} | ${row.p50ExtraMs.toFixed(2)} | ${row.p95ExtraMs.toFixed(2)} |`,
    ),
    "",
    "[Raw report with training tree, paired cases and traces](report.json)",
    "",
  ].join("\n");
}

async function main() {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      train: { type: "string" },
      heldout: { type: "string" },
      repeats: { type: "string" },
    },
  });
  if (!values.out)
    throw new Error(
      "Usage: adaptive-policy.ts --out <directory> [--train N] [--heldout N] [--repeats N]",
    );
  const out = resolve(values.out);
  const report = await runAdaptivePolicy({
    trainDomains: requirePositiveInteger(values.train ?? TRAIN_DOMAINS.length, "train"),
    heldoutDomains: requirePositiveInteger(values.heldout ?? HELDOUT_DOMAINS.length, "heldout"),
    repeats: requirePositiveInteger(values.repeats ?? 5, "repeats"),
  });
  mkdirSync(out, { recursive: true });
  writeJsonAtomic(join(out, "report.json"), report);
  writeFileSync(join(out, "summary.md"), summary(report), "utf8");
  console.log(
    `Wrote ${report.cases.length} held-out cases and ${report.trials.length} trials to ${out}`,
  );
}

if (import.meta.main) await main();
