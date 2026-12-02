import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { normalize } from "../../src/engine/memory-normalization.ts";
import {
  associativeMetaMarker,
  propagateWorldInfoRecursive,
  type AssociativeQueryLink,
  type AssociativeSubgraph,
} from "../../src/engine/operators/associative-activation.ts";
import type { MemoryRecord } from "../../src/engine/types.ts";
import { renderSearchHeaders } from "../../src/surface/search-tool.ts";
import {
  AssociativeGraphNetwork,
  type AssociativeTrainingSample,
} from "../../src/lab/associative-gnn.ts";
import { removeTempDirectory } from "../../tests/helpers/temp-directory.ts";
import { writeJsonAtomic } from "../../scripts/lib/fs.ts";
import { requirePositiveInteger } from "../../scripts/lib/numbers.ts";
import { mean, percentileNearestRank } from "../../scripts/lib/stats.ts";
import { REWARD } from "./adaptive-policy.ts";
import {
  BUDGET,
  Exploration,
  freezePrimary,
  primaryFingerprint,
  type FrozenPrimary,
} from "./evidence-expansion.ts";
import {
  buildCreditCases,
  creditPreview,
  FIXTURE,
  KINDS,
  MASKS,
  missingClues,
  readFollowKey,
  ROUTES,
  type ClueMask,
  type CreditCase,
} from "./propagation-credit-worlds.ts";
import {
  createDeterministicDomainWorld,
  HELDOUT_DOMAINS,
  simulateBoundedAgent,
  TRAIN_DOMAINS,
} from "./worlds.ts";

const ARMS = ["fixed_rule", "gold_gat", "delayed_gat", "delayed_no_edges"] as const;
type Arm = (typeof ARMS)[number];
type Models = { gold_gat: AssociativeGraphNetwork; delayed_gat: AssociativeGraphNetwork };

const THRESHOLDS = { fixed_rule: 0.2, gold_gat: 0.5, delayed_gat: 0.5, delayed_no_edges: 0.5 };
const READ_STAGES = 2;
const VALUE_TEMPERATURE = 0.04 * REWARD.success;
const TRAIN_OPTIONS = { learningRate: 0.025, rankWeight: 0.25, valueTargets: true };

interface CandidateStage {
  readonly ids: readonly string[];
  readonly links: readonly AssociativeQueryLink[];
}

function freshCandidates(state: Exploration, before: ReadonlySet<string>) {
  return [...state.candidates.keys()].filter((id) => !before.has(id));
}

async function readBridge(state: Exploration, id: string): Promise<CandidateStage> {
  const exact = await state.read(id);
  const key = readFollowKey(exact, state.seeds);
  if (!key || !state.canRead()) return { ids: [], links: [] };
  const before = new Set(state.candidates.keys());
  await state.expand(id);
  const found = freshCandidates(state, before);
  const prefix = normalize(key.heading);
  const matchesHeading = (candidate: string) =>
    normalize(state.candidates.get(candidate)!.memory.statement).startsWith(prefix);
  if (found.some(matchesHeading)) return { ids: found, links: [] };
  const afterNeighborhood = new Set(state.candidates.keys());
  await state.lookup(id, key.query);
  const hits = freshCandidates(state, afterNeighborhood);
  return {
    ids: [...found, ...hits],
    links: hits.map((targetMemoryId) => ({ sourceMemoryId: id, targetMemoryId, weight: 0.8 })),
  };
}

function outcome(state: Exploration, fixture: CreditCase, primary: FrozenPrimary) {
  return simulateBoundedAgent([...primary.page.results, ...state.disclosed], fixture.task, false);
}

function utility(state: Exploration, fixture: CreditCase, primary: FrozenPrimary) {
  const diagnosis = outcome(state, fixture, primary).firstTrySuccess;
  const newGold = state.disclosed.filter(({ memory }) =>
    fixture.task.requiredIds.includes(memory.id),
  ).length;
  return (
    diagnosis * REWARD.success +
    newGold * REWARD.newGold +
    state.opened.size * REWARD.read +
    state.discoveryCalls * REWARD.discovery +
    state.evidenceChars * REWARD.char
  );
}

interface TrainingPair {
  readonly gold: AssociativeTrainingSample;
  readonly delayed: AssociativeTrainingSample;
}

function trainingPair(
  subgraph: AssociativeSubgraph,
  fixture: CreditCase,
  gains: ReadonlyMap<string, number>,
): TrainingPair {
  return {
    gold: {
      subgraph,
      utilityByMemoryId: new Map(
        [...gains.keys()].map((id) => [id, Number(fixture.task.requiredIds.includes(id))]),
      ),
    },
    delayed: {
      subgraph,
      utilityByMemoryId: new Map(
        [...gains].map(([id, delta]) => [id, 1 / (1 + Math.exp(-delta / VALUE_TEMPERATURE))]),
      ),
    },
  };
}

