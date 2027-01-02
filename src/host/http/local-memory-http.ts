import { once } from "node:events";
import { createServer } from "node:http";
import { dirname } from "node:path";

import { getRequestListener } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { jsonResponse as json } from "./json-utf8.ts";
import { createHttpOverload } from "./http-overload.ts";
import { HttpReadWorkerPool } from "./http-read-worker-pool.ts";
import { CrossNamespaceBackfillSweeper, HttpBackpressureController } from "./http-backpressure.ts";
import {
  InFlightEmbeddingRegistry,
  PiggybackBackfillCoordinator,
} from "./embedding-piggyback-batcher.ts";
import {
  HttpBatchBackfillManager,
  resolveBatchBackfillConfigFromEnv,
} from "./http-batch-backfill.ts";
import { createTenantPolicer, type TenantPolicer } from "./tenant-policer.ts";
import { mountHttpPanels } from "./http-panels.ts";
import { fileImages, prefixImageObjects, s3Images, type ImageObjects } from "./image-objects.ts";

import { createEmbeddingClientFromEnv } from "../../providers/embedding-provider.ts";
import { deriveBackgroundConcurrencyFromCard } from "../../providers/embedding-model-cards.ts";
import { MemoryOperationConflict, type MemoryBackend } from "../../backends/backend.ts";
import { availableHostCores } from "../../compute/runtime/load-governor.ts";
import { getRuntimeScheduler } from "../../compute/runtime/scheduler.ts";
import { MemoryEngine } from "../../engine/engine.ts";
import { openMemoryBackend } from "../../backends/open.ts";
import { sharedSqliteHubStats } from "../../backends/sqlite/sqlite-connection-hub.ts";
import { MemoryWriteRejected } from "../../engine/write-policy.ts";
import { emitJson } from "../../surface/emitters/json.ts";
import { emitText } from "../../surface/emitters/text/index.ts";
import {
  HttpError,
  authenticateHttpRequest,
  httpAddReceipt,
  httpHash,
  readHttpAdd,
  readHttpClauses,
  readHttpJson,
  readHttpNow,
  readHttpTopK,
  sourceHttpMessageId,
  textField,
  type JsonObject,
} from "./memory-http-protocol.ts";
import { HttpMemoryService, type SearchPresentationOrder } from "./memory-http-service.ts";
import { describeContent } from "../../providers/multimodal-content.ts";
import { bindMemoryEngineConfig, resolveEffectiveNmgConfig } from "../../config/runtime-config.ts";
import {
  readLocalMemoryHttpConfig,
  type LocalMemoryHttpConfig,
} from "./local-memory-http-config.ts";

const BODY_TIMEOUT_MS = 30_000;
const DEFAULT_BACKEND_POOL_SIZE = 64;
const DEFAULT_BACKEND_POOL_IDLE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_SMALL_LIMIT = 4;
const MAX_SMALL_LIMIT = 8;
const MAX_S3_FREQ = 3;

type PoolEntry = {
  promise: Promise<MemoryBackend>;
  service?: HttpMemoryService;
  tier: "probation" | "protected";
  freq: number;
  active: number;
  lastUsedAt: number;
  closing: boolean;
  closed: boolean;
};

/** Bounded per-namespace SQLite backend pool with S3-FIFO admission and idle TTL eviction. */
export class LocalBackendPool {
  private readonly databasePath: string;
  private readonly maxSize: number;
  private readonly smallLimit: number;
  private readonly ghostLimit: number;
  private readonly idleTtlMs: number;
  private readonly disableCandidateProjection: boolean;
  private readonly sharedVectors: boolean;
  private readonly createService: (backend: MemoryBackend) => HttpMemoryService;
  private readonly small = new Map<string, PoolEntry>();
  private readonly main = new Map<string, PoolEntry>();
  private readonly ghost = new Set<string>();
  private hits = 0;
  private misses = 0;
  private idleEvictions = 0;
  private readonly draining = new Set<Promise<void>>();
  private sweepTimer?: ReturnType<typeof setInterval>;

