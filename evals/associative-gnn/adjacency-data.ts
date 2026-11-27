import assert from "node:assert/strict";
import {
  conceptPivotOperator,
  temporalPivotOperator,
  turnPivotOperator,
} from "../../src/core/memory/bm25f-neighborhoods.ts";
import type {
  RerankCandidate,
  RerankContext,
  ScoredCandidateId,
} from "../../src/core/memory/rerank-types.ts";
import { normalize } from "../../src/core/memory-normalization.ts";
import { searchTerms } from "../../src/core/store/search-ranking.ts";
import { cosineScorer } from "../../src/core/vector.ts";
import { loadLocomo } from "../benchmarks/loaders.ts";
import type { BenchmarkCase } from "../benchmarks/types.ts";
import { type LocalBgeHandle } from "./bge-embedder.ts";

export const TYPES = ["turn", "day", "concept"] as const;
export type LinkType = (typeof TYPES)[number];
export const PRIMARY = 3;
export const WINDOW = 50;
export const READS = 3;
type Vector = Float32Array;
export type Features = readonly number[];

export interface Document extends RerankCandidate {
  readonly sessionId: string;
  readonly speaker: string | undefined;
  readonly vector: Vector;
  readonly terms: ReadonlySet<string>;
}

interface SourceQuestion {
  readonly id: string;
  readonly question: string;
  readonly category: string;
  readonly evidence: readonly string[];
  readonly vector: Vector;
}

export interface Conversation {
  readonly id: string;
  readonly documents: readonly Document[];
  readonly byId: ReadonlyMap<string, Document>;
  readonly questions: readonly SourceQuestion[];
  readonly relations: Map<string, Rules>;
}
type Rules = Readonly<Record<LinkType, ReadonlySet<string>>>;

type Turn = Omit<Document, "terms" | "vector">;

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
    const vectors = await encode(
      turns.map(({ statement }) => statement),
      embedder.embedDocuments,
    );
    const questions = await encode(
      crossSession.map(({ question }) => question),
      embedder.embedQueries,
    );
    const documents = turns.map((turn, index): Document => ({
      ...turn,
      vector: vectors[index]!,
      terms: new Set(searchTerms(normalize(turn.statement))),
    }));
    conversations.push({
      id,
      documents,
      byId: new Map(documents.map((doc) => [doc.id, doc])),
      questions: crossSession.map((question, index) => ({
        ...question,
        vector: questions[index]!,
      })),
      relations: new Map(),
    });
    console.log(
      `Encoded ${id}: ${documents.length} turns, ${questions.length} cross-session questions`,
    );
  }
  return conversations;
}

/** Edge labels are positive boosts from the actual operators with only this source as anchor. */
export function rulesFrom(conversation: Conversation, anchor: Document): Rules {
  const cached = conversation.relations.get(anchor.id);
  if (cached) return cached;
  const base = [
    { id: anchor.id, score: 1 },
    ...conversation.documents
      .filter(({ id }) => id !== anchor.id)
      .map(({ id }) => ({ id, score: 0 })),
  ];
  const context: RerankContext = { queryText: "", candidates: conversation.documents };
  const operators = {
    turn: turnPivotOperator,
    day: temporalPivotOperator,
    concept: conceptPivotOperator,
  };
  const getNeighbors = (kind: LinkType) => {
    const scored = operators[kind]({ default: base }, context, { anchorTopK: 1, maxRadius: 2 });
    return new Set(
      (scored as ScoredCandidateId[])
        .filter(({ id, score }) => id !== anchor.id && score > 0)
        .map(({ id }) => id),
    );
  };
  const rules = {
    turn: getNeighbors("turn"),
    day: getNeighbors("day"),
    concept: getNeighbors("concept"),
  };
  conversation.relations.set(anchor.id, rules);
  return rules;
}

export function neighbours(conversation: Conversation, anchor: Document) {
  return new Set(Object.values(rulesFrom(conversation, anchor)).flatMap((linked) => [...linked]));
}

function lexicalOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let common = 0;
  for (const term of a) if (b.has(term)) common += 1;
  return common / Math.max(1, Math.sqrt(a.size * b.size));
}

function startsWithReference(doc: Document): boolean {
  const text = doc.statement.slice(doc.speaker ? doc.speaker.length + 2 : 0);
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

function scoreVector(documents: readonly Document[], vector: Vector) {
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
) {
  return question.evidence.filter(
    (id) =>
      !primary.some((doc) => doc.id === id) &&
      !ruleLinked.has(id) &&
      exposedGold.some(
        (source) =>
          conversation.byId.get(source)!.sessionId !== conversation.byId.get(id)!.sessionId,
      ),
  );
}

function discoveryCase(
  conversation: Conversation,
  question: SourceQuestion,
  mode: SourceMode,
): DiscoveryCase {
  const ranked = scoreVector(conversation.documents, question.vector);
  const primary =
    mode === "frozen"
      ? ranked.slice(0, PRIMARY).map(({ doc }) => doc)
      : [conversation.documents.find(({ id }) => question.evidence.includes(id))!];
  const exposedGold = question.evidence.filter((id) => primary.some((doc) => doc.id === id));
  const start = performance.now();
  const ruleLinked =
    mode === "training"
      ? new Set<string>()
      : new Set(primary.flatMap((doc) => [...neighbours(conversation, doc)]));
  const missedGold = missedGoldFor(conversation, question, primary, exposedGold, ruleLinked);
  const anchors = primary.map((doc) => ({ doc, score: cosineScorer(doc.vector) }));
  const eligible = ranked.filter(
    ({ doc }) => !ruleLinked.has(doc.id) && !primary.some(({ id }) => id === doc.id),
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

export function discoveryCases(conversation: Conversation, mode: SourceMode): DiscoveryCase[] {
  return conversation.questions.map((question) => discoveryCase(conversation, question, mode));
}
