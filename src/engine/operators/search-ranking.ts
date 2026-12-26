import { normalize, normalizeStatement, wordSegments } from "../memory-normalization.ts";
export { normalize };
import { recallTriggersFromStoredMarkers } from "../../scheduler/orchestration/recall-triggers.ts";
import type { MemoryNode, MemorySearchResult, MemoryType, RecallCue } from "../types.ts";

export type StoreRow = Record<string, string | number | Uint8Array | null>;

function wordTerms(text: string): Set<string> {
  const terms = new Set<string>();
  for (const part of wordSegments(text.normalize("NFKC").toLowerCase())) {
    if (part.isWordLike && Array.from(part.segment).length >= 2) terms.add(part.segment);
  }
  return terms;
}

/** Reorder only adjacent equal-score candidates, leaving the selected set intact. */
export function rerankEqualScoresByQueryCoverage<T>(
  query: string,
  candidates: readonly T[],
  scoreOf: (candidate: T) => number,
  textOf: (candidate: T) => string,
): T[] {
  if (
    candidates.length < 2 ||
    !candidates.some(
      (candidate, index) => index > 0 && scoreOf(candidate) === scoreOf(candidates[index - 1]!),
    )
  ) {
    return [...candidates];
  }
  const queryTerms = wordTerms(query);
  if (queryTerms.size === 0) return [...candidates];
  const candidateTerms = candidates.map((candidate) => wordTerms(textOf(candidate)));
  const weights = [...queryTerms].map((term) => {
    const frequency = candidateTerms.filter((terms) => terms.has(term)).length;
    return {
      term,
      weight: Math.log(1 + (candidates.length - frequency + 0.5) / (frequency + 0.5)),
    };
  });
  const coverage = candidateTerms.map((terms) =>
    weights.reduce((sum, { term, weight }) => sum + (terms.has(term) ? weight : 0), 0),
  );
  const reordered: T[] = [];
  for (let start = 0; start < candidates.length;) {
    let end = start + 1;
    while (end < candidates.length && scoreOf(candidates[end]!) === scoreOf(candidates[start]!))
      end++;
    const tied = candidates
      .slice(start, end)
      .map((candidate, offset) => ({ candidate, index: start + offset }));
    tied.sort(
      (left, right) => coverage[right.index]! - coverage[left.index]! || left.index - right.index,
    );
    reordered.push(...tied.map(({ candidate }) => candidate));
    start = end;
  }
  return reordered;
}

export function contextUsefulness(query: string, result: MemorySearchResult): number {
  const normalized = normalize(query);
  const type = result.memory.memoryType;
  let bonus = 0;
  if (/\b(?:how many|how much|list|all|count)\b|(?:多少|几个|列出|全部)/iu.test(normalized)) {
    if (["derived", "event", "fact", "state"].includes(type)) bonus += 0.25;
    if (type === "conversation_evidence") bonus -= 0.15;
    if (type === "strategy") bonus -= 0.1;
  }
  if (/\b(?:recommend|suggest|preference)\b|(?:推荐|建议|偏好)/iu.test(normalized)) {
    if (type === "preference") bonus += 0.3;
    if (type === "constraint") bonus += 0.15;
  }
  if (
    /\b(?:assistant|you said|previous chat)\b|(?:你说过|助手|之前的对话)/iu.test(normalized) &&
    type === "conversation_evidence"
  ) {
    bonus += 0.25;
  }
  return result.combinedScore + bonus;
}

/**
 * Query intent families used both by {@link contextUsefulness} (bonus tuning)
 * and by QPP intent coverage. The canonical source of "which memory types a
 * query expects". Add new families here, not as inline regexes.
 */
export interface QueryIntentFamily {
  name: "list_count" | "recommend" | "assistant";
  pattern: RegExp;
  expectedTypes: readonly MemoryType[];
}

