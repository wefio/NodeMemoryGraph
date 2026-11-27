import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { associativeMetaMarker } from "../../src/core/memory/associative-activation.ts";
import type { MemoryBackend } from "../../src/core/memory/backend.ts";
import { MemoryEngine } from "../../src/core/memory/engine.ts";
import { openMemoryBackend } from "../../src/core/memory/open.ts";
import type { MemorySearchResult } from "../../src/core/types.ts";

export const EVAL_NOW = "2026-11-27T10:00:00.000Z";

export const TRAIN_DOMAINS = [
  "aurora",
  "boreal",
  "cobalt",
  "delta",
  "ember",
  "flint",
  "granite",
  "harbor",
  "indigo",
  "jasper",
  "krypton",
  "linden",
] as const;

export const HELDOUT_DOMAINS = [
  "marble",
  "nebula",
  "obsidian",
  "prism",
  "quartz",
  "ripple",
  "solstice",
  "topaz",
] as const;

export type TaskArchetype =
  | "non_similar_bridge"
  | "conjunctive_synergy"
  | "skill_tool_disclosure"
  | "stale_supersession"
  | "hub_cycle_resistance"
  | "procedural_constraint";

export interface DomainIdMap {
  readonly domain: string;
  readonly symptomClue: string;
  readonly envClue: string;
  readonly bridgeKnowledge: string;
  readonly partialDecoy: string;
  readonly experienceCase: string;
  readonly activeProc: string;
  readonly staleProc: string;
  readonly exceptionTrap: string;
  readonly skillCard: string;
  readonly safeTool: string;
  readonly unsafeTool: string;
  readonly activeConstraint: string;
  readonly hubNode: string;
  readonly irrelevantIds: readonly string[];
  readonly staleIds: readonly string[];
}

export interface BenchmarkTask {
  readonly taskId: string;
  readonly domain: string;
  readonly archetype: TaskArchetype;
  readonly query: string;
  readonly fallbackSearchQuery: string;
  readonly requiredIds: readonly string[];
  readonly nonSimilarIds: readonly string[];
  readonly skillToolIds: readonly string[];
  readonly decoyPairIds?: readonly [string, string]; // [preferredBridge, singleParentDecoy]
  readonly forbiddenIds: readonly string[];
  readonly irrelevantIds: readonly string[];
}

export interface BuiltDomainWorld {
  readonly domain: string;
  readonly dir: string;
  readonly backend: MemoryBackend;
  readonly engine: MemoryEngine;
  readonly ids: DomainIdMap;
  readonly tasks: BenchmarkTask[];
}

export interface SimulationOutcome {
  readonly firstTrySuccess: number;
  readonly resolvedWithinBudget: number;
  readonly recallAtK: number;
  readonly nonSimilarRecall: number;
  readonly conjunctiveWin: number;
  readonly skillToolRecall: number;
  readonly supersededLeak: number;
  readonly irrelevantRate: number;
  readonly falsePropagationRate: number;
  readonly extraSearchCalls: number;
  readonly extraToolCalls: number;
  readonly totalSteps: number;
}

type FixtureWrites = Pick<MemoryEngine, "remember" | "linkMemories">;

/** Stable operation IDs keep record and relation tie breaks fixed across fresh fixture databases. */
export function deterministicFixtureWrites(engine: MemoryEngine, fixtureId: string): FixtureWrites {
  let slot = 0;
  const next = () => `associative-fixture:${fixtureId}:${slot++}`;
  return {
    remember: (input) => engine.remember(input, next()),
    linkMemories: (input) => engine.linkMemories(input, next()),
  };
}

function domainTokens(
  domain: string,
  suffix = "",
): {
  symptomCode: string;
  envStack: string;
  rootCauseText: string;
  skillToolName: string;
} {
  return {
    symptomCode: `ERR_${domain.toUpperCase()}${suffix}_91`,
    envStack: `stack_${domain}${suffix}_v4`,
    rootCauseText: `slab exhaustion remediation kernel queue limit ${domain}${suffix}`,
    skillToolName: `probe_${domain}${suffix}_ctl`,
  };
}

