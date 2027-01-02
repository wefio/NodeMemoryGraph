import { setTimeout as sleep } from "node:timers/promises";
import type {
  MemoryVectorDocument,
  MemoryVectorIndex,
  MemoryVectorQuery,
} from "../../backends/backend.ts";
import { saveEmbeddedDocuments } from "../../backends/vector-backfill.ts";
import type { MemoryEngine, MemoryQueryOptions } from "../../engine/engine.ts";
import type { MemoryInput } from "../../engine/model.ts";
import type { EmbeddingClient } from "../../providers/embedding-provider.ts";
import type { EmbeddingRequestOptions } from "../../providers/embedding-providers/types.ts";
import {
  deriveBackfillLimitFromCard,
  estimateEmbeddingTokens,
  type EmbeddingModelCard,
} from "../../providers/embedding-model-cards.ts";
import {
  groupEmbeddingDocuments,
  InFlightEmbeddingRegistry,
} from "./embedding-piggyback-batcher.ts";

export interface HttpBackfillOptions {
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
}

export const DEFAULT_BACKFILL_LIMIT = 32;
export const DEFAULT_SEARCH_BACKFILL_WAIT_MS = 1_000;
const MAX_BACKFILL_LIMIT = 1024;
const MAX_SEED_TOKENS = 600;
const MAX_LINGER_MS = 30;
const INITIAL_RETRY_MS = 100;
const MAX_RETRY_MS = 30_000;
const DOUBLE_BUFFER_LANES = 2;

function resolveBackfillLimit(explicit?: number, modelCard?: EmbeddingModelCard): number {
  const rawEnv =
    typeof process !== "undefined" ? process.env?.NMG_EMBED_BACKFILL_LIMIT?.trim() : undefined;
  const candidate = explicit !== undefined ? explicit : rawEnv ? Number(rawEnv) : undefined;
  if (candidate !== undefined && Number.isInteger(candidate) && candidate >= 1) {
    return Math.min(MAX_BACKFILL_LIMIT, candidate);
  }
  return modelCard ? deriveBackfillLimitFromCard(modelCard) : DEFAULT_BACKFILL_LIMIT;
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

type Failure = "input" | "retry" | "stop";
const inputStatuses = new Set([400, 413, 422]);
const transientNames = new Set(["NetworkError", "TimeoutError"]);
const transientNetwork =
  /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|UND_ERR_\w+|embedding_(?:timeout|network_error|deadline)|fetch failed|network (?:error|request failed)|socket (?:hang up|closed)|timed? ?out)\b/iu;

function describeFailure(error: unknown): string {
  if (!error || typeof error !== "object") return String(error);
  const { name, message, code } = error as Record<string, unknown>;
  if (Number(code) === 23)
    return `${name || "TimeoutError"}: ${message || "embedding request timed out"}`;
  return `${name || "Error"}: ${message || code || String(error)}`;
}

function classifyUnstructuredFailure(err: Record<string, unknown>): Failure {
  const reason = `${err.code ?? ""} ${err.message ?? ""} ${(err.cause as NodeJS.ErrnoException)?.code ?? ""}`;
  if (transientNetwork.test(reason) || /\b(?:408|429|5\d{2})\b/u.test(reason)) return "retry";
  return /\b(?:400|413|422|InvalidParameter|Range for input length|exceeds maximum|too long)\b/iu.test(
    reason,
  )
    ? "input"
    : "stop";
}

function classifyFailure(error: unknown): Failure {
  if (!error || typeof error !== "object") return "stop";
  const err = error as Record<string, unknown>;
  if (err.name === "AbortError") return "stop";
  if (transientNames.has(String(err.name)) || Number(err.code) === 23) return "retry";
  const status = Number(err.status ?? err.statusCode ?? err.code);
  if (status >= 400 && status < 600) {
    if (inputStatuses.has(status)) return "input";
    return status === 408 || status === 429 || status >= 500 ? "retry" : "stop";
  }
  return classifyUnstructuredFailure(err);
}

type BatchResult = "progress" | "idle" | { retryAfterMs: number };

type BatchLimits = {
  records: number;
  slots?: number;
  tokens?: number;
  allowOversizedRecord?: boolean;
};

