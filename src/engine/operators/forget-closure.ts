import type { MemoryRecord } from "../types.ts";

export interface ForgetTopicInput {
  readonly topic: string;
  readonly directiveMemoryId?: string;
  readonly beforeTime?: string;
  readonly sessionId?: string;
  readonly suppressDirectiveAndReply?: boolean;
  readonly minTopicOverlap?: number;
  readonly minCoverageRatio?: number;
}

export interface ForgetTopicResult {
  readonly topic: string;
  readonly withdrawnIds: string[];
  readonly directiveWithdrawn: boolean;
  readonly replyWithdrawn: boolean;
  readonly topicMentionsWithdrawn: number;
}

export interface ActiveForgetDirective {
  readonly topic: string;
  readonly atTime: string;
  readonly minTopicOverlap?: number;
  readonly minCoverageRatio?: number;
}

export interface TopicForgetSelection {
  readonly targets: MemoryRecord[];
  readonly directiveId: string | null;
  readonly replyId: string | null;
  readonly topicMentionIds: string[];
}

const FORGET_TOPIC_STOPWORDS = new Set([
  "about",
  "after",
  "again",
  "all",
  "also",
  "always",
  "and",
  "any",
  "are",
  "around",
  "back",
  "because",
  "been",
  "before",
  "being",
  "better",
  "but",
  "can",
  "come",
  "could",
  "day",
  "days",
  "detail",
  "details",
  "different",
  "does",
  "done",
  "dont",
  "down",
  "earlier",
  "enjoy",
  "even",
  "every",
  "fact",
  "facts",
  "favorite",
  "favourite",
  "feel",
  "feeling",
  "find",
  "first",
  "follow",
  "for",
  "forget",
  "from",
  "get",
  "getting",
  "give",
  "going",
  "good",
  "great",
  "had",
  "has",
  "have",
  "having",
  "help",
  "her",
  "here",
  "him",
  "his",
  "how",
  "info",
  "information",
  "into",
  "its",
  "just",
  "keep",
  "know",
  "last",
  "later",
  "like",
  "liked",
  "likes",
  "little",
  "long",
  "look",
  "love",
  "loved",
  "loves",
  "make",
  "many",
  "may",
  "memories",
  "memory",
  "mention",
  "mentioned",
  "more",
  "most",
  "much",
  "need",
  "new",
  "next",
  "not",
  "note",
  "notes",
  "now",
  "often",
  "only",
  "other",
  "our",
  "out",
  "over",
  "part",
  "past",
  "people",
  "plan",
  "plans",
  "please",
  "prefer",
  "preference",
  "preferences",
  "previous",
  "really",
  "related",
  "remember",
  "right",
  "said",
  "same",
  "see",
  "she",
  "should",
  "some",
  "specific",
  "start",
  "still",
  "such",
  "take",
  "talk",
  "talked",
  "tell",
  "than",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "thing",
  "things",
  "think",
  "this",
  "those",
  "through",
  "time",
  "told",
  "too",
  "topic",
  "try",
  "two",
  "use",
  "used",
  "using",
  "very",
  "visit",
  "want",
  "wanted",
  "was",
  "way",
  "ways",
  "well",
  "were",
  "what",
  "when",
  "where",
  "which",
  "who",
  "will",
  "with",
  "work",
  "working",
  "would",
  "year",
  "years",
  "you",
  "your",
]);

const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]{2,}/gu;
const ASCII_WORD_RE = /^[a-z0-9]+$/;

