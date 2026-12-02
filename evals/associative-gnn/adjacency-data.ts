import assert from "node:assert/strict";
import {
  conceptPivotOperator,
  temporalPivotOperator,
  turnPivotOperator,
} from "../../src/engine/operators/bm25f-neighborhoods.ts";
import type {
  RerankCandidate,
  RerankContext,
  ScoredCandidateId,
} from "../../src/engine/operators/rerank-types.ts";
import { normalize } from "../../src/engine/memory-normalization.ts";
import { searchTerms } from "../../src/engine/operators/search-ranking.ts";
import { cosineScorer } from "../../src/compute/vector.ts";
import { loadLocomo } from "../benchmarks/loaders.ts";
import type { BenchmarkCase } from "../benchmarks/types.ts";
import { type LocalBgeHandle } from "./bge-embedder.ts";

export const TYPES = ["turn", "day", "concept"] as const;
export type LinkType = (typeof TYPES)[number];
export const PRIMARY = 3;
export const WINDOW = 50;
export const READS = 3;
export interface AdjacencyStudy {
  readonly types: readonly LinkType[];
  readonly target: "cross-session" | "preference-episode";
}
export const LOCOMO_ADJACENCY: AdjacencyStudy = { types: TYPES, target: "cross-session" };
export const PERSONA_ADJACENCY: AdjacencyStudy = {
  types: ["turn", "concept"],
  target: "preference-episode",
};
type Vector = Float32Array;
export type Features = readonly number[];

export interface Document extends RerankCandidate {
  readonly sessionId: string;
  readonly speaker: string | undefined;
  readonly vector: Vector;
  readonly terms: ReadonlySet<string>;
}

export interface SourceQuestion {
  readonly id: string;
  readonly question: string;
  readonly category: string;
  readonly evidence: readonly string[];
  readonly vector: Vector;
  readonly updated?: boolean;
  readonly forgetEvidence?: readonly string[];
}

export interface Conversation {
  readonly id: string;
  readonly documents: readonly Document[];
  readonly byId: ReadonlyMap<string, Document>;
  readonly questions: readonly SourceQuestion[];
  readonly relations: Map<string, Rules>;
}
type Rules = Readonly<Record<LinkType, ReadonlySet<string>>>;

export type Turn = Omit<Document, "terms" | "vector">;

function calendarDay(date?: string): string {
  assert.ok(date);
  const millis = Date.parse(`${date.split(/\bon\s+/iu).at(-1)} UTC`);
  assert.ok(Number.isFinite(millis), `Unrecognized LoCoMo date: ${date}`);
  return new Date(millis).toISOString().slice(0, 10);
}

function turnsOf(item: BenchmarkCase): Turn[] {
  return item.sessions.flatMap((session) => {
    const date = calendarDay(session.date);
    return session.turns.map((turn, ordinal) => ({
      id: turn.sourceId,
      statement: turn.speaker ? `${turn.speaker}: ${turn.content}` : turn.content,
      sessionId: session.id,
      speaker: turn.speaker,
      eventTime: date,
      turnOrdinal: ordinal,
      nodeId: "",
      combinedScore: 0,
    }));
  });
}

function distinctSessionEvidence(item: BenchmarkCase, documents: ReadonlyMap<string, Turn>) {
  const ids = [...new Set(item.evidenceIds?.flatMap((raw) => raw.match(/D\d+:\d+/gu) ?? []) ?? [])];
  if (ids.some((id) => !documents.has(id))) return [];
  const sessions = new Set(ids.map((id) => documents.get(id)!.sessionId));
  return sessions.size > 1 ? ids : [];
}

async function encode(texts: readonly string[], fn: (batch: string[]) => Promise<number[][]>) {
  const encoded: Vector[] = [];
  for (let offset = 0; offset < texts.length; offset += 192) {
    const block = texts.slice(offset, offset + 192);
    const vectors = await fn([...block]);
    assert.equal(vectors.length, block.length);
    for (const vector of vectors) {
      assert.ok(vector.length === 384 && vector.every(Number.isFinite));
      encoded.push(Float32Array.from(vector));
    }
  }
  return encoded;
}

export async function encodeConversation(
  id: string,
  turns: readonly Turn[],
  sourceQuestions: readonly Omit<SourceQuestion, "vector">[],
  embedder: LocalBgeHandle,
): Promise<Conversation> {
  const vectors = await encode(
    turns.map(({ statement }) => statement),
    embedder.embedDocuments,
  );
  const queries = await encode(
    sourceQuestions.map(({ question }) => question),
    embedder.embedQueries,
  );
  const documents = turns.map((turn, index): Document => ({
    ...turn,
    vector: vectors[index]!,
    terms: new Set(searchTerms(normalize(turn.statement))),
  }));
  return {
    id,
    documents,
    byId: new Map(documents.map((doc) => [doc.id, doc])),
    questions: sourceQuestions.map((question, index) => ({ ...question, vector: queries[index]! })),
    relations: new Map(),
  };
}