export const QUERY_INTENT_FAMILIES: readonly QueryIntentFamily[] = [
  {
    name: "list_count",
    pattern: /\b(?:how many|how much|list|all|count)\b|(?:多少|几个|列出|全部)/iu,
    expectedTypes: ["derived", "event", "fact", "state"],
  },
  {
    name: "recommend",
    pattern: /\b(?:recommend|suggest|preference)\b|(?:推荐|建议|偏好)/iu,
    expectedTypes: ["preference", "constraint"],
  },
  {
    name: "assistant",
    pattern: /\b(?:assistant|you said|previous chat)\b|(?:你说过|助手|之前的对话)/iu,
    expectedTypes: ["conversation_evidence"],
  },
];

/** Intent families whose pattern matches the query (normalized). */
export function queryIntentFamilies(query: string): QueryIntentFamily[] {
  const normalized = normalize(query);
  return QUERY_INTENT_FAMILIES.filter((family) => family.pattern.test(normalized));
}

export function lexicalScore(
  query: string,
  row: StoreRow,
  preparedTerms?: readonly string[],
): number {
  const triggers = recallTriggersFromStoredMarkers(row.m_markers_json).join(" ");
  return lexicalTextScore(
    query,
    `${row.m_statement} ${row.n_canonical_name} ${row.n_summary} ${triggers}`,
    preparedTerms,
  );
}

export function lexicalTextScore(
  query: string,
  text: string,
  preparedTerms?: readonly string[],
): number {
  const haystack = normalize(text);
  if (haystack.includes(query)) return 10 + query.length;
  const terms = preparedTerms ?? searchTerms(query);
  return terms.reduce((score, term) => score + (haystack.includes(term) ? term.length : 0), 0);
}

/**
 * Extra material a record's retrieval representation may carry.
 *
 * Measured on LoCoMo (all 1,977 answerable questions, plain BGE cosine, page of
 * 20 records, no reranker): adding the session date and the previous turn takes
 * label-level micro recall@20 from 58.7% to 65.8%, question-weighted category
 * recall from 63.5% to 71.8%, and full evidence coverage from 60.0% to 68.1%.
 * The two parts are not interchangeable: the date carries most of the gain on
 * multi-hop questions, the previous turn on single-hop (+5.3pp) and adversarial
 * (+21.3pp) ones. Omitting them reproduces the previous representation exactly,
 * so callers that have no context keep byte-identical vectors.
 */
export interface MemoryEmbeddingContext {
  /** When the record's event happened; only the calendar day is used. */
  eventTime?: unknown;
  /** The turn immediately before this record's source turn, same session. */
  previousTurn?: unknown;
}

/** Representation version. Bump it whenever the text below changes shape, so a
 *  stored vector can never be paired with text that produced a different one. */
/** The turn immediately before a record's source turn, in the same session.
 *
 *  Resolved at re-embed time from `history_records`, so no new column is needed
 *  and nothing is copied onto the record: if history is pruned the text degrades
 *  to date-only instead of keeping a stale copy. Expects the record alias `m`. */
export const MEMORY_PREVIOUS_TURN_SQL = `(SELECT prev.content
             FROM memory_evidence_links l
             JOIN history_records h ON h.id = l.history_id
             JOIN history_records prev ON prev.session_id = h.session_id
              AND CAST(prev.source_message_id AS INTEGER) < CAST(h.source_message_id AS INTEGER)
            WHERE l.memory_id = m.id
            ORDER BY CAST(prev.source_message_id AS INTEGER) DESC LIMIT 1)`;

export const MEMORY_EMBEDDING_REPRESENTATION = "rep4-plain";

/** The identity a memory vector is stored and looked up under. Two texts that
 *  differ must never share this id, which is why the representation version is
 *  part of it rather than a separate switch. */
export function memoryEmbeddingModelId(embedderModel: string): string {
  return `${embedderModel}@${MEMORY_EMBEDDING_REPRESENTATION}`;
}

const PREVIOUS_TURN_LIMIT = 240;