const ASSISTANT_FORGET_CONFIRM_PATTERNS: readonly RegExp[] = [
  /\b(?:got it|understood|noted|sure|of course|certainly|no problem|okay|ok|i understand)\b[^.!?\n]{0,80}\b(?:forget|forgetting|forgotten|set aside|disregard|not (?:use|mention|factor|remember|bring up|reference|retain|refer(?: to)?|keep|store|recall|include|incorporate|consider)|no longer (?:use|mention|factor|remember|bring up|reference|retain|refer(?: to)?|keep|store|recall|include|incorporate|consider)|won't (?:use|mention|factor|remember|bring up|reference|retain|refer(?: to)?|keep|store|recall|include|incorporate|consider)|will not (?:use|mention|factor|remember|bring up|reference|retain|refer(?: to)?|keep|store|recall|include|incorporate|consider)|dropped|removed|erased|cleared)\b/iu,
  /\b(?:i'll|i will)\s+(?:forget|disregard|set aside|remove|erase|delete|drop|no longer (?:factor|remember|use|mention|reference|retain|refer(?: to)?|keep|store|recall|include|incorporate|consider)|not (?:factor|remember|use|mention|reference|retain|refer(?: to)?|keep|store|recall|include|incorporate|consider))\b/iu,
  /\bi\s+(?:can't|cannot)\s+(?:actually\s+)?forget\b/iu,
  /\b(?:no longer|won't|will not)\s+(?:factor in|remember|keep in mind|bring up|mention|reference|retain|refer to|keep|store|recall|include|incorporate|consider)\b/iu,
  /\b(?:removed|erased|deleted|cleared)\s+(?:that|it|this|your)?\s*(?:from\s+(?:my|our)\s+)?(?:memory|notes|profile|preferences|context)\b/iu,
  /\bdon't\s+have\s+(?:the\s+ability\s+to\s+)?(?:memory|remember|retain|store)\b/iu,
  /(?:好的|明白|收到|了解|没问题|已记录)[^。！？\n]{0,40}(?:忘记|忘掉|不再提|不再记住|不再提及|不会再提|不会再记|已删除|已清除|移除了)/u,
  /(?:我会|我将|已经|已)(?:忘记|忘掉|删除|清除|不再提及|不再记住|不再使用)/u,
];

function normalizeForTopic(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function addUniqueTerm(term: string, seen: Set<string>, out: string[]): void {
  if (seen.has(term)) return;
  seen.add(term);
  out.push(term);
}

export function extractForgetTopicTerms(topic: string): string[] {
  const norm = normalizeForTopic(topic);
  if (!norm) return [];
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const token of norm.split(/\s+/)) {
    if (ASCII_WORD_RE.test(token)) {
      if (token.length >= 3 && !FORGET_TOPIC_STOPWORDS.has(token)) {
        addUniqueTerm(token, seen, terms);
      }
      continue;
    }
    const cjkMatches = token.match(CJK_RUN_RE);
    if (!cjkMatches) continue;
    for (const seg of cjkMatches) addUniqueTerm(seg, seen, terms);
  }
  return terms;
}

function tokenMatchesTerm(tokens: readonly string[], term: string): boolean {
  for (const tok of tokens) {
    if (tok === term) return true;
    if (term.length < 4 || tok.length < 4) continue;
    if (Math.abs(tok.length - term.length) > 3) continue;
    if (tok.startsWith(term) || term.startsWith(tok)) return true;
  }
  return false;
}

function requiredTopicHits(
  termCount: number,
  minOverlap: number,
  minCoverageRatio: number,
): number {
  if (termCount <= 1) return 1;
  return Math.min(termCount, Math.max(minOverlap, Math.ceil(termCount * minCoverageRatio)));
}

function hasRequiredTopicHits(
  normStatement: string,
  topicTerms: readonly string[],
  required: number,
): boolean {
  const statementTokens = normStatement.split(/\s+/);
  let hits = 0;
  for (const term of topicTerms) {
    const matched = ASCII_WORD_RE.test(term)
      ? tokenMatchesTerm(statementTokens, term)
      : normStatement.includes(term);
    if (!matched) continue;
    hits += 1;
    if (hits >= required) return true;
  }
  return false;
}

export function matchesForgetTopic(
  statement: string,
  topic: string,
  terms?: readonly string[],
  minOverlap = 2,
  minCoverageRatio = 0.6,
): boolean {
  const normStatement = normalizeForTopic(statement);
  if (!normStatement) return false;
  const topicTerms = terms ?? extractForgetTopicTerms(topic);
  if (topicTerms.length === 0) return false;

  const normTopic = normalizeForTopic(topic);
  if (normTopic.length >= 6 && normStatement.includes(normTopic)) return true;

  if (topicTerms.length === 1 && ASCII_WORD_RE.test(topicTerms[0]!) && topicTerms[0]!.length < 4) {
    return false;
  }

  return hasRequiredTopicHits(
    normStatement,
    topicTerms,
    requiredTopicHits(topicTerms.length, minOverlap, minCoverageRatio),
  );
}

export function isAssistantForgetConfirmation(statement: string): boolean {
  const normalized = statement.trim().replace(/[\u2018\u2019]/g, "'");
  if (!normalized) return false;
  return ASSISTANT_FORGET_CONFIRM_PATTERNS.some((re) => re.test(normalized));
}

export function memoryForgetSessionKey(memory: MemoryRecord): string | null {
  if (memory.sessionId) return memory.sessionId;
  if (memory.sourceSessionId) return memory.sourceSessionId;
  const marker = memory.markers.find((m) => m.kind === "aml_session");
  const sid = marker?.attributes?.session_id;
  return typeof sid === "string" && sid ? sid : null;
}

function memoryEffectiveTime(memory: Pick<MemoryRecord, "eventTime" | "createdAt">): string {
  return memory.eventTime ?? memory.createdAt;
}

export function parseSourceOrdinal(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const match = /:(\d+)$/.exec(value);
  return match ? Number(match[1]) : undefined;
}

function compareTurnOrder(
  a: { readonly memory: MemoryRecord; readonly index: number },
  b: { readonly memory: MemoryRecord; readonly index: number },
  historyOrdinalByMemoryId?: ReadonlyMap<string, number>,
): number {
  const ordA = historyOrdinalByMemoryId?.get(a.memory.id);
  const ordB = historyOrdinalByMemoryId?.get(b.memory.id);
  if (ordA !== undefined && ordB !== undefined && ordA !== ordB) return ordA - ordB;
  return (
    memoryEffectiveTime(a.memory).localeCompare(memoryEffectiveTime(b.memory)) ||
    a.memory.createdAt.localeCompare(b.memory.createdAt) ||
    a.index - b.index
  );
}

function findConfirmationReply(
  directive: MemoryRecord,
  liveMemories: readonly MemoryRecord[],
  historyOrdinalByMemoryId?: ReadonlyMap<string, number>,
): MemoryRecord | undefined {
  const sessionKey = memoryForgetSessionKey(directive);
  const indexed = liveMemories
    .map((memory, index) => ({ memory, index }))
    .filter(({ memory }) => sessionKey === null || memoryForgetSessionKey(memory) === sessionKey);

  indexed.sort((a, b) => compareTurnOrder(a, b, historyOrdinalByMemoryId));

  const pos = indexed.findIndex(({ memory }) => memory.id === directive.id);
  if (pos < 0 || pos + 1 >= indexed.length) return undefined;
  const next = indexed[pos + 1]!.memory;
  if (next.sourceActor !== "assistant") return undefined;
  return isAssistantForgetConfirmation(next.statement) ? next : undefined;
}

export function selectTopicForgetTargets(
  allMemories: readonly MemoryRecord[],
  input: ForgetTopicInput,
  historyOrdinalByMemoryId?: ReadonlyMap<string, number>,
): TopicForgetSelection {
  const liveMemories = allMemories.filter((m) => m.status !== "deleted");
  const directive = input.directiveMemoryId
    ? liveMemories.find((m) => m.id === input.directiveMemoryId)
    : undefined;
  const cutoff = input.beforeTime ?? (directive ? memoryEffectiveTime(directive) : null);
  const suppressPair = input.suppressDirectiveAndReply !== false;

  const targets: MemoryRecord[] = [];
  const selectedIds = new Set<string>();
  const addTarget = (memory: MemoryRecord) => {
    if (selectedIds.has(memory.id)) return;
    selectedIds.add(memory.id);
    targets.push(memory);
  };

  let directiveId: string | null = null;
  let replyId: string | null = null;
  if (directive && suppressPair) {
    addTarget(directive);
    directiveId = directive.id;
    const reply = findConfirmationReply(directive, liveMemories, historyOrdinalByMemoryId);
    if (reply) {
      addTarget(reply);
      replyId = reply.id;
    }
  }

  const terms = extractForgetTopicTerms(input.topic);
  const topicMentionIds: string[] = [];
  if (terms.length > 0) {
    for (const memory of liveMemories) {
      if (selectedIds.has(memory.id)) continue;
      if (cutoff !== null && memoryEffectiveTime(memory) > cutoff) continue;
      if (
        !matchesForgetTopic(
          memory.statement,
          input.topic,
          terms,
          input.minTopicOverlap,
          input.minCoverageRatio,
        )
      ) {
        continue;
      }
      addTarget(memory);
      topicMentionIds.push(memory.id);
    }
  }

  return { targets, directiveId, replyId, topicMentionIds };
}

export function suppressForgottenResults<
  T extends { readonly memory: Pick<MemoryRecord, "statement" | "eventTime" | "createdAt"> },
>(results: readonly T[], activeDirectives: readonly ActiveForgetDirective[]): T[] {
  if (results.length === 0 || activeDirectives.length === 0) return [...results];
  const prepared = activeDirectives
    .map((d) => ({
      topic: d.topic,
      atTime: d.atTime,
      terms: extractForgetTopicTerms(d.topic),
      minTopicOverlap: d.minTopicOverlap,
      minCoverageRatio: d.minCoverageRatio,
    }))
    .filter((d) => d.terms.length > 0);
  if (prepared.length === 0) return [...results];

  return results.filter((item) => {
    const time = memoryEffectiveTime(item.memory);
    for (const d of prepared) {
      if (time > d.atTime) continue;
      if (
        matchesForgetTopic(
          item.memory.statement,
          d.topic,
          d.terms,
          d.minTopicOverlap,
          d.minCoverageRatio,
        )
      ) {
        return false;
      }
    }
    return true;
  });
}
