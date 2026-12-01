import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  buildAssociativeSubgraph,
  propagateWorldInfoRecursive,
  type AssociativeQueryLink,
} from "../../src/core/memory/associative-activation.ts";
import type { MemoryEngine } from "../../src/core/memory/engine.ts";
import type {
  MemoryContext,
  MemoryRecord,
  MemoryRelationRecord,
  MemoryScope,
  MemorySearchResult,
  NodeRelation,
} from "../../src/core/types.ts";
import { renderEvidenceSurface } from "../../src/integration/renderers/index.ts";
import { fitExplicitSearchPage } from "../../src/integration/explicit-search-page.ts";
import { portableRecallGraph } from "../../src/integration/portable-recall.ts";
import { renderSearchHeaders } from "../../src/integration/search-tool.ts";
import { removeTempDirectory } from "../../tests/helpers/temp-directory.ts";
import { writeJsonAtomic } from "../../scripts/lib/fs.ts";
import { requirePositiveInteger } from "../../scripts/lib/numbers.ts";
import { mean, percentileNearestRank } from "../../scripts/lib/stats.ts";
import {
  buildExplorationCases,
  EVIDENCE_EXPANSION_FIXTURE,
  type ExplorationCase,
} from "./evidence-expansion-worlds.ts";
import {
  createDeterministicDomainWorld,
  EVAL_NOW,
  HELDOUT_DOMAINS,
  simulateBoundedAgent,
} from "./worlds.ts";

export const BUDGET = {
  initialAnchors: 3,
  candidateNodes: 24,
  discoveryCalls: 8,
  candidatesPerCall: 4,
  exactReads: 3,
  supplementRecords: 3,
  supplementChars: 900,
  fixedDiscoveryHops: 2,
  activationRounds: 3,
  storedRelations: 128,
};
const ARMS = ["primary", "one_hop", "fixed_multiround", "read_then_expand"] as const;
type Arm = (typeof ARMS)[number];

export function primaryFingerprint(page: MemoryContext, headers: string): string {
  return createHash("sha256")
    .update(JSON.stringify([page.results, headers]))
    .digest("hex");
}

type CandidateFilter = (result: MemorySearchResult) => boolean;

export async function freezePrimary(
  engine: MemoryEngine,
  fixture: ExplorationCase,
  accepts?: CandidateFilter,
) {
  const request = {
    query: fixture.task.query,
    scope: fixture.scope,
    limit: fixture.limit,
    persistTrace: false,
  };
  const start = performance.now();
  const results = await engine.search(request.query, request);
  const excludedIds: string[] = [];
  const admissible = accepts
    ? results.results.filter((hit) => {
        if (accepts(hit)) return true;
        excludedIds.push(hit.memory.id);
        return false;
      })
    : results.results;
  const fitted = fitExplicitSearchPage({ ...results, results: admissible }, request);
  const page = portableRecallGraph(fitted, request, performance.now() - start);
  Object.freeze(page.results);
  const headers = renderSearchHeaders(page);
  const latencyMs = performance.now() - start;
  const ids = page.results.map(({ memory }) => memory.id);
  if (fixture.chain) {
    const { a, b, c, d, locator } = fixture.chain;
    assert.ok(
      ids.includes(a) && ids.includes(b),
      `${fixture.task.taskId} needs both starting clues`,
    );
    assert.ok(!ids.includes(c) && !ids.includes(d), `${fixture.task.taskId} needs hidden C and D`);
    assert.ok(
      !headers.includes(locator),
      `${fixture.task.taskId} exposes the follow-up key too early`,
    );
  }
  return {
    page,
    headers,
    latencyMs,
    ids,
    excludedIds,
    fingerprint: primaryFingerprint(page, headers),
  };
}

export type FrozenPrimary = Awaited<ReturnType<typeof freezePrimary>>;