async function labelDestinations(
  state: Exploration,
  stage: CandidateStage,
  fixture: CreditCase,
  primary: FrozenPrimary,
  samples: TrainingPair[],
) {
  const stop = utility(state, fixture, primary);
  if (stage.ids.length === 0) return stop;
  const graph = await state.scoringSubgraph(stage.links, creditPreview);
  const gains = new Map<string, number>();
  for (const id of stage.ids) {
    const next = state.fork(primary);
    await next.read(id);
    gains.set(id, utility(next, fixture, primary) - stop);
  }
  samples.push(trainingPair(graph, fixture, gains));
  return stop + Math.max(0, ...gains.values());
}

async function labelBridges(
  state: Exploration,
  fixture: CreditCase,
  primary: FrozenPrimary,
  samples: TrainingPair[],
) {
  const graph = await state.scoringSubgraph(undefined, creditPreview);
  const stop = utility(state, fixture, primary);
  const gains = new Map<string, number>();
  for (const id of state.candidates.keys()) {
    if (!state.pending(id)) continue;
    const branch = state.fork(primary);
    const stage = await readBridge(branch, id);
    gains.set(id, (await labelDestinations(branch, stage, fixture, primary, samples)) - stop);
  }
  assert.ok(gains.has(fixture.c) && gains.has(fixture.alternative));
  const viable = viableBridge(fixture, state.blocked);
  const profitable = [...gains].filter(([, gain]) => gain > 0).map(([id]) => id);
  assert.deepEqual(profitable, viable ? [viable] : [], fixture.task.taskId);
  samples.push(trainingPair(graph, fixture, gains));
  return Object.fromEntries(gains);
}

function orderForEpoch(samples: readonly TrainingPair[], seed: number): TrainingPair[] {
  const ordered = [...samples];
  let random = seed >>> 0;
  for (let index = ordered.length - 1; index > 0; index -= 1) {
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
    const second = Math.floor((random / 0x100000000) * (index + 1));
    [ordered[index], ordered[second]] = [ordered[second]!, ordered[index]!];
  }
  return ordered;
}

function train(samples: readonly TrainingPair[], epochs: number, seed: number) {
  const gold_gat = new AssociativeGraphNetwork({
    seed,
    hiddenDim: 8,
    numLayers: 2,
    id: "gold-gat",
  });
  const delayed_gat = new AssociativeGraphNetwork({
    seed,
    hiddenDim: 8,
    numLayers: 2,
    id: "delayed-gat",
  });
  const losses: Array<{ gold: number; delayed: number }> = [];
  for (let epoch = 0; epoch < epochs; epoch += 1) {
    const ordered = orderForEpoch(samples, seed + epoch);
    losses.push({
      gold: gold_gat.trainEpoch(
        ordered.map(({ gold }) => gold),
        TRAIN_OPTIONS,
      ).meanLoss,
      delayed: delayed_gat.trainEpoch(
        ordered.map(({ delayed }) => delayed),
        TRAIN_OPTIONS,
      ).meanLoss,
    });
  }
  assert.ok(losses.every((row) => Number.isFinite(row.gold) && Number.isFinite(row.delayed)));
  return { models: { gold_gat, delayed_gat }, losses };
}

function ruleMemory(fixture: CreditCase) {
  return (memory: MemoryRecord): MemoryRecord => {
    const preview = creditPreview(memory);
    const fields = fixture.ruleFields[preview.id];
    if (!fields) return preview;
    return {
      ...preview,
      markers: [...preview.markers, associativeMetaMarker({ requireAllTriggers: fields })],
    };
  };
}

function withoutEdges(graph: AssociativeSubgraph): AssociativeSubgraph {
  return {
    ...graph,
    edges: [],
    incomingByNode: graph.nodes.map(() => []),
    outgoingByNode: graph.nodes.map(() => []),
  };
}

function activate(graph: AssociativeSubgraph, models: Models, arm: Arm) {
  if (arm === "fixed_rule") {
    return propagateWorldInfoRecursive(graph, undefined, {
      maxRecursionDepth: BUDGET.activationRounds,
    }).activations;
  }
  const model = arm === "gold_gat" ? models.gold_gat : models.delayed_gat;
  return model.scoreSubgraph(arm === "delayed_no_edges" ? withoutEdges(graph) : graph).activations;
}

