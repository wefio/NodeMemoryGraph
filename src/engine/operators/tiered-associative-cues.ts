import type {
  AssociativeCueItem,
  AssociativeInfoClass,
  MemoryNode,
  MemoryRecord,
  MemoryRelationRecord,
  MemorySearchResult,
} from "../types.ts";
import { extractAssociativeNodeMeta } from "./associative-activation.ts";
import { buildConflictStalenessLedger } from "./associative-attention.ts";
import {
  readNodesForMemories,
  type MemoryQueryOptions,
  type MemorySnapshotPort,
} from "../hydration.ts";
import { searchableMemory, unboundMemoryNode } from "../model.ts";

/** Tier-3 supplement: short `[assoc]` cues beside primary hits and rule neighbors. */
export const TIER_THREE_ACTIVATION_THRESHOLD = 0.36;
export const TIER_THREE_MAX_CUES = 2;
export const TIER_THREE_MAX_CUE_CHARS = 240;
export const TIER_THREE_CUE_CODE_POINTS = 76;
const CF_SEED_LIMIT = 16;
const EXPLICIT_RULES = new Set(["causes", "depends_on", "applies_to"]);
const ROOT_CAUSE_CLASSES = new Set<AssociativeInfoClass>(["experience", "knowledge"]);

export interface TierThreeAnalysis {
  readonly options: MemoryQueryOptions;
  readonly exact?: RegExp;
  /** Evaluation ablation: skip explicit rule candidates; conflict gating stays active. */
  readonly explicitDisabled?: boolean;
}

interface CueSupport {
  readonly memoryId: string;
  cf: number;
  explicit: number;
  readonly sources: Set<string>;
}

interface ScoredCue {
  readonly memory: MemoryRecord;
  readonly node: MemoryNode;
  readonly infoClass: AssociativeInfoClass;
  readonly inclusionGroup: string | null;
  readonly score: number;
  readonly item: AssociativeCueItem;
  readonly cost: number;
}

function seedWeights(results: readonly MemorySearchResult[]): Map<string, number> {
  const weights = new Map<string, number>();
  results.forEach((result, rank) => {
    const direct = !result.neighborhood;
    weights.set(result.memory.id, direct ? Math.max(0.55, 1 - 0.1 * rank) : 0.4);
  });
  return weights;
}

function supportFor(map: Map<string, CueSupport>, memoryId: string): CueSupport {
  const found = map.get(memoryId);
  if (found) return found;
  const created = { memoryId, cf: 0, explicit: 0, sources: new Set<string>() };
  map.set(memoryId, created);
  return created;
}

function collectCfSupport(
  port: MemorySnapshotPort,
  weights: ReadonlyMap<string, number>,
  excluded: ReadonlySet<string>,
  into: Map<string, CueSupport>,
): void {
  for (const neighbor of port.cfNeighbors?.([...weights.keys()], CF_SEED_LIMIT) ?? []) {
    if (excluded.has(neighbor.targetMemoryId)) continue;
    const weight = weights.get(neighbor.sourceMemoryId) ?? 0.4;
    const support = supportFor(into, neighbor.targetMemoryId);
    support.cf = Math.max(support.cf, weight * neighbor.score * 0.85);
    support.sources.add(neighbor.sourceMemoryId);
  }
}

function explicitTargets(
  relation: MemoryRelationRecord,
  weights: ReadonlyMap<string, number>,
): Array<{ from: string; to: string }> {
  if (relation.sourceKind !== "memory" || relation.targetKind !== "memory") return [];
  if (!EXPLICIT_RULES.has(relation.relationType) || relation.status !== "consolidated") return [];
  const pairs = [{ from: relation.sourceId, to: relation.targetId }];
  if (relation.direction === "both") pairs.push({ from: relation.targetId, to: relation.sourceId });
  return pairs.filter((pair) => weights.has(pair.from));
}

