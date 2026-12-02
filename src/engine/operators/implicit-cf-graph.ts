/**
 * Implicit item-item collaborative-filtering graph over memories.
 *
 * Behavioral co-use (memories read together in one session, reads followed by a
 * confirmed write, explicit helpful / contradicted votes) becomes a popularity-debiased
 * association prior. It is stored apart from factual memories and relations, never
 * asserts truth, and is always gated by symbolic conflict state at disclosure time.
 */

export type ImplicitCfSignalKind = "co_get" | "remember_closure" | "helpful" | "contradicted";

export interface ImplicitCfRecordInput {
  readonly namespace: string;
  readonly sessionId: string;
  readonly memoryIds: readonly string[];
  /** Co-exposed memories paired with voted ones, e.g. an Active Graph's other results. */
  readonly contextMemoryIds?: readonly string[];
  readonly signal?: ImplicitCfSignalKind;
  readonly now?: string;
}

export interface ImplicitCfNeighbor {
  readonly sourceMemoryId: string;
  readonly targetMemoryId: string;
  readonly coCount: number;
  readonly posCredit: number;
  readonly negPenalty: number;
  readonly sourceCount: number;
  readonly targetCount: number;
  readonly score: number;
  readonly updatedAt: string;
}

export interface CfItemRow {
  readonly sessionCount: number;
  readonly lastSession: string;
}

export interface CfPairState {
  readonly coCount: number;
  readonly posCredit: number;
  readonly negPenalty: number;
  readonly coSession: string;
  readonly posSession: string;
  readonly negSession: string;
  readonly updatedAt: string;
}

export interface CfOutgoingRow {
  readonly targetId: string;
  readonly state: CfPairState;
  readonly sourceCount: number;
  readonly targetCount: number;
}

/** Storage seam shared by the in-memory store and the SQLite backend. */
export interface ImplicitCfStorage {
  basket(namespace: string, sessionId: string): string[];
  addToBasket(namespace: string, sessionId: string, memoryId: string, now: string): void;
  item(namespace: string, memoryId: string): CfItemRow | undefined;
  putItem(namespace: string, memoryId: string, row: CfItemRow, now: string): void;
  pair(namespace: string, sourceId: string, targetId: string): CfPairState | undefined;
  putPair(namespace: string, sourceId: string, targetId: string, state: CfPairState): void;
  outgoing(namespace: string, sourceId: string): CfOutgoingRow[];
  outgoingBatch?(namespace: string, sourceIds: readonly string[]): Map<string, CfOutgoingRow[]>;
  deletePair(namespace: string, sourceId: string, targetId: string): void;
}

export const CF_MAX_NEIGHBORS_PER_ITEM = 16;
export const CF_MAX_BASKET_ITEMS = 24;
export const CF_MAX_SESSIONS = 256;
export const CF_HUB_ALPHA = 0.75;
export const CF_SHRINKAGE = 2.5;
const CF_POSITIVE_WEIGHT = 0.5;
const CF_NEGATIVE_WEIGHT = 0.35;
const CF_MIN_SCORE = 0.05;

export interface CfScoreInput {
  readonly coCount: number;
  readonly posCredit: number;
  readonly negPenalty: number;
  readonly sourceCount: number;
  readonly targetCount: number;
  readonly hubAlpha?: number;
  readonly shrinkage?: number;
}

