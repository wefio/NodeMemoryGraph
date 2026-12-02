import assert from "node:assert/strict";
import { cosineScorer } from "../../src/compute/vector.ts";
import {
  pairFeatures,
  pivotBoosts,
  PRIMARY,
  READS,
  scoreVector,
  WINDOW,
  type AdjacencyStudy,
  type Conversation,
  type Document,
  type SourceQuestion,
} from "./adjacency-data.ts";
import { scoreBinary, sigmoid, type BinaryExample, type BinaryModel } from "./adjacency-model.ts";

export const STATE_ARMS = ["A_query", "B_anchor", "C_frozen_state", "D_read_updates"] as const;
export const RULE_ARMS = ["rule_only", "rule_plus_vector", "rule_plus_learned_link"] as const;
export type StateArm = (typeof STATE_ARMS)[number];
export type RuleArm = (typeof RULE_ARMS)[number];
export type StartingPoint = "actual" | "known_anchor";

interface Candidate {
  readonly doc: Document;
  readonly query: number;
  readonly rule: number;
}

export interface Arena {
  readonly primary: readonly Document[];
  readonly pool: readonly Candidate[];
  readonly queryScores: ReadonlyMap<string, number>;
}

export interface TaskArena extends Arena {
  readonly question: SourceQuestion;
  readonly startingPoint: StartingPoint;
  readonly prepareMs: number;
}

export function ordered<T extends { doc: Document }>(
  rows: readonly T[],
  score: (row: T) => number,
) {
  return rows
    .map((row) => ({ row, score: score(row) }))
    .sort((a, b) => b.score - a.score || a.row.doc.id.localeCompare(b.row.doc.id))
    .map(({ row }) => row);
}

function sourcePage(
  ranked: readonly { doc: Document }[],
  conversation: Conversation,
  question: SourceQuestion,
  startingPoint: StartingPoint,
) {
  const primary = ranked.slice(0, PRIMARY).map(({ doc }) => doc);
  if (startingPoint === "actual") return primary;
  const anchor = conversation.documents.find(({ id }) => question.evidence.includes(id));
  assert.ok(anchor, `Missing annotated anchor for ${question.id}`);
  return [anchor, ...primary.filter(({ id }) => id !== anchor.id)].slice(0, PRIMARY);
}

function sharedPool(candidates: readonly Candidate[]) {
  const half = Math.floor(WINDOW / 2);
  const rule = ordered(
    candidates.filter(({ rule }) => rule > 0),
    ({ query, rule }) => query + rule,
  );
  const entries = [...candidates.slice(0, half), ...rule.slice(0, half), ...candidates];
  const unique = new Map<string, Candidate>();
  for (const entry of entries) {
    if (!unique.has(entry.doc.id)) unique.set(entry.doc.id, entry);
    if (unique.size === WINDOW) break;
  }
  return [...unique.values()];
}

export function makeArena(
  conversation: Conversation,
  question: SourceQuestion,
  study: AdjacencyStudy,
  startingPoint: StartingPoint,
): TaskArena {
  const start = performance.now();
  const ranked = scoreVector(conversation.documents, question.vector);
  const primary = sourcePage(ranked, conversation, question, startingPoint);
  const queryScores = new Map(ranked.map(({ doc, score }) => [doc.id, score]));
  const boosts = study.types.map((type) => pivotBoosts(conversation, primary, type));
  const seen = new Set(primary.map(({ id }) => id));
  const eligible = ranked.filter(
    ({ doc }) =>
      !seen.has(doc.id) && (study.target !== "preference-episode" || doc.speaker === "user"),
  );
  const candidates = eligible.map(({ doc, score }) => ({
    doc,
    query: score,
    rule: boosts.reduce((sum, boost) => sum + (boost.get(doc.id) ?? 0), 0),
  }));
  return {
    primary,
    pool: sharedPool(candidates),
    queryScores,
    question,
    startingPoint,
    prepareMs: performance.now() - start,
  };
}

function comparison(source: Document) {
  const score = cosineScorer(source.vector);
  return (target: Document) => score(target.vector);
}

export function visibleState(arena: Arena, arm: StateArm, opened: readonly Document[]) {
  switch (arm) {
    case "A_query":
      return [];
    case "B_anchor":
      return arena.primary.slice(0, 1);
    case "C_frozen_state":
      return arena.primary;
    case "D_read_updates":
      return [...arena.primary, ...opened];
  }
}

