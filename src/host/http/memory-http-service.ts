import { createHash } from "node:crypto";
import type { ComputeGraphSpec } from "../../compute/compute-graph.ts";
import type { MemoryEngine } from "../../engine/engine.ts";
import type { MemoryQueryOptions } from "../../engine/hydration.ts";
import type { MemoryInput } from "../../engine/model.ts";
import {
  sortResultsBySessionRelevance,
  sortResultsChronologically,
} from "../../engine/operators/page-stitch-operators.ts";
import { normalize } from "../../engine/memory-normalization.ts";
import { searchTerms } from "../../engine/operators/search-ranking.ts";
import type { EmbeddingClient } from "../../providers/embedding-provider.ts";
import type { MemoryContext, MemorySearchResult } from "../../engine/types.ts";
import {
  projectHttpMemory,
  projectHttpMultimodalMemory,
} from "../../surface/http-memory-projection.ts";
import {
  explicitSearchLayout,
  type ExplicitSearchPageBudget,
} from "../../surface/explicit-search-page.ts";
import { createDisplayMemoryReferences } from "../../surface/memory-reference.ts";
import { composeSearchSurface } from "../../surface/renderers/search.ts";
import type { ComposedFrame } from "../../surface/surface-frame.ts";
import { renderHttpProfileSupplement } from "./http-profile-view.ts";
import { executeHttpSearchGraph, type HttpClauseHitBatch } from "./http-search-graph.ts";
import { preprocessHttpMessage } from "./http-write-preprocess.ts";
import { contentHasImages } from "../../providers/multimodal-content.ts";
import {
  deleteStoredImages,
  restoreImages,
  storeImages,
  type ImageObjects,
} from "./image-objects.ts";
import { SqliteMemoryBackend } from "../../backends/sqlite/sqlite-backend.ts";
import type { MemoryVectorQuery } from "../../backends/backend.ts";
import type { SharedVectorReadState } from "../../backends/sqlite/sqlite-vectors.ts";
import type { HttpReadWorkerPool } from "./http-read-worker-pool.ts";
import type { PublicSurfaceRowJson } from "../../surface/emitters/json.ts";
import { HttpVectorBackfill, type HttpBackfillOptions } from "./http-vector-backfill.ts";
import type { HttpMemoryMessage } from "./memory-http-protocol.ts";
import type { EffectiveNmgConfig } from "../../config/runtime-config.ts";

// Fixed service profile, independent of agent sessions, online feedback and AG
// disclosure. These are the same store/search primitives used by NmgService.
export const HTTP_MEMORY_SEARCH_PROFILE = Object.freeze({
  maxTier: 3 as const,
  graphHops: 1,
  expandSourceContext: true,
  queryRegisterShift: true,
  persistTrace: false,
});

function hasStructuredEvidence(result: MemorySearchResult) {
  const markers = result.memory.markers ?? [];
  return (
    markers.some((marker) => marker.kind === "aml_content") &&
    !markers.some((marker) => marker.kind === "forget")
  );
}

async function prepareEvidence(
  message: HttpMemoryMessage,
  namespace: string,
  images?: ImageObjects,
) {
  const { content } = message;
  if (typeof content === "string") return { statement: content, evidence: content };
  if (!message.indexText?.trim())
    throw new Error("Structured source requires a prepared nonempty retrieval view");
  const source = JSON.stringify(content);
  let evidence = source;
  if (contentHasImages(content)) {
    if (!images) throw new Error("HTTP image storage is not configured");
    evidence = await storeImages(content, namespace, images);
  }
  return {
    statement: message.indexText,
    evidence,
    marker: {
      kind: "aml_content",
      attributes: {
        format: evidence === source ? "ordered-parts-v1" : "image-objects-v2",
        source_role: message.role,
        source_sha: createHash("sha256").update(source).digest("hex"),
      },
    },
  };
}

export type SearchPresentationOrder = "relevance" | "chronological" | "session-chronological";

function orderClauseResults(
  candidates: readonly MemorySearchResult[],
  order: SearchPresentationOrder,
): readonly MemorySearchResult[] {
  if (order === "chronological") return sortResultsChronologically(candidates);
  if (order === "session-chronological") return sortResultsBySessionRelevance(candidates);
  return candidates;
}