function clampUnit(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

/** Shrinkage-regularized, hub-squashed association strength in [0, 1]. */
export function computeCfAssociationScore(input: CfScoreInput): number {
  const alpha = input.hubAlpha ?? CF_HUB_ALPHA;
  const shrinkage = input.shrinkage ?? CF_SHRINKAGE;
  const source = Math.max(1, input.sourceCount);
  const target = Math.max(1, input.targetCount);
  const support = input.coCount + CF_POSITIVE_WEIGHT * input.posCredit;
  const denominator = Math.sqrt(source * Math.pow(target, alpha)) + shrinkage;
  const penalty = CF_NEGATIVE_WEIGHT * (input.negPenalty / (input.coCount + 1));
  return clampUnit(support / denominator - penalty);
}

const EMPTY_PAIR: CfPairState = {
  coCount: 0,
  posCredit: 0,
  negPenalty: 0,
  coSession: "",
  posSession: "",
  negSession: "",
  updatedAt: "",
};

interface PairDelta {
  readonly co?: boolean;
  readonly pos?: boolean;
  readonly neg?: boolean;
}

function advancePair(state: CfPairState, sessionId: string, now: string, delta: PairDelta) {
  const co = delta.co && state.coSession !== sessionId;
  const pos = delta.pos && state.posSession !== sessionId;
  const neg = delta.neg && state.negSession !== sessionId;
  return {
    coCount: state.coCount + (co ? 1 : 0),
    posCredit: state.posCredit + (pos ? 1 : 0),
    negPenalty: state.negPenalty + (neg ? 1 : 0),
    coSession: co ? sessionId : state.coSession,
    posSession: pos ? sessionId : state.posSession,
    negSession: neg ? sessionId : state.negSession,
    updatedAt: now,
  };
}

function touchPair(
  storage: ImplicitCfStorage,
  ctx: { namespace: string; sessionId: string; now: string },
  sourceId: string,
  targetId: string,
  delta: PairDelta,
): void {
  const current = storage.pair(ctx.namespace, sourceId, targetId) ?? EMPTY_PAIR;
  storage.putPair(
    ctx.namespace,
    sourceId,
    targetId,
    advancePair(current, ctx.sessionId, ctx.now, delta),
  );
}

function touchBoth(
  storage: ImplicitCfStorage,
  ctx: { namespace: string; sessionId: string; now: string },
  a: string,
  b: string,
  delta: PairDelta,
): void {
  touchPair(storage, ctx, a, b, delta);
  touchPair(storage, ctx, b, a, delta);
}

function touchItem(
  storage: ImplicitCfStorage,
  ctx: { namespace: string; sessionId: string; now: string },
  memoryId: string,
): void {
  const current = storage.item(ctx.namespace, memoryId) ?? { sessionCount: 0, lastSession: "" };
  if (current.lastSession === ctx.sessionId) return;
  storage.putItem(
    ctx.namespace,
    memoryId,
    { sessionCount: current.sessionCount + 1, lastSession: ctx.sessionId },
    ctx.now,
  );
}

function pruneOutgoing(storage: ImplicitCfStorage, namespace: string, sourceId: string): void {
  const rows = storage.outgoing(namespace, sourceId);
  if (rows.length <= CF_MAX_NEIGHBORS_PER_ITEM) return;
  const ranked = rows
    .map((row) => ({ row, score: scoreRow(row) }))
    .sort((a, b) => b.score - a.score || a.row.targetId.localeCompare(b.row.targetId));
  for (const { row } of ranked.slice(CF_MAX_NEIGHBORS_PER_ITEM)) {
    storage.deletePair(namespace, sourceId, row.targetId);
  }
}

function scoreRow(row: CfOutgoingRow): number {
  return computeCfAssociationScore({
    coCount: row.state.coCount,
    posCredit: row.state.posCredit,
    negPenalty: row.state.negPenalty,
    sourceCount: row.sourceCount,
    targetCount: row.targetCount,
  });
}

function uniqueIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const id of ids) {
    const trimmed = id.trim();
    if (trimmed) seen.add(trimmed);
    if (seen.size >= CF_MAX_BASKET_ITEMS) break;
  }
  return [...seen];
}

type CfContext = { namespace: string; sessionId: string; now: string };

