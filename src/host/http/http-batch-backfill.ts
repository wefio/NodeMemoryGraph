import { DatabaseSync } from "node:sqlite";
import type { MemoryBackend, MemoryVectorDocument } from "../../backends/backend.ts";
import { memoryEmbeddingText } from "../../engine/operators/search-ranking.ts";

export type BatchBackfillState =
  "idle" | "submitting" | "running" | "importing" | "completed" | "failed";

export interface BatchBackfillSnapshot {
  readonly enabled: boolean;
  readonly state: BatchBackfillState;
  readonly batchId: string | null;
  readonly providerStatus: string | null;
  readonly docCount: number;
  readonly namespaceCount: number;
  readonly requestCount: number;
  readonly completedRequests: number;
  readonly failedRequests: number;
  readonly importedDocs: number;
  readonly error: string | null;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
}

export interface HttpBatchBackfillConfig {
  readonly databasePath: string;
  readonly indexId: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly dimensions?: number;
  readonly batchSize: number;
  readonly documentTemplate?: string;
  readonly maxDocs?: number;
  readonly pollIntervalMs?: number;
  readonly fetchImpl?: typeof fetch;
}

interface PendingBatchEntry {
  readonly namespace: string;
  readonly doc: MemoryVectorDocument;
  readonly inputText: string;
}

interface RequestPlan {
  readonly customId: string;
  readonly texts: string[];
  readonly entries: PendingBatchEntry[];
}

const DEFAULT_MAX_DOCS = 50_000;
const DEFAULT_POLL_INTERVAL_MS = 30_000;
const TERMINAL_FAILURE_STATUSES = new Set(["failed", "expired", "cancelled"]);

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1").get(name),
  );
}

function formatTemplate(text: string, template: string | undefined): string {
  if (!template) return text;
  return template.includes("{text}") ? template.replaceAll("{text}", text) : `${template}${text}`;
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/u, "");
}

function queryAllPendingDocs(
  databasePath: string,
  indexId: string,
  maxDocs: number,
  documentTemplate: string | undefined,
): PendingBatchEntry[] {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(databasePath, { readOnly: true });
    const hasProgressive = hasTable(db, "nmg_progressive_vectors_hot");
    const missingProgressive = hasProgressive
      ? "AND NOT EXISTS (SELECT 1 FROM nmg_progressive_vectors_hot p WHERE p.namespace = m.namespace AND p.model = ? AND p.id = m.id)"
      : "";
    const sql = `SELECT m.namespace AS namespace, m.id AS id, m.statement AS statement
      FROM nmg_memories m
      WHERE m.status <> 'deleted' AND m.storage_state = '' AND m.has_forget = 0
        AND NOT EXISTS (
          SELECT 1 FROM nmg_memory_vectors v
          WHERE v.namespace = m.namespace AND v.model = ? AND v.id = m.id
        )
        ${missingProgressive}
      ORDER BY m.namespace, m.rowid
      LIMIT ?`;
    const params = hasProgressive ? [indexId, indexId, maxDocs] : [indexId, maxDocs];
    const rows = db.prepare(sql).all(...params) as Array<{
      namespace: string;
      id: string;
      statement: string;
    }>;
    return rows.map((row) => {
      const statement = String(row.statement);
      const text = memoryEmbeddingText(statement);
      return {
        namespace: String(row.namespace),
        doc: { id: String(row.id), statement, text },
        inputText: formatTemplate(text, documentTemplate),
      };
    });
  } finally {
    db?.close();
  }
}

function buildBatchPlans(entries: readonly PendingBatchEntry[], batchSize: number): RequestPlan[] {
  const byInput = new Map<string, PendingBatchEntry[]>();
  for (const entry of entries) {
    const list = byInput.get(entry.inputText) ?? [];
    list.push(entry);
    byInput.set(entry.inputText, list);
  }
  const uniqueInputs = [...byInput.keys()];
  const step = Math.max(1, Math.floor(batchSize));
  const plans: RequestPlan[] = [];
  for (let i = 0; i < uniqueInputs.length; i += step) {
    const texts = uniqueInputs.slice(i, i + step);
    const groupEntries: PendingBatchEntry[] = [];
    for (const text of texts) {
      const matches = byInput.get(text);
      if (matches) groupEntries.push(...matches);
    }
    plans.push({
      customId: `b${plans.length}`,
      texts,
      entries: groupEntries,
    });
  }
  return plans;
}

