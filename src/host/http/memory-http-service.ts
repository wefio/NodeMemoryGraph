import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { ComputeGraphSpec } from "../../compute/compute-graph.ts";
import { getRuntimeScheduler } from "../../compute/runtime/scheduler.ts";
import type { MemoryEngine } from "../../engine/engine.ts";
import type { MemoryQueryOptions } from "../../engine/hydration.ts";
import type { MemoryInput } from "../../engine/model.ts";
import type { MemoryVectorDocument, MemoryVectorIndex } from "../../backends/backend.ts";
import { saveEmbeddedDocuments } from "../../backends/vector-backfill.ts";
import {
  sortResultsBySessionRelevance,
  sortResultsChronologically,
} from "../../engine/operators/page-stitch-operators.ts";
import { normalize } from "../../engine/memory-normalization.ts";
import { searchTerms } from "../../engine/operators/search-ranking.ts";
import type { EmbeddingClient } from "../../providers/embedding-provider.ts";
import {
  deriveBackfillLimitFromCard,
  estimateEmbeddingTokens,
  type EmbeddingModelCard,
} from "../../providers/embedding-model-cards.ts";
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
import type { PublicSurfaceRowJson } from "../../surface/emitters/json.ts";
import { InFlightEmbeddingRegistry } from "./embedding-piggyback-batcher.ts";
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

export const DEFAULT_BACKFILL_LIMIT = 32;
export const DEFAULT_SEARCH_BACKFILL_WAIT_MS = 1_000;
const MAX_FOREGROUND_PIGGYBACK_TOKENS = 600;
const MAX_BACKFILL_LIMIT = 1024;
const MAX_SKIPPED_BACKFILL_IDS = 1_024;
const DEFAULT_HTTP_SEARCH_MAX_CHARACTERS = 16_000;
const DEFAULT_HTTP_SEARCH_PREVIEW_CODE_POINTS = 1_200;

const PERMANENT_EMBEDDING_STATUSES = new Set([400, 413, 422]);
const RETRYABLE_EMBEDDING_STATUS_RE = /\b(?:429|5\d{2})\b/u;
const PERMANENT_EMBEDDING_MESSAGE_RE =
  /\b(?:400|413|422|InvalidParameter|Range for input length|exceeds maximum|too long)\b/iu;

function strField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function isPermanentEmbeddingInputError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as Record<string, unknown>;
  const name = strField(err.name);
  if (name === "AbortError" || name === "TimeoutError") return false;
  const status = Number(err.status ?? err.statusCode);
  if (PERMANENT_EMBEDDING_STATUSES.has(status)) return true;
  if (status === 429 || (status >= 500 && status < 600)) return false;
  const text = `${strField(err.code)} ${strField(err.message)}`;
  return !RETRYABLE_EMBEDDING_STATUS_RE.test(text) && PERMANENT_EMBEDDING_MESSAGE_RE.test(text);
}

function selectAvailablePendingDocs(
  pending: readonly MemoryVectorDocument[],
  skipped: ReadonlySet<string>,
  maxUniqueIds: number,
): MemoryVectorDocument[] {
  const allowedIds = new Set<string>();
  const result: MemoryVectorDocument[] = [];
  for (const doc of pending) {
    if (skipped.has(doc.id)) continue;
    if (!allowedIds.has(doc.id)) {
      if (allowedIds.size >= maxUniqueIds) continue;
      allowedIds.add(doc.id);
    }
    result.push(doc);
  }
  return result;
}

function quarantineBackfillId(skipped: Set<string>, id: string): void {
  if (skipped.has(id)) return;
  if (skipped.size >= MAX_SKIPPED_BACKFILL_IDS) {
    const oldest = skipped.values().next().value;
    if (oldest !== undefined) skipped.delete(oldest);
  }
  skipped.add(id);
}