function recordCoGet(storage: ImplicitCfStorage, ctx: CfContext, ids: readonly string[]): void {
  const prior = storage.basket(ctx.namespace, ctx.sessionId);
  const known = new Set(prior);
  const room = Math.max(0, CF_MAX_BASKET_ITEMS - prior.length);
  const fresh = ids.filter((id) => !known.has(id)).slice(0, room);
  const partners = [...prior];
  for (const id of fresh) {
    storage.addToBasket(ctx.namespace, ctx.sessionId, id, ctx.now);
    touchItem(storage, ctx, id);
    for (const other of partners) touchBoth(storage, ctx, id, other, { co: true });
    partners.push(id);
  }
  for (const id of partners) pruneOutgoing(storage, ctx.namespace, id);
}

function recordRememberClosure(
  storage: ImplicitCfStorage,
  ctx: CfContext,
  ids: readonly string[],
): void {
  const prior = storage.basket(ctx.namespace, ctx.sessionId);
  if (!prior.length) return;
  const known = new Set(prior);
  for (let i = 0; i < prior.length; i += 1) {
    for (let j = i + 1; j < prior.length; j += 1) {
      touchBoth(storage, ctx, prior[i]!, prior[j]!, { pos: true });
    }
  }
  for (const id of ids.filter((value) => !known.has(value))) {
    touchItem(storage, ctx, id);
    for (const read of prior) touchBoth(storage, ctx, read, id, { co: true, pos: true });
    pruneOutgoing(storage, ctx.namespace, id);
  }
  for (const read of prior) pruneOutgoing(storage, ctx.namespace, read);
}

function recordVote(
  storage: ImplicitCfStorage,
  ctx: CfContext,
  ids: readonly string[],
  delta: PairDelta,
  contextIds: readonly string[] = [],
): void {
  const partners = [
    ...new Set([...storage.basket(ctx.namespace, ctx.sessionId), ...uniqueIds(contextIds), ...ids]),
  ];
  const voted = new Set(ids);
  for (let i = 0; i < partners.length; i += 1) {
    for (let j = i + 1; j < partners.length; j += 1) {
      const a = partners[i]!;
      const b = partners[j]!;
      if (voted.has(a) || voted.has(b)) touchBoth(storage, ctx, a, b, delta);
    }
  }
  for (const id of partners) pruneOutgoing(storage, ctx.namespace, id);
}

/** Apply one behavioral signal to the CF graph; idempotent per session and pair. */
export function recordImplicitCf(storage: ImplicitCfStorage, input: ImplicitCfRecordInput): void {
  const sessionId = input.sessionId.trim();
  const ids = uniqueIds(input.memoryIds);
  if (!sessionId || !ids.length) return;
  const ctx = { namespace: input.namespace, sessionId, now: input.now ?? new Date().toISOString() };
  const signal = input.signal ?? "co_get";
  if (signal === "co_get") recordCoGet(storage, ctx, ids);
  else if (signal === "remember_closure") recordRememberClosure(storage, ctx, ids);
  else {
    const delta = signal === "helpful" ? { pos: true } : { neg: true };
    recordVote(storage, ctx, ids, delta, input.contextMemoryIds);
  }
}

/** Best CF neighbors of any seed, excluding the seeds themselves. */
export function readImplicitCfNeighbors(
  storage: ImplicitCfStorage,
  namespace: string,
  seedIds: readonly string[],
  limit = CF_MAX_NEIGHBORS_PER_ITEM,
): ImplicitCfNeighbor[] {
  const seeds = new Set(seedIds);
  const outgoing = seeds.size > 1 ? storage.outgoingBatch?.(namespace, [...seeds]) : undefined;
  const best = new Map<string, ImplicitCfNeighbor>();
  for (const sourceId of seeds) {
    for (const row of outgoing
      ? (outgoing.get(sourceId) ?? [])
      : storage.outgoing(namespace, sourceId)) {
      if (seeds.has(row.targetId)) continue;
      const score = scoreRow(row);
      if (score < CF_MIN_SCORE || score <= (best.get(row.targetId)?.score ?? 0)) continue;
      best.set(row.targetId, neighborFrom(sourceId, row, score));
    }
  }
  return [...best.values()]
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.coCount - a.coCount ||
        a.targetMemoryId.localeCompare(b.targetMemoryId),
    )
    .slice(0, limit);
}

