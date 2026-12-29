import type { MemoryEntityQuery } from "../backends/backend.ts";
import {
  hydrateCandidates,
  type MemoryQueryOptions,
  type MemorySnapshotPort,
} from "./hydration.ts";
import { memoryIdentity } from "./model.ts";
import { capSupplementalTailScores } from "./operators/page-stitch-operators.ts";
import {
  statementSimilarityFromTokens,
  statementSimilarityTokens,
} from "./operators/search-ranking.ts";
import type {
  FollowUpStats,
  MemoryRecord,
  MemoryRelationRecord,
  MemorySearchResult,
  RecordFollowUpInput,
  SearchFollowUpSignal,
  SuppressFollowUpInput,
} from "./types.ts";

export const FOLLOW_UP_MIN_HITS = 3;
export const FOLLOW_UP_MIN_PROBABILITY = 0.5;
export const FOLLOW_UP_MAX_PER_SEARCH = 2;
const FOLLOW_UP_ANCHOR_LIMIT = 5;
const FOLLOW_UP_SIMILARITY_THRESHOLD = 0.55;
const FOLLOW_UP_RELATION_SCAN_LIMIT = 512;

interface FollowUpCandidate {
  targetMemoryId: string;
  sourceMemoryId: string;
  hits: number;
  trials: number;
}

interface ConsensusMember {
  memory: MemoryRecord;
  sessionId: string;
  sourceMemoryId: string;
  tokens: ReadonlySet<string>;
}

interface ConsensusCluster {
  representative: ConsensusMember;
  sessions: Set<string>;
  countsByTarget: Map<string, number>;
}

export function followUpEdgeId(namespace: string, sourceId: string, targetId: string): string {
  return memoryIdentity(namespace, "follow_up", sourceId, targetId);
}

export function isActiveFollowUp(stats?: FollowUpStats): boolean {
  if (!stats || stats.suppressed) return false;
  if (stats.hits < FOLLOW_UP_MIN_HITS || stats.trials < stats.hits) return false;
  return stats.hits / stats.trials >= FOLLOW_UP_MIN_PROBABILITY;
}

function pairKey(sourceId: string, targetId: string): string {
  return `${sourceId}\0${targetId}`;
}

function followUpRelationBase(
  id: string,
  sourceId: string,
  targetId: string,
  now: string,
  existing?: MemoryRelationRecord,
): Omit<MemoryRelationRecord, "weight" | "status" | "followUp"> {
  return {
    id: existing?.id ?? id,
    sourceId: existing?.sourceId ?? sourceId,
    targetId: existing?.targetId ?? targetId,
    sourceKind: "memory",
    targetKind: "memory",
    relationType: "followed_by",
    direction: "source->target",
    origin: "follow_up",
    createdAt: existing?.createdAt ?? now,
  };
}

function initialFollowUpStats(now: string): FollowUpStats {
  return { hits: 0, trials: 0, lastSeenAt: now };
}

function nextFollowUpStats(
  prev: FollowUpStats,
  input: RecordFollowUpInput,
  now: string,
): FollowUpStats {
  const outcome = input.outcome ?? "hit";
  const allowHit = outcome === "hit" && input.userInitiated !== false;
  const isNewTrial = prev.lastTrialSessionId !== input.sessionId;
  const isNewHit = allowHit && prev.lastHitSessionId !== input.sessionId;
  const hits = prev.hits + (isNewHit ? 1 : 0);
  const trials = Math.max(hits, prev.trials + (isNewTrial ? 1 : 0));
  const lastHitSessionId = isNewHit ? input.sessionId : prev.lastHitSessionId;
  const lastTrialSessionId = isNewTrial ? input.sessionId : prev.lastTrialSessionId;
  return {
    hits,
    trials,
    lastSeenAt: now,
    ...(lastHitSessionId !== undefined ? { lastHitSessionId } : {}),
    ...(lastTrialSessionId !== undefined ? { lastTrialSessionId } : {}),
    ...(prev.suppressed !== undefined ? { suppressed: prev.suppressed } : {}),
  };
}

export function applyFollowUpObservation(
  existing: MemoryRelationRecord | undefined,
  input: RecordFollowUpInput,
  id: string,
  now: string,
): MemoryRelationRecord {
  if (existing?.followUp?.suppressed) return existing;
  const prev = existing?.followUp ?? initialFollowUpStats(now);
  const followUp = nextFollowUpStats(prev, input, now);
  const weight = followUp.trials > 0 ? followUp.hits / followUp.trials : 0;
  return {
    ...followUpRelationBase(id, input.sourceMemoryId, input.targetMemoryId, now, existing),
    weight,
    status: "consolidated",
    followUp,
  };
}