export function memoryEmbeddingText(
  statement: unknown,
  context: MemoryEmbeddingContext = {},
): string {
  // The node name is deliberately not embedded. Measured on LoCoMo through the
  // product path: the stored canonical name there is `Conversation batch-<hash>`,
  // and carrying it in the vector text cost 4-5pp of recall against a
  // statement-only text. Node names stay in the lexical index (`ftsIndexedText`),
  // where an exact name match still works and a constant prefix cannot dilute the
  // dense representation.
  const head = String(statement);
  const day = calendarDay(context.eventTime);
  const previous = collapse(context.previousTurn);
  if (!day && !previous) return wellFormed(head);
  const parts = [day ? `${day} ${head}` : head];
  if (previous)
    parts.push(
      `previous: ${previous.length > PREVIOUS_TURN_LIMIT ? `${previous.slice(0, PREVIOUS_TURN_LIMIT)}…` : previous}`,
    );
  // Sanitize the assembled text, not just the statement: the previous-turn
  // segment carries corpus text too, and that is where LongMemEval's lone
  // surrogates actually appeared.
  return wellFormed(parts.join("\n"));
}

/** Replace unpaired UTF-16 surrogates with U+FFFD.
 *
 * Benchmark corpora transcribed from lossy sources can carry lone surrogates
 * (an unpaired `\ud800`-`\udfff`). They are not encodable as UTF-8, so an
 * embedding server receives a text its tokenizer rejects — measured on
 * LongMemEval, where a handful of such records made the local BGE tokenizer
 * raise `TypeError` and fail the whole merged batch, i.e. 17 of 500 users lost
 * their search results. Sanitizing here keeps the stored record verbatim and
 * only makes the text we hand to an embedding provider well-formed. */
function wellFormed(value: string): string {
  const candidate = value as string & { toWellFormed?: () => string };
  if (typeof candidate.toWellFormed === "function") return candidate.toWellFormed();
  return value.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu,
    "\uFFFD",
  );
}

/** Calendar day of an ISO timestamp. A bare date passes through; anything the
 *  date parser cannot read contributes nothing rather than an arbitrary string. */
function calendarDay(value: unknown): string {
  const text = String(value ?? "").trim();
  if (!text) return "";
  const direct = /^(\d{4}-\d{2}-\d{2})/u.exec(text);
  if (direct) return direct[1]!;
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? "" : new Date(parsed).toISOString().slice(0, 10);
}

function collapse(value: unknown): string {
  return String(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();
}

const FTS_GRAMMATICAL_STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "but",
  "if",
  "then",
  "else",
  "when",
  "where",
  "why",
  "how",
  "what",
  "which",
  "who",
  "whom",
  "whose",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "am",
  "do",
  "does",
  "did",
  "doing",
  "have",
  "has",
  "had",
  "having",
  "will",
  "would",
  "shall",
  "should",
  "can",
  "could",
  "might",
  "must",
  "to",
  "of",
  "in",
  "on",
  "at",
  "by",
  "for",
  "with",
  "this",
  "that",
  "these",
  "those",
  "it",
  "its",
  "they",
  "them",
  "their",
  "theirs",
  "we",
  "us",
  "our",
  "ours",
  "you",
  "your",
  "yours",
  "he",
  "him",
  "his",
  "she",
  "her",
  "hers",
  "me",
  "my",
  "mine",
  "myself",
  "yourself",
  "so",
  "than",
  "as",
]);

