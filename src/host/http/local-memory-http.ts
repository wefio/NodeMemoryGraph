import { once } from "node:events";
import { createServer } from "node:http";
import { dirname } from "node:path";

import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { jsonResponse as json } from "./json-utf8.ts";
import { mountHttpPanels } from "./http-panels.ts";
import { fileImages, prefixImageObjects, s3Images, type ImageObjects } from "./image-objects.ts";

import { createEmbeddingClientFromEnv } from "../../providers/embedding-provider.ts";
import { MemoryOperationConflict, type MemoryBackend } from "../../backends/backend.ts";
import { getRuntimeScheduler } from "../../compute/runtime/scheduler.ts";
import { MemoryEngine } from "../../engine/engine.ts";
import { openMemoryBackend } from "../../backends/open.ts";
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

type PoolEntry = {
  promise: Promise<MemoryBackend>;
  service?: HttpMemoryService;
  active: number;
  closing: boolean;
  closed: boolean;
};

/** Bounded per-namespace SQLite backend and memory service pool. */
export class LocalBackendPool {
  private readonly databasePath: string;
  private readonly maxSize: number;
  private readonly createService: (backend: MemoryBackend) => HttpMemoryService;
  private readonly entries = new Map<string, PoolEntry>();
  private hits = 0;
  private misses = 0;
  private readonly draining = new Set<Promise<void>>();

  constructor(
    databasePath: string,
    maxSize = DEFAULT_BACKEND_POOL_SIZE,
    createService = (backend: MemoryBackend) => new HttpMemoryService(new MemoryEngine(backend)),
  ) {
    this.databasePath = databasePath;
    this.maxSize = Math.max(1, Math.floor(maxSize));
    this.createService = createService;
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
      if (entry.closing && entry.active === 0) await this.trackClose(entry);
    }
  }

  snapshot() {
    return { size: this.entries.size, limit: this.maxSize, hits: this.hits, misses: this.misses };
  }

  async closeAll(): Promise<void> {
    const all = [...this.entries.values()];
    this.entries.clear();
    await Promise.all(
      all.map(async (entry) => {
        entry.closing = true;
        if (entry.active === 0) await this.closeEntry(entry);
      }),
    );
    await Promise.all([...this.draining]);
  }

  private acquire(namespace: string): PoolEntry {
    const existing = this.entries.get(namespace);
    if (existing) {
      this.hits++;
      this.entries.delete(namespace);
      this.entries.set(namespace, existing);
      return existing;
    }
    this.misses++;
    const entry: PoolEntry = {
      promise: Promise.resolve(undefined as unknown as MemoryBackend),
      active: 0,
      closing: false,
      closed: false,
    };
    entry.promise = openMemoryBackend({
      kind: "sqlite",
      path: this.databasePath,
      namespace,
    }).catch((error: unknown) => {
      if (this.entries.get(namespace) === entry) this.entries.delete(namespace);
      throw error;
    });
    this.entries.set(namespace, entry);
    this.evictOldest(namespace);
    return entry;
  }

  private evictOldest(keepKey: string): void {
    for (const [key, oldest] of this.entries) {
      if (this.entries.size <= this.maxSize) break;
      if (key === keepKey) continue;
      this.entries.delete(key);
      oldest.closing = true;
      if (oldest.active === 0) void this.trackClose(oldest);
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
      await backend.close();
    } catch {
      // Open failed; no backend handle to close.
    }
  }
}

export async function serveLocalMemoryHttp(
  configPath: string,
  stdout: Pick<NodeJS.WriteStream, "write">,
): Promise<void> {
  const config = await readLocalMemoryHttpConfig(configPath);
  const embeddingClient = createEmbeddingClientFromEnv();
  const capabilities = resolveEffectiveNmgConfig({
    l2: config.l2Overrides,
    l2Source: "http-config",
    dataDir: dirname(config.databasePath),
  });
  const engineConfig = bindMemoryEngineConfig(capabilities);
  const pool = new LocalBackendPool(
    config.databasePath,
    DEFAULT_BACKEND_POOL_SIZE,
    (backend) =>
      new HttpMemoryService(new MemoryEngine(backend, undefined, engineConfig), embeddingClient, {
        preprocessMessages: config.preprocessMessages,
        associativeTail: config.associativeTail,
        capabilities,
      }),
  );
  const server = createLocalMemoryHttpServer(config, pool, { overrideGlobalObjects: true });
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
    if (server.listening) server.close();
    await pool.closeAll();
  }
}