export function applyFollowUpSuppression(
  existing: MemoryRelationRecord | undefined,
  input: SuppressFollowUpInput,
  id: string,
  now: string,
): MemoryRelationRecord {
  const suppressed = input.suppressed ?? true;
  const prev = existing?.followUp ?? initialFollowUpStats(now);
  const followUp: FollowUpStats = { ...prev, lastSeenAt: now, suppressed };
  const weight = followUp.trials > 0 ? followUp.hits / followUp.trials : 0;
  return {
    ...followUpRelationBase(id, input.sourceMemoryId, input.targetMemoryId, now, existing),
    weight,
    status: suppressed ? "demoted" : "consolidated",
    followUp,
  };
}

function resultSessionId(result: MemorySearchResult): string | undefined {
  return (
    result.memory.sourceSessionId ||
    result.memory.sessionId ||
    result.evidence?.sessionId ||
    undefined
  );
}

function compareFollowUpCandidates(left: FollowUpCandidate, right: FollowUpCandidate): number {
  const leftProb = left.hits / left.trials;
  const rightProb = right.hits / right.trials;
  return (
    rightProb - leftProb ||
    right.hits - left.hits ||
    left.targetMemoryId.localeCompare(right.targetMemoryId)
  );
}

function collectPersistedFollowUps(
  relations: readonly MemoryRelationRecord[],
  anchorIds: ReadonlySet<string>,
): { candidates: FollowUpCandidate[]; suppressedPairs: Set<string> } {
  const candidates: FollowUpCandidate[] = [];
  const suppressedPairs = new Set<string>();
  for (const rel of relations) {
    if (rel.relationType !== "followed_by" || rel.sourceKind !== "memory") continue;
    if (rel.targetKind !== "memory") continue;
    if (rel.followUp?.suppressed) {
      suppressedPairs.add(pairKey(rel.sourceId, rel.targetId));
      continue;
    }
    if (!anchorIds.has(rel.sourceId)) continue;
    if (rel.status !== "consolidated" || !isActiveFollowUp(rel.followUp)) continue;
    const stats = rel.followUp!;
    candidates.push({
      targetMemoryId: rel.targetId,
      sourceMemoryId: rel.sourceId,
      hits: stats.hits,
      trials: stats.trials,
    });
  }
  return { candidates, suppressedPairs };
}

function findMatchingCluster(
  clusters: readonly ConsensusCluster[],
  member: ConsensusMember,
): ConsensusCluster | undefined {
  for (const cluster of clusters) {
    if (cluster.representative.memory.id === member.memory.id) return cluster;
    if (
      statementSimilarityFromTokens(cluster.representative.tokens, member.tokens) >=
      FOLLOW_UP_SIMILARITY_THRESHOLD
    ) {
      return cluster;
    }
  }
  return undefined;
}

function pickClusterTarget(cluster: ConsensusCluster): string {
  let bestId = cluster.representative.memory.id;
  let bestCount = -1;
  for (const [targetId, count] of cluster.countsByTarget) {
    if (count > bestCount || (count === bestCount && targetId < bestId)) {
      bestId = targetId;
      bestCount = count;
    }
  }
  return bestId;
}

function buildConsensusCandidates(
  port: MemorySnapshotPort,
  anchors: readonly MemorySearchResult[],
  baseQuery: MemoryEntityQuery,
  suppressedPairs: ReadonlySet<string>,
): FollowUpCandidate[] {
  if (!port.adjacentSources) return [];
  const anchorSessions = new Map<string, MemorySearchResult>();
  for (const anchor of anchors) {
    const sid = resultSessionId(anchor);
    if (sid && !anchorSessions.has(sid)) anchorSessions.set(sid, anchor);
  }
  const trials = anchorSessions.size;
  if (trials < FOLLOW_UP_MIN_HITS) return [];

  const clusters: ConsensusCluster[] = [];
  for (const [sessionId, anchor] of anchorSessions) {
    const neighbors = port.adjacentSources(anchor.evidence, {
      ...baseQuery,
      scope: anchor.memory.scope,
      limit: 6,
    });
    const nextUser = neighbors.find(
      (n) =>
        n.relation === "next_turn" &&
        n.entity.value.status === "active" &&
        n.entity.value.sourceActor === "user" &&
        !suppressedPairs.has(pairKey(anchor.memory.id, n.entity.value.id)),
    );
    if (!nextUser) continue;
    const memory = nextUser.entity.value;
    const member: ConsensusMember = {
      memory,
      sessionId,
      sourceMemoryId: anchor.memory.id,
      tokens: statementSimilarityTokens(memory.statement),
    };
    const match = findMatchingCluster(clusters, member);
    if (match) {
      match.sessions.add(sessionId);
      match.countsByTarget.set(memory.id, (match.countsByTarget.get(memory.id) ?? 0) + 1);
      continue;
    }
    clusters.push({
      representative: member,
      sessions: new Set([sessionId]),
      countsByTarget: new Map([[memory.id, 1]]),
    });
  }

  return clusters.flatMap((cluster) => {
    const hits = cluster.sessions.size;
    if (hits < FOLLOW_UP_MIN_HITS || hits / trials < FOLLOW_UP_MIN_PROBABILITY) return [];
    return [
      {
        targetMemoryId: pickClusterTarget(cluster),
        sourceMemoryId: cluster.representative.sourceMemoryId,
        hits,
        trials,
      },
    ];
  });
}