function quoteFtsTerm(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

/** Query terms with pure grammatical stopwords removed (falls back to all terms if empty). */
export function ftsContentTerms(query: string): string[] {
  const all = searchTerms(normalize(query));
  const filtered = all.filter((term) => !FTS_GRAMMATICAL_STOPWORDS.has(term));
  return filtered.length > 0 ? filtered : all;
}

export function ftsExpressionTerms(query: string): string[] {
  return ftsContentTerms(query).map(quoteFtsTerm);
}

export function ftsExpression(query: string): string {
  return ftsExpressionTerms(query).join(" OR ");
}

/** FTS5 NEAR expression over consecutive distinct content terms for proximity boosting. */
export function ftsProximityExpression(query: string, distance = 3): string {
  const terms = ftsContentTerms(query);
  const pairs: string[] = [];
  for (let i = 0; i < terms.length - 1; i++) {
    const left = terms[i]!;
    const right = terms[i + 1]!;
    if (left === right) continue;
    pairs.push(`NEAR(${quoteFtsTerm(left)} ${quoteFtsTerm(right)}, ${distance})`);
  }
  return pairs.join(" OR ");
}

export function ftsTermExpressions(query: string) {
  return searchTerms(normalize(query)).map((term) => ({
    term,
    expression: `"${term.replaceAll('"', '""')}"`,
  }));
}

export const CJK_RUN_PATTERN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3005\u30FC\uFF70]+/gu;
const CJK_SUBSTRING_RUN_PATTERN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3005\u30FC\uFF70]{3,}/gu;

/**
 * SQLite unicode61 keeps a contiguous CJK run as one token. Replace each CJK run
 * of length >= 2 with explicit space-separated bigrams (preserving term frequency)
 * so BM25 document-length normalization is not skewed by duplicating the raw run.
 * Exact surface substrings remain indexed in `nmg_memory_surface_fts` (trigram).
 * Latin/numeric tokens and single-character CJK runs are preserved unchanged.
 */
export function ftsIndexedText(value: string): string {
  let replaced = false;
  const next = value.replace(CJK_RUN_PATTERN, (run) => {
    if (run.length < 2) return run;
    replaced = true;
    const bigrams: string[] = [];
    for (let index = 0; index < run.length - 1; index += 1) {
      bigrams.push(run.slice(index, index + 2));
    }
    return ` ${bigrams.join(" ")} `;
  });
  return replaced ? next.replace(/\s+/gu, " ").trim() : value;
}

/** Text stored in the punctuation-preserving trigram index. This index is a
 * surface channel, not a semantic ranker: NFKC makes visually equivalent
 * identifiers comparable while punctuation remains part of the evidence. */
export function surfaceIndexedText(value: string): string {
  return normalize(value).replace(/\s+/gu, " ");
}

const ALL_CAPS_NON_ANCHOR_WORDS = new Set([
  "ALL",
  "AND",
  "ANY",
  "ARE",
  "BUT",
  "CAN",
  "DID",
  "DOES",
  "FOR",
  "FROM",
  "HAS",
  "HAVE",
  "HOW",
  "JUST",
  "MAY",
  "MUST",
  "NEVER",
  "NOT",
  "ONLY",
  "THAT",
  "THE",
  "THIS",
  "VERY",
  "WAS",
  "WERE",
  "WHAT",
  "WHEN",
  "WHERE",
  "WHO",
  "WHY",
  "WILL",
  "WITH",
  "YES",
]);

const PROSE_NUMERIC_SUFFIX_RE = /^\d+(?:st|nd|rd|th|am|pm|s)$/iu;

/** Extract explicit surface anchors that embeddings commonly blur: quoted
 * phrases, paths/URLs, versions, error codes and code-like identifiers. Plain
 * prose intentionally produces no anchors so word overlap cannot become an
 * English benchmark reward path. */