  constructor(
    databasePath: string,
    maxSize = DEFAULT_BACKEND_POOL_SIZE,
    createService = (backend: MemoryBackend) => new HttpMemoryService(new MemoryEngine(backend)),
    idleTtlMs = DEFAULT_BACKEND_POOL_IDLE_TTL_MS,
    disableCandidateProjection = false,
    sharedVectors = false,
  ) {
    this.databasePath = databasePath;
    this.maxSize = Math.max(1, Math.floor(maxSize));
    this.smallLimit = Math.min(
      this.maxSize,
      Math.min(MAX_SMALL_LIMIT, Math.max(DEFAULT_SMALL_LIMIT, Math.round(this.maxSize * 0.1))),
    );
    this.ghostLimit = Math.max(64, this.maxSize * 4);
    this.idleTtlMs = Math.max(0, Math.floor(idleTtlMs));
    this.disableCandidateProjection = disableCandidateProjection;
    this.sharedVectors = sharedVectors;
    this.createService = createService;
    if (this.idleTtlMs > 0) {
      const intervalMs = Math.min(60_000, Math.max(50, Math.floor(this.idleTtlMs / 2)));
      this.sweepTimer = setInterval(() => this.evictIdle(), intervalMs);
      this.sweepTimer.unref();
    }
  }

  async withBackend<T>(
    namespace: string,
    fn: (backend: MemoryBackend, service: HttpMemoryService) => Promise<T>,
  ): Promise<T> {
    const entry = this.acquire(namespace);
    entry.active += 1;
    try {
      const backend = await entry.promise;
      entry.service ??= this.createService(backend);
      const service = entry.service;
      // A lease outlives individual reads and can outlive removal from entries.
      const run = () => fn(backend, service);
      return backend.residentCache
        ? await getRuntimeScheduler().residentMemory.use(backend.residentCache, run)
        : await run();
    } finally {
      entry.active -= 1;
      entry.lastUsedAt = Date.now();
      if (entry.closing && entry.active === 0) await this.trackClose(entry);
      else this.evictOverflow();
    }
  }

  evictIdle(now = Date.now()): number {
    if (this.idleTtlMs <= 0) return 0;
    let evicted = 0;
    for (const queue of [this.small, this.main]) {
      for (const [key, entry] of queue) {
        if (entry.active > 0 || entry.service?.isBackfilling) continue;
        if (now - entry.lastUsedAt < this.idleTtlMs) continue;
        queue.delete(key);
        this.markEvicted(entry);
        this.idleEvictions++;
        evicted++;
      }
    }
    return evicted;
  }

  private *allEntries(): Iterable<PoolEntry> {
    yield* this.small.values();
    yield* this.main.values();
  }

  snapshot() {
    let active = 0;
    let pendingVectors = 0;
    let lastBackfillError: string | null = null;
    for (const entry of this.allEntries()) {
      if (entry.active > 0) active++;
      pendingVectors += entry.service?.pendingVectorCount() ?? 0;
      if (!lastBackfillError && entry.service?.backfillStatus) {
        lastBackfillError = entry.service.backfillStatus;
      }
    }
    return {
      size: this.small.size + this.main.size,
      limit: this.maxSize,
      probation: this.small.size,
      protected: this.main.size,
      active,
      hits: this.hits,
      misses: this.misses,
      idleEvictions: this.idleEvictions,
      pendingVectors,
      lastBackfillError,
      sharedHub: sharedSqliteHubStats(this.databasePath),
    };
  }

  async closeAll(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    const all = [...this.allEntries()];
    this.small.clear();
    this.main.clear();
    this.ghost.clear();
    await Promise.all(
      all.map(async (entry) => {
        entry.closing = true;
        if (entry.active === 0) await this.closeEntry(entry);
      }),
    );
    await Promise.all([...this.draining]);
  }