function collectExplicitSupport(
  relations: readonly MemoryRelationRecord[],
  weights: ReadonlyMap<string, number>,
  excluded: ReadonlySet<string>,
  into: Map<string, CueSupport>,
): void {
  for (const relation of relations) {
    for (const { from, to } of explicitTargets(relation, weights)) {
      if (excluded.has(to)) continue;
      const support = supportFor(into, to);
      const strength = Math.max(0, Math.min(1, relation.weight));
      support.explicit = Math.max(support.explicit, (weights.get(from) ?? 0.4) * strength * 0.82);
      support.sources.add(from);
    }
  }
}

async function scanRelations(port: MemorySnapshotPort): Promise<MemoryRelationRecord[]> {
  const entities = await port.scan({ kind: "memoryRelation", limit: 256 });
  return entities.flatMap((entity) => (entity.kind === "memoryRelation" ? [entity.value] : []));
}

async function scanCandidates(
  port: MemorySnapshotPort,
  options: MemoryQueryOptions,
  ids: readonly string[],
): Promise<MemoryRecord[]> {
  const entities = await port.scan({
    kind: "memory",
    ids: ids.slice(0, 64),
    scope: options.scope,
    excludeScope: options.excludeScope,
    sessionId: options.sessionId,
    limit: 128,
  });
  return entities.flatMap((entity) =>
    entity.kind === "memory" &&
    searchableMemory(entity.value, options, port.now) &&
    entity.value.tier <= (options.maxTier ?? 3)
      ? [entity.value]
      : [],
  );
}

function actionableBonus(infoClass: AssociativeInfoClass): number {
  return infoClass === "knowledge" ? 0.02 : 0.06;
}

function compactCue(statement: string): { text: string; complete: boolean } {
  const chars = Array.from(statement.replace(/\s+/gu, " ").trim());
  if (chars.length <= TIER_THREE_CUE_CODE_POINTS) return { text: chars.join(""), complete: true };
  const clipped = chars
    .slice(0, TIER_THREE_CUE_CODE_POINTS - 1)
    .join("")
    .trimEnd();
  return { text: `${clipped}…`, complete: false };
}

function scoreCandidate(memory: MemoryRecord, node: MemoryNode, support: CueSupport): ScoredCue {
  const meta = extractAssociativeNodeMeta(memory, node);
  const conjunctive = Math.min(1, Math.max(0, support.sources.size - 1) / 2);
  const score = Math.min(
    1,
    Math.max(support.cf, support.explicit) + 0.14 * conjunctive + actionableBonus(meta.infoClass),
  );
  const cue = compactCue(memory.statement);
  const item: AssociativeCueItem = {
    memoryId: memory.id,
    nodeName: node.canonicalName,
    infoClass: meta.infoClass,
    hop: 1,
    activation: Number(score.toFixed(4)),
    cue: cue.text,
    previewComplete: cue.complete,
    path: [],
  };
  return {
    memory,
    node,
    infoClass: meta.infoClass,
    inclusionGroup: meta.inclusionGroup,
    score,
    item,
    cost: cue.text.length + meta.infoClass.length + 22,
  };
}

function nodeKey(cue: ScoredCue): string {
  return cue.node.id || `memory:${cue.memory.id}`;
}