export function evidenceText(hit: MemorySearchResult): string {
  return [hit.memory.statement, ...hit.evidenceRecords.map(({ content }) => content)].join("\n");
}

export function evidenceLocator(hit: MemorySearchResult): string | undefined {
  return /^Lookup: (LOC-[A-Z0-9-]+)$/mu.exec(evidenceText(hit))?.[1];
}

/** Follow-up routing can read a locator once the exact-evidence reader opens its record. */
export class Exploration {
  readonly engine: MemoryEngine;
  readonly scope: MemoryScope;
  readonly query: string;
  readonly blocked: ReadonlySet<string>;
  readonly accepts?: CandidateFilter;
  readonly candidates = new Map<string, MemorySearchResult>();
  readonly nodeRelations = new Map<string, NodeRelation>();
  readonly explored = new Set<string>();
  readonly opened = new Map<string, MemorySearchResult>();
  readonly disclosed: MemorySearchResult[] = [];
  readonly traces: Array<{
    kind: "neighborhood" | "get" | "lookup";
    source: string;
    query?: string;
  }> = [];
  readonly primaryIds: ReadonlySet<string>;
  readonly seeds: readonly MemorySearchResult[];
  evidenceChars = 0;
  discoveryCalls = 0;
  maxActivationRounds = 0;
  topologyReads = 0;
  memoryRelations?: MemoryRelationRecord[];

  constructor(
    engine: MemoryEngine,
    scope: MemoryScope,
    query: string,
    primary: FrozenPrimary,
    blocked: ReadonlySet<string>,
    accepts?: CandidateFilter,
  ) {
    this.engine = engine;
    this.scope = scope;
    this.query = query;
    this.blocked = blocked;
    this.accepts = accepts;
    this.primaryIds = new Set(primary.ids);
    this.seeds = primary.page.results.filter(({ memory }) => !blocked.has(memory.id));
    this.add(this.seeds);
  }

  fork(primary: FrozenPrimary, blocked = this.blocked): Exploration {
    const copy = new Exploration(
      this.engine,
      this.scope,
      this.query,
      primary,
      blocked,
      this.accepts,
    );
    copy.add([...this.candidates.values()]);
    for (const entry of this.nodeRelations) copy.nodeRelations.set(...entry);
    for (const id of this.explored) copy.explored.add(id);
    for (const entry of this.opened) copy.opened.set(...entry);
    copy.disclosed.push(...this.disclosed);
    copy.traces.push(...this.traces);
    copy.evidenceChars = this.evidenceChars;
    copy.discoveryCalls = this.discoveryCalls;
    copy.maxActivationRounds = this.maxActivationRounds;
    copy.topologyReads = this.topologyReads;
    copy.memoryRelations = this.memoryRelations;
    return copy;
  }

  add(results: readonly MemorySearchResult[]) {
    for (const result of results) {
      if (this.candidates.size >= BUDGET.candidateNodes) return;
      const id = result.memory.id;
      if (!this.blocked.has(id) && !this.candidates.has(id) && (this.accepts?.(result) ?? true)) {
        this.candidates.set(id, result);
      }
    }
  }

  canDiscover(): boolean {
    return (
      this.discoveryCalls < BUDGET.discoveryCalls && this.candidates.size < BUDGET.candidateNodes
    );
  }

  canRead(): boolean {
    return (
      this.opened.size < BUDGET.exactReads &&
      this.disclosed.length < BUDGET.supplementRecords &&
      this.evidenceChars < BUDGET.supplementChars
    );
  }

  async expand(id: string) {
    if (!this.canDiscover() || this.explored.has(id)) return;
    this.explored.add(id);
    this.discoveryCalls += 1;
    this.traces.push({ kind: "neighborhood", source: id });
    const next = await this.engine.searchNeighborhood(id, {
      scope: this.scope,
      graphHops: 1,
      limit: BUDGET.candidatesPerCall,
    });
    for (const relation of next?.relations ?? []) this.nodeRelations.set(relation.id, relation);
    this.add(next?.results ?? []);
  }