  private acquire(namespace: string): PoolEntry {
    const now = Date.now();
    const existing = this.main.get(namespace) ?? this.small.get(namespace);
    if (existing) {
      this.hits++;
      existing.freq = Math.min(MAX_S3_FREQ, existing.freq + 1);
      existing.lastUsedAt = now;
      return existing;
    }
    this.misses++;
    const inGhost = this.ghost.delete(namespace);
    const queue = inGhost ? this.main : this.small;
    const entry: PoolEntry = {
      promise: Promise.resolve(undefined as unknown as MemoryBackend),
      tier: inGhost ? "protected" : "probation",
      freq: 0,
      active: 0,
      lastUsedAt: now,
      closing: false,
      closed: false,
    };
    entry.promise = openMemoryBackend({
      kind: "sqlite",
      path: this.databasePath,
      namespace,
      sharedConnections: true,
      disableCandidateProjection: this.disableCandidateProjection,
      ...(this.sharedVectors ? { vectorOptions: { sharedVectors: true } } : {}),
    }).catch((error: unknown) => {
      if (queue.get(namespace) === entry) queue.delete(namespace);
      throw error;
    });
    queue.set(namespace, entry);
    this.evictOverflow(namespace);
    return entry;
  }

  private markEvicted(entry: PoolEntry): void {
    entry.closing = true;
    if (entry.active === 0) void this.trackClose(entry);
  }

  private addGhost(key: string): void {
    this.ghost.delete(key);
    this.ghost.add(key);
    while (this.ghost.size > this.ghostLimit) {
      const oldest = this.ghost.values().next().value;
      if (oldest === undefined) break;
      this.ghost.delete(oldest);
    }
  }

  private promoteToMain(key: string, entry: PoolEntry): void {
    this.small.delete(key);
    entry.tier = "protected";
    entry.freq = Math.max(0, entry.freq - 1);
    this.main.set(key, entry);
  }

  private evictOneFromSmall(keepKey: string | undefined, allowActive: boolean): boolean {
    for (const [key, entry] of this.small) {
      if (key === keepKey) continue;
      if (!allowActive && (entry.active > 0 || entry.service?.isBackfilling)) continue;
      if (entry.freq > 0) {
        this.promoteToMain(key, entry);
        return true;
      }
      this.small.delete(key);
      this.addGhost(key);
      this.markEvicted(entry);
      return true;
    }
    return false;
  }

  private evictOneFromMain(keepKey: string | undefined): boolean {
    while (this.main.size > 0) {
      let candidate: [string, PoolEntry] | undefined;
      for (const pair of this.main) {
        if (pair[0] !== keepKey) {
          candidate = pair;
          break;
        }
      }
      if (!candidate) return false;
      const [key, entry] = candidate;
      if (entry.freq > 0) {
        this.main.delete(key);
        entry.freq -= 1;
        this.main.set(key, entry);
        continue;
      }
      this.main.delete(key);
      this.markEvicted(entry);
      return true;
    }
    return false;
  }

  private evictOverflow(keepKey?: string): void {
    while (this.small.size > this.smallLimit) {
      if (!this.evictOneFromSmall(keepKey, false)) break;
    }
    while (this.small.size + this.main.size > this.maxSize) {
      if (this.small.size > 0 && this.evictOneFromSmall(keepKey, true)) continue;
      if (!this.evictOneFromMain(keepKey)) break;
    }
  }

  private async trackClose(entry: PoolEntry): Promise<void> {
    const done = this.closeEntry(entry);
    this.draining.add(done);
    try {
      await done;
    } finally {
      this.draining.delete(done);
    }
  }

  private async closeEntry(entry: PoolEntry): Promise<void> {
    if (entry.closed) return;
    entry.closed = true;
    try {
      const backend = await entry.promise;
      if (entry.service) await entry.service.close();
      else await backend.close();
    } catch {
      // Open failed; no backend handle to close.
    }
  }
}

function resolveHttpL2Overrides(
  config: LocalMemoryHttpConfig,
  embeddingClient: ReturnType<typeof createEmbeddingClientFromEnv>,
) {
  const autoBackground = embeddingClient?.modelCard
    ? deriveBackgroundConcurrencyFromCard(embeddingClient.modelCard)
    : undefined;
  const userRuntime = config.l2Overrides?.runtime;
  const cores = availableHostCores();
  const pipelineDefaults =
    cores >= 2
      ? {
          profile: "performance" as const,
          objective: "throughput" as const,
          maxWorkers: Math.max(1, cores - 1),
        }
      : undefined;
  if (
    !pipelineDefaults &&
    (autoBackground === undefined || userRuntime?.maxConcurrentBackground !== undefined)
  ) {
    return config.l2Overrides;
  }
  return {
    ...config.l2Overrides,
    runtime: {
      ...pipelineDefaults,
      ...userRuntime,
      ...(autoBackground !== undefined && userRuntime?.maxConcurrentBackground === undefined
        ? { maxConcurrentBackground: autoBackground }
        : {}),
    },
  };
}