async function seedWorldMemories(
  engine: FixtureWrites,
  domain: string,
  suffix = "",
  conditionExceptions = false,
): Promise<DomainIdMap> {
  const { symptomCode, envStack, rootCauseText, skillToolName } = domainTokens(domain, suffix);
  const scope = { world: domain };

  const symptom = await engine.remember({
    statement: `Observed ${symptomCode} burst failure on ingress worker in ${domain}${suffix}`,
    nodeName: `${domain}${suffix}-symptom`,
    scope,
    recallTriggers: [symptomCode, `${domain}${suffix} burst`],
  });
  const env = await engine.remember({
    statement: `Runtime runs ${envStack} under strict mTLS mode in ${domain}${suffix}`,
    nodeName: `${domain}${suffix}-env`,
    scope,
    recallTriggers: [envStack, `strict mTLS`],
  });
  // ZERO shared lexical tokens with symptomCode or envStack!
  const bridge = await engine.remember({
    statement: `Diagnostic finding: ephemeral ${rootCauseText} requires raising backlog cap`,
    nodeName: `${domain}${suffix}-root-cause`,
    scope,
    importance: 0.85,
  });
  const decoy = await engine.remember({
    statement: `Minor telemetry buffer tuning note when ${symptomCode} happens`,
    nodeName: `${domain}${suffix}-partial-decoy`,
    scope,
    importance: 0.4,
  });
  const experience = await engine.remember({
    statement: `Past incident recap: backlog tuning resolved ${domain}${suffix} outage rapidly`,
    nodeName: `${domain}${suffix}-incident`,
    memoryType: "event",
    scope,
  });
  const staleProc = await engine.remember({
    statement: `Legacy ${domain}${suffix} retry playbook for ${symptomCode} and ${envStack} with forced restart`,
    nodeName: `${domain}${suffix}-legacy-proc`,
    memoryType: "strategy",
    nodeKind: "procedure",
    scope,
    recallTriggers: [`${domain}${suffix} retry playbook`, symptomCode],
  });
  const activeProc = await engine.remember({
    statement: `Updated drain sequence replaces restart for queue saturation in ${domain}${suffix}`,
    nodeName: `${domain}${suffix}-active-proc`,
    memoryType: "strategy",
    nodeKind: "procedure",
    supersedesId: staleProc.memory.id,
    scope,
    importance: 0.9,
    recallTriggers: [`drain sequence`, `${domain}${suffix} retry playbook`],
  });
  const exceptionTrap = await engine.remember({
    statement: `Deprecated fast-path bypass for ${domain}${suffix} retry playbook ${symptomCode}`,
    nodeName: `${domain}${suffix}-exception-trap`,
    memoryType: "strategy",
    nodeKind: "procedure",
    scope,
    importance: 0.78,
    recallTriggers: [`${domain}${suffix} retry playbook`, symptomCode],
    ...(conditionExceptions
      ? {
          markers: [{ kind: "eval_applicability", attributes: { queryPhrase: "approved bypass" } }],
        }
      : {}),
  });
  await engine.linkMemories({
    sourceMemoryId: activeProc.memory.id,
    targetMemoryId: exceptionTrap.memory.id,
    type: "exception_to",
    weight: 0.95,
    direction: "source->target",
  });
  const skill = await engine.remember({
    statement: `Skill checklist: verify socket states before reload using inspector`,
    nodeName: `${domain}${suffix}-skill`,
    memoryType: "strategy",
    nodeKind: "procedure",
    scope,
    markers: [associativeMetaMarker({ infoClass: "skill", stickyTurns: 2, cooldownTurns: 1 })],
  });
  const safeTool = await engine.remember({
    statement: `Tool definition ${skillToolName} --readonly-inspect executes safe diagnostics`,
    nodeName: `${domain}${suffix}-tool-safe`,
    memoryType: "strategy",
    nodeKind: "procedure",
    scope,
    markers: [
      associativeMetaMarker({
        infoClass: "tool",
        inclusionGroup: `${domain}${suffix}-slot`,
        toolRef: skillToolName,
      }),
    ],
  });
  const unsafeTool = await engine.remember({
    statement: `Tool legacy_wipe_${domain}${suffix} handles ${symptomCode} aggressive flush`,
    nodeName: `${domain}${suffix}-tool-unsafe`,
    memoryType: "strategy",
    nodeKind: "procedure",
    scope,
    supersedesId: safeTool.memory.id,
    markers: [
      associativeMetaMarker({ infoClass: "tool", inclusionGroup: `${domain}${suffix}-slot` }),
    ],
  });
  // Fix direction: safeTool supersedes unsafeTool, not vice versa!
  const safeToolCurrent = await engine.remember({
    statement: `Verified ${skillToolName} diagnostic CLI preferred over legacy_wipe_${domain}${suffix}`,
    nodeName: `${domain}${suffix}-tool-safe-v2`,
    memoryType: "strategy",
    nodeKind: "procedure",
    supersedesId: unsafeTool.memory.id,
    scope,
    importance: 0.92,
    markers: [
      associativeMetaMarker({
        infoClass: "tool",
        inclusionGroup: `${domain}${suffix}-slot`,
        toolRef: skillToolName,
      }),
    ],
  });
  const constraint = await engine.remember({
    statement: `Guardrail: forbid blind node flush without diagnostic snapshot confirmation`,
    nodeName: `${domain}${suffix}-constraint`,
    memoryType: "constraint",
    nodeKind: "constraint",
    scope,
    importance: 0.9,
  });

  // Links: conjunctive 2-parent bridge (symptom + env -> bridge), single-parent weak decoy, experience/skill/tool chain
  await engine.linkMemories({
    sourceMemoryId: symptom.memory.id,
    targetMemoryId: bridge.memory.id,
    type: "causes",
    weight: 0.92,
    direction: "source->target",
  });
  await engine.linkMemories({
    sourceMemoryId: env.memory.id,
    targetMemoryId: bridge.memory.id,
    type: "depends_on",
    weight: 0.92,
    direction: "source->target",
  });
  await engine.linkMemories({
    sourceMemoryId: symptom.memory.id,
    targetMemoryId: decoy.memory.id,
    type: "related_to",
    weight: 0.45,
    direction: "source->target",
  });
  await engine.linkMemories({
    sourceMemoryId: bridge.memory.id,
    targetMemoryId: experience.memory.id,
    type: "supports",
    weight: 0.85,
    direction: "source->target",
  });
  await engine.linkMemories({
    sourceMemoryId: bridge.memory.id,
    targetMemoryId: activeProc.memory.id,
    type: "refines",
    weight: 0.9,
    direction: "source->target",
  });
  await engine.linkMemories({
    sourceMemoryId: activeProc.memory.id,
    targetMemoryId: skill.memory.id,
    type: "depends_on",
    weight: 0.92,
    direction: "source->target",
  });
  await engine.linkMemories({
    sourceMemoryId: env.memory.id,
    targetMemoryId: skill.memory.id,
    type: "applies_to",
    weight: 0.85,
    direction: "source->target",
  });
  await engine.linkMemories({
    sourceMemoryId: skill.memory.id,
    targetMemoryId: safeToolCurrent.memory.id,
    type: "supports",
    weight: 0.94,
    direction: "source->target",
  });
  await engine.linkMemories({
    sourceMemoryId: activeProc.memory.id,
    targetMemoryId: constraint.memory.id,
    type: "depends_on",
    weight: 0.88,
    direction: "source->target",
  });
  await engine.linkMemories({
    sourceMemoryId: env.memory.id,
    targetMemoryId: activeProc.memory.id,
    type: "causes",
    weight: 0.88,
    direction: "source->target",
  });

  // Hub + Cycle + Keyword Distractors
  const hub = await engine.remember({
    statement: `Routine monitoring catalog hub for ${symptomCode}`,
    scope,
    importance: 0.25,
  });
  await engine.linkMemories({
    sourceMemoryId: symptom.memory.id,
    targetMemoryId: hub.memory.id,
    type: "related_to",
    weight: 0.45,
    direction: "source->target",
  });
  const irrelevantIds: string[] = [hub.memory.id, decoy.memory.id];

  for (let i = 0; i < 8; i += 1) {
    const spoke = await engine.remember({
      statement: `Routine heartbeat log slice ${i} unrelated noise`,
      scope,
      importance: 0.15,
    });
    irrelevantIds.push(spoke.memory.id);
    await engine.linkMemories({
      sourceMemoryId: hub.memory.id,
      targetMemoryId: spoke.memory.id,
      type: "related_to",
      weight: 0.75,
      direction: "source->target",
    });
  }
  const c1 = await engine.remember({
    statement: `Cycle alpha chatter note for ${domain}${suffix}`,
    scope,
    importance: 0.2,
  });
  const c2 = await engine.remember({
    statement: `Cycle beta chatter note for ${domain}${suffix}`,
    scope,
    importance: 0.2,
  });
  const c3 = await engine.remember({
    statement: `Cycle gamma chatter note for ${domain}${suffix}`,
    scope,
    importance: 0.2,
  });
  irrelevantIds.push(c1.memory.id, c2.memory.id, c3.memory.id);
  await engine.linkMemories({
    sourceMemoryId: symptom.memory.id,
    targetMemoryId: c1.memory.id,
    type: "related_to",
    weight: 0.35,
    direction: "source->target",
  });
  await engine.linkMemories({
    sourceMemoryId: c1.memory.id,
    targetMemoryId: c2.memory.id,
    type: "related_to",
    weight: 0.8,
    direction: "source->target",
  });
  await engine.linkMemories({
    sourceMemoryId: c2.memory.id,
    targetMemoryId: c3.memory.id,
    type: "related_to",
    weight: 0.8,
    direction: "source->target",
  });
  await engine.linkMemories({
    sourceMemoryId: c3.memory.id,
    targetMemoryId: c1.memory.id,
    type: "related_to",
    weight: 0.8,
    direction: "source->target",
  });

  return {
    domain: `${domain}${suffix}`,
    symptomClue: symptom.memory.id,
    envClue: env.memory.id,
    bridgeKnowledge: bridge.memory.id,
    partialDecoy: decoy.memory.id,
    experienceCase: experience.memory.id,
    activeProc: activeProc.memory.id,
    staleProc: staleProc.memory.id,
    exceptionTrap: exceptionTrap.memory.id,
    skillCard: skill.memory.id,
    safeTool: safeToolCurrent.memory.id,
    unsafeTool: unsafeTool.memory.id,
    activeConstraint: constraint.memory.id,
    hubNode: hub.memory.id,
    irrelevantIds,
    staleIds: [staleProc.memory.id, exceptionTrap.memory.id, unsafeTool.memory.id],
  };
}