export function surfaceAnchors(value: string): string[] {
  const canonical = value.normalize("NFKC");
  const anchors = new Set<string>();
  const add = (candidate: string): void => {
    const cleaned = candidate
      .trim()
      .replace(/^[,;!?()[\]{}]+|[,;!?()[\]{}]+$/gu, "")
      .trim();
    if ([...cleaned].length >= 3) anchors.add(normalize(cleaned));
  };

  for (const match of canonical.matchAll(/`([^`\r\n]+)`|["“”'‘’]([^"“”'‘’\r\n]+)["“”'‘’]/gu)) {
    add(match[1] ?? match[2] ?? "");
  }
  for (const token of canonical.split(/\s+/gu)) {
    const cleaned = token.replace(/^[,;!?()[\]{}"“”'‘’`]+|[.,:;!?()[\]{}"“”'‘’`]+$/gu, "");
    if (!cleaned) continue;
    const codeLike = /[\\/:._+#@-]/u.test(cleaned);
    const versioned =
      /\p{L}/u.test(cleaned) && /\p{N}/u.test(cleaned) && !PROSE_NUMERIC_SUFFIX_RE.test(cleaned);
    const errorCode =
      /^[A-Z][A-Z0-9_]{2,}$/u.test(cleaned) && !ALL_CAPS_NON_ANCHOR_WORDS.has(cleaned);
    const camelCase = /^\p{Lu}[\p{L}\p{N}]*\p{Ll}[\p{L}\p{N}]*\p{Lu}[\p{L}\p{N}]*$/u.test(cleaned);
    if (codeLike || versioned || errorCode || camelCase) add(cleaned);
  }
  return [...anchors];
}

export function surfaceAnchorExpression(query: string): string {
  return surfaceAnchors(query)
    .map((anchor) => `"${anchor.replaceAll('"', '""')}"`)
    .join(" OR ");
}

/** Contiguous surface substrings routed to the SQLite trigram index: explicit
 *  surface anchors plus contiguous 3+ character CJK phrases. */
export function surfaceTrigramTerms(query: string): string[] {
  const terms = new Set(surfaceAnchors(query));
  for (const match of normalize(query).matchAll(CJK_SUBSTRING_RUN_PATTERN)) {
    terms.add(match[0]);
  }
  return [...terms];
}

export function surfaceTrigramExpression(query: string): string {
  return surfaceTrigramTerms(query)
    .map((term) => `"${term.replaceAll('"', '""')}"`)
    .join(" OR ");
}

export interface ExactLookupAnchor {
  text: string;
  pattern: RegExp;
}