function maybeWarmupHttpPipelineWorkers(objective: string, maxWorkers: number): void {
  const cores = availableHostCores();
  if (cores >= 2 && objective === "throughput") {
    getRuntimeScheduler().warmupWorkers(maxWorkers || Math.max(1, cores - 1));
  }
}

function maybeCreateBatchBackfill(
  config: LocalMemoryHttpConfig,
  embeddingClient: ReturnType<typeof createEmbeddingClientFromEnv>,
  pool: LocalBackendPool,
  backpressure: HttpBackpressureController,
  sweeper: CrossNamespaceBackfillSweeper | undefined,
): HttpBatchBackfillManager | undefined {
  if (!embeddingClient) return undefined;
  const batchConfig = resolveBatchBackfillConfigFromEnv(
    config.databasePath,
    embeddingClient.indexId,
    embeddingClient.batchSize,
  );
  if (!batchConfig) return undefined;
  return new HttpBatchBackfillManager({
    config: batchConfig,
    withBackend: (namespace, fn) => pool.withBackend(namespace, (backend) => fn(backend)),
    onVectorsEmbedded: (count) => backpressure.recordEgress(count),
    onStartPauseSweeper: () => sweeper?.setPaused(true),
  });
}

function maybeCreateReadWorkerPool(
  config: LocalMemoryHttpConfig,
  objective: string,
  maxWorkers: number,
): HttpReadWorkerPool | undefined {
  const count = config.readSearchWorkers ?? 0;
  if (count <= 0) {
    maybeWarmupHttpPipelineWorkers(objective, maxWorkers);
    return undefined;
  }
  return new HttpReadWorkerPool({
    databasePath: config.databasePath,
    workerCount: count,
    disableCandidateProjection: config.disableCandidateProjection ?? true,
    maxCachedNamespaces: config.backendPoolSize ?? DEFAULT_BACKEND_POOL_SIZE,
  });
}

export async function serveLocalMemoryHttp(
  configPath: string,
  stdout: Pick<NodeJS.WriteStream, "write">,
): Promise<void> {
  const config = await readLocalMemoryHttpConfig(configPath);
  const embeddingClient = createEmbeddingClientFromEnv();
  const capabilities = resolveEffectiveNmgConfig({
    l2: resolveHttpL2Overrides(config, embeddingClient),
    l2Source: "http-config",
    dataDir: dirname(config.databasePath),
  });
  const readWorkerPool = maybeCreateReadWorkerPool(
    config,
    capabilities.runtime.objective,
    capabilities.runtime.maxWorkers,
  );
  const engineConfig = bindMemoryEngineConfig(capabilities);
  const backpressure = new HttpBackpressureController({
    softGlobalPending: config.backpressureSoftPending,
    softNamespacePending: config.backpressureSoftPending,
    hardGlobalPending: config.backpressureHardPending,
  });
  const tenantPolicer = createTenantPolicer(config.tenantPolicer);
  const inFlightRegistry = new InFlightEmbeddingRegistry();
  let piggyback: PiggybackBackfillCoordinator | undefined;
  const pool = new LocalBackendPool(
    config.databasePath,
    config.backendPoolSize ?? DEFAULT_BACKEND_POOL_SIZE,
    (backend) =>
      new HttpMemoryService(new MemoryEngine(backend, undefined, engineConfig), embeddingClient, {
        namespace: backend.namespace,
        inFlightRegistry,
        preprocessMessages: config.preprocessMessages,
        associativeTail: config.associativeTail,
        asyncBackfill: config.asyncVectorBackfill ?? true,
        searchBackfillWaitMs: config.searchBackfillWaitMs,
        onVectorsEmbedded: (count) => backpressure.recordEgress(count),
        ...(piggyback
          ? {
              embedBatch: (vectorIndex, docs, signal) =>
                piggyback!.embedBatch(backend.namespace, vectorIndex, docs, signal),
            }
          : {}),
        ...(readWorkerPool ? { readWorkerPool } : {}),
        capabilities,
      }),
    config.backendPoolIdleTtlMs ?? DEFAULT_BACKEND_POOL_IDLE_TTL_MS,
    config.disableCandidateProjection ?? true,
    readWorkerPool !== undefined,
  );
  if (embeddingClient) {
    piggyback = new PiggybackBackfillCoordinator({
      databasePath: config.databasePath,
      client: embeddingClient,
      inFlightRegistry,
      withBackend: (namespace, fn) => pool.withBackend(namespace, (backend) => fn(backend)),
      onVectorsEmbedded: (count) => backpressure.recordEgress(count),
    });
  }
  const sweeper =
    embeddingClient && config.backfillSweepIntervalMs !== 0
      ? new CrossNamespaceBackfillSweeper({
          databasePath: config.databasePath,
          indexId: embeddingClient.indexId,
          intervalMs: config.backfillSweepIntervalMs,
          drainNamespace: async (ns) => {
            // The service owns the drain. Return the pool lease before waiting so shutdown
            // can cancel even an indefinitely throttled namespace.
            const { done } = await pool.withBackend(ns, async (_backend, service) => ({
              done: service.scheduleBackfill(),
            }));
            await done;
          },
        })
      : undefined;
  const batchBackfill = maybeCreateBatchBackfill(
    config,
    embeddingClient,
    pool,
    backpressure,
    sweeper,
  );
  const server = createLocalMemoryHttpServer(config, pool, {
    overrideGlobalObjects: true,
    backpressure,
    sweeper,
    piggyback,
    batchBackfill,
    tenantPolicer,
    queryCache: () => embeddingClient?.queryCacheSnapshot?.() ?? null,
  });
  const stop = () => server.close();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    server.listen(config.port, config.host);
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("HTTP listener has no TCP address");
    const host = address.family === "IPv6" ? `[${address.address}]` : address.address;
    stdout.write(`NMG HTTP listening at http://${host}:${address.port}\n`);
    await once(server, "close");
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    sweeper?.close();
    batchBackfill?.close();
    if (server.listening) server.close();
    await readWorkerPool?.close();
    await pool.closeAll();
  }
}