export { DEFAULT_BACKFILL_LIMIT, DEFAULT_SEARCH_BACKFILL_WAIT_MS } from "./http-vector-backfill.ts";
const DEFAULT_HTTP_SEARCH_MAX_CHARACTERS = 16_000;
const DEFAULT_HTTP_SEARCH_PREVIEW_CODE_POINTS = 1_200;

function singleClauseOrder(options: {
  readonly presentationOrder?: SearchPresentationOrder;
  readonly sortResultsByTime?: boolean;
  readonly stablePromptPrefix?: boolean;
}): SearchPresentationOrder {
  if (options.presentationOrder) return options.presentationOrder;
  return options.sortResultsByTime || options.stablePromptPrefix
    ? "chronological"
    : "session-chronological";
}

function singleClauseFocusQuery(
  query: string,
  options: { readonly focusPreview?: boolean; readonly stablePromptPrefix?: boolean },
): string | undefined {
  if (
    options.focusPreview === false ||
    (options.focusPreview === undefined && options.stablePromptPrefix === true)
  ) {
    return undefined;
  }
  return query;
}

function singleClauseMemoryReferences(
  results: readonly MemorySearchResult[],
  shortReferences: boolean | undefined,
): Readonly<Record<string, string>> | undefined {
  return shortReferences === true ? createDisplayMemoryReferences(results) : undefined;
}

function resolveSingleClauseBudget(
  limit: number,
  budget: ExplicitSearchPageBudget | undefined,
  engineCap: number | null | undefined,
) {
  const resolved: ExplicitSearchPageBudget = {
    maxCharacters: budget?.maxCharacters ?? DEFAULT_HTTP_SEARCH_MAX_CHARACTERS,
    previewCodePoints: budget?.previewCodePoints ?? DEFAULT_HTTP_SEARCH_PREVIEW_CODE_POINTS,
  };
  const layout = explicitSearchLayout(limit, resolved);
  const maxCharacters = Math.min(
    budget?.maxCharacters ?? layout.maxCharacters ?? Infinity,
    engineCap ?? Infinity,
  );
  return { layout, maxCharacters };
}

function singleClauseAdmission(
  exponent: number,
  admission: "statement" | "rendered" | "body" | undefined,
  characters: number,
): { deferResultLimit: boolean; statementBudget?: MemoryQueryOptions["statementBudget"] } {
  if (admission === "body" || exponent <= 0) return { deferResultLimit: false };
  if (admission === "rendered") return { deferResultLimit: true };
  return { deferResultLimit: false, statementBudget: { characters, lengthExponent: exponent } };
}

function singleClauseLayoutBudget(
  layout: ReturnType<typeof explicitSearchLayout>,
  maxCharacters: number,
  limit: number,
  budgetAdmission: "statement" | "rendered" | "body" | undefined,
  deferResultLimit: boolean,
  exponent: number,
  protectedPrefix: boolean,
  candidates: readonly MemorySearchResult[],
  focusQuery: string | undefined,
) {
  return {
    ...layout,
    query: focusQuery,
    maxCharacters,
    maxMemoryRows: limit,
    searchBodyOnly: budgetAdmission !== "rendered",
    completeShortestGaps: true,
    ...(deferResultLimit
      ? {
          searchDensity: {
            exponent,
            ...(protectedPrefix ? { protectedPrefix: limit } : {}),
            scores: new Map(
              candidates.map(({ memory, combinedScore }) => [memory.id, combinedScore]),
            ),
          },
        }
      : {}),
  };
}

/** HTTP evidence semantics over the caller's already-isolated memory engine. */
export class HttpMemoryService {
  private readonly engine: MemoryEngine;
  private readonly backfill?: HttpVectorBackfill;
  private readonly options: HttpBackfillOptions & {
    searchGraph?: ComputeGraphSpec;
    rerankGraph?: ComputeGraphSpec | false;
    configIdentity?: string;
    writePreprocessGraph?: ComputeGraphSpec;
    profileGraph?: ComputeGraphSpec;
    preprocessMessages?: boolean;
    associativeTail?: boolean;
    readWorkerPool?: HttpReadWorkerPool;
    capabilities?: EffectiveNmgConfig;
  };