function dedupeAndRankCandidates(raw: readonly FollowUpCandidate[]): FollowUpCandidate[] {
  const bestByTarget = new Map<string, FollowUpCandidate>();
  for (const item of raw) {
    const existing = bestByTarget.get(item.targetMemoryId);
    if (!existing || compareFollowUpCandidates(item, existing) < 0) {
      bestByTarget.set(item.targetMemoryId, item);
    }
  }
  return [...bestByTarget.values()]
    .sort(compareFollowUpCandidates)
    .slice(0, FOLLOW_UP_MAX_PER_SEARCH);
}

function toSignal(candidate: FollowUpCandidate): SearchFollowUpSignal {
  return {
    hits: candidate.hits,
    trials: candidate.trials,
    sourceMemoryId: candidate.sourceMemoryId,
  };
}

function annotateExistingResults(
  results: readonly MemorySearchResult[],
  candidates: readonly FollowUpCandidate[],
): { annotated: MemorySearchResult[]; missing: FollowUpCandidate[] } {
  const byTarget = new Map(candidates.map((c) => [c.targetMemoryId, c]));
  const present = new Set<string>();
  const annotated = results.map((item) => {
    const match = byTarget.get(item.memory.id);
    if (!match) return item;
    present.add(item.memory.id);
    return { ...item, followUp: toSignal(match) };
  });
  const missing = candidates.filter((c) => !present.has(c.targetMemoryId));
  return { annotated, missing };
}

async function hydrateMissingFollowUps(
  port: MemorySnapshotPort,
  missing: readonly FollowUpCandidate[],
  options: MemoryQueryOptions,
  floor: number | undefined,
): Promise<MemorySearchResult[]> {
  if (!missing.length) return [];
  const ids = missing.map((c) => c.targetMemoryId);
  const entities = await port.scan({
    kind: "memory",
    ids,
    sessionId: options.sessionId,
    limit: ids.length,
  });
  const hydrated = await hydrateCandidates(port, entities, options, false);
  const byTarget = new Map(missing.map((c) => [c.targetMemoryId, c]));
  const tagged = hydrated.flatMap((item) => {
    const match = byTarget.get(item.memory.id);
    return match ? [{ ...item, followUp: toSignal(match) }] : [];
  });
  return capSupplementalTailScores(floor, tagged);
}

export async function spliceFollowUpCandidates(
  port: MemorySnapshotPort,
  results: readonly MemorySearchResult[],
  analysis: {
    readonly exact?: RegExp;
    readonly baseQuery: MemoryEntityQuery;
    readonly options: MemoryQueryOptions;
    readonly limit: number;
  },
): Promise<MemorySearchResult[]> {
  if (analysis.exact || !results.length) return [...results];
  const anchors = results.slice(0, FOLLOW_UP_ANCHOR_LIMIT);
  const anchorIds = new Set(anchors.map((r) => r.memory.id));
  const relationEntities = await port.scan({
    kind: "memoryRelation",
    limit: FOLLOW_UP_RELATION_SCAN_LIMIT,
  });
  const relations = relationEntities.flatMap((entity) =>
    entity.kind === "memoryRelation" ? [entity.value] : [],
  );
  const { candidates: persisted, suppressedPairs } = collectPersistedFollowUps(
    relations,
    anchorIds,
  );
  const consensus = buildConsensusCandidates(port, anchors, analysis.baseQuery, suppressedPairs);
  const selected = dedupeAndRankCandidates([...persisted, ...consensus]);
  if (!selected.length) return [...results];

  const { annotated, missing } = annotateExistingResults(results, selected);
  const room = Math.max(0, analysis.limit - annotated.length);
  const toHydrate = room > 0 ? missing.slice(0, room) : [];
  const appended = await hydrateMissingFollowUps(
    port,
    toHydrate,
    analysis.options,
    annotated.at(-1)?.combinedScore,
  );
  return appended.length ? [...annotated, ...appended] : annotated;
}