export function createLocalMemoryHttpServer(
  config: LocalMemoryHttpConfig,
  pool: Pick<LocalBackendPool, "withBackend">,
  {
    overrideGlobalObjects = false,
    backpressure,
    sweeper,
    piggyback,
    batchBackfill,
    tenantPolicer,
    queryCache,
  }: {
    overrideGlobalObjects?: boolean;
    backpressure?: HttpBackpressureController;
    sweeper?: CrossNamespaceBackfillSweeper;
    piggyback?: PiggybackBackfillCoordinator;
    batchBackfill?: HttpBatchBackfillManager;
    tenantPolicer?: TenantPolicer;
    queryCache?: () => ReturnType<
      NonNullable<
        import("../../providers/embedding-providers/types.ts").EmbeddingClient["queryCacheSnapshot"]
      >
    > | null;
  } = {},
) {
  const app = createLocalMemoryApp(config, pool, {
    backpressure,
    sweeper,
    piggyback,
    batchBackfill,
    tenantPolicer,
    queryCache,
  });
  return createServer(
    { requestTimeout: BODY_TIMEOUT_MS },
    getRequestListener(app.fetch, { overrideGlobalObjects }),
  );
}

export function createLocalMemoryApp(
  config: LocalMemoryHttpConfig,
  pool: Pick<LocalBackendPool, "withBackend">,
  options: {
    backpressure?: HttpBackpressureController;
    sweeper?: CrossNamespaceBackfillSweeper;
    piggyback?: PiggybackBackfillCoordinator;
    batchBackfill?: HttpBatchBackfillManager;
    tenantPolicer?: TenantPolicer;
    queryCache?: () => ReturnType<
      NonNullable<
        import("../../providers/embedding-providers/types.ts").EmbeddingClient["queryCacheSnapshot"]
      >
    > | null;
  } = {},
) {
  const app = new Hono({
    // Match literal paths, allowing one trailing slash.
    getPath: (request) => new URL(request.url).pathname.replace(/\/$/u, "") || "/",
  });
  const poolInstance = pool instanceof LocalBackendPool ? pool : undefined;
  const backpressure = options.backpressure;
  const tenantPolicer = options.tenantPolicer ?? createTenantPolicer(config.tenantPolicer);
  const overload = createHttpOverload(config);
  app.onError(errorResponse);
  app.notFound(() => errorResponse(new HttpError(404, "not_found", "Unknown API route")));
  mountHttpPanels(app, config, poolInstance, {
    backpressure,
    sweeper: options.sweeper,
    piggyback: options.piggyback,
    batchBackfill: options.batchBackfill,
    tenantPolicer,
    overload,
    queryCache: options.queryCache,
  });
  app.get("/health", () => json({ status: "ok", storage: "sqlite" }));
  app.get("/auth/check", (c) => checkHttpAuth(c.req.raw, config));
  const images = config.imageS3
    ? s3Images(config.imageS3)
    : fileImages(config.databasePath + ".images");
  app.post("/add", (c) =>
    execute(c, "add", (service, input, scopedImages) =>
      addMemory(service, input, scopedImages, {
        backpressure,
        globalPending: () => poolInstance?.snapshot().pendingVectors ?? 0,
        signal: c.req.raw.signal,
      }),
    ),
  );
  app.post("/delete", (c) =>
    execute(c, "delete", (service, input, scopedImages) =>
      deleteMemory(service, input, scopedImages),
    ),
  );
  app.post("/search", (c) =>
    execute(c, "search", (service, input, scopedImages) =>
      searchMemory(service, input, config, scopedImages, c.req.raw.signal),
    ),
  );
  return app;

  type Route = "add" | "search" | "delete";
  type Operation = (
    service: HttpMemoryService,
    input: JsonObject,
    scopedImages: ImageObjects,
  ) => Promise<object | Response>;

  async function execute(c: Context, route: Route, operation: Operation) {
    const request = c.req.raw;
    let tenantId: string | undefined;
    if (config.apiKey || config.tenantKeys?.length) {
      ({ tenantId } = authenticateHttpRequest(request, config));
    }
    const admission = overload?.admit(request, route === "search");
    if (admission instanceof Response) return admission;
    try {
      const result = await dispatch(request, route, operation, tenantId);
      if (result instanceof Response) return result;
      return admission?.encode ? await admission.encode(result) : json(result);
    } finally {
      admission?.finish(c.env?.outgoing);
    }
  }

  async function dispatch(request: Request, route: Route, operation: Operation, tenantId?: string) {
    const input = await readHttpJson(request, config.maxRequestBytes, BODY_TIMEOUT_MS);
    const userId = textField(input.user_id ?? input.userId, "user_id");
    if (tenantPolicer) {
      const decision = tenantPolicer.admit({
        tenantId: tenantId ?? "default",
        userId,
        embeddingTokens: estimateInputEmbeddingTokens(route, input),
      });
      if (decision.action === "reject") {
        const response = json({ error: decision.error }, decision.status);
        response.headers.set("Retry-After", decision.headers["Retry-After"]);
        return response;
      }
    }
    const namespace =
      tenantId !== undefined
        ? `http:${httpHash(`${tenantId}\0${userId}`)}`
        : `http:${httpHash(userId)}`;
    const scopedImages = tenantId !== undefined ? prefixImageObjects(images, tenantId) : images;
    return pool.withBackend(namespace, (_backend, service) =>
      operation(service, input, scopedImages),
    );
  }
}