async function raceWithTimeout(promise: Promise<void>, waitMs: number): Promise<void> {
  if (waitMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function selectForegroundPiggybackDocs(
  vectorIndex: MemoryVectorIndex,
  client: EmbeddingClient,
  requireAtLeastOne: boolean,
  filter?: (doc: MemoryVectorDocument) => boolean,
): MemoryVectorDocument[] {
  const maxSlots = Math.max(0, (client.batchSize ?? 10) - 1);
  if (maxSlots === 0) return [];
  const rawPending = vectorIndex.pending(client.indexId, maxSlots);
  const pending = filter ? rawPending.filter(filter) : rawPending;
  const selected: MemoryVectorDocument[] = [];
  let usedTokens = 0;
  for (const doc of pending) {
    const cost = estimateEmbeddingTokens([doc.text]);
    if (usedTokens + cost > MAX_FOREGROUND_PIGGYBACK_TOKENS) continue;
    selected.push(doc);
    usedTokens += cost;
  }
  if (requireAtLeastOne && selected.length === 0 && pending.length > 0) {
    selected.push(pending[0]!);
  }
  return selected;
}

function resolveBackfillLimit(explicit?: number, modelCard?: EmbeddingModelCard): number {
  const rawEnv =
    typeof process !== "undefined" ? process.env?.NMG_EMBED_BACKFILL_LIMIT?.trim() : undefined;
  const candidate = explicit !== undefined ? explicit : rawEnv ? Number(rawEnv) : undefined;
  if (candidate !== undefined && Number.isInteger(candidate) && candidate >= 1) {
    return Math.min(MAX_BACKFILL_LIMIT, candidate);
  }
  return modelCard ? deriveBackfillLimitFromCard(modelCard) : DEFAULT_BACKFILL_LIMIT;
}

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
  private readonly client?: EmbeddingClient;
  private readonly backfillLimit: number;
  private readonly inFlightRegistry: InFlightEmbeddingRegistry;
  private readonly namespace: string;
  private readonly skippedBackfillIds = new Set<string>();
  private readonly options: {
    allowBackfill?: boolean;
    asyncBackfill?: boolean;
    searchBackfillWaitMs?: number;
    backfillLimit?: number;
    namespace?: string;
    inFlightRegistry?: InFlightEmbeddingRegistry;
    onVectorsEmbedded?: (count: number) => void;
    embedBatch?: (
      vectorIndex: MemoryVectorIndex,
      docs: readonly MemoryVectorDocument[],
      signal: AbortSignal,
    ) => Promise<void>;
    isDeferredEmbedding?: (error: unknown) => boolean;
    searchGraph?: ComputeGraphSpec;
    rerankGraph?: ComputeGraphSpec | false;
    configIdentity?: string;
    writePreprocessGraph?: ComputeGraphSpec;
    profileGraph?: ComputeGraphSpec;
    preprocessMessages?: boolean;
    associativeTail?: boolean;
    capabilities?: EffectiveNmgConfig;
  };

  constructor(
    engine: MemoryEngine,
    client?: EmbeddingClient,
    options: HttpMemoryService["options"] = {},
  ) {
    this.engine = engine;
    this.client = client;
    this.inFlightRegistry = options.inFlightRegistry ?? new InFlightEmbeddingRegistry();
    this.namespace = options.namespace ?? engine.backend.namespace ?? "default";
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
    this.backfillLimit = resolveBackfillLimit(options.backfillLimit, client?.modelCard);
  }

  /** The last backfill failure, for /admin/status. Deliberately not thrown: see drainBackfill. */
  private lastBackfillError: string | null = null;
  private backfillInFlight: Promise<void> | null = null;
  private currentBackfillBatch: Promise<boolean> | null = null;
  private backfillReschedule = false;
  private backfillClosed = false;
  private oldestPendingAtMs: number | null = null;
  private arrivalRatePerMs = 0;
  private lastArrivalAtMs: number | null = null;
  private avgDocTokens = 100;

  get isBackfilling(): boolean {
    return this.backfillInFlight !== null;
  }

  pendingVectorCount(): number {
    const vectorIndex = this.engine.backend.vectorIndex;
    if (!this.client || !vectorIndex) return 0;
    try {
      return vectorIndex.stats(this.client.indexId).pending;
    } catch {
      return 0;
    }
  }

  /** Single-flight per-namespace vector backfill loop; concurrent callers share one drain pass. */
  scheduleBackfill(): Promise<void> {
    if (!this.client || !this.engine.backend.vectorIndex || this.backfillClosed) {
      return Promise.resolve();
    }
    if (this.backfillInFlight) {
      this.backfillReschedule = true;
      return this.backfillInFlight;
    }
    const run = this.drainBackfill().finally(() => {
      if (this.backfillInFlight === run) this.backfillInFlight = null;
      if (this.backfillReschedule && !this.backfillClosed) {
        this.backfillReschedule = false;
        void this.scheduleBackfill();
      }
    });
    this.backfillInFlight = run;
    return run;
  }

  private async drainBackfill(): Promise<void> {
    const vectorIndex = this.engine.backend.vectorIndex;
    if (!this.client || !vectorIndex) return;
    while (!this.backfillClosed) {
      this.backfillReschedule = false;
      const batch = this.runSingleBackfillBatch(vectorIndex);
      this.currentBackfillBatch = batch;
      let wrote: boolean;
      try {
        wrote = await batch;
      } finally {
        if (this.currentBackfillBatch === batch) this.currentBackfillBatch = null;
      }
      if (!wrote) {
        if (this.backfillReschedule && !this.backfillClosed) continue;
        return;
      }
    }
  }

  private recordBackfillArrival(inputs: readonly MemoryInput[]): void {
    const now = Date.now();
    this.oldestPendingAtMs ??= now;
    if (this.lastArrivalAtMs !== null) {
      const elapsed = Math.max(1, now - this.lastArrivalAtMs);
      const instant = inputs.length / elapsed;
      this.arrivalRatePerMs =
        this.arrivalRatePerMs > 0 ? this.arrivalRatePerMs * 0.7 + instant * 0.3 : instant;
    }
    this.lastArrivalAtMs = now;
    let totalTokens = 0;
    for (const input of inputs) {
      totalTokens += Math.max(1, Math.ceil(input.statement.length / 2.2));
    }
    const batchMean = inputs.length > 0 ? totalTokens / inputs.length : this.avgDocTokens;
    this.avgDocTokens = this.avgDocTokens * 0.8 + batchMean * 0.2;
  }

  private async maybeLingerBackfill(signal: AbortSignal): Promise<void> {
    if (this.options.asyncBackfill !== true || !this.client?.backgroundLingerMs) return;
    const depth = this.pendingVectorCount();
    const batchSize = this.client.batchSize ?? 10;
    if (depth <= 0 || depth >= batchSize || !(this.arrivalRatePerMs > 0)) return;
    const ageMs = Math.max(0, Date.now() - (this.oldestPendingAtMs ?? Date.now()));
    const waitMs = Math.min(
      30,
      this.client.backgroundLingerMs({
        depth,
        ageMs,
        itemTokens: this.avgDocTokens,
        arrivalsPerMs: this.arrivalRatePerMs,
        batchSize,
      }),
    );
    if (waitMs > 0) await sleep(waitMs, undefined, { signal });
  }

  private async saveBackfillVectors(
    vectorIndex: MemoryVectorIndex,
    client: EmbeddingClient,
    docs: readonly MemoryVectorDocument[],
    signal: AbortSignal,
  ): Promise<void> {
    const texts = [...new Set(docs.map(({ text }) => text))];
    const options = { signal };
    const vectors = await (client.embedDocumentsForStorage?.(texts, options) ??
      client.embedDocuments(texts, options));
    signal.throwIfAborted();
    await getRuntimeScheduler().runTask(
      () => {
        if (vectors.length !== texts.length) throw new Error("Invalid document vector batch");
        const byText = new Map(texts.map((text, i) => [text, vectors[i]!]));
        vectorIndex.save(
          client.indexId,
          docs,
          docs.map(({ text }) => byText.get(text)!),
        );
      },
      { priority: "background", effect: "write", label: "http_vector_backfill_save" },
    );
    this.options.onVectorsEmbedded?.(docs.length);
  }

  private recordBackfillError(error: unknown): void {
    const next = String((error as { code?: string })?.code ?? error);
    const changed = next !== this.lastBackfillError;
    this.lastBackfillError = next;
    if (changed) {
      process.stderr.write(`[nmg:backfill] ns=${this.namespace} ${next}\n`);
    }
  }

  private async quarantinePoisonDocs(
    vectorIndex: MemoryVectorIndex,
    client: EmbeddingClient,
    docs: readonly MemoryVectorDocument[],
    signal: AbortSignal,
  ): Promise<void> {
    for (const doc of docs) {
      try {
        await this.saveBackfillVectors(vectorIndex, client, [doc], signal);
      } catch (singleError) {
        if (this.options.isDeferredEmbedding?.(singleError)) throw singleError;
        if (!isPermanentEmbeddingInputError(singleError)) throw singleError;
        quarantineBackfillId(this.skippedBackfillIds, doc.id);
        this.recordBackfillError(singleError);
      }
    }
  }

  private async embedClaimedBackfillDocs(
    vectorIndex: MemoryVectorIndex,
    client: EmbeddingClient,
    docs: readonly MemoryVectorDocument[],
    signal: AbortSignal,
  ): Promise<void> {
    if (this.options.embedBatch) {
      await this.options.embedBatch(vectorIndex, docs, signal);
    } else {
      await this.saveBackfillVectors(vectorIndex, client, docs, signal);
    }
  }

  /** Returns true when a batch was embedded and saved (or poison-isolated), false when idle or after a recorded error. */
  private async runSingleBackfillBatch(
    vectorIndex: NonNullable<MemoryEngine["backend"]["vectorIndex"]>,
  ): Promise<boolean> {
    const client = this.client;
    if (!client || this.backfillClosed) return false;
    let claimed: MemoryVectorDocument[] = [];
    const signal = new AbortController().signal;
    try {
      let wrote = false;
      await this.engine.withRuntime(async () => {
        await this.maybeLingerBackfill(signal);
        if (!this.client || this.backfillClosed) return;
        const fetchLimit = Math.min(
          MAX_BACKFILL_LIMIT,
          this.backfillLimit + this.skippedBackfillIds.size,
        );
        const pending = vectorIndex.pending(client.indexId, fetchLimit);
        const available = selectAvailablePendingDocs(
          pending,
          this.skippedBackfillIds,
          this.backfillLimit,
        );
        claimed = this.inFlightRegistry.claim(this.namespace, available);
        if (!claimed.length) return;
        await this.embedClaimedBackfillDocs(vectorIndex, client, claimed, signal);
        if (this.pendingVectorCount() === 0) this.oldestPendingAtMs = null;
        wrote = true;
      });
      if (wrote) this.lastBackfillError = null;
      return wrote;
    } catch (error) {
      if (this.options.isDeferredEmbedding?.(error)) throw error;
      if (isPermanentEmbeddingInputError(error) && claimed.length > 0) {
        if (claimed.length === 1) {
          quarantineBackfillId(this.skippedBackfillIds, claimed[0]!.id);
          this.recordBackfillError(error);
          return true;
        }
        try {
          await this.quarantinePoisonDocs(vectorIndex, client, claimed, signal);
          this.recordBackfillError(error);
          return true;
        } catch (retryError) {
          if (this.options.isDeferredEmbedding?.(retryError)) throw retryError;
          this.recordBackfillError(retryError);
          return false;
        }
      }
      this.recordBackfillError(error);
      return false;
    } finally {
      if (claimed.length > 0) this.inFlightRegistry.release(this.namespace, claimed);
    }
  }

  get backfillStatus(): string | null {
    return this.lastBackfillError;
  }

  private async seedColdNamespaceForeground(
    vectorIndex: MemoryVectorIndex,
    client: EmbeddingClient,
    preselectedDocs?: readonly MemoryVectorDocument[],
  ): Promise<void> {
    const owned = preselectedDocs === undefined;
    const docs = owned
      ? this.inFlightRegistry.claim(
          this.namespace,
          vectorIndex
            .pending(client.indexId, Math.max(1, client.batchSize ?? 10))
            .filter((doc) => !this.skippedBackfillIds.has(doc.id)),
        )
      : preselectedDocs;
    if (!docs.length) return;
    const timeoutMs =
      this.options.searchBackfillWaitMs !== undefined
        ? Math.max(0, Math.floor(this.options.searchBackfillWaitMs))
        : DEFAULT_SEARCH_BACKFILL_WAIT_MS;
    const signal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : new AbortController().signal;
    try {
      await saveEmbeddedDocuments(vectorIndex, client, docs, signal);
      this.options.onVectorsEmbedded?.(docs.length);
    } finally {
      if (owned) this.inFlightRegistry.release(this.namespace, docs);
    }
  }

  private async waitForSearchBackfill(): Promise<void> {
    if (this.options.allowBackfill === false || !this.client || !this.engine.backend.vectorIndex) {
      return;
    }
    if (this.options.asyncBackfill !== true) {
      const promise = this.scheduleBackfill();
      if (this.options.searchBackfillWaitMs === undefined) {
        await promise;
        return;
      }
      await raceWithTimeout(promise, Math.max(0, Math.floor(this.options.searchBackfillWaitMs)));
      return;
    }
    const waitMs =
      this.options.searchBackfillWaitMs !== undefined
        ? Math.max(0, Math.floor(this.options.searchBackfillWaitMs))
        : DEFAULT_SEARCH_BACKFILL_WAIT_MS;
    const pending = this.pendingVectorCount();
    if (pending === 0) return;
    const hasVectors = this.engine.backend.vectorIndex.has(this.client.indexId);
    const canForegroundSeed = Boolean(this.client.embedQueryWithDocuments);
    if (!hasVectors && canForegroundSeed) {
      return;
    }
    const promise = this.scheduleBackfill();
    if (waitMs <= 0) return;
    if (hasVectors && pending > (this.client.batchSize ?? 10)) {
      return;
    }
    await raceWithTimeout(promise, waitMs);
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
    // Bounded like the search path: a fold must not embed a whole partition's backlog in one
    // request. Without the cap the cost and the duration of one fold are unbounded in the number
    // of vectorless records, so a single call can both burn the provider budget and run into the
    // invocation ceiling. Later folds continue where this one stopped.
    // A vector backfill is an optimisation, not part of the write's contract. Before this
    // guard a provider timeout threw out of here, out of the fold, and into `mutateUser`, which
    // re-ran the whole attempt (up to twelve times, each paying the timeout again): that is how
    // 2026-10-30 produced Adds at 15-55 s and seventeen kills at the 120 s ceiling. The records
    // are already stored; leaving them vectorless costs lexical scoring until a later fold
    // backfills them, which is strictly better than failing the write.
    if (this.client) {
      if (this.options.asyncBackfill === true && !this.options.isDeferredEmbedding) {
        this.recordBackfillArrival(inputs);
        void this.scheduleBackfill();
      } else if (this.engine.backend.vectorIndex) {
        await this.runSingleBackfillBatch(this.engine.backend.vectorIndex);
      }
    }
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
    this.backfillClosed = true;
    await this.backfillInFlight?.catch(() => {});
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
    await this.waitForSearchBackfill();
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
      deferResultLimit,
      statementBudget,
    });
    const raw = this.options.associativeTail
      ? await this.appendCrossSessionTail(query, limit, baseRaw, options.now)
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
  ): Promise<MemoryContext> {
    const quota = limit >= 20 ? Math.min(4, Math.max(2, Math.floor(limit * 0.1))) : 0;
    if (!quota || !raw.results.length) return raw;
    const probeHead = raw.results.slice(0, Math.max(1, limit - quota));
    const bridge = bridgeQueryFromHits(query, raw.results.slice(0, limit));
    if (!bridge) return raw;
    const extra = await this.searchFeature(bridge, Math.max(40, quota * 10), { now });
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

  private async waitForColdBatchIfInFlight(
    vectorIndex: MemoryVectorIndex,
    client: EmbeddingClient,
  ): Promise<void> {
    if (vectorIndex.has(client.indexId) || !this.currentBackfillBatch) return;
    const waitBudgetMs = Math.max(
      this.options.searchBackfillWaitMs ?? DEFAULT_SEARCH_BACKFILL_WAIT_MS,
      2_000,
    );
    await raceWithTimeout(
      this.currentBackfillBatch.then(() => undefined),
      waitBudgetMs,
    );
  }

  private async handleColdSeedFallback(
    vectorIndex: MemoryVectorIndex,
    client: EmbeddingClient,
    piggybackDocs: readonly MemoryVectorDocument[],
  ): Promise<void> {
    if (piggybackDocs.length > 0) {
      await this.seedColdNamespaceForeground(vectorIndex, client, piggybackDocs);
    } else {
      await this.waitForColdBatchIfInFlight(vectorIndex, client);
    }
  }

  private async embedQueryForSearch(
    vectorIndex: MemoryVectorIndex,
    client: EmbeddingClient,
    text: string,
    hasVectors: boolean,
  ): Promise<number[] | undefined> {
    const shouldPiggyback =
      !hasVectors || (this.options.asyncBackfill === true && this.pendingVectorCount() > 0);
    if (shouldPiggyback && client.embedQueryWithDocuments) {
      const candidates = selectForegroundPiggybackDocs(
        vectorIndex,
        client,
        !hasVectors,
        (doc) =>
          !this.skippedBackfillIds.has(doc.id) &&
          !this.inFlightRegistry.has(this.namespace, doc.id),
      );
      const piggybackDocs = this.inFlightRegistry.claim(this.namespace, candidates);
      let vector: number[] | undefined;
      try {
        const result = await client.embedQueryWithDocuments(
          text,
          piggybackDocs.map((doc) => doc.text),
        );
        vector = result.query;
        if (piggybackDocs.length > 0 && result.documents.length === piggybackDocs.length) {
          vectorIndex.save(client.indexId, piggybackDocs, result.documents);
          this.options.onVectorsEmbedded?.(piggybackDocs.length);
        } else if (!hasVectors) {
          await this.handleColdSeedFallback(vectorIndex, client, piggybackDocs);
        }
      } finally {
        if (piggybackDocs.length > 0) this.inFlightRegistry.release(this.namespace, piggybackDocs);
      }
      if (
        !hasVectors &&
        this.options.allowBackfill !== false &&
        this.options.asyncBackfill === true &&
        this.pendingVectorCount() > 0
      ) {
        void this.scheduleBackfill();
      }
      return vector;
    }
    if (!hasVectors) return undefined;
    const [vector] = await client.embedQueries([text]);
    return vector;
  }

  async searchFeature(
    text: string,
    limit: number,
    context: {
      now?: string;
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
    const client = this.client;
    const vectorIndex = this.engine.backend.vectorIndex;
    if (!this.engine.usesSearchEmbedding(options) || !client || !vectorIndex) {
      return this.engine.search(text, options);
    }
    const hasVectors = vectorIndex.has(client.indexId);
    if (!hasVectors && this.pendingVectorCount() === 0) {
      return this.engine.search(text, options);
    }
    try {
      const vector = await this.embedQueryForSearch(vectorIndex, client, text, hasVectors);
      if (vector?.length && vectorIndex.has(client.indexId, vector.length))
        return this.engine.search(text, options, {
          indexId: client.indexId,
          vector,
          mode: "hybrid",
        });
    } catch (error) {
      if (this.options.isDeferredEmbedding?.(error)) throw error;
    }
    return this.engine.search(text, options);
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
    context: { now?: string; images?: ImageObjects } = {},
  ) {
    await this.waitForSearchBackfill();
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
