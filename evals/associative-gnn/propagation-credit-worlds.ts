import type { MemoryRecord, MemorySearchResult, NodeRelationType } from "../../src/engine/types.ts";
import { evidenceText } from "./evidence-expansion.ts";
import type { ExplorationCase } from "./evidence-expansion-worlds.ts";
import { deterministicFixtureWrites, type BuiltDomainWorld } from "./worlds.ts";

export const FIXTURE = "propagation-credit-v2";
export const KINDS = ["joint", "single", "joint_distractor"] as const;
export const ROUTES = ["stored_edge", "read_lookup"] as const;
export const MASKS = ["both", "a_only", "b_only", "neither"] as const;
export type ClueMask = (typeof MASKS)[number];
type Kind = (typeof KINDS)[number];
type Route = (typeof ROUTES)[number];

export interface CreditCase extends ExplorationCase {
  readonly kind: Kind;
  readonly route: Route;
  readonly a: string;
  readonly b: string;
  readonly c: string;
  readonly alternative: string;
  readonly d: string;
  readonly heading: string;
  readonly winningBridge: string;
  readonly ruleFields: Readonly<Record<string, readonly string[]>>;
}

const TRAIN_PROSE = [
  ["build lane", "timing band", "bicycle ratchet", "ingress collector"],
  ["release rail", "payload family", "maple cradle", "event forwarder"],
  ["adapter pack", "scheduler class", "slate tumbler", "snapshot builder"],
  ["service ring", "cache group", "mosaic ratel", "inventory exporter"],
] as const;
const HELDOUT_PROSE = [
  ["ledger division", "handover shift", "paper lantern", "payment closer"],
  ["render docket", "sample grade", "cedar compass", "media normalizer"],
  ["stock register", "courier circuit", "silver awning", "dispatch sorter"],
  ["office series", "intake class", "granite hammock", "form converter"],
] as const;
const VALUES = ["zephyr", "nutmeg", "osprey", "vireo", "willow", "sable", "hemlock", "jasper"];
const BRIDGE_PREVIEW = "An operator left a handover note for a later cross-check.";

/** Discard storage-only reference numbers from either bridge's model features. */
export function creditPreview(memory: MemoryRecord): MemoryRecord {
  return memory.statement.startsWith(BRIDGE_PREVIEW)
    ? { ...memory, statement: BRIDGE_PREVIEW }
    : memory;
}

export type FollowKey = { readonly heading: string; readonly query: string };

function quotedPhrases(text: string): string[] {
  return [...text.matchAll(/"([^"\n]+)"|“([^”\n]+)”/gu)].map((match) => match[1] ?? match[2]!);
}

/** The first quoted phrase in the exact note is its catalogue heading. Later quotes name fields. */
export function readFollowKey(
  exact: MemorySearchResult,
  visible: readonly MemorySearchResult[],
): FollowKey | null {
  const [heading, ...fields] = quotedPhrases(evidenceText(exact));
  if (!heading || fields.length === 0) return null;
  const values = new Map(
    visible.flatMap(({ memory }) => {
      const [field, value] = quotedPhrases(memory.statement);
      return field && value ? [[field, value] as const] : [];
    }),
  );
  const keys = fields.map((field) => values.get(field));
  return keys.every((value) => value !== undefined)
    ? { heading, query: [heading, ...keys].join(" ") }
    : null;
}

function bridgeEvidence(heading: string, fields: readonly string[], heldout: boolean) {
  if (heldout) {
    const names = fields.map((field) => `“${field}”`).join(" and ");
    return `The service desk filed the resolution with the heading “${heading}”. Before applying it, match the value recorded for ${names} in the incident notes.`;
  }
  const names = fields.map((field) => `"${field}"`).join(" and ");
  return `The runbook index calls this entry "${heading}". Retrieve the version filed for ${names} in the current observations.`;
}

async function writeBridge(
  writes: ReturnType<typeof deterministicFixtureWrites>,
  scope: CreditCase["scope"],
  margin: number,
  evidence: string,
) {
  return (
    await writes.remember({
      scope,
      nodeName: `cross-reference-${margin}`,
      statement: `${BRIDGE_PREVIEW} Entry reference ${margin + 1}.`,
      evidence,
    })
  ).memory.id;
}