function encodeBatchJsonl(
  plans: readonly RequestPlan[],
  model: string,
  dimensions: number | undefined,
): string {
  return plans
    .map((plan) => {
      const body: Record<string, unknown> = {
        model,
        input: plan.texts,
        encoding_format: "float",
      };
      if (dimensions !== undefined) body.dimensions = dimensions;
      return JSON.stringify({
        custom_id: plan.customId,
        method: "POST",
        url: "/v1/embeddings",
        body,
      });
    })
    .join("\n");
}

interface BatchOutputRecord {
  custom_id?: string;
  response?: {
    status_code?: number;
    body?: { data?: Array<{ index?: number; embedding?: number[] }> };
  };
}

function indexVectorsByText(
  texts: readonly string[],
  items: ReadonlyArray<{ index?: number; embedding?: number[] }>,
): Map<string, number[]> {
  const vectorByText = new Map<string, number[]>();
  for (const item of items) {
    const idx = typeof item.index === "number" ? item.index : -1;
    const text = texts[idx];
    if (text !== undefined && Array.isArray(item.embedding) && item.embedding.length > 0) {
      vectorByText.set(text, item.embedding);
    }
  }
  return vectorByText;
}

function appendLineVectors(
  line: string,
  plansById: ReadonlyMap<string, RequestPlan>,
  byNamespace: Map<string, { docs: MemoryVectorDocument[]; vectors: number[][] }>,
): void {
  const record = JSON.parse(line) as BatchOutputRecord;
  const plan = record.custom_id ? plansById.get(record.custom_id) : undefined;
  if (!plan || record.response?.status_code !== 200) return;
  const items = record.response.body?.data;
  if (!Array.isArray(items) || items.length !== plan.texts.length) return;
  const vectorByText = indexVectorsByText(plan.texts, items);
  for (const entry of plan.entries) {
    const vector = vectorByText.get(entry.inputText);
    if (!vector) continue;
    const bucket = byNamespace.get(entry.namespace) ?? { docs: [], vectors: [] };
    bucket.docs.push(entry.doc);
    bucket.vectors.push(vector);
    byNamespace.set(entry.namespace, bucket);
  }
}

function decodeOutputVectors(
  jsonlText: string,
  plansById: ReadonlyMap<string, RequestPlan>,
): Map<string, { docs: MemoryVectorDocument[]; vectors: number[][] }> {
  const byNamespace = new Map<string, { docs: MemoryVectorDocument[]; vectors: number[][] }>();
  for (const rawLine of jsonlText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line) appendLineVectors(line, plansById, byNamespace);
  }
  return byNamespace;
}

function optionalPositiveInt(value: string | undefined): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** Resolves OpenAI/DashScope-compatible Batch API config from environment when applicable. */
export function resolveBatchBackfillConfigFromEnv(
  databasePath: string,
  indexId: string,
  batchSize: number | undefined,
  env: NodeJS.ProcessEnv = process.env,
): HttpBatchBackfillConfig | undefined {
  const provider = env.NMG_EMBED_PROVIDER?.trim().toLowerCase() || "openai";
  if (provider !== "openai") return undefined;
  const apiKey = env.NMG_EMBED_API_KEY?.trim();
  const model = env.NMG_EMBED_MODEL?.trim();
  if (!apiKey || !model) return undefined;
  const baseUrl = normalizeBaseUrl(env.NMG_EMBED_BASE_URL || "https://api.openai.com/v1");
  return {
    databasePath,
    indexId,
    baseUrl,
    apiKey,
    model,
    dimensions: optionalPositiveInt(env.NMG_EMBED_DIMENSIONS),
    batchSize: Math.max(1, Math.min(64, Math.floor(batchSize ?? 10))),
    documentTemplate: env.NMG_EMBED_DOCUMENT_TEMPLATE,
  };
}