  constructor(
    engine: MemoryEngine,
    client?: EmbeddingClient,
    options: HttpMemoryService["options"] = {},
  ) {
    this.engine = engine;
    if (client && engine.backend.vectorIndex) {
      this.backfill = new HttpVectorBackfill(engine, client, engine.backend.vectorIndex, options);
    }
    const config = options.capabilities;
    this.options = config
      ? {
          searchGraph: config.resolveGraph("memory.http_clause_fusion"),
          writePreprocessGraph: config.resolveGraph("memory.write_preprocess"),
          profileGraph: config.resolveGraph("memory.http_profile"),
          rerankGraph: config.resolveGraph("memory.candidate_rerank"),
          configIdentity: config.resultIdentityHash,
          ...options,
        }
      : options;
  }

  get isBackfilling(): boolean {
    return this.backfill?.active ?? false;
  }

  get backfillStatus(): string | null {
    return this.backfill?.status ?? null;
  }

  pendingVectorCount(): number {
    return this.backfill?.pendingVectorCount() ?? 0;
  }

  scheduleBackfill(): Promise<void> {
    return this.backfill?.schedule() ?? Promise.resolve();
  }

  async rememberBatch(
    userId: string,
    sessionId: string,
    requestId: string,
    messages: readonly HttpMemoryMessage[],
    operationId?: string,
    images?: ImageObjects,
  ) {
    const inputs: MemoryInput[] = [];
    for (const message of messages) {
      const sourceRef = `aml:${createHash("sha256")
        .update(JSON.stringify([userId, sessionId, requestId, message.source_message_id]))
        .digest("hex")}`;
      const { statement, evidence, marker } = await prepareEvidence(
        message,
        this.engine.backend.namespace,
        images,
      );
      const preprocessed = this.options.preprocessMessages
        ? preprocessHttpMessage(message.role, statement, this.options.writePreprocessGraph)
        : undefined;
      inputs.push({
        statement,
        memoryType: preprocessed?.memoryType ?? "event",
        // Attribution follows the supplied message role. A derived retrieval
        // view changes indexing text, never who asserted the evidence.
        sourceActor: message.role,
        truthStatus: "asserted",
        importedEvidence: {
          role: message.role,
          sessionId,
          content: evidence,
          sourceMessageId: message.source_message_id,
          sourceRef,
        },
        eventTime: message.chat_time,
        scope: { aml_user: userId },
        tier: 2,
        residence: "ltg",
        sessionId: null,
        supersedeScan: false,
        writeSource: "import",
        writeReason: "aml_history_import",
        sourceRef,
        ...(preprocessed?.recallTriggers.length
          ? { recallTriggers: [...preprocessed.recallTriggers] }
          : {}),
        markers: [
          { kind: "aml_session", attributes: { session_id: sessionId } },
          { kind: "aml_request_id", attributes: { value: requestId } },
          ...(preprocessed?.markers ?? []),
          ...(marker ? [marker] : []),
        ],
      });
    }
    // Same ordered, transactional primitive as daemon rememberBatch. The
    // outer manifest commit also makes multiple internal batches atomic.
    const batchId =
      operationId ??
      createHash("sha256")
        .update(
          JSON.stringify([
            userId,
            sessionId,
            requestId,
            messages.map((message) => message.source_message_id),
          ]),
        )
        .digest("hex");
    await this.engine.rememberMany(inputs, batchId);
    await this.backfill?.afterWrite(inputs);
    return { added: messages.length };
  }