/** SQLite limits records before expanding windows. Keep each record indivisible. */
function fitRecords(records: Map<string, MemoryVectorDocument[]>, limits: BatchLimits) {
  const selected: MemoryVectorDocument[] = [];
  let tokens = limits.tokens ?? Infinity;
  let left = limits.records;
  for (const group of records.values()) {
    const cost =
      limits.tokens === undefined ? 0 : estimateEmbeddingTokens(group.map((doc) => doc.text));
    const fits = selected.length + group.length <= (limits.slots ?? Infinity) && cost <= tokens;
    if (!fits && !(limits.allowOversizedRecord && !selected.length)) continue;
    selected.push(...group);
    tokens -= cost;
    if (--left === 0 || tokens <= 0 || selected.length >= (limits.slots ?? Infinity)) break;
  }
  return selected;
}

/** One owner for a namespace's pending work, retry lifecycle and foreground query seeds. */
export class HttpVectorBackfill {
  private readonly engine: MemoryEngine;
  private readonly client: EmbeddingClient;
  private readonly index: MemoryVectorIndex;
  private readonly options: HttpBackfillOptions;
  private readonly limit: number;
  private readonly namespace: string;
  private readonly registry: InFlightEmbeddingRegistry;
  private readonly lifetime = new AbortController();
  private running: Promise<void> | null = null;
  private reschedule = false;
  private lastError: string | null = null;
  private inputError: string | null = null;
  private oldestPendingAtMs: number | null = null;
  private arrivalRatePerMs = 0;
  private lastArrivalAtMs: number | null = null;
  private avgDocTokens = 100;

  constructor(
    engine: MemoryEngine,
    client: EmbeddingClient,
    index: MemoryVectorIndex,
    options: HttpBackfillOptions,
  ) {
    this.engine = engine;
    this.client = client;
    this.index = index;
    this.options = options;
    this.limit = resolveBackfillLimit(options.backfillLimit, client.modelCard);
    this.namespace = options.namespace ?? engine.backend.namespace ?? "default";
    this.registry = options.inFlightRegistry ?? new InFlightEmbeddingRegistry();
  }

  get active(): boolean {
    return this.running !== null;
  }

  get status(): string | null {
    return this.lastError ?? this.inputError;
  }

  pendingVectorCount(): number {
    try {
      return this.index.stats(this.client.indexId).pending;
    } catch {
      return 0;
    }
  }

  async afterWrite(inputs: readonly MemoryInput[]): Promise<void> {
    if (this.options.asyncBackfill && !this.options.isDeferredEmbedding) {
      this.recordBackfillArrival(inputs);
      void this.schedule();
    } else {
      // Synchronous folds attempt one bounded page. Deferred embedding unwinds the session.
      await this.runBatch(false);
    }
  }

  schedule(background = true): Promise<void> {
    if (this.lifetime.signal.aborted) return Promise.resolve();
    if (this.running) {
      this.reschedule = true;
      return this.running;
    }
    this.running = this.drain(background).finally(() => {
      this.running = null;
      if (this.reschedule) void this.schedule(background);
    });
    return this.running;
  }

  async close(): Promise<void> {
    this.lifetime.abort();
    await this.running?.catch(() => {});
    this.registry.clearQuarantine(this.namespace);
  }

  private canDoubleBuffer(background: boolean, delay: number): boolean {
    return (
      background &&
      delay === INITIAL_RETRY_MS &&
      this.index.has(this.client.indexId) &&
      this.pendingVectorCount() > this.limit
    );
  }

  private launchLane(
    background: boolean,
  ): Promise<{ lane: Promise<unknown>; result: BatchResult }> {
    const lane: Promise<{ lane: Promise<unknown>; result: BatchResult }> = this.runBatch(
      background,
    ).then((result) => ({ lane, result }));
    return lane;
  }

  private async settleAndBackoff(
    inFlight: Set<Promise<{ lane: Promise<unknown>; result: BatchResult }>>,
    delay: number,
    retryAfterMs: number,
    signal: AbortSignal,
  ): Promise<number> {
    if (inFlight.size > 0) {
      await Promise.allSettled(inFlight);
      inFlight.clear();
    }
    // Release claims and scheduler slots before sleeping. Reread on wake.
    await sleep(Math.max(delay, retryAfterMs), undefined, { signal }).catch(() => {});
    return Math.min(MAX_RETRY_MS, delay * 2);
  }