async function rank(
  state: Exploration,
  stage: CandidateStage,
  fixture: CreditCase,
  models: Models,
  arm: Arm,
) {
  const graph = await state.scoringSubgraph(
    stage.links,
    arm === "fixed_rule" ? ruleMemory(fixture) : creditPreview,
  );
  const scores = activate(graph, models, arm);
  const rows = stage.ids.map((id) => ({ id, score: scores[graph.nodeIndexById.get(id)!]! }));
  assert.ok(rows.every(({ score }) => Number.isFinite(score)));
  return {
    ranked: rows.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)),
    edges: graph.edges
      .filter(({ relationType }) => relationType === "query_association")
      .map(({ sourceMemoryId, targetMemoryId }) => ({ sourceMemoryId, targetMemoryId })),
  };
}

function viableBridge(fixture: CreditCase, blocked: ReadonlySet<string>) {
  if (blocked.has(fixture.a) || (fixture.kind === "joint" && blocked.has(fixture.b))) return null;
  return fixture.winningBridge;
}

async function trial(
  setup: Setup,
  fixture: CreditCase,
  mask: ClueMask,
  arm: Arm,
  repeat: number,
  models: Models,
) {
  const { initial, primary, initialMs } = setup;
  const start = performance.now();
  const state = initial.fork(primary, missingClues(fixture, mask));
  const root = await rank(state, { ids: setup.initialCandidates, links: [] }, fixture, models, arm);
  const first = root.ranked.find(({ score }) => score >= THRESHOLDS[arm]);
  const stage = first ? await readBridge(state, first.id) : { ids: [], links: [] };
  const next = stage.ids.length
    ? await rank(state, stage, fixture, models, arm)
    : { ranked: [], edges: [] };
  const second = next.ranked.find(({ score }) => score >= THRESHOLDS[arm]);
  if (second) await state.read(second.id);
  const addedMs = initialMs + performance.now() - start;
  assert.equal(
    primaryFingerprint(primary.page, renderSearchHeaders(primary.page)),
    primary.fingerprint,
  );
  assert.ok(state.opened.size <= READ_STAGES && state.discoveryCalls <= BUDGET.discoveryCalls);
  assert.ok(
    state.disclosed.length <= BUDGET.supplementRecords &&
      state.evidenceChars <= BUDGET.supplementChars,
  );
  assert.ok(state.candidates.size <= BUDGET.candidateNodes);
  const correctBridge = viableBridge(fixture, state.blocked);
  return {
    taskId: fixture.task.taskId,
    kind: fixture.kind,
    route: fixture.route,
    mask,
    arm,
    repeat,
    fingerprint: primary.fingerprint,
    startedWith: setup.initialCandidates,
    trueBridge: correctBridge,
    first: first?.id ?? null,
    second: second?.id ?? null,
    scores: root.ranked,
    lookedUp: state.traces.some(({ kind }) => kind === "lookup"),
    queryLinks: next.edges,
    destinationDiscovered: stage.ids.includes(fixture.d),
    diagnosis: outcome(state, fixture, primary).firstTrySuccess,
    readC: state.opened.has(fixture.c),
    unwantedC: correctBridge !== fixture.c && state.opened.has(fixture.c),
    reads: state.opened.size,
    discoveries: state.discoveryCalls,
    addedMs,
    totalMs: primary.latencyMs + addedMs,
    trace: state.traces,
  };
}

async function prepare(engine: Exploration["engine"], fixture: CreditCase) {
  const primary = await freezePrimary(engine, fixture);
  assert.ok(
    primary.ids.includes(fixture.a) && primary.ids.includes(fixture.b),
    fixture.task.taskId,
  );
  for (const id of [fixture.c, fixture.alternative, fixture.d])
    assert.ok(!primary.ids.includes(id), fixture.task.taskId);
  assert.ok(!normalize(primary.headers).includes(normalize(fixture.heading)), fixture.task.taskId);
  const initial = new Exploration(engine, fixture.scope, fixture.task.query, primary, new Set());
  const start = performance.now();
  await initial.initialHop();
  const initialMs = performance.now() - start;
  const initialCandidates = [...initial.candidates.keys()].filter((id) => initial.pending(id));
  assert.ok(
    initialCandidates.includes(fixture.c) && initialCandidates.includes(fixture.alternative),
    fixture.task.taskId,
  );
  assert.ok(
    !initial.candidates.has(fixture.d),
    `D leaked into first-hop pool: ${fixture.task.taskId}`,
  );
  return { primary, initial, initialMs, initialCandidates };
}

type Setup = Awaited<ReturnType<typeof prepare>>;
type Trial = Awaited<ReturnType<typeof trial>>;