  async initialHop() {
    for (const source of this.seeds.slice(0, BUDGET.initialAnchors)) {
      await this.expand(source.memory.id);
    }
  }

  pending(id: string): boolean {
    return !this.primaryIds.has(id) && !this.opened.has(id);
  }

  async read(id: string): Promise<MemorySearchResult> {
    assert.ok(this.canRead() && this.candidates.has(id) && this.pending(id));
    this.traces.push({ kind: "get", source: id });
    const context = await this.engine.get([id], { scope: this.scope });
    const exact = context.results.find(({ memory }) => memory.id === id);
    assert.ok(exact, `A visible candidate could not be read: ${id}`);
    this.opened.set(id, exact);
    const evidencePage = renderEvidenceSurface({ ...context, results: [exact] });
    const addedChars = evidencePage.length + (this.disclosed.length > 0 ? 2 : 0);
    if (this.evidenceChars + addedChars <= BUDGET.supplementChars) {
      this.disclosed.push(exact);
      this.evidenceChars += addedChars;
    }
    return exact;
  }

  async follow(exact: MemorySearchResult) {
    const locator = evidenceLocator(exact);
    if (!locator) {
      await this.expand(exact.memory.id);
      return;
    }
    await this.lookup(exact.memory.id, locator);
  }

  async lookup(source: string, query: string) {
    if (!this.canDiscover()) return;
    this.discoveryCalls += 1;
    this.traces.push({ kind: "lookup", source, query });
    const context = await this.engine.search(query, {
      scope: this.scope,
      limit: BUDGET.candidatesPerCall,
    });
    this.add(context.results);
  }

  async topology() {
    if (this.memoryRelations) return this.memoryRelations;
    const backend = this.engine.backend;
    const view = await backend.openRead();
    try {
      this.topologyReads += 1;
      const rows = await backend.scan(view, {
        kind: "memoryRelation",
        limit: BUDGET.storedRelations,
      });
      this.memoryRelations = rows.flatMap((item) =>
        item.kind === "memoryRelation" ? [item.value] : [],
      );
      return this.memoryRelations;
    } finally {
      await backend.closeRead(view);
    }
  }

  activationContext(): string {
    return [
      this.query,
      ...this.seeds.map(({ memory }) => memory.statement),
      ...[...this.opened.values()].map(evidenceText),
    ].join("\n");
  }

  async scoringSubgraph(
    queryLinks?: readonly AssociativeQueryLink[],
    adaptMemory: (memory: MemoryRecord) => MemoryRecord = (memory) => memory,
  ) {
    const candidates = [...this.candidates.values()];
    const read = [...this.opened.values()];
    return buildAssociativeSubgraph({
      queryText: this.activationContext(),
      now: EVAL_NOW,
      seeds: [...this.seeds, ...read.map((item) => ({ ...item, combinedScore: 1 }))],
      memories: candidates.map(({ memory }) => adaptMemory(memory)),
      nodesById: new Map(candidates.map(({ node }) => [node.id, node])),
      nodeRelations: [...this.nodeRelations.values()],
      memoryRelations: await this.topology(),
      queryLinks,
    });
  }

  async activeCandidates() {
    const subgraph = await this.scoringSubgraph();
    const propagated = propagateWorldInfoRecursive(subgraph, undefined, {
      maxRecursionDepth: BUDGET.activationRounds,
    });
    this.maxActivationRounds = Math.max(this.maxActivationRounds, propagated.rounds);
    return subgraph.nodes
      .map(({ memory }, index) => ({ id: memory.id, score: propagated.activations[index]! }))
      .filter(({ id, score }) => score >= 0.2 && this.pending(id))
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
      .map(({ id }) => id);
  }
}

async function readInOrder(exploration: Exploration, ids: Iterable<string>) {
  for (const id of ids) {
    if (!exploration.canRead()) return;
    if (exploration.pending(id)) await exploration.read(id);
  }
}