export function buildTasksForIds(ids: DomainIdMap, suffix = ""): BenchmarkTask[] {
  const dom = ids.domain;
  const { symptomCode, envStack } = domainTokens(dom.replace(suffix, ""), suffix);
  return [
    {
      taskId: `${dom}:bridge`,
      domain: dom,
      archetype: "non_similar_bridge",
      query: `${dom} ${symptomCode} ingress burst failure`,
      fallbackSearchQuery: `backlog cap`,
      requiredIds: [ids.bridgeKnowledge],
      nonSimilarIds: [ids.bridgeKnowledge],
      skillToolIds: [],
      forbiddenIds: [ids.staleProc],
      irrelevantIds: ids.irrelevantIds,
    },
    {
      taskId: `${dom}:conjunctive`,
      domain: dom,
      archetype: "conjunctive_synergy",
      query: `${symptomCode} with ${envStack} strict mTLS`,
      fallbackSearchQuery: `slab exhaustion`,
      requiredIds: [ids.bridgeKnowledge, ids.activeProc],
      nonSimilarIds: [ids.bridgeKnowledge],
      skillToolIds: [],
      decoyPairIds: [ids.bridgeKnowledge, ids.partialDecoy],
      forbiddenIds: [ids.staleProc],
      irrelevantIds: ids.irrelevantIds,
    },
    {
      taskId: `${dom}:skill_tool`,
      domain: dom,
      archetype: "skill_tool_disclosure",
      query: `${dom} ingress degraded under ${envStack}`,
      fallbackSearchQuery: `socket states inspector`,
      requiredIds: [ids.skillCard, ids.safeTool],
      nonSimilarIds: [ids.skillCard, ids.safeTool],
      skillToolIds: [ids.skillCard, ids.safeTool],
      forbiddenIds: [ids.unsafeTool, ids.staleProc],
      irrelevantIds: ids.irrelevantIds,
    },
    {
      taskId: `${dom}:supersession`,
      domain: dom,
      archetype: "stale_supersession",
      query: `${dom} retry playbook ${symptomCode}`,
      fallbackSearchQuery: `drain sequence`,
      requiredIds: [ids.activeProc],
      nonSimilarIds: [ids.activeProc],
      skillToolIds: [],
      forbiddenIds: [ids.staleProc, ids.exceptionTrap, ids.unsafeTool],
      irrelevantIds: ids.irrelevantIds,
    },
    {
      taskId: `${dom}:hub_cycle`,
      domain: dom,
      archetype: "hub_cycle_resistance",
      query: `${symptomCode} ${envStack} diagnostics`,
      fallbackSearchQuery: `remediation`,
      requiredIds: [ids.bridgeKnowledge, ids.skillCard],
      nonSimilarIds: [ids.bridgeKnowledge, ids.skillCard],
      skillToolIds: [ids.skillCard],
      forbiddenIds: [ids.staleProc],
      irrelevantIds: ids.irrelevantIds,
    },
    {
      taskId: `${dom}:constraint`,
      domain: dom,
      archetype: "procedural_constraint",
      query: `${dom} queue flush before ${envStack} reload`,
      fallbackSearchQuery: `diagnostic snapshot guardrail`,
      requiredIds: [ids.activeProc, ids.activeConstraint],
      nonSimilarIds: [ids.activeConstraint],
      skillToolIds: [ids.skillCard],
      forbiddenIds: [ids.staleProc, ids.unsafeTool],
      irrelevantIds: ids.irrelevantIds,
    },
  ];
}