  async deleteMemories(
    params: {
      userId: string;
      requestId?: string;
      memoryIds?: readonly string[];
      all?: boolean;
    },
    images?: ImageObjects,
  ): Promise<{ deleted: number; memory_ids: string[] }> {
    const targetIds = params.all
      ? await this.engine.listAllMemoryIds()
      : params.requestId
        ? await this.engine.findMemoryIdsByMarker("aml_request_id", "value", params.requestId)
        : [...(params.memoryIds ?? [])];
    const operationIds = params.requestId
      ? [
          createHash("sha256")
            .update(JSON.stringify([params.userId, params.requestId]))
            .digest("hex"),
        ]
      : undefined;
    const { deletedIds, evidenceContents } = await this.engine.deleteMemories(targetIds, {
      operationIds,
    });
    await deleteStoredImages(evidenceContents, this.engine.backend.namespace, images);
    return { deleted: deletedIds.length, memory_ids: deletedIds };
  }

  async close() {
    await this.backfill?.close();
    await this.engine.backend.close();
  }

  async profileSummary(query: string, now?: string): Promise<string> {
    if (!this.options.preprocessMessages) return "";
    const records = await this.engine.readProfileCandidates({
      sourceActor: "user",
      memoryTypes: ["constraint", "preference"],
      limit: 200,
      now: now ?? new Date().toISOString(),
    });
    return renderHttpProfileSupplement(records, query, undefined, this.options.profileGraph);
  }

  /** Canonical single-clause HTTP search with vector backfill, chronological sort option, and page fit. */
  async searchSingleClause(
    query: string,
    limit: number,
    options: {
      readonly now?: string;
      readonly signal?: AbortSignal;
      readonly sortResultsByTime?: boolean;
      readonly presentationOrder?: SearchPresentationOrder;
      readonly focusPreview?: boolean;
      readonly shortReferences?: boolean;
      readonly stablePromptPrefix?: boolean;
      readonly lengthExponent?: number;
      readonly budgetAdmission?: "statement" | "rendered" | "body";
      readonly budget?: ExplicitSearchPageBudget;
    } = {},
  ): Promise<{ raw: MemoryContext; frame: ComposedFrame }> {
    await this.backfill?.prepareSearch();
    const exponent = options.lengthExponent ?? 0;
    const { layout, maxCharacters } = resolveSingleClauseBudget(
      limit,
      options.budget,
      this.engine.searchCharacterBudget(),
    );
    const { deferResultLimit, statementBudget } = singleClauseAdmission(
      exponent,
      options.budgetAdmission,
      maxCharacters,
    );
    const baseRaw = await this.searchFeature(query, limit, {
      now: options.now,
      signal: options.signal,
      deferResultLimit,
      statementBudget,
    });
    const raw = this.options.associativeTail
      ? await this.appendCrossSessionTail(query, limit, baseRaw, options.now, options.signal)
      : baseRaw;
    const candidates = deferResultLimit ? raw.results : raw.results.slice(0, limit);
    const order = singleClauseOrder(options);
    const results = orderClauseResults(candidates, order);
    const profile = this.options.preprocessMessages
      ? await this.profileSummary(query, options.now)
      : "";
    const selectionRanks = new Map(candidates.map(({ memory }, index) => [memory.id, index]));
    const memoryReferences = singleClauseMemoryReferences(results, options.shortReferences);
    const focusQuery = singleClauseFocusQuery(query, options);
    const frame = composeSearchSurface(
      { ...raw, results: [...results], query },
      {
        emptyText: "No NMG match.",
        includeGetHint: false,
        includeReferenceKey: options.shortReferences === true,
        groupBySession: order === "session-chronological",
        memoryReferences,
        postamble: profile ? `\n${profile}` : "",
      },
      singleClauseLayoutBudget(
        layout,
        maxCharacters,
        limit,
        options.budgetAdmission,
        deferResultLimit,
        exponent,
        raw !== baseRaw,
        candidates,
        focusQuery,
      ),
      selectionRanks,
    );
    return { raw, frame };
  }