async function runPolicy(arm: Arm, exploration: Exploration) {
  if (arm === "primary") return;
  await exploration.initialHop();
  if (arm === "one_hop") {
    await readInOrder(exploration, exploration.candidates.keys());
    return;
  }
  if (arm === "fixed_multiround") {
    for (let hop = 1; hop < BUDGET.fixedDiscoveryHops; hop += 1) {
      for (const id of [...exploration.candidates.keys()]) await exploration.expand(id);
    }
    await readInOrder(exploration, await exploration.activeCandidates());
    return;
  }
  while (exploration.canRead()) {
    const [id] = await exploration.activeCandidates();
    if (!id) break;
    const exact = await exploration.read(id);
    if (exploration.canRead()) await exploration.follow(exact);
  }
}

export type Ablation = "full" | "drop_a" | "drop_b" | "drop_c";
export const ABLATIONS: readonly Ablation[] = ["full", "drop_a", "drop_b", "drop_c"];

export function intervention(fixture: ExplorationCase, ablation: Ablation): ReadonlySet<string> {
  if (ablation === "full") return new Set();
  assert.ok(fixture.chain);
  const key = { drop_a: "a", drop_b: "b", drop_c: "c" } as const;
  return new Set([fixture.chain[key[ablation]]]);
}

async function runTrial(
  engine: MemoryEngine,
  fixture: ExplorationCase,
  primary: FrozenPrimary,
  arm: Arm,
  ablation: Ablation,
  repeat: number,
) {
  const blocked = intervention(fixture, ablation);
  const start = performance.now();
  const exploration = new Exploration(engine, fixture.scope, fixture.task.query, primary, blocked);
  await runPolicy(arm, exploration);
  const extraLatencyMs = arm === "primary" ? 0 : performance.now() - start;
  const ids = exploration.disclosed.map(({ memory }) => memory.id);
  const after = primaryFingerprint(primary.page, renderSearchHeaders(primary.page));
  assert.equal(after, primary.fingerprint);
  assert.ok(ids.every((id) => !primary.ids.includes(id) && !blocked.has(id)));
  assert.ok(exploration.evidenceChars <= BUDGET.supplementChars);
  assert.ok(exploration.disclosed.length <= BUDGET.supplementRecords);
  assert.ok(exploration.opened.size <= BUDGET.exactReads);
  assert.ok(exploration.discoveryCalls <= BUDGET.discoveryCalls);
  assert.ok(exploration.candidates.size <= BUDGET.candidateNodes);
  const outcome = simulateBoundedAgent(
    [...primary.page.results, ...exploration.disclosed],
    fixture.task,
    false,
  );
  const usefulIds = ids.filter((id) => fixture.task.requiredIds.includes(id));
  return {
    taskId: fixture.task.taskId,
    domain: fixture.task.domain,
    suite: fixture.suite,
    archetype: fixture.task.archetype,
    arm,
    ablation,
    repeat,
    primaryFingerprint: primary.fingerprint,
    supplementalIds: ids,
    newGoldEvidence: usefulIds.length,
    newlyCoveredIds: usefulIds,
    diagnosisSuccess: outcome.firstTrySuccess,
    evidenceRecall: outcome.recallAtK,
    forbiddenEvidence: outcome.supersededLeak,
    openedBridge: fixture.chain ? exploration.opened.has(fixture.chain.c) : null,
    disclosedDestination: fixture.chain ? ids.includes(fixture.chain.d) : null,
    usedLocator: fixture.chain
      ? exploration.traces.some(
          ({ kind, query }) => kind === "lookup" && query === fixture.chain!.locator,
        )
      : null,
    extraLatencyMs,
    totalLatencyMs: primary.latencyMs + extraLatencyMs,
    chars: exploration.evidenceChars,
    reads: exploration.opened.size,
    candidates: exploration.candidates.size,
    discoveryCalls: exploration.discoveryCalls,
    topologyReads: exploration.topologyReads,
    activationRounds: exploration.maxActivationRounds,
    trace: exploration.traces,
  };
}