function contentCharLength(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const part of content) {
    if (
      typeof part === "object" &&
      part !== null &&
      typeof (part as { text?: unknown }).text === "string"
    ) {
      total += (part as { text: string }).text.length;
    }
  }
  return total;
}

function clauseCharLength(clause: unknown): number {
  if (typeof clause === "string") return clause.length;
  if (typeof clause !== "object" || clause === null) return 0;
  const entry = clause as { text?: unknown; append_only?: unknown; appendOnly?: unknown };
  if (entry.append_only === true || entry.appendOnly === true) return 0;
  return typeof entry.text === "string" ? entry.text.length : 0;
}

function estimateInputEmbeddingTokens(
  route: "add" | "search" | "delete",
  input: JsonObject,
): number {
  if (route === "delete") return 0;
  let totalChars = 0;
  if (route === "search") {
    if (typeof input.query === "string") totalChars += input.query.length;
    if (Array.isArray(input.queries)) {
      for (const q of input.queries) {
        if (typeof q === "string") totalChars += q.length;
      }
    }
    if (Array.isArray(input.clauses)) {
      for (const clause of input.clauses) totalChars += clauseCharLength(clause);
    }
  } else if (Array.isArray(input.messages)) {
    for (const message of input.messages) {
      if (typeof message === "object" && message !== null) {
        totalChars += contentCharLength((message as { content?: unknown }).content);
      }
    }
  }
  return totalChars > 0 ? Math.ceil(totalChars / 4) : 0;
}