  /** Tier-3 cross-session tail: bridge via entities discovered in top Tier-1 hits. */
  private async appendCrossSessionTail(
    query: string,
    limit: number,
    raw: MemoryContext,
    now?: string,
    signal?: AbortSignal,
  ): Promise<MemoryContext> {
    const quota = limit >= 20 ? Math.min(4, Math.max(2, Math.floor(limit * 0.1))) : 0;
    if (!quota || !raw.results.length) return raw;
    const probeHead = raw.results.slice(0, Math.max(1, limit - quota));
    const bridge = bridgeQueryFromHits(query, raw.results.slice(0, limit));
    if (!bridge) return raw;
    const extra = await this.searchFeature(bridge, Math.max(40, quota * 10), { now, signal });
    const tail = selectDiverseTail(probeHead, extra.results, quota);
    if (!tail.length) return raw;
    const tailIds = new Set(tail.map((row) => row.memory.id));
    const ordered = raw.results.filter(({ memory }) => !tailIds.has(memory.id));
    const headSize = Math.max(1, limit - tail.length);
    return {
      ...raw,
      results: [...ordered.slice(0, headSize), ...tail, ...ordered.slice(headSize)],
    };
  }

  async record(id: string) {
    return this.engine.record(id);
  }

  private async projectClauseResult(
    result: MemorySearchResult,
    query: string,
    images?: ImageObjects,
  ) {
    if (!hasStructuredEvidence(result))
      return projectHttpMemory(result.memory, query, result.combinedScore);
    const parts = await restoreImages(
      result.evidence.content,
      this.engine.backend.namespace,
      images,
    );
    return projectHttpMultimodalMemory(result.memory, query, result.combinedScore, parts);
  }

  /** Only materialize evidence for rows admitted by the presentation budget. */
  async attachSelectedEvidence(
    rows: PublicSurfaceRowJson[],
    raw: MemoryContext,
    query: string,
    images: ImageObjects,
  ) {
    const structured = new Map(
      raw.results.filter(hasStructuredEvidence).map((r) => [r.memory.id, r]),
    );
    if (!structured.size) return;
    for (const row of rows) {
      if (row.kind !== "search_candidate") continue;
      const result = structured.get(row.id);
      if (!result) continue;
      const { content, raw_content } = await this.projectClauseResult(result, query, images);
      Object.assign(row, { content, raw_content });
    }
  }

  async searchFeature(
    text: string,
    limit: number,
    context: {
      now?: string;
      signal?: AbortSignal;
      deferResultLimit?: boolean;
      statementBudget?: MemoryQueryOptions["statementBudget"];
    } = {},
  ) {
    const options = {
      ...HTTP_MEMORY_SEARCH_PROFILE,
      limit,
      deferResultLimit: context.deferResultLimit,
      statementBudget: context.statementBudget,
      ...(this.options.rerankGraph !== undefined ? { rerankGraph: this.options.rerankGraph } : {}),
      ...(context.now ? { now: context.now, dueReminders: true } : {}),
    };
    const semantic = this.engine.usesSearchEmbedding(options)
      ? await this.backfill?.searchVector(text, context.signal, options)
      : undefined;
    const pool = this.options.readWorkerPool;
    if (
      pool &&
      !semantic?.precomputedLexical &&
      !semantic?.precomputedProgressiveLexical &&
      this.engine.backend instanceof SqliteMemoryBackend
    ) {
      let sharedState: SharedVectorReadState | undefined;
      let workerSemantic: MemoryVectorQuery | undefined;
      if (semantic) {
        const view = await this.engine.backend.openRead();
        try {
          sharedState = this.engine.backend.vectorIndex.exportSharedReadState(
            view,
            semantic.indexId,
            semantic.vector.length,
          );
        } finally {
          await this.engine.backend.closeRead(view);
        }
        workerSemantic = {
          indexId: semantic.indexId,
          vector: semantic.vector,
          mode: semantic.mode,
        };
      }
      return pool.search({
        namespace: this.engine.backend.namespace,
        text,
        options,
        ...(workerSemantic ? { semantic: workerSemantic } : {}),
        ...(sharedState ? { sharedState } : {}),
        signal: context.signal,
      });
    }
    return this.engine.search(text, options, semantic);
  }