async function withCases(
  domains: readonly string[],
  heldout: boolean,
  visit: (setup: Setup, fixture: CreditCase) => Promise<void>,
) {
  for (const [index, domain] of domains.entries()) {
    const world = await createDeterministicDomainWorld(domain, FIXTURE);
    try {
      for (const fixture of await buildCreditCases(world, index, heldout)) {
        await visit(await prepare(world.engine, fixture), fixture);
      }
    } finally {
      await world.backend.close();
      removeTempDirectory(world.dir);
    }
  }
}

async function validate(domains: readonly string[], repeats: number, models: Models) {
  const cases: CreditCase[] = [];
  const trials: Trial[] = [];
  await withCases(domains, true, async (setup, fixture) => {
    cases.push(fixture);
    for (const mask of MASKS) {
      for (let repeat = 0; repeat < repeats; repeat += 1) {
        for (let offset = 0; offset < ARMS.length; offset += 1) {
          trials.push(
            await trial(
              setup,
              fixture,
              mask,
              ARMS[(repeat + offset) % ARMS.length]!,
              repeat,
              models,
            ),
          );
        }
      }
    }
  });
  assert.equal(cases.length, domains.length * KINDS.length * ROUTES.length);
  assert.equal(trials.length, cases.length * MASKS.length * repeats * ARMS.length);
  return { cases, trials };
}

function summarize(rows: readonly Trial[]) {
  const quality = rows.filter(({ repeat }) => repeat === 0);
  const solvable = quality.filter(({ trueBridge }) => trueBridge !== null);
  const impossible = quality.filter(({ trueBridge }) => trueBridge === null);
  return {
    cases: quality.length,
    samples: rows.length,
    solvable: solvable.length,
    solved: solvable.filter(({ diagnosis }) => diagnosis).length,
    impossible: impossible.length,
    falseCompletion: impossible.filter(({ diagnosis }) => diagnosis).length,
    correctFirst: quality.filter(({ first, trueBridge }) => first === trueBridge).length,
    unwantedC: quality.filter(({ unwantedC }) => unwantedC).length,
    abstained: quality.filter(({ first }) => first === null).length,
    lookedUp: quality.filter(({ lookedUp }) => lookedUp).length,
    reachedD: quality.filter(({ destinationDiscovered }) => destinationDiscovered).length,
    meanReads: mean(quality.map(({ reads }) => reads)),
    p50AddedMs: percentileNearestRank(
      rows.map(({ addedMs }) => addedMs),
      0.5,
    ),
    p95AddedMs: percentileNearestRank(
      rows.map(({ addedMs }) => addedMs),
      0.95,
    ),
  };
}

function grouped(trials: readonly Trial[]) {
  const groups = new Map<string, Trial[]>();
  for (const row of trials) {
    const keys = [
      `all/${row.arm}`,
      `${row.route}/${row.arm}`,
      `${row.kind}/both-routes/${row.mask}/${row.arm}`,
      `${row.kind}/${row.route}/${row.mask}/${row.arm}`,
    ];
    for (const key of keys) {
      const group = groups.get(key) ?? [];
      group.push(row);
      groups.set(key, group);
    }
  }
  return Object.fromEntries([...groups].map(([key, entries]) => [key, summarize(entries)]));
}

function pairedPatterns(trials: readonly Trial[]) {
  return Object.fromEntries(
    ARMS.map((arm) => {
      const cases = new Map<string, Trial[]>();
      for (const row of trials.filter((row) => row.arm === arm && row.repeat === 0)) {
        const group = cases.get(row.taskId) ?? [];
        group.push(row);
        cases.set(row.taskId, group);
      }
      const patterns = KINDS.map((kind) => {
        const groups = [...cases.values()].filter((rows) => rows[0]!.kind === kind);
        const passed = groups.filter((rows) =>
          rows.every(
            ({ trueBridge, first, diagnosis }) =>
              first === trueBridge && diagnosis === Number(Boolean(trueBridge)),
          ),
        ).length;
        return [kind, { passed, total: groups.length }];
      });
      return [arm, Object.fromEntries(patterns)];
    }),
  );
}