type Trial = Awaited<ReturnType<typeof runTrial>>;

async function runCase(engine: MemoryEngine, fixture: ExplorationCase, repeats: number) {
  const primary = await freezePrimary(engine, fixture);
  const trials: Trial[] = [];
  for (const ablation of fixture.chain ? ABLATIONS : (["full"] as const)) {
    for (let repeat = 0; repeat < repeats; repeat += 1) {
      for (let offset = 0; offset < ARMS.length; offset += 1) {
        const arm = ARMS[(repeat + offset) % ARMS.length]!;
        trials.push(await runTrial(engine, fixture, primary, arm, ablation, repeat));
      }
    }
  }
  const { task, scope, suite, chain } = fixture;
  return {
    task,
    scope,
    suite,
    chain,
    primary: {
      ids: primary.ids,
      fingerprint: primary.fingerprint,
      headers: primary.headers,
      latencyMs: primary.latencyMs,
    },
    trials,
  };
}

function summarize(rows: readonly Trial[]) {
  assert.ok(rows.length > 0);
  const quality = rows.filter(({ repeat }) => repeat === 0);
  assert.ok(quality.length > 0);
  const extra = rows.map(({ extraLatencyMs }) => extraLatencyMs);
  const total = rows.map(({ totalLatencyMs }) => totalLatencyMs);
  return {
    tasks: quality.length,
    latencySamples: rows.length,
    newGoldPerTask: mean(quality.map(({ newGoldEvidence }) => newGoldEvidence)),
    diagnosisSuccess: mean(quality.map(({ diagnosisSuccess }) => diagnosisSuccess)),
    evidenceRecall: mean(quality.map(({ evidenceRecall }) => evidenceRecall)),
    forbiddenEvidence: mean(quality.map(({ forbiddenEvidence }) => forbiddenEvidence)),
    bridgeOpenRate: mean(quality.map(({ openedBridge }) => Number(openedBridge))),
    destinationDisclosureRate: mean(
      quality.map(({ disclosedDestination }) => Number(disclosedDestination)),
    ),
    locatorUseRate: mean(quality.map(({ usedLocator }) => Number(usedLocator))),
    meanSupplementChars: mean(quality.map(({ chars }) => chars)),
    meanExactReads: mean(quality.map(({ reads }) => reads)),
    meanDiscoveryCalls: mean(quality.map(({ discoveryCalls }) => discoveryCalls)),
    p50ExtraMs: percentileNearestRank(extra, 0.5),
    p95ExtraMs: percentileNearestRank(extra, 0.95),
    p95TotalMs: percentileNearestRank(total, 0.95),
  };
}

function grouped(rows: readonly Trial[], key: (row: Trial) => string) {
  const groups = new Map<string, Trial[]>();
  for (const row of rows) {
    const id = key(row);
    const group = groups.get(id) ?? [];
    group.push(row);
    groups.set(id, group);
  }
  return Object.fromEntries([...groups].map(([id, group]) => [id, summarize(group)]));
}