export async function loadConversations(data: string, embedder: LocalBgeHandle, limit: number) {
  const groups = new Map<string, BenchmarkCase[]>();
  for (const item of loadLocomo(data)) {
    const key = String(item.officialMetadata.sampleId);
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }
  assert.ok(groups.size >= limit && limit >= 2);
  const conversations: Conversation[] = [];
  for (const [id, cases] of [...groups].slice(0, limit)) {
    const turns = turnsOf(cases[0]!);
    const turnById = new Map(turns.map((turn) => [turn.id, turn]));
    assert.equal(turnById.size, turns.length);
    const crossSession = cases.flatMap((item) => {
      const evidence = distinctSessionEvidence(item, turnById);
      return evidence.length
        ? [{ id: item.id, question: item.question, category: item.category, evidence }]
        : [];
    });
    conversations.push(await encodeConversation(id, turns, crossSession, embedder));
    console.log(
      `Encoded ${id}: ${turns.length} turns, ${crossSession.length} cross-session questions`,
    );
  }
  return conversations;
}

const PIVOTS = {
  turn: turnPivotOperator,
  day: temporalPivotOperator,
  concept: conceptPivotOperator,
};

export function pivotBoosts(
  conversation: Conversation,
  anchors: readonly Document[],
  type: LinkType,
): ReadonlyMap<string, number> {
  const anchorIds = new Set(anchors.map(({ id }) => id));
  const base = [
    ...anchors.map(({ id }) => ({ id, score: 1 })),
    ...conversation.documents
      .filter(({ id }) => !anchorIds.has(id))
      .map(({ id }) => ({ id, score: 0 })),
  ];
  const context: RerankContext = { queryText: "", candidates: conversation.documents };
  const scored = PIVOTS[type]({ default: base }, context, {
    anchorTopK: anchors.length,
    maxRadius: 2,
  }) as ScoredCandidateId[];
  return new Map(
    scored
      .filter(({ id, score }) => !anchorIds.has(id) && score > 0)
      .map(({ id, score }) => [id, score]),
  );
}

/** Edge labels are positive boosts from the actual operators with only this source as anchor. */
export function rulesFrom(conversation: Conversation, anchor: Document): Rules {
  const cached = conversation.relations.get(anchor.id);
  if (cached) return cached;
  const getNeighbors = (kind: LinkType) =>
    new Set(pivotBoosts(conversation, [anchor], kind).keys());
  const rules = {
    turn: getNeighbors("turn"),
    day: getNeighbors("day"),
    concept: getNeighbors("concept"),
  };
  conversation.relations.set(anchor.id, rules);
  return rules;
}

function neighbours(conversation: Conversation, anchor: Document, types: readonly LinkType[]) {
  const rules = rulesFrom(conversation, anchor);
  return new Set(types.flatMap((type) => [...rules[type]]));
}

function lexicalOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let common = 0;
  for (const term of a) if (b.has(term)) common += 1;
  return common / Math.max(1, Math.sqrt(a.size * b.size));
}

function startsWithReference(doc: Document): boolean {
  const prefix = `${doc.speaker}: `;
  const text = doc.statement.startsWith(prefix)
    ? doc.statement.slice(prefix.length)
    : doc.statement;
  return /^(it|they|that|this|those|these|yes|no|yeah|so|and|but|actually)\b/iu.test(text);
}

export const PAIR_FEATURES = [
  "bge_cosine",
  "token_overlap",
  "same_speaker",
  "source_question",
  "target_question",
  "target_reference",
  "source_length",
  "target_length",
  "question_then_answer",
  "semantic_overlap",
] as const;

export function pairFeatures(source: Document, target: Document, similarity: number): Features {
  const overlap = lexicalOverlap(source.terms, target.terms);
  const sourceQuestion = source.statement.includes("?");
  const targetQuestion = target.statement.includes("?");
  return [
    similarity,
    overlap,
    Number(source.speaker === target.speaker),
    Number(sourceQuestion),
    Number(targetQuestion),
    Number(startsWithReference(target)),
    Math.min(1, source.statement.length / 300),
    Math.min(1, target.statement.length / 300),
    Number(sourceQuestion && !targetQuestion),
    similarity * overlap,
  ];
}

export function scoreVector(documents: readonly Document[], vector: Vector) {
  const score = cosineScorer(vector);
  return documents
    .map((doc) => ({ doc, score: score(doc.vector) }))
    .sort((a, b) => b.score - a.score || a.doc.id.localeCompare(b.doc.id));
}