function stateFeatures(arena: Arena, seen: readonly Document[]) {
  const sources = seen.map((source) => ({
    score: comparison(source),
    relevance: Math.max(0.01, arena.queryScores.get(source.id) ?? 0),
  }));
  const weights = sources.reduce((sum, source) => sum + source.relevance, 0);
  return (candidate: Candidate) => {
    const sims = sources.map(({ score }) => score(candidate.doc));
    const sorted = sims.toSorted((a, b) => b - a);
    const max = sorted[0] ?? 0;
    const weighted = sims.reduce((sum, sim, index) => sum + sim * sources[index]!.relevance, 0);
    return [
      candidate.query,
      seen.length / (PRIMARY + READS),
      sims[0] ?? 0,
      max,
      sorted[1] ?? 0,
      weights > 0 ? weighted / weights : 0,
      candidate.query * max,
    ];
  };
}

export interface Selection {
  readonly ids: readonly string[];
  readonly stateIds: readonly (readonly string[])[];
}

export function selectWithState(
  arena: Arena,
  arm: StateArm,
  score: (features: readonly number[]) => number,
): Selection {
  if (arm !== "D_read_updates") {
    const seen = visibleState(arena, arm, []);
    const features = stateFeatures(arena, seen);
    const ranked = ordered(arena.pool, (candidate) => score(features(candidate))).slice(0, READS);
    return {
      ids: ranked.map(({ doc }) => doc.id),
      stateIds: ranked.map(() => seen.map(({ id }) => id)),
    };
  }
  return rollout(arena, score);
}

function rollout(arena: Arena, score: (features: readonly number[]) => number): Selection {
  const opened: Document[] = [];
  const stateIds: string[][] = [];
  let pending = [...arena.pool];
  while (opened.length < READS && pending.length) {
    const state = visibleState(arena, "D_read_updates", opened);
    const features = stateFeatures(arena, state);
    const { doc } = ordered(pending, (candidate) => score(features(candidate)))[0]!;
    stateIds.push(state.map(({ id }) => id));
    opened.push(doc);
    pending = pending.filter((candidate) => candidate.doc.id !== doc.id);
  }
  return { ids: opened.map(({ id }) => id), stateIds };
}

function anchorPair(arena: Arena) {
  const scorers = arena.primary.map((source) => ({ source, score: comparison(source) }));
  return (candidate: Candidate) => {
    const pairs = scorers.map(({ source, score }) => ({
      source,
      similarity: score(candidate.doc),
    }));
    return pairs.sort((a, b) => b.similarity - a.similarity)[0]!;
  };
}

export function selectWithRules(
  arena: Arena,
  arm: RuleArm,
  models: readonly BinaryModel[],
): Selection {
  const rules = ordered(
    arena.pool.filter(({ rule }) => rule > 0),
    ({ query, rule }) => query + rule,
  );
  const seen = arena.primary.map(({ id }) => id);
  if (arm === "rule_only") {
    const chosen = rules.slice(0, READS);
    return { ids: chosen.map(({ doc }) => doc.id), stateIds: chosen.map(() => seen) };
  }
  const first = rules[0];
  const rest = arena.pool.filter(({ doc }) => doc.id !== first?.doc.id);
  const pair = anchorPair(arena);
  const score = (candidate: Candidate) => {
    const { source, similarity } = pair(candidate);
    if (arm === "rule_plus_vector") return 0.55 * candidate.query + 0.45 * similarity;
    const features = pairFeatures(source, candidate.doc, similarity);
    return Math.max(...models.map((model) => sigmoid(scoreBinary(model, features))));
  };
  const chosen = [...(first ? [first] : []), ...ordered(rest, score)].slice(0, READS);
  return { ids: chosen.map(({ doc }) => doc.id), stateIds: chosen.map(() => seen) };
}

/** The common teacher reads in query-vector order. It receives no label or mode information. */
export function trainingRows(arena: TaskArena): BinaryExample[] {
  const gold = new Set(arena.question.evidence);
  if (!arena.pool.some(({ doc }) => gold.has(doc.id))) return [];
  const ranked = ordered(arena.pool, ({ query }) => query);
  const examples: BinaryExample[] = [];
  for (let step = 0; step < Math.min(READS, ranked.length); step += 1) {
    const opened = ranked.slice(0, step).map(({ doc }) => doc);
    const pending = ranked.slice(step);
    if (!pending.some(({ doc }) => gold.has(doc.id))) continue;
    for (const arm of STATE_ARMS) {
      const features = stateFeatures(arena, visibleState(arena, arm, opened));
      examples.push(
        ...pending.map((row) => ({ features: features(row), positive: gold.has(row.doc.id) })),
      );
    }
  }
  return examples;
}