/** A whole quoted phrase or identifier expresses a literal lookup. */
export function exactLookupAnchor(query: string): ExactLookupAnchor | undefined {
  const normalized = normalize(query);
  const quoted = /^(?:`[^`\r\n]+`|"[^"\r\n]+"|“[^”\r\n]+”|'[^'\r\n]+'|‘[^’\r\n]+’)$/u.test(
    normalized,
  );
  const [anchor] = surfaceAnchors(query);
  const literal = quoted ? normalize(normalized.slice(1, -1)) : normalized;
  if (!anchor || literal !== anchor || !/\p{L}/u.test(anchor)) return;
  const identifier = /^[\p{L}\p{M}\p{N}_./\\:@+#-]+$/u.test(anchor);
  if (!quoted && !identifier) return;
  const escaped = anchor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Identifier punctuation remains part of a token, so v1.2 won't match v1.2.3.
  const boundary = identifier ? "[\\p{L}\\p{M}\\p{N}_./\\\\:@+#-]" : "[\\p{L}\\p{M}\\p{N}_]";
  return { text: anchor, pattern: new RegExp(`(?<!${boundary})${escaped}(?!${boundary})`, "u") };
}

export function lexicalNodeScore(query: string, node: MemoryNode): number {
  if (!query) return 0;
  const haystack = normalize(`${node.canonicalName} ${node.summary}`);
  if (haystack.includes(query)) return 1;
  const terms = searchTerms(query);
  if (terms.length === 0) return 0;
  return terms.filter((term) => haystack.includes(term)).length / terms.length;
}

export interface HybridWeights {
  lexical: number;
  vector: number;
  route: number;
}

/** Legacy weights: keyword-dominant (0.5/0.35/0.15). QPP thresholds and graph
 *  activation are calibrated on this scale — keep as the default so those
 *  paths are untouched. */
export const DEFAULT_HYBRID_WEIGHTS: HybridWeights = { lexical: 0.5, vector: 0.35, route: 0.15 };

/** Balanced AutoMem-style weights (0.35/0.35/0.30): semantic similarity carries
 *  as much rank weight as exact term overlap, so low-lexical high-vector
 *  memories (e.g. a promotion record asked about in different wording) are not
 *  dominated by keyword hits. Used only for candidate ranking in
 *  searchWithVector; QPP/graph activation keep the legacy scale.
 *
 *  Experiment 2026-08-07 (HaluMem single persona, t17): 0.811 vs legacy 0.8232.
 *  Balanced weights lifted Dynamic Update (2/6→3/6) and Multi-hop, but lost
 *  Memory Conflict (0.872→0.795) and Generalization; net worse. The Dynamic
 *  gain was already covered by the temporal as-of ranking (t14, 3/6 at 0.823).
 *  Kept as a documented alternative, NOT the active ranking. */
export const BALANCED_HYBRID_WEIGHTS: HybridWeights = { lexical: 0.35, vector: 0.35, route: 0.3 };

export function hybridScore(
  lexical: number,
  vector: number,
  route: number,
  weights: HybridWeights = DEFAULT_HYBRID_WEIGHTS,
): number {
  const boundedLexical = lexical <= 0 ? 0 : lexical / (lexical + 10);
  return (
    boundedLexical * weights.lexical +
    Math.max(0, vector) * weights.vector +
    Math.max(0, route) * weights.route
  );
}

export function mergeSemanticCandidates(
  query: string,
  values: MemorySearchResult[],
  limit = 8,
): MemorySearchResult[] {
  return values
    .filter(
      (result, index, all) =>
        all.findIndex((candidate) => candidate.memory.id === result.memory.id) === index,
    )
    .sort((left, right) => contextUsefulness(query, right) - contextUsefulness(query, left))
    .slice(0, Math.max(1, Math.min(limit, 50)));
}

export function recallReason(result: MemorySearchResult): RecallCue["reason"] {
  const scores = [
    [
      "lexical_match",
      result.lexicalScore > 0 ? result.lexicalScore / (result.lexicalScore + 10) : 0,
    ],
    ["vector_match", Math.max(0, result.vectorScore)],
    ["learned_route", Math.max(0, result.routeScore)],
  ] as const;
  const ordered = [...scores].sort((left, right) => right[1] - left[1]);
  if ((ordered[0]?.[1] ?? 0) <= 0) return "hybrid_match";
  return ordered[0]![0];
}

/** Query terms that literally occur in the candidate's indexed text. Empty for
 *  pure-semantic or graph-route recalls; used by header formatters to explain
 *  "why was this recalled" without exposing the whole evidence. */
export function recallHitTerms(query: string, result: MemorySearchResult): string[] {
  const terms = searchTerms(query);
  if (terms.length === 0) return [];
  const haystack = normalize(
    `${result.memory.statement} ${result.node.canonicalName} ${result.node.summary}`,
  );
  return terms.filter((term) => haystack.includes(term));
}

export function hierarchyWeight(row: StoreRow): number {
  const frequency = Math.log2(2 + Number(row.access_count ?? 0));
  const importance = 0.5 + Number(row.importance ?? 0);
  const lastAccessed = row.last_accessed_at ? Date.parse(String(row.last_accessed_at)) : 0;
  const ageDays = lastAccessed > 0 ? Math.max(0, (Date.now() - lastAccessed) / 86_400_000) : 365;
  const recency = 1 / (1 + ageDays / 30);
  return Math.max(Number.EPSILON, frequency * importance * (0.5 + recency));
}

const WORD_TOKEN_RE = /[\p{L}\p{N}_+.#-]+/gu;

/** Derive deduplicated search terms (including CJK bigrams) from pre-split normalized word tokens. */
/** The lexical scorer's bigrams are two UTF-16 code units. The key is lossless within that domain. */
export function packedBigram(text: string, index = 0): number {
  return text.charCodeAt(index) * 65536 + text.charCodeAt(index + 1);
}

export function lexicalTermKey(term: string): string | number {
  return term.length === 2 ? packedBigram(term) : term;
}

export function packedSearchTermsFromTokens(tokens: readonly string[]): Set<string | number> {
  const terms = new Set<string | number>();
  for (const token of tokens) {
    if (token.length >= 2 && !ENGLISH_SEARCH_STOP_WORDS.has(token))
      terms.add(lexicalTermKey(token));
    for (const match of token.matchAll(CJK_SUBSTRING_RUN_PATTERN)) {
      const run = match[0];
      for (let i = 0; i < run.length - 1; i++) terms.add(packedBigram(run, i));
    }
  }
  return terms;
}

export function searchTermsFromTokens(tokens: readonly string[]): string[] {
  const terms = new Set<string>();
  for (const token of tokens) {
    if (token.length >= 2 && !ENGLISH_SEARCH_STOP_WORDS.has(token)) terms.add(token);
    for (const match of token.matchAll(CJK_SUBSTRING_RUN_PATTERN)) {
      const run = match[0];
      for (let index = 0; index < run.length - 1; index += 1) {
        terms.add(run.slice(index, index + 2));
      }
    }
  }
  return [...terms];
}

export function searchTerms(value: string): string[] {
  return searchTermsFromTokens(value.match(WORD_TOKEN_RE) ?? []);
}

const ENGLISH_SEARCH_STOP_WORDS = new Set([
  "an",
  "and",
  "are",
  "at",
  "be",
  "been",
  "being",
  "between",
  "but",
  "by",
  "did",
  "do",
  "does",
  "for",
  "from",
  "had",
  "has",
  "have",
  "how",
  "if",
  "in",
  "into",
  "is",
  "many",
  "much",
  "of",
  "on",
  "or",
  "the",
  "then",
  "to",
  "was",
  "were",
  "what",
  "when",
  "where",
  "which",
  "who",
  "whom",
  "whose",
  "why",
  "with",
]);

/**
 * Query-term extraction for overlap scoring: whitespace-split terms (≥3
 * chars), CJK bigram shingles when the query is a single CJK run (no word
 * boundaries), or the lone term as-is — bigramming a single Latin word would
 * substring-match half the lexicon.
 */
export function queryOverlapTerms(query: string): string[] {
  const queryText = normalize(query);
  if (queryText.includes(" ")) {
    return queryText.split(" ").filter((term) => term.length >= 3);
  }
  if (/[\u4e00-\u9fff]/u.test(queryText)) {
    return Array.from({ length: Math.max(0, queryText.length - 1) }, (_, i) =>
      queryText.slice(i, i + 2),
    );
  }
  return [queryText];
}

/** Overlap score of a statement against pre-extracted query terms: sum of
 *  matched term lengths, 0 when nothing matches. */
export function termOverlapScore(terms: readonly string[], statement: string): number {
  const haystack = normalize(statement);
  return terms.reduce(
    (score, term) => score + (term && haystack.includes(term) ? term.length : 0),
    0,
  );
}

/** Tokenize and normalize a statement into a deduplicated word set for Jaccard similarity. */
export function statementSimilarityTokens(statement: string): ReadonlySet<string> {
  return new Set(normalizeStatement(statement).split(" ").filter(Boolean));
}

/** Jaccard similarity in [0,1] between two pre-tokenized normalized statement word sets. */
export function statementSimilarityFromTokens(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): number {
  if (left.size === 0 || right.size === 0) return 0;
  const [small, large] = left.size <= right.size ? [left, right] : [right, left];
  let inter = 0;
  for (const tok of small) {
    if (large.has(tok)) inter += 1;
  }
  const union = left.size + right.size - inter;
  return union === 0 ? 0 : inter / union;
}

/**
 * Lexical similarity in [0,1] between two normalized statements (Jaccard over
 * word sets with a token-count cap for long statements). Used to flag
 * near-duplicate candidates for an external LLM judge — NMG itself only
 * acts on exact normalized equality.
 */
export function statementSimilarity(left: string, right: string): number {
  return statementSimilarityFromTokens(
    statementSimilarityTokens(left),
    statementSimilarityTokens(right),
  );
}