export interface TypedGroup {
  readonly conversation: string;
  readonly source: string;
  readonly candidates: ReadonlyArray<{
    id: string;
    features: Features;
    labels: readonly boolean[];
  }>;
  readonly ruleCounts: readonly number[];
}

export function maskedGroups(conversation: Conversation): TypedGroup[] {
  return conversation.documents
    .filter((_, index) => index % 12 === 0)
    .map((source) => {
      const rules = rulesFrom(conversation, source);
      const candidates = scoreVector(conversation.documents, source.vector)
        .filter(({ doc }) => doc.id !== source.id)
        .slice(0, WINDOW);
      return {
        conversation: conversation.id,
        source: source.id,
        candidates: candidates.map(({ doc, score }) => ({
          id: doc.id,
          features: pairFeatures(source, doc, score),
          labels: TYPES.map((type) => rules[type].has(doc.id)),
        })),
        ruleCounts: TYPES.map((type) => rules[type].size),
      };
    });
}

export interface PairCandidate {
  readonly id: string;
  readonly source: string;
  readonly queryScore: number;
  readonly vectorScore: number;
  readonly crossesSessions: boolean;
  readonly features: Features;
}

export interface DiscoveryCase {
  readonly conversation: string;
  readonly question: SourceQuestion;
  readonly primary: readonly string[];
  readonly exposedGold: readonly string[];
  readonly missedGold: readonly string[];
  readonly candidates: readonly PairCandidate[];
  readonly rulePositiveCount: number;
  readonly ruleMissedCount: number;
  readonly preparationMs: number;
}
type SourceMode = "frozen" | "known_anchor" | "training";

function candidateFor(
  doc: Document,
  queryScore: number,
  anchors: ReadonlyArray<{ doc: Document; score: (vector: Vector) => number }>,
) {
  const paths = anchors
    .map(({ doc: source, score }) => ({ source, similarity: score(doc.vector) }))
    .sort((a, b) => b.similarity - a.similarity);
  const best = paths[0]!;
  return {
    id: doc.id,
    source: best.source.id,
    queryScore,
    vectorScore: 0.55 * queryScore + 0.45 * best.similarity,
    crossesSessions: doc.sessionId !== best.source.sessionId,
    features: pairFeatures(best.source, doc, best.similarity),
  };
}

function missedGoldFor(
  conversation: Conversation,
  question: SourceQuestion,
  primary: readonly Document[],
  exposedGold: readonly string[],
  ruleLinked: ReadonlySet<string>,
  study: AdjacencyStudy,
) {
  return question.evidence.filter(
    (id) =>
      !primary.some((doc) => doc.id === id) &&
      !ruleLinked.has(id) &&
      (study.target === "preference-episode" ||
        exposedGold.some(
          (source) =>
            conversation.byId.get(source)!.sessionId !== conversation.byId.get(id)!.sessionId,
        )),
  );
}

function discoveryCase(
  conversation: Conversation,
  question: SourceQuestion,
  mode: SourceMode,
  study: AdjacencyStudy,
): DiscoveryCase {
  const ranked = scoreVector(conversation.documents, question.vector);
  const persona = study.target === "preference-episode";
  const primary =
    mode === "frozen" || (mode === "training" && persona)
      ? ranked.slice(0, PRIMARY).map(({ doc }) => doc)
      : [conversation.documents.find(({ id }) => question.evidence.includes(id))!];
  const exposedGold = question.evidence.filter((id) => primary.some((doc) => doc.id === id));
  const start = performance.now();
  const ruleLinked =
    mode === "training"
      ? new Set<string>()
      : new Set(primary.flatMap((doc) => [...neighbours(conversation, doc, study.types)]));
  const missedGold = missedGoldFor(conversation, question, primary, exposedGold, ruleLinked, study);
  const anchors = primary.map((doc) => ({ doc, score: cosineScorer(doc.vector) }));
  const eligible = ranked.filter(
    ({ doc }) =>
      (!persona || doc.speaker === "user") &&
      !ruleLinked.has(doc.id) &&
      !primary.some(({ id }) => id === doc.id),
  );
  const candidates = eligible
    .map(({ doc, score }) => candidateFor(doc, score, anchors))
    .sort((a, b) => b.vectorScore - a.vectorScore || a.id.localeCompare(b.id))
    .slice(0, WINDOW);
  return {
    conversation: conversation.id,
    question,
    primary: primary.map(({ id }) => id),
    exposedGold,
    missedGold,
    candidates,
    rulePositiveCount: ruleLinked.size,
    ruleMissedCount: eligible.length,
    preparationMs: performance.now() - start,
  };
}

export function discoveryCases(
  conversation: Conversation,
  mode: SourceMode,
  study = LOCOMO_ADJACENCY,
): DiscoveryCase[] {
  return conversation.questions.map((question) =>
    discoveryCase(conversation, question, mode, study),
  );
}