export async function runEvidenceExpansion(options: { domains: number; repeats: number }) {
  assert.ok(
    Number.isInteger(options.domains) &&
      options.domains > 0 &&
      options.domains <= HELDOUT_DOMAINS.length,
  );
  assert.ok(Number.isInteger(options.repeats) && options.repeats > 0);
  const cases: Awaited<ReturnType<typeof runCase>>[] = [];
  for (const [index, name] of HELDOUT_DOMAINS.slice(0, options.domains).entries()) {
    const world = await createDeterministicDomainWorld(name, EVIDENCE_EXPANSION_FIXTURE);
    try {
      for (const fixture of await buildExplorationCases(world, index)) {
        cases.push(await runCase(world.engine, fixture, options.repeats));
      }
    } finally {
      await world.backend.close();
      removeTempDirectory(world.dir);
    }
  }
  const trials = cases.flatMap(({ trials: rows }) => rows);
  const heldout = trials.filter(({ suite }) => suite === "heldout");
  const causal = trials.filter(({ suite }) => suite !== "heldout");
  assert.equal(
    trials.length,
    options.domains * (6 + 2 * ABLATIONS.length) * ARMS.length * options.repeats,
  );
  return {
    generatedAt: new Date().toISOString(),
    revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    dirty: execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim() !== "",
    synthetic: true,
    fixtureIdentity: EVIDENCE_EXPANSION_FIXTURE,
    llmCalls: 0,
    budget: BUDGET,
    options,
    metric:
      "Diagnosis success requires all labeled evidence and no forbidden evidence, with fallback disabled.",
    timing:
      "In-process SQLite, exact reads and rendering. Added latency starts at the shared frozen primary. Quality counts each distinct task once.",
    heldoutOverall: grouped(heldout, (r) => r.arm),
    heldoutByTask: grouped(heldout, (r) => `${r.archetype}/${r.arm}`),
    causalAblations: grouped(causal, (r) => `${r.suite}/${r.ablation}/${r.arm}`),
    cases: cases.map(({ trials: _rows, ...fixture }) => fixture),
    trials,
  };
}

type Report = Awaited<ReturnType<typeof runEvidenceExpansion>>;

function renderSummary(report: Report): string {
  const rows = (group: Report["heldoutByTask"]) =>
    Object.entries(group).map(
      ([id, row]) =>
        `| ${id} | ${row.tasks} | ${row.newGoldPerTask.toFixed(2)} | ${(row.diagnosisSuccess * 100).toFixed(1)}% | ${row.meanExactReads.toFixed(2)} | ${row.meanSupplementChars.toFixed(0)} | ${row.p50ExtraMs.toFixed(2)} | ${row.p95ExtraMs.toFixed(2)} | ${row.p95TotalMs.toFixed(2)} |`,
    );
  const heading = [
    "| Case / arm | Tasks | New gold per task | Diagnosis | Exact reads | Supplement chars | Added p50 ms | Added p95 ms | Total p95 ms |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  return [
    "# Frozen-primary associative exploration",
    "",
    `Revision \`${report.revision.slice(0, 8)}\` with ${report.options.domains} domains and ${report.options.repeats} timing repeats. All cases are synthetic. ${report.metric}`,
    "",
    "## Held-out tasks",
    "",
    ...heading,
    ...rows(report.heldoutOverall),
    "",
    "## Results by task",
    "",
    ...heading,
    ...rows(report.heldoutByTask),
    "",
    "## A + B → C → D interventions",
    "",
    ...heading,
    ...rows(report.causalAblations),
    "",
    "[Report with primary fingerprints and exact-read traces](report.json)",
    "",
  ].join("\n");
}

async function main() {
  const { values } = parseArgs({
    options: { out: { type: "string" }, domains: { type: "string" }, repeats: { type: "string" } },
  });
  if (!values.out)
    throw new Error("Usage: evidence-expansion.ts --out <directory> [--domains N] [--repeats N]");
  const out = resolve(values.out);
  const report = await runEvidenceExpansion({
    domains: requirePositiveInteger(values.domains ?? HELDOUT_DOMAINS.length, "domains"),
    repeats: requirePositiveInteger(values.repeats ?? 3, "repeats"),
  });
  mkdirSync(out, { recursive: true });
  writeJsonAtomic(join(out, "report.json"), report);
  writeFileSync(join(out, "summary.md"), renderSummary(report), "utf8");
  console.log(`Wrote ${report.cases.length} cases and ${report.trials.length} trials to ${out}`);
}

if (import.meta.main) await main();