/** Two-slot mini-knapsack: one root-cause cue, one action cue, one cue per node/group. */
export function packTierThreeCues(
  scored: readonly ScoredCue[],
  maxCues = TIER_THREE_MAX_CUES,
  maxChars = TIER_THREE_MAX_CUE_CHARS,
): AssociativeCueItem[] {
  const ranked = [...scored].sort((a, b) => b.score - a.score);
  const chosen: ScoredCue[] = [];
  const nodes = new Set<string>();
  const groups = new Set<string>();
  let used = 0;
  const tryAdd = (cue: ScoredCue | undefined): void => {
    if (!cue || chosen.length >= maxCues || used + cue.cost > maxChars) return;
    if (chosen.includes(cue) || nodes.has(nodeKey(cue))) return;
    if (cue.inclusionGroup && groups.has(cue.inclusionGroup)) return;
    chosen.push(cue);
    nodes.add(nodeKey(cue));
    if (cue.inclusionGroup) groups.add(cue.inclusionGroup);
    used += cue.cost;
  };
  const eligible = (pickRoot: boolean) =>
    ranked.find(
      (cue) =>
        ROOT_CAUSE_CLASSES.has(cue.infoClass) === pickRoot &&
        !nodes.has(nodeKey(cue)) &&
        !(cue.inclusionGroup && groups.has(cue.inclusionGroup)),
    );
  tryAdd(eligible(true));
  tryAdd(eligible(false));
  for (const cue of ranked) tryAdd(cue);
  return chosen.map((cue) => cue.item);
}

function activationThreshold(options: MemoryQueryOptions): number {
  const override = options.associativeParams?.cueActivationThreshold;
  return typeof override === "number" && Number.isFinite(override)
    ? override
    : TIER_THREE_ACTIVATION_THRESHOLD;
}

/**
 * Build Tier-3 cues from behavioral co-use and high-signal explicit rules.
 * Candidates already disclosed in Tier 1/2, stale, superseded or contradicted are excluded.
 */
export async function expandTierThreeAssociativeCues(
  port: MemorySnapshotPort,
  analysis: TierThreeAnalysis,
  results: readonly MemorySearchResult[],
): Promise<AssociativeCueItem[]> {
  const { options } = analysis;
  if (analysis.exact || options.includeAssociativeCues === false || !results.length) return [];
  const weights = seedWeights(results);
  const excluded = new Set(weights.keys());
  const support = new Map<string, CueSupport>();
  collectCfSupport(port, weights, excluded, support);
  const relations = await scanRelations(port);
  if (!analysis.explicitDisabled) collectExplicitSupport(relations, weights, excluded, support);
  const threshold = activationThreshold(options);
  const plausible = [...support.values()].filter(
    (entry) => Math.max(entry.cf, entry.explicit) + 0.06 >= threshold,
  );
  if (!plausible.length) return [];
  const memories = await scanCandidates(
    port,
    options,
    plausible.map((entry) => entry.memoryId),
  );
  return rankVisibleCandidates(port, results, relations, memories, support, threshold);
}

async function rankVisibleCandidates(
  port: MemorySnapshotPort,
  results: readonly MemorySearchResult[],
  relations: readonly MemoryRelationRecord[],
  memories: readonly MemoryRecord[],
  support: ReadonlyMap<string, CueSupport>,
  threshold: number,
): Promise<AssociativeCueItem[]> {
  const ledger = buildConflictStalenessLedger(
    [...results.map((result) => result.memory), ...memories],
    relations,
    Date.parse(port.now),
  );
  const nodeEntities = await readNodesForMemories(port, memories);
  const nodes = new Map(
    nodeEntities.flatMap((entity) =>
      entity.kind === "node" ? [[entity.value.id, entity.value] as const] : [],
    ),
  );
  const scored: ScoredCue[] = [];
  for (const memory of memories) {
    const node = nodes.get(memory.nodeId) ?? unboundMemoryNode(memory.residence, port.now);
    const entry = support.get(memory.id);
    if (!entry || isSuppressed(ledger, memory.id)) continue;
    const cue = scoreCandidate(memory, node, entry);
    if (cue.score >= threshold) scored.push(cue);
  }
  return packTierThreeCues(scored);
}

function isSuppressed(
  ledger: ReturnType<typeof buildConflictStalenessLedger>,
  memoryId: string,
): boolean {
  return (
    ledger.staleIds.has(memoryId) ||
    ledger.supersededIds.has(memoryId) ||
    ledger.contradictedIds.has(memoryId)
  );
}