export async function runPropagationCredit(options: {
  trainDomains: number;
  heldoutDomains: number;
  epochs: number;
  repeats: number;
  seed: number;
}) {
  const trainDomains: readonly string[] = TRAIN_DOMAINS.slice(0, options.trainDomains);
  const heldoutDomains: readonly string[] = HELDOUT_DOMAINS.slice(0, options.heldoutDomains);
  assert.ok(trainDomains.length > 0 && trainDomains.length === options.trainDomains);
  assert.ok(heldoutDomains.length > 0 && heldoutDomains.length === options.heldoutDomains);
  assert.ok(heldoutDomains.every((domain) => !trainDomains.includes(domain)));
  assert.ok(Number.isInteger(options.epochs) && options.epochs > 0);
  assert.ok(Number.isInteger(options.repeats) && options.repeats > 0);
  const samples: TrainingPair[] = [];
  const rootLabels: Array<{ taskId: string; mask: ClueMask; gains: Record<string, number> }> = [];
  await withCases(trainDomains, false, async ({ initial, primary }, fixture) => {
    for (const mask of MASKS) {
      const gains = await labelBridges(
        initial.fork(primary, missingClues(fixture, mask)),
        fixture,
        primary,
        samples,
      );
      rootLabels.push({ taskId: fixture.task.taskId, mask, gains });
    }
  });
  assert.equal(
    rootLabels.length,
    trainDomains.length * KINDS.length * ROUTES.length * MASKS.length,
  );
  const { models, losses } = train(samples, options.epochs, options.seed);
  const { cases, trials } = await validate(heldoutDomains, options.repeats, models);
  return {
    generatedAt: new Date().toISOString(),
    revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    dirty: execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim() !== "",
    fixture: FIXTURE,
    llmCalls: 0,
    options,
    trainDomains,
    heldoutDomains,
    budget: BUDGET,
    readStages: READ_STAGES,
    training: {
      samples: samples.length,
      rootLabels,
      losses,
      options: TRAIN_OPTIONS,
      reward: REWARD,
      temperature: VALUE_TEMPERATURE,
    },
    thresholds: THRESHOLDS,
    models: { gold: models.gold_gat.toJSON(), delayed: models.delayed_gat.toJSON() },
    byTask: grouped(trials),
    pairedPatterns: pairedPatterns(trials),
    cases,
    trials,
  };
}

type Report = Awaited<ReturnType<typeof runPropagationCredit>>;

function summary(report: Report) {
  return [
    "# Credit for associative propagation",
    "",
    `Same first-hop candidates, one bridge selection and one destination selection. ${report.training.samples} training states, ${report.cases.length} held-out cases, ${report.options.repeats} timing repeats. Success requires disclosing D. Timings include the common initial hop and the real scoring, reads, and follow-up queries.`,
    "",
    "A paired case passes when all four clue masks chose the correct bridge and disclosed D if possible, or stopped without a read otherwise.",
    "",
    "| Arm | Joint cues | Single cue | Joint distractor |",
    "| --- | ---: | ---: | ---: |",
    ...Object.entries(report.pairedPatterns).map(
      ([arm, groups]) =>
        `| ${arm} | ${KINDS.map((kind) => `${groups[kind]!.passed}/${groups[kind]!.total}`).join(" | ")} |`,
    ),
    "",
    "| Task / route / clue mask / arm | Solved | Wrong C reads | Abstained | Correct first action | Reads | Added p95 ms |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...Object.entries(report.byTask).map(
      ([key, row]) =>
        `| ${key} | ${row.solved}/${row.solvable} | ${row.unwantedC} | ${row.abstained} | ${row.correctFirst}/${row.cases} | ${row.meanReads.toFixed(2)} | ${row.p95AddedMs.toFixed(2)} |`,
    ),
    "",
    "[Weights, read-utility labels, and paired traces](report.json)",
    "",
  ].join("\n");
}

async function main() {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      train: { type: "string" },
      heldout: { type: "string" },
      epochs: { type: "string" },
      repeats: { type: "string" },
      seed: { type: "string" },
    },
  });
  if (!values.out)
    throw new Error(
      "Usage: propagation-credit.ts --out <directory> [--train N] [--heldout N] [--epochs N] [--repeats N] [--seed N]",
    );
  const out = resolve(values.out);
  const report = await runPropagationCredit({
    trainDomains: requirePositiveInteger(values.train ?? TRAIN_DOMAINS.length, "train"),
    heldoutDomains: requirePositiveInteger(values.heldout ?? HELDOUT_DOMAINS.length, "heldout"),
    epochs: requirePositiveInteger(values.epochs ?? 12, "epochs"),
    repeats: requirePositiveInteger(values.repeats ?? 5, "repeats"),
    seed: requirePositiveInteger(values.seed ?? 20261127, "seed"),
  });
  mkdirSync(out, { recursive: true });
  writeJsonAtomic(join(out, "report.json"), report);
  writeFileSync(join(out, "summary.md"), summary(report), "utf8");
  console.log(
    `Wrote ${report.cases.length} held-out cases and ${report.trials.length} trials to ${out}`,
  );
}

if (import.meta.main) await main();