  /** Search the ranked clauses into one page and the append-only clauses into a
   * separate supplement. Append-only results never compete for the page slots:
   * they are returned as `appended`, deduplicated against the page, so a
   * retrieval dimension that is broad but imprecise cannot crowd out evidence.
   *
   * `features[i]` optionally lists several texts to search for clause `i` — the
   * whole clause (which is what the embedding model's own window sees) plus its
   * windows. Every feature is searched and results fuse by identity on the highest
   * score, so a clause scores a record by its *best* matching feature instead of a
   * pooled average; a long query keeps both its opening and a later passage. One
   * feature per clause is the previous behaviour, byte for byte. */
  async search(
    queries: string[],
    limit: number,
    appendOnly: readonly boolean[] = [],
    features?: readonly (readonly string[])[],
    context: { now?: string; images?: ImageObjects; signal?: AbortSignal } = {},
  ) {
    await this.backfill?.prepareSearch();
    const batches: HttpClauseHitBatch[] = [];
    let records = false;
    for (const [index, query] of queries.entries()) {
      // User isolation is the physical manifest/partition boundary, including
      // legacy rows whose pre-upgrade scope differs. No session filter.
      const texts = features?.[index]?.length ? features[index]! : [query];
      const isAppendOnly = Boolean(appendOnly[index]);
      for (const text of texts) {
        const pageResult = await this.searchFeature(text, limit, context);
        records ||= pageResult.retrieval?.mode === "hybrid";
        batches.push({ clauseIndex: index, appendOnly: isAppendOnly, results: pageResult.results });
      }
    }
    const { selected, clauses, appended } = executeHttpSearchGraph(
      batches,
      { limit, clauseCount: queries.length },
      this.options.searchGraph,
    );
    const query = queries[0] ?? "";
    const memories = [],
      supplement = [];
    for (const { result } of selected)
      memories.push(await this.projectClauseResult(result, query, context.images));
    for (const result of appended)
      supplement.push(await this.projectClauseResult(result, query, context.images));
    return {
      retrievalMode: records ? "records" : "lexical",
      memories,
      clauses,
      appended: supplement,
    };
  }
}

function sessionOf(result: MemorySearchResult): string {
  const attr = result.memory.markers?.find((m) => m.kind === "aml_session")?.attributes?.session_id;
  return typeof attr === "string" ? attr : "";
}

const BRIDGE_STOPWORDS = new Set([
  "have",
  "that",
  "with",
  "this",
  "from",
  "they",
  "what",
  "when",
  "were",
  "been",
  "there",
  "would",
  "could",
  "think",
  "really",
  "definitely",
  "about",
  "just",
  "going",
  "something",
  "because",
  "always",
  "before",
  "after",
  "other",
  "their",
  "which",
  "where",
  "while",
]);

function stripSpeakerPrefix(text: string): string {
  return text.replace(/^[A-Za-z0-9_.-]{1,32}:\s+/u, "");
}

function bridgeQueryFromHits(query: string, hits: readonly MemorySearchResult[]): string {
  const known = new Set(searchTerms(normalize(query)));
  const frequency = new Map<string, number>();
  for (const hit of hits) {
    if (hit.neighborhood) continue;
    const clean = stripSpeakerPrefix(hit.memory.statement);
    for (const token of searchTerms(normalize(clean))) {
      if (token.length < 4 || BRIDGE_STOPWORDS.has(token) || known.has(token)) continue;
      frequency.set(token, (frequency.get(token) ?? 0) + 1);
    }
  }
  return [...frequency]
    .sort((a, b) => a[1] - b[1])
    .slice(0, 5)
    .map(([term]) => term)
    .join(" ");
}

function selectDiverseTail(
  head: readonly MemorySearchResult[],
  candidates: readonly MemorySearchResult[],
  quota: number,
): MemorySearchResult[] {
  const seenIds = new Set(head.map((row) => row.memory.id));
  const primarySession = sessionOf(head[0]!);
  const tailSessions = new Set<string>();
  const tail: MemorySearchResult[] = [];
  const cross = candidates.filter((c) => sessionOf(c) !== primarySession);
  const rest = candidates.filter((c) => sessionOf(c) === primarySession);
  for (const cand of [...cross, ...rest]) {
    if (tail.length >= quota) break;
    if (seenIds.has(cand.memory.id)) continue;
    const sid = sessionOf(cand);
    if (sid && tailSessions.has(sid)) continue;
    seenIds.add(cand.memory.id);
    if (sid) tailSessions.add(sid);
    tail.push(cand);
  }
  return tail;
}