async function addMemory(
  service: HttpMemoryService,
  input: JsonObject,
  images: ImageObjects,
  flow: {
    backpressure?: HttpBackpressureController;
    globalPending: () => number;
    signal?: AbortSignal;
  },
) {
  const { userId, sessionId, requestId, requestHash, messages } = readHttpAdd(input, 128);
  let backpressured = false;
  let congestion: "none" | "soft" | "red" = "none";
  const pendingSnapshot = flow.globalPending();
  if (flow.backpressure) {
    const decision = await flow.backpressure.beforeAdd({
      globalPending: pendingSnapshot,
      namespacePending: service.pendingVectorCount(),
      messageCount: messages.length,
      signal: flow.signal,
    });
    congestion = decision.congestion;
    if (decision.action === "reject") {
      const response = json(
        {
          error: {
            code: "backpressure_limit_exceeded",
            message: "Vector backfill queue exceeded hard watermark; retry later",
          },
        },
        429,
      );
      response.headers.set("Retry-After", String(decision.retryAfterSeconds));
      response.headers.set("X-NMG-Congestion", congestion);
      response.headers.set("X-NMG-Pending", String(pendingSnapshot));
      return response;
    }
    backpressured = decision.backpressure;
  }
  const batch = await Promise.all(
    messages.map(async (message, index) => ({
      ...message,
      source_message_id: sourceHttpMessageId(requestHash, index),
      indexText: await describeContent(message.content),
    })),
  );
  const operationId = httpHash(JSON.stringify([userId, requestId]));
  const result = await service.rememberBatch(
    userId,
    sessionId,
    requestId,
    batch,
    operationId,
    images,
  );
  const response = json({
    ...httpAddReceipt({ userId, sessionId, requestId }, operationId, result.added),
    ...(backpressured ? { backpressure: true } : {}),
  });
  if (flow.backpressure) {
    response.headers.set("X-NMG-Congestion", congestion);
    response.headers.set("X-NMG-Pending", String(pendingSnapshot));
  }
  return response;
}

function readPresentationOrder(input: JsonObject): SearchPresentationOrder | undefined {
  const value = input.presentation_order ?? input.presentationOrder;
  if (
    value === undefined ||
    value === "relevance" ||
    value === "chronological" ||
    value === "session-chronological"
  )
    return value;
  throw new HttpError(
    400,
    "invalid_request",
    "presentation_order must be relevance, chronological or session-chronological",
  );
}

function resolveAuthMode(config: LocalMemoryHttpConfig): string {
  const hasGlobal = Boolean(config.apiKey);
  const hasTenant = Boolean(config.tenantKeys?.length);
  if (hasGlobal && hasTenant) return "mixed";
  if (hasTenant) return "multi-tenant";
  if (hasGlobal) return "single-key";
  return "none";
}

function checkHttpAuth(request: Request, config: LocalMemoryHttpConfig): Response {
  const authMode = resolveAuthMode(config);
  if (authMode === "none") return json({ ok: true, auth_mode: authMode, tenant_id: null });
  const { tenantId } = authenticateHttpRequest(request, config);
  return json({ ok: true, auth_mode: authMode, tenant_id: tenantId ?? null });
}

function readOptionalIntField(
  value: unknown,
  label: string,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(
      400,
      "invalid_request",
      `${label} must be an integer between ${min} and ${max}`,
    );
  }
  return value;
}