export function createLocalMemoryHttpServer(
  config: LocalMemoryHttpConfig,
  pool: Pick<LocalBackendPool, "withBackend">,
  { overrideGlobalObjects = false } = {},
) {
  const app = createLocalMemoryApp(config, pool);
  return createServer(
    { requestTimeout: BODY_TIMEOUT_MS },
    getRequestListener(app.fetch, { overrideGlobalObjects }),
  );
}

export function createLocalMemoryApp(
  config: LocalMemoryHttpConfig,
  pool: Pick<LocalBackendPool, "withBackend">,
) {
  const app = new Hono({
    // Match literal paths, allowing one trailing slash.
    getPath: (request) => new URL(request.url).pathname.replace(/\/$/u, "") || "/",
  });
  app.onError(errorResponse);
  app.notFound(() => errorResponse(new HttpError(404, "not_found", "Unknown API route")));
  mountHttpPanels(app, config, pool instanceof LocalBackendPool ? pool : undefined);
  app.get("/health", () => json({ status: "ok", storage: "sqlite" }));
  const images = config.imageS3
    ? s3Images(config.imageS3)
    : fileImages(config.databasePath + ".images");
  app.post("/add", (c) =>
    execute(c.req.raw, (service, input, scopedImages) => addMemory(service, input, scopedImages)),
  );
  app.post("/search", (c) =>
    execute(c.req.raw, (service, input, scopedImages) =>
      searchMemory(service, input, config, scopedImages),
    ),
  );
  return app;

  async function execute(
    request: Request,
    operation: (
      service: HttpMemoryService,
      input: JsonObject,
      scopedImages: ImageObjects,
    ) => Promise<object>,
  ) {
    let tenantId: string | undefined;
    if (config.apiKey || config.tenantKeys?.length) {
      ({ tenantId } = authenticateHttpRequest(request, config));
    }
    const input = await readHttpJson(request, config.maxRequestBytes, BODY_TIMEOUT_MS);
    const userId = textField(input.user_id ?? input.userId, "user_id");
    const namespace =
      tenantId !== undefined
        ? `http:${httpHash(`${tenantId}\0${userId}`)}`
        : `http:${httpHash(userId)}`;
    const scopedImages = tenantId !== undefined ? prefixImageObjects(images, tenantId) : images;
    const result = await pool.withBackend(namespace, (_backend, service) =>
      operation(service, input, scopedImages),
    );
    return json(result);
  }
}

async function addMemory(service: HttpMemoryService, input: JsonObject, images: ImageObjects) {
  const { userId, sessionId, requestId, requestHash, messages } = readHttpAdd(input, 128);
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
  return httpAddReceipt({ userId, sessionId, requestId }, operationId, result.added);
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

async function searchMemory(
  service: HttpMemoryService,
  input: JsonObject,
  config: LocalMemoryHttpConfig,
  images: ImageObjects,
) {
  const limit = readHttpTopK(input, config.defaultTopK);
  const now = readHttpNow(input);
  const presentationOrder = readPresentationOrder(input) ?? config.presentationOrder;
  const clauses = await readHttpClauses(input);
  if (clauses.length === 1 && !clauses[0]!.appendOnly) {
    const query = clauses[0]!.text;
    const { raw, frame } = await service.searchSingleClause(query, limit, {
      now,
      sortResultsByTime: config.sortResultsByTime,
      presentationOrder,
      focusPreview: config.focusSearchPreview,
      shortReferences: config.shortMemoryReferences,
      stablePromptPrefix: config.stablePromptPrefix,
      lengthExponent: config.searchLengthExponent,
      budgetAdmission: config.searchBudgetAdmission,
      budget: {
        maxCharacters: config.searchMaxCharacters,
        previewCodePoints: config.searchPreviewCodePoints,
      },
    });
    const data = emitJson(frame).filter(({ kind }) => kind !== "text_block");
    await service.attachSelectedEvidence(data, raw, query, images);
    return {
      data,
      retrieval_mode: raw.retrieval?.mode ?? "lexical",
      rendered: emitText(frame),
    };
  }
  const searchResult = await service.search(
    clauses.map((clause) => clause.text),
    limit,
    clauses.map((clause) => clause.appendOnly === true),
    undefined,
    { now, images },
  );
  return {
    data: searchResult.memories,
    retrieval_mode: searchResult.retrievalMode === "records" ? "hybrid" : "lexical",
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