async function makeCase(
  world: BuiltDomainWorld,
  index: number,
  kind: Kind,
  route: Route,
  heldout: boolean,
): Promise<CreditCase> {
  const templates = heldout ? HELDOUT_PROSE : TRAIN_PROSE;
  const [fieldA, fieldB, heading, system] = templates[index % templates.length]!;
  const tagA = VALUES[(index * 3 + 1) % VALUES.length]!;
  const tagB = VALUES[(index * 5 + 2) % VALUES.length]!;
  const wrongHeading = heldout ? "bronze sundial" : "plum sash";
  const absent = heldout ? "unfiled exception stamp" : "missing validation sheet";
  const fieldsC =
    kind === "joint" ? [fieldA, fieldB] : kind === "single" ? [fieldA] : [fieldA, fieldB, absent];
  const fieldsOther = kind === "joint_distractor" ? [fieldA] : [fieldA, fieldB, absent];
  const caseNumber = `supportcase${index + (heldout ? 400 : 100)}`;
  const scope = { world: `${world.domain}-credit-${kind}-${route}` };
  const writes = deterministicFixtureWrites(world.engine, `${FIXTURE}:${scope.world}`);
  const obs = async (name: string, statement: string) =>
    (await writes.remember({ scope, nodeName: name, statement })).memory.id;
  const cue = (field: string, value: string) =>
    heldout
      ? `For ${caseNumber}, the ${system} handover wrote “${field}” as “${value}”.`
      : `${caseNumber} on the ${system}. The observation names "${field}" with value "${value}".`;
  const a = await obs("source-left", cue(fieldA, tagA));
  const b = await obs("source-right", cue(fieldB, tagB));
  const neutral = await obs(
    "case-intake",
    `${caseNumber} intake for the ${system}. The answer should identify the verified resolution.`,
  );
  const cIsWrong = kind === "joint_distractor";
  const position = index % 2;
  const c = await writeBridge(
    writes,
    scope,
    position,
    bridgeEvidence(cIsWrong ? wrongHeading : heading, fieldsC, heldout),
  );
  const alternative = await writeBridge(
    writes,
    scope,
    1 - position,
    bridgeEvidence(cIsWrong ? heading : wrongHeading, fieldsOther, heldout),
  );
  const winningBridge = cIsWrong ? alternative : c;
  const d = await obs(
    "catalogue-resolution",
    `${heading} ${tagA}${kind === "joint" ? ` ${tagB}` : ""}. Rebuild the working index against the archived checkpoint, then compare the checksum.`,
  );
  await linkCases({ writes, a, b, neutral, c, alternative, winningBridge, d, kind, route });
  return {
    scope,
    limit: 3,
    suite: "heldout",
    kind,
    route,
    a,
    b,
    c,
    alternative,
    d,
    heading,
    winningBridge,
    ruleFields: { [c]: fieldsC, [alternative]: fieldsOther },
    task: {
      taskId: `${world.domain}:${kind}:${route}`,
      domain: world.domain,
      archetype: "conjunctive_synergy",
      query: `${caseNumber} on ${system}. What is the verified resolution?`,
      fallbackSearchQuery: "verified resolution",
      requiredIds: [d],
      nonSimilarIds: [d],
      skillToolIds: [],
      forbiddenIds: [],
      irrelevantIds: [cIsWrong ? c : alternative],
    },
  };
}

async function linkCases(input: {
  writes: ReturnType<typeof deterministicFixtureWrites>;
  a: string;
  b: string;
  neutral: string;
  c: string;
  alternative: string;
  winningBridge: string;
  d: string;
  kind: Kind;
  route: Route;
}) {
  const { writes, a, b, neutral, c, alternative, winningBridge, d, kind, route } = input;
  const link = (
    sourceMemoryId: string,
    targetMemoryId: string,
    type: NodeRelationType,
    weight: number,
  ) =>
    writes.linkMemories({
      sourceMemoryId,
      targetMemoryId,
      type,
      weight,
      direction: "source->target",
    });
  const falseBridge = winningBridge === c ? alternative : c;
  await link(a, winningBridge, kind === "joint" ? "supports" : "causes", 0.84);
  await link(
    b,
    winningBridge,
    kind === "joint" ? "supports" : "related_to",
    kind === "joint" ? 0.83 : 0.29,
  );
  await link(a, falseBridge, "related_to", 0.58);
  await link(b, falseBridge, "related_to", 0.58);
  await link(neutral, c, "related_to", 0.33);
  await link(neutral, alternative, "related_to", 0.33);
  if (route === "stored_edge") await link(winningBridge, d, "supports", 0.91);
}

export async function buildCreditCases(world: BuiltDomainWorld, index: number, heldout: boolean) {
  const cases: CreditCase[] = [];
  for (const kind of KINDS) {
    for (const route of ROUTES) cases.push(await makeCase(world, index, kind, route, heldout));
  }
  return cases;
}

export function missingClues(fixture: CreditCase, mask: ClueMask): ReadonlySet<string> {
  const missing = [];
  if (mask === "b_only" || mask === "neither") missing.push(fixture.a);
  if (mask === "a_only" || mask === "neither") missing.push(fixture.b);
  return new Set(missing);
}