function readDeleteTarget(input: JsonObject): {
  requestId?: string;
  memoryIds?: string[];
  all?: boolean;
} {
  const hasRequestId = input.request_id !== undefined || input.requestId !== undefined;
  const hasMemoryIds = input.memory_ids !== undefined || input.memoryIds !== undefined;
  const hasAll = input.all === true;
  if (input.all !== undefined && typeof input.all !== "boolean") {
    throw new HttpError(400, "invalid_request", "all must be a boolean");
  }
  const modes = Number(hasRequestId) + Number(hasMemoryIds) + Number(hasAll);
  if (modes !== 1) {
    throw new HttpError(
      400,
      "invalid_request",
      "Specify exactly one of request_id, memory_ids, or all: true",
    );
  }
  if (hasRequestId) {
    return { requestId: textField(input.request_id ?? input.requestId, "request_id") };
  }
  if (hasAll) return { all: true };
  const rawIds = input.memory_ids ?? input.memoryIds;
  if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > 128) {
    throw new HttpError(
      400,
      "invalid_request",
      "memory_ids must be a nonempty array of at most 128 strings",
    );
  }
  return { memoryIds: rawIds.map((id) => textField(id, "memory_ids[]")) };
}

async function deleteMemory(service: HttpMemoryService, input: JsonObject, images: ImageObjects) {
  const userId = textField(input.user_id ?? input.userId, "user_id");
  const target = readDeleteTarget(input);
  const result = await service.deleteMemories({ userId, ...target }, images);
  return {
    success: true,
    user_id: userId,
    deleted: result.deleted,
    memory_ids: result.memory_ids,
  };
}

async function searchMemory(
  service: HttpMemoryService,
  input: JsonObject,
  config: LocalMemoryHttpConfig,
  images: ImageObjects,
  signal: AbortSignal,
) {
  const limit = readHttpTopK(input, config.defaultTopK);
  const now = readHttpNow(input);
  const presentationOrder = readPresentationOrder(input) ?? config.presentationOrder;
  const maxCharacters = readOptionalIntField(
    input.max_characters ?? input.maxCharacters,
    "max_characters",
    256,
    1_000_000,
  );
  const previewCodePoints = readOptionalIntField(
    input.preview_code_points ?? input.previewCodePoints,
    "preview_code_points",
    0,
    100_000,
  );
  const clauses = await readHttpClauses(input);
  if (clauses.length === 1 && !clauses[0]!.appendOnly) {
    const query = clauses[0]!.text;
    const { raw, frame } = await service.searchSingleClause(query, limit, {
      now,
      signal,
      sortResultsByTime: config.sortResultsByTime,
      presentationOrder,
      focusPreview: config.focusSearchPreview,
      shortReferences: config.shortMemoryReferences,
      stablePromptPrefix: config.stablePromptPrefix,
      lengthExponent: config.searchLengthExponent,
      budgetAdmission: config.searchBudgetAdmission,
      budget: {
        maxCharacters: maxCharacters ?? config.searchMaxCharacters,
        previewCodePoints: previewCodePoints ?? config.searchPreviewCodePoints,
      },
    });
    const data = emitJson(frame).filter(({ kind }) => kind !== "text_block");
    await service.attachSelectedEvidence(data, raw, query, images);
    return {
      data,
      retrieval_mode: raw.retrieval?.mode ?? "lexical",
      pending_embeddings: service.pendingVectorCount(),
      rendered: emitText(frame),
    };
  }
  const searchResult = await service.search(
    clauses.map((clause) => clause.text),
    limit,
    clauses.map((clause) => clause.appendOnly === true),
    undefined,
    { now, images, signal },
  );
  return {
    data: searchResult.memories,
    retrieval_mode: searchResult.retrievalMode === "records" ? "hybrid" : "lexical",
    pending_embeddings: service.pendingVectorCount(),
    ...(searchResult.appended.length ? { appended: searchResult.appended } : {}),
  };
}

function errorResponse(error: unknown): Response {
  if (error instanceof MemoryWriteRejected) {
    return json(
      {
        error: {
          code: "memory_write_rejected",
          message: error.message,
          rejected_indices: error.rejectedIndices,
        },
      },
      422,
    );
  }
  const failure =
    error instanceof HttpError
      ? error
      : error instanceof MemoryOperationConflict
        ? new HttpError(
            409,
            "request_id_reused",
            "request_id was already used for different content",
          )
        : new HttpError(500, "internal_error", "Memory HTTP request failed");
  return json({ error: { code: failure.code, message: failure.message } }, failure.status);
}