/** Manages manual half-price OpenAI/DashScope-compatible Batch API embedding backfills. */
export class HttpBatchBackfillManager {
  private readonly config: HttpBatchBackfillConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly withBackend: <T>(
    namespace: string,
    fn: (backend: MemoryBackend) => Promise<T>,
  ) => Promise<T>;
  private readonly onVectorsEmbedded?: (count: number) => void;
  private readonly onStartPauseSweeper?: () => void;
  private readonly plansById = new Map<string, RequestPlan>();
  private pollTimer?: ReturnType<typeof setInterval>;
  private polling = false;
  private closed = false;

  private state: BatchBackfillState = "idle";
  private batchId: string | null = null;
  private providerStatus: string | null = null;
  private docCount = 0;
  private namespaceCount = 0;
  private requestCount = 0;
  private completedRequests = 0;
  private failedRequests = 0;
  private importedDocs = 0;
  private error: string | null = null;
  private createdAt: string | null = null;
  private updatedAt: string | null = null;

  constructor(options: {
    config: HttpBatchBackfillConfig;
    withBackend: <T>(namespace: string, fn: (backend: MemoryBackend) => Promise<T>) => Promise<T>;
    onVectorsEmbedded?: (count: number) => void;
    onStartPauseSweeper?: () => void;
  }) {
    this.config = {
      ...options.config,
      baseUrl: normalizeBaseUrl(options.config.baseUrl),
    };
    this.fetchImpl = options.config.fetchImpl ?? fetch;
    this.withBackend = options.withBackend;
    this.onVectorsEmbedded = options.onVectorsEmbedded;
    this.onStartPauseSweeper = options.onStartPauseSweeper;
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.config.apiKey}`,
      ...extra,
    };
  }

  private isBusy(): boolean {
    return this.state === "submitting" || this.state === "running" || this.state === "importing";
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  private startPolling(): void {
    this.stopPolling();
    const intervalMs = Math.max(100, this.config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.pollTimer = setInterval(() => void this.pollOnce(), intervalMs);
    this.pollTimer.unref?.();
  }

  private fail(message: string): void {
    this.state = "failed";
    this.error = message;
    this.updatedAt = new Date().toISOString();
    this.plansById.clear();
    this.stopPolling();
  }

  private async uploadBatchFile(jsonl: string): Promise<string> {
    const form = new FormData();
    form.set("purpose", "batch");
    form.set("file", new Blob([jsonl], { type: "application/jsonl" }), "nmg-backfill.jsonl");
    const response = await this.fetchImpl(`${this.config.baseUrl}/files`, {
      method: "POST",
      headers: this.authHeaders(),
      body: form,
    });
    if (!response.ok) {
      throw new Error(`Batch file upload failed: HTTP ${response.status}`);
    }
    const payload = (await response.json()) as { id?: string };
    if (!payload.id) throw new Error("Batch file upload response missing id");
    return payload.id;
  }

  private async createBatchJob(inputFileId: string): Promise<{ id: string; status: string }> {
    const response = await this.fetchImpl(`${this.config.baseUrl}/batches`, {
      method: "POST",
      headers: this.authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        input_file_id: inputFileId,
        endpoint: "/v1/embeddings",
        completion_window: "24h",
      }),
    });
    if (!response.ok) {
      throw new Error(`Batch creation failed: HTTP ${response.status}`);
    }
    const payload = (await response.json()) as { id?: string; status?: string };
    if (!payload.id) throw new Error("Batch creation response missing id");
    return { id: payload.id, status: payload.status ?? "validating" };
  }

  async start(): Promise<{
    started: boolean;
    reason?: string;
    snapshot: BatchBackfillSnapshot;
  }> {
    if (this.isBusy()) {
      throw new Error(`Batch backfill already active (${this.state})`);
    }
    this.onStartPauseSweeper?.();
    const entries = queryAllPendingDocs(
      this.config.databasePath,
      this.config.indexId,
      this.config.maxDocs ?? DEFAULT_MAX_DOCS,
      this.config.documentTemplate,
    );
    if (entries.length === 0) {
      this.state = "idle";
      this.error = null;
      return { started: false, reason: "no_pending_vectors", snapshot: this.snapshot() };
    }
    const now = new Date().toISOString();
    const plans = buildBatchPlans(entries, this.config.batchSize);
    this.state = "submitting";
    this.batchId = null;
    this.providerStatus = null;
    this.docCount = entries.length;
    this.namespaceCount = new Set(entries.map((e) => e.namespace)).size;
    this.requestCount = plans.length;
    this.completedRequests = 0;
    this.failedRequests = 0;
    this.importedDocs = 0;
    this.error = null;
    this.createdAt = now;
    this.updatedAt = now;
    this.plansById.clear();
    for (const plan of plans) this.plansById.set(plan.customId, plan);
    try {
      const jsonl = encodeBatchJsonl(plans, this.config.model, this.config.dimensions);
      const fileId = await this.uploadBatchFile(jsonl);
      const batch = await this.createBatchJob(fileId);
      this.batchId = batch.id;
      this.providerStatus = batch.status;
      this.state = "running";
      this.updatedAt = new Date().toISOString();
      this.startPolling();
      return { started: true, snapshot: this.snapshot() };
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  private async importOutputFile(outputFileId: string): Promise<void> {
    this.state = "importing";
    this.updatedAt = new Date().toISOString();
    const response = await this.fetchImpl(
      `${this.config.baseUrl}/files/${encodeURIComponent(outputFileId)}/content`,
      { method: "GET", headers: this.authHeaders() },
    );
    if (!response.ok) {
      throw new Error(`Batch output download failed: HTTP ${response.status}`);
    }
    const text = await response.text();
    const byNamespace = decodeOutputVectors(text, this.plansById);
    for (const [namespace, payload] of byNamespace) {
      await this.withBackend(namespace, async (backend) => {
        if (!backend.vectorIndex) return;
        backend.vectorIndex.save(this.config.indexId, payload.docs, payload.vectors);
      });
      this.importedDocs += payload.docs.length;
      this.onVectorsEmbedded?.(payload.docs.length);
    }
    this.state = "completed";
    this.updatedAt = new Date().toISOString();
    this.plansById.clear();
    this.stopPolling();
  }

  private async handlePollPayload(payload: {
    status?: string;
    output_file_id?: string | null;
    request_counts?: { completed?: number; failed?: number };
  }): Promise<void> {
    this.providerStatus = payload.status ?? this.providerStatus;
    this.completedRequests = payload.request_counts?.completed ?? this.completedRequests;
    this.failedRequests = payload.request_counts?.failed ?? this.failedRequests;
    this.updatedAt = new Date().toISOString();
    if (payload.status === "completed") {
      if (!payload.output_file_id) {
        this.fail("Batch completed without output_file_id");
      } else {
        await this.importOutputFile(payload.output_file_id);
      }
    } else if (payload.status && TERMINAL_FAILURE_STATUSES.has(payload.status)) {
      this.fail(`Batch ended with status: ${payload.status}`);
    }
  }

  async pollOnce(): Promise<BatchBackfillSnapshot> {
    if (this.closed || this.polling || this.state !== "running" || !this.batchId) {
      return this.snapshot();
    }
    this.polling = true;
    try {
      const response = await this.fetchImpl(
        `${this.config.baseUrl}/batches/${encodeURIComponent(this.batchId)}`,
        { method: "GET", headers: this.authHeaders() },
      );
      if (!response.ok) {
        throw new Error(`Batch status check failed: HTTP ${response.status}`);
      }
      await this.handlePollPayload(await response.json());
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
    } finally {
      this.polling = false;
    }
    return this.snapshot();
  }

  snapshot(): BatchBackfillSnapshot {
    return {
      enabled: true,
      state: this.state,
      batchId: this.batchId,
      providerStatus: this.providerStatus,
      docCount: this.docCount,
      namespaceCount: this.namespaceCount,
      requestCount: this.requestCount,
      completedRequests: this.completedRequests,
      failedRequests: this.failedRequests,
      importedDocs: this.importedDocs,
      error: this.error,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    };
  }

  close(): void {
    this.closed = true;
    this.stopPolling();
  }
}