  private fillLanes(
    inFlight: Set<Promise<{ lane: Promise<unknown>; result: BatchResult }>>,
    background: boolean,
    delay: number,
    sawIdle: boolean,
    signal: AbortSignal,
  ): boolean {
    const allowParallel = this.canDoubleBuffer(background, delay);
    const target = allowParallel ? DOUBLE_BUFFER_LANES : 1;
    let idle = sawIdle;
    while (inFlight.size < target && !signal.aborted && (!idle || this.reschedule)) {
      this.reschedule = false;
      idle = false;
      inFlight.add(this.launchLane(background));
      if (!allowParallel) break;
    }
    return idle;
  }

  private async drain(background: boolean): Promise<void> {
    const { signal } = this.lifetime;
    const inFlight = new Set<Promise<{ lane: Promise<unknown>; result: BatchResult }>>();
    let delay = INITIAL_RETRY_MS;
    let sawIdle = false;
    try {
      while (!signal.aborted) {
        sawIdle = this.fillLanes(inFlight, background, delay, sawIdle, signal);
        if (inFlight.size === 0) return;
        const { lane, result } = await Promise.race(inFlight);
        inFlight.delete(lane as Promise<{ lane: Promise<unknown>; result: BatchResult }>);
        if (result === "idle") {
          sawIdle = true;
          if (inFlight.size === 0 && !this.reschedule) return;
        } else if (result === "progress") {
          delay = INITIAL_RETRY_MS;
          sawIdle = false;
        } else {
          if (!background) return;
          delay = await this.settleAndBackoff(inFlight, delay, result.retryAfterMs, signal);
          sawIdle = false;
        }
      }
    } finally {
      if (inFlight.size > 0) await Promise.allSettled(inFlight);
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
    const totalTokens = estimateEmbeddingTokens(inputs.map((input) => input.statement));
    const batchMean = inputs.length > 0 ? totalTokens / inputs.length : this.avgDocTokens;
    this.avgDocTokens = this.arrivalRatePerMs
      ? this.avgDocTokens * 0.8 + batchMean * 0.2
      : batchMean;
  }

  private async maybeLingerBackfill(signal: AbortSignal): Promise<void> {
    if (this.options.asyncBackfill !== true || !this.client.backgroundLingerMs) return;
    const depth = this.pendingVectorCount();
    const batchSize = this.client.batchSize ?? 10;
    if (depth <= 0 || depth >= batchSize) return;
    const ageMs = Math.max(0, Date.now() - (this.oldestPendingAtMs ?? Date.now()));
    // A new tenant has no local arrival history. Give other active namespaces one
    // coalescing window before reserving a partial batch. Queries can claim immediately.
    if (
      !this.arrivalRatePerMs &&
      this.options.embedBatch &&
      this.oldestPendingAtMs !== null &&
      this.avgDocTokens <= MAX_SEED_TOKENS
    ) {
      if (ageMs < MAX_LINGER_MS && this.registry.busy)
        await sleep(MAX_LINGER_MS - ageMs, undefined, { signal });
      return;
    }
    const waitMs = Math.min(
      MAX_LINGER_MS,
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

  private claim(limits: BatchLimits): MemoryVectorDocument[] {
    if (limits.records <= 0) return [];
    // Fetch past occupied ids in one snapshot, even when another owner holds a larger page.
    const width = limits.records + this.registry.unavailableCount(this.namespace);
    const pending = this.index.pending(this.client.indexId, width);
    const available = pending.filter((doc) => !this.registry.unavailable(this.namespace, doc.id));
    const docs = fitRecords(groupEmbeddingDocuments(available), limits);
    return this.registry.claim(this.namespace, docs);
  }

  private claimBackfill(background: boolean): MemoryVectorDocument[] {
    if (!background || this.index.has(this.client.indexId))
      return this.claim({ records: this.limit });
    const slots = this.client.batchSize ?? 10;
    // Keep cold publication within one request. A single oversized record still needs a writer.
    return this.claim({
      records: Math.min(this.limit, slots),
      slots,
      tokens: MAX_SEED_TOKENS,
      allowOversizedRecord: true,
    });
  }

  private recordError(error: unknown, rejectedId?: string): void {
    const next = describeFailure(error);
    if (next !== this.status) process.stderr.write(`[nmg:backfill] ns=${this.namespace} ${next}\n`);
    if (rejectedId === undefined) {
      this.lastError = next;
    } else {
      this.registry.quarantine(this.namespace, rejectedId);
      this.inputError = next;
      this.lastError = null;
    }
  }

  private async runBatch(background: boolean): Promise<BatchResult> {
    const { signal } = this.lifetime;
    try {
      if (background) await this.maybeLingerBackfill(signal);
      if (signal.aborted) return "idle";
      const docs = this.claimBackfill(background);
      if (!docs.length) {
        const pending = background && this.registry.nextRelease(this.namespace, signal);
        if (!pending) return "idle";
        await pending;
        return "progress";
      }
      try {
        await this.engine.withRuntime(() => this.embedClaimed(docs, signal));
        this.lastError = null;
        if (this.pendingVectorCount() === 0) this.oldestPendingAtMs = null;
        return "progress";
      } finally {
        this.registry.release(this.namespace, docs);
      }
    } catch (error) {
      if (signal.aborted) return "idle";
      if (this.options.isDeferredEmbedding?.(error)) throw error;
      this.recordError(error);
      if (classifyFailure(error) !== "retry") return "idle";
      const retryAfter = Number((error as { retryAfterMs?: number }).retryAfterMs);
      return { retryAfterMs: Number.isFinite(retryAfter) ? Math.max(0, retryAfter) : 0 };
    }
  }

  private async save(
    docs: readonly MemoryVectorDocument[],
    signal: AbortSignal,
    background = true,
  ) {
    await saveEmbeddedDocuments(this.index, this.client, docs, signal, background);
    this.options.onVectorsEmbedded?.(groupEmbeddingDocuments(docs).size);
  }

  private async embedClaimed(
    docs: readonly MemoryVectorDocument[],
    signal: AbortSignal,
  ): Promise<void> {
    try {
      if (this.options.embedBatch) await this.options.embedBatch(this.index, docs, signal);
      else await this.save(docs, signal);
    } catch (error) {
      if (this.options.isDeferredEmbedding?.(error) || classifyFailure(error) !== "input")
        throw error;
      const records = groupEmbeddingDocuments(docs);
      if (records.size === 1 && !this.options.embedBatch)
        return this.recordError(error, docs[0]!.id);
      // A combined batch can fail on another namespace. Confirm each primary in isolation.
      await this.isolateInputs(records, signal);
    }
  }

  private async isolateInputs(records: Map<string, MemoryVectorDocument[]>, signal: AbortSignal) {
    for (const [id, group] of records) {
      signal.throwIfAborted();
      try {
        await this.save(group, signal);
      } catch (error) {
        if (this.options.isDeferredEmbedding?.(error) || classifyFailure(error) !== "input")
          throw error;
        this.recordError(error, id);
      }
    }
  }

  private get searchWaitMs(): number {
    return Math.max(
      0,
      Math.floor(this.options.searchBackfillWaitMs ?? DEFAULT_SEARCH_BACKFILL_WAIT_MS),
    );
  }

  async prepareSearch(): Promise<void> {
    if (this.options.allowBackfill === false) return;
    if (!this.options.asyncBackfill) {
      const run = this.schedule(false);
      return this.options.searchBackfillWaitMs === undefined
        ? run
        : raceWithTimeout(run, this.searchWaitMs);
    }
    const pending = this.pendingVectorCount();
    if (!pending) return;
    const warm = this.index.has(this.client.indexId);
    if (!warm && this.client.embedQueryWithDocuments) return;
    const run = this.schedule();
    if (warm && pending > (this.client.batchSize ?? 10)) return;
    await raceWithTimeout(run, this.searchWaitMs);
  }

  /** On a query-cache hit only the documents already reserved for this query may be seeded. */
  private async saveSeed(
    docs: readonly MemoryVectorDocument[],
    vectors: (number[] | Float32Array)[],
    cold: boolean,
    signal: AbortSignal,
  ) {
    if (vectors.length === docs.length) {
      this.index.save(this.client.indexId, docs, vectors);
      this.options.onVectorsEmbedded?.(groupEmbeddingDocuments(docs).size);
    } else if (cold && !vectors.length && !this.index.has(this.client.indexId)) {
      const deadline =
        this.searchWaitMs > 0
          ? AbortSignal.any([signal, AbortSignal.timeout(this.searchWaitMs)])
          : signal;
      await this.save(docs, deadline, false);
    }
  }

  private get canDrain(): boolean {
    return this.options.allowBackfill !== false && this.options.asyncBackfill === true;
  }

  async searchVector(
    text: string,
    caller?: AbortSignal,
    options: MemoryQueryOptions = {},
  ): Promise<MemoryVectorQuery | undefined> {
    const signal = caller ? AbortSignal.any([caller, this.lifetime.signal]) : this.lifetime.signal;
    signal.throwIfAborted();
    const { indexId } = this.client;
    const hasVectors = this.index.has(indexId);
    if (!hasVectors && (!this.client.embedQueryWithDocuments || this.pendingVectorCount() === 0))
      return;
    try {
      const { vector, precomputedProgressiveLexical } = await this.queryWithLexicalPass(
        text,
        hasVectors,
        options,
        signal,
      );
      signal.throwIfAborted();
      if (vector?.length && this.index.has(indexId, vector.length)) {
        return { indexId, vector, mode: "hybrid", precomputedProgressiveLexical };
      }
    } catch (error) {
      if (signal.aborted || this.options.isDeferredEmbedding?.(error)) throw error;
    }
  }

  private async queryWithLexicalPass(
    text: string,
    hasVectors: boolean,
    options: MemoryQueryOptions,
    signal: AbortSignal,
  ) {
    let cached = false;
    const request = this.embedQuery(text, hasVectors, {
      signal,
      onQueryCacheHit: () => {
        cached = true;
      },
    });
    if (cached) return { vector: await request };

    // A fetch promise can precede socket dispatch. Yield to the transport before
    // synchronous SQLite work and skip the pass if the response is already here.
    let lexical: ReturnType<MemoryEngine["precomputeProgressiveLexical"]> | undefined;
    const timer = setTimeout(() => {
      if (!signal.aborted) {
        lexical = this.engine
          .precomputeProgressiveLexical(text, { ...options, signal })
          .catch(() => undefined);
      }
    }, 0);
    try {
      const vector = await request;
      return { vector, precomputedProgressiveLexical: lexical && (await lexical) };
    } finally {
      clearTimeout(timer);
    }
  }

  private async embedQuery(
    text: string,
    hasVectors: boolean,
    request: EmbeddingRequestOptions & { signal: AbortSignal },
  ): Promise<number[] | undefined> {
    const { client } = this;
    const { signal } = request;
    const cold = !hasVectors;
    const needsDocuments = cold || (this.options.asyncBackfill && this.pendingVectorCount() > 0);
    if (!client.embedQueryWithDocuments || !needsDocuments) {
      if (cold) return undefined;
      const [vector] = await client.embedQueries([text], request);
      return vector;
    }
    const slots = (client.batchSize ?? 10) - 1;
    const docs = this.claim({ records: slots, slots, tokens: MAX_SEED_TOKENS });
    const canDrain = cold && this.canDrain;
    try {
      if (!docs.length && canDrain) void this.schedule();
      const result = await client.embedQueryWithDocuments(
        text,
        docs.map((doc) => doc.text),
        request,
      );
      if (docs.length) {
        await this.saveSeed(docs, result.documents, cold, signal);
      } else if (cold && !this.index.has(client.indexId)) {
        // Only wait for an actual owner. A cross-tenant batch may be the sole owner.
        await this.registry.nextRelease(this.namespace, signal);
      }
      return result.query;
    } finally {
      this.registry.release(this.namespace, docs);
      if (canDrain && this.pendingVectorCount() > 0) void this.schedule();
    }
  }
}