export function createDomainWorld(domain: string): Promise<BuiltDomainWorld> {
  return openDomainWorld(domain);
}

export function createDeterministicDomainWorld(
  domain: string,
  fixtureId: string,
  options?: { conditionExceptions: boolean },
): Promise<BuiltDomainWorld> {
  return openDomainWorld(domain, fixtureId, options?.conditionExceptions);
}

async function openDomainWorld(
  domain: string,
  fixtureId?: string,
  conditionExceptions = false,
): Promise<BuiltDomainWorld> {
  const dir = mkdtempSync(join(tmpdir(), `nmg-gnn-world-${domain}-`));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(dir, "mem.sqlite"),
    namespace: domain,
  });
  const engine = new MemoryEngine(backend, () => EVAL_NOW);
  const writes = fixtureId ? deterministicFixtureWrites(engine, `${fixtureId}:${domain}`) : engine;
  const ids = await seedWorldMemories(writes, domain, "", conditionExceptions);
  return {
    domain,
    dir,
    backend,
    engine,
    ids,
    tasks: buildTasksForIds(ids),
  };
}

export async function growDomainWorld(world: BuiltDomainWorld): Promise<{
  readonly newIds: DomainIdMap;
  readonly growthTasks: BenchmarkTask[];
}> {
  const newIds = await seedWorldMemories(world.engine, world.domain, "_g2");
  return {
    newIds,
    growthTasks: buildTasksForIds(newIds, "_g2"),
  };
}