function neighborFrom(sourceId: string, row: CfOutgoingRow, score: number): ImplicitCfNeighbor {
  return {
    sourceMemoryId: sourceId,
    targetMemoryId: row.targetId,
    coCount: row.state.coCount,
    posCredit: row.state.posCredit,
    negPenalty: row.state.negPenalty,
    sourceCount: row.sourceCount,
    targetCount: row.targetCount,
    score,
    updatedAt: row.state.updatedAt,
  };
}

const KEY_SEPARATOR = "\u0000";

function joinKey(...parts: string[]): string {
  return parts.join(KEY_SEPARATOR);
}

class InMemoryCfStorage implements ImplicitCfStorage {
  readonly baskets = new Map<string, string[]>();
  readonly items = new Map<string, CfItemRow>();
  readonly pairs = new Map<string, CfPairState>();
  readonly targets = new Map<string, Set<string>>();

  basket(namespace: string, sessionId: string): string[] {
    const key = joinKey(namespace, sessionId);
    const found = this.baskets.get(key);
    if (!found) return [];
    this.baskets.delete(key);
    this.baskets.set(key, found);
    return [...found];
  }

  addToBasket(namespace: string, sessionId: string, memoryId: string): void {
    const key = joinKey(namespace, sessionId);
    const list = this.baskets.get(key) ?? [];
    if (!list.includes(memoryId)) list.push(memoryId);
    this.baskets.delete(key);
    this.baskets.set(key, list);
    while (this.baskets.size > CF_MAX_SESSIONS) {
      this.baskets.delete(this.baskets.keys().next().value as string);
    }
  }

  item(namespace: string, memoryId: string): CfItemRow | undefined {
    return this.items.get(joinKey(namespace, memoryId));
  }

  putItem(namespace: string, memoryId: string, row: CfItemRow): void {
    this.items.set(joinKey(namespace, memoryId), row);
  }

  pair(namespace: string, sourceId: string, targetId: string): CfPairState | undefined {
    return this.pairs.get(joinKey(namespace, sourceId, targetId));
  }

  putPair(namespace: string, sourceId: string, targetId: string, state: CfPairState): void {
    this.pairs.set(joinKey(namespace, sourceId, targetId), state);
    const index = joinKey(namespace, sourceId);
    const set = this.targets.get(index) ?? new Set<string>();
    set.add(targetId);
    this.targets.set(index, set);
  }

  outgoing(namespace: string, sourceId: string): CfOutgoingRow[] {
    const sourceCount = this.item(namespace, sourceId)?.sessionCount ?? 1;
    const rows: CfOutgoingRow[] = [];
    for (const targetId of this.targets.get(joinKey(namespace, sourceId)) ?? []) {
      const state = this.pair(namespace, sourceId, targetId);
      if (!state) continue;
      const targetCount = this.item(namespace, targetId)?.sessionCount ?? 1;
      rows.push({ targetId, state, sourceCount, targetCount });
    }
    return rows;
  }

  deletePair(namespace: string, sourceId: string, targetId: string): void {
    this.pairs.delete(joinKey(namespace, sourceId, targetId));
    this.targets.get(joinKey(namespace, sourceId))?.delete(targetId);
  }
}

/** Bounded process-local CF store for backends without durable CF tables. */
export class InMemoryImplicitCfStore {
  private readonly storage = new InMemoryCfStorage();

  record(input: ImplicitCfRecordInput): void {
    recordImplicitCf(this.storage, input);
  }

  neighbors(
    namespace: string,
    seedIds: readonly string[],
    limit = CF_MAX_NEIGHBORS_PER_ITEM,
  ): ImplicitCfNeighbor[] {
    return readImplicitCfNeighbors(this.storage, namespace, seedIds, limit);
  }
}
