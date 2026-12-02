import { associativeMetaMarker } from "../../src/engine/operators/associative-activation.ts";
import type { MemoryEngine } from "../../src/engine/engine.ts";
import type { MemoryScope } from "../../src/engine/types.ts";
import { deterministicFixtureWrites, type BenchmarkTask, type BuiltDomainWorld } from "./worlds.ts";

export const EVIDENCE_EXPANSION_FIXTURE = "evidence-expansion-v1";

type BridgeKind = "graph_link" | "evidence_locator";

interface Chain {
  readonly a: string;
  readonly b: string;
  readonly c: string;
  readonly d: string;
  readonly locator: string;
}

export interface ExplorationCase {
  readonly task: BenchmarkTask;
  readonly scope: MemoryScope;
  readonly limit: number;
  readonly suite: "heldout" | BridgeKind;
  readonly chain?: Chain;
  readonly control?: "direct_control" | "exception_control";
}

const SCENARIOS = [
  ["thumbnail worker", "stale image generation"],
  ["audio renderer", "stale output manifest"],
  ["catalog builder", "stale shard pointer"],
  ["invoice exporter", "old schema checkpoint"],
  ["document preview", "stale conversion cache"],
  ["inventory sync", "outdated source cursor"],
  ["summary pipeline", "stale snapshot pointer"],
  ["search indexer", "old segment manifest"],
] as const;

async function seedChain(
  engine: MemoryEngine,
  scope: MemoryScope,
  kind: BridgeKind,
  incident: string,
  system: string,
  root: string,
): Promise<Chain> {
  const writes = deterministicFixtureWrites(engine, `${EVIDENCE_EXPANSION_FIXTURE}:${scope.world}`);
  const a = await writes.remember({
    scope,
    eventTime: "2026-11-14T10:00:00Z",
    statement: `${incident} on ${system}: the first observation recorded marker amberclue.`,
  });
  const b = await writes.remember({
    scope,
    eventTime: "2026-11-15T10:00:00Z",
    statement: `${incident} on ${system}: the independent second observation recorded marker violetclue.`,
  });
  const locator = `LOC-${incident.split("-")[1]}-${kind === "graph_link" ? "G" : "E"}9`;
  const c = await writes.remember({
    scope,
    eventTime: "2026-11-16T10:00:00Z",
    statement: "The paired observations identify the incident correlation record.",
    evidence:
      kind === "evidence_locator"
        ? `Cross-check of two independent logs confirmed the ${root}. The archive indexed the verified remedy under this key.\nLookup: ${locator}`
        : `Cross-check of two independent logs confirmed the ${root}. The incident correlation is linked to the verified remedy.`,
    markers: [associativeMetaMarker({ requireAllTriggers: ["amberclue", "violetclue"] })],
  });
  const d = await writes.remember({
    scope,
    eventTime: "2026-11-17T10:00:00Z",
    statement: `${locator} Verified remedy: refresh the affected pointer and confirm the rebuilt output against the archived checksum.`,
    recallTriggers: [locator],
  });
  const distractor = await writes.remember({
    scope,
    eventTime: "2026-11-18T10:00:00Z",
    statement: "A related monitoring note describes an unrelated periodic dashboard refresh.",
  });
  const link = (sourceMemoryId: string, targetMemoryId: string) =>
    writes.linkMemories({
      sourceMemoryId,
      targetMemoryId,
      type: "supports",
      direction: "source->target",
      weight: 0.8,
    });
  const chain = { a: a.memory.id, b: b.memory.id, c: c.memory.id, d: d.memory.id, locator };
  await link(chain.a, chain.c);
  await link(chain.b, chain.c);
  await link(chain.a, distractor.memory.id);
  if (kind === "graph_link") await link(chain.c, chain.d);
  return chain;
}

async function makeBridgeCase(
  world: BuiltDomainWorld,
  domainIndex: number,
  kind: BridgeKind,
): Promise<ExplorationCase> {
  const [system, root] = SCENARIOS[domainIndex % SCENARIOS.length]!;
  const incident = `INC-${domainIndex + 201}${kind === "graph_link" ? "A" : "B"}`;
  const scope = { world: `${world.domain}-${kind}` };
  const chain = await seedChain(world.engine, scope, kind, incident, system, root);
  return {
    suite: kind,
    scope,
    limit: 2,
    chain,
    task: {
      taskId: `${world.domain}:${kind}`,
      domain: world.domain,
      archetype: "conjunctive_synergy",
      query: `${incident} on ${system}: diagnose the incident and identify the verified remedy.`,
      fallbackSearchQuery: "verified remedy",
      requiredIds: [chain.c, chain.d],
      nonSimilarIds: [chain.c, chain.d],
      skillToolIds: [],
      forbiddenIds: [],
      irrelevantIds: [],
    },
  };
}

export async function buildExplorationCases(
  world: BuiltDomainWorld,
  domainIndex: number,
): Promise<ExplorationCase[]> {
  const heldout = world.tasks.map((task): ExplorationCase => ({
    task,
    scope: { world: world.domain },
    limit: 6,
    suite: "heldout",
  }));
  const graph = await makeBridgeCase(world, domainIndex, "graph_link");
  const locator = await makeBridgeCase(world, domainIndex, "evidence_locator");
  return [...heldout, graph, locator];
}