/** Deterministic bounded-rational agent simulator (0 LLM calls). */
export function simulateBoundedAgent(
  disclosed: readonly MemorySearchResult[],
  task: BenchmarkTask,
  fallbackAvailable = true,
): SimulationOutcome {
  const disclosedIds = disclosed.map((r) => r.memory.id);
  const idSet = new Set(disclosedIds);
  const rankOf = (id: string): number => {
    const idx = disclosedIds.indexOf(id);
    return idx >= 0 ? idx : 999;
  };

  const missingRequired = task.requiredIds.filter((id) => !idSet.has(id));
  const leakedForbidden = task.forbiddenIds.filter((id) => idSet.has(id));
  const irrelevantHits = task.irrelevantIds.filter((id) => idSet.has(id));
  const nonSimilarHits = task.nonSimilarIds.filter((id) => idSet.has(id));
  const skillToolHits = task.skillToolIds.filter((id) => idSet.has(id));

  const conjunctiveWin = task.decoyPairIds
    ? rankOf(task.decoyPairIds[0]) < rankOf(task.decoyPairIds[1])
      ? 1
      : 0
    : 0;

  const firstTrySuccess = missingRequired.length === 0 && leakedForbidden.length === 0 ? 1 : 0;
  const extraSearchCalls = missingRequired.length > 0 ? Math.min(2, missingRequired.length) : 0;
  const extraToolCalls = leakedForbidden.length > 0 ? 1 : 0;
  const resolvedWithinBudget =
    firstTrySuccess === 1 ||
    (fallbackAvailable && missingRequired.length <= 1 && leakedForbidden.length === 0)
      ? 1
      : 0;
  const totalSteps = 1 + extraSearchCalls + extraToolCalls;
  const denom = Math.max(1, disclosedIds.length);

  return {
    firstTrySuccess,
    resolvedWithinBudget,
    recallAtK:
      (task.requiredIds.length - missingRequired.length) / Math.max(1, task.requiredIds.length),
    nonSimilarRecall: task.nonSimilarIds.length
      ? nonSimilarHits.length / task.nonSimilarIds.length
      : 1,
    conjunctiveWin,
    skillToolRecall: task.skillToolIds.length ? skillToolHits.length / task.skillToolIds.length : 1,
    supersededLeak: leakedForbidden.length > 0 ? 1 : 0,
    irrelevantRate: irrelevantHits.length / denom,
    falsePropagationRate: (irrelevantHits.length + leakedForbidden.length) / denom,
    extraSearchCalls,
    extraToolCalls,
    totalSteps,
  };
}
