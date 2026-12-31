import { createHash } from "node:crypto";
import {
  embeddingFormats,
  embeddingProviderIdentity,
  numericVectors,
  packedVectors,
  type EmbeddingFormats,
  type EmbeddingFormatStore,
  type EmbeddingStorageVector,
  type OpenAIEmbeddingRow,
} from "./embedding-providers/formats.ts";
import { EmbeddingHttpError, embeddingHttpTransport } from "./embedding-providers/http.ts";
import {
  deriveChunkConcurrencyFromCard,
  estimateEmbeddingTokens,
  resolveEmbeddingModelCard,
  type EmbeddingModelCard,
} from "./embedding-model-cards.ts";
import type {
  BackgroundLingerInput,
  EmbeddingAttemptObserver,
  EmbeddingRequestOptions,
} from "./embedding-providers/types.ts";

export type EmbeddingProfileName = "bge-en" | "plain" | "qwen3";

function buildCardRateLimit(card: EmbeddingModelCard | undefined, inputs: readonly string[]) {
  if (!card || (!card.rpmLimit && !card.tpmLimit)) return undefined;
  return {
    rpmLimit: card.rpmLimit,
    tpmLimit: card.tpmLimit,
    estimatedTokens: estimateEmbeddingTokens(inputs),
  };
}

function initialBatchSize(explicit: number | undefined, card: EmbeddingModelCard | undefined) {
  return Math.max(1, Math.floor(explicit ?? card?.maxBatchSize ?? 10));
}

function initialChunkConcurrency(
  explicit: number | undefined,
  card: EmbeddingModelCard | undefined,
) {
  const fallback = card ? deriveChunkConcurrencyFromCard(card) : 4;
  return Math.max(1, Math.floor(explicit ?? fallback));
}

function normalizeMrlPrefixDim(value?: number): number | undefined {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : undefined;
}

export interface OpenAIEmbeddingClientOptions {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  indexNamespace?: string;
  dimensions?: number;
  /** Optional Matryoshka prefix dimension supported by this adapter. */
  mrlPrefixDim?: number;
  profile?: EmbeddingProfileName;
  queryInstruction?: string;
  queryTemplate?: string;
  documentTemplate?: string;
  queryBody?: Record<string, unknown>;
  /** Maximum inputs per HTTP request; the client splits larger calls. */
  batchSize?: number;
  /** Optional model card providing context window, batch cap, and RPM/TPM limits. */
  modelCard?: EmbeddingModelCard;
  /** How many split requests may be in flight at once (default 4). */
  chunkConcurrency?: number;
  documentBody?: Record<string, unknown>;
  /** Request packed float32 document vectors from a known compatible endpoint. */
  packedDocuments?: boolean;
  timeoutMs?: number;
  formatStore?: EmbeddingFormatStore;
  observeAttempt?: EmbeddingAttemptObserver;
}

const EMBEDDING_PROFILES: Record<
  EmbeddingProfileName,
  { queryTemplate: string; documentTemplate: string }
> = {
  qwen3: {
    queryTemplate: "Instruct: {instruction}\nQuery:{text}",
    documentTemplate: "{text}",
  },
  "bge-en": {
    queryTemplate: "Represent this sentence for searching relevant passages: {text}",
    documentTemplate: "{text}",
  },
  plain: {
    queryTemplate: "{text}",
    documentTemplate: "{text}",
  },
};

export class OpenAIEmbeddingClient {
  readonly baseUrl: string;
  readonly apiKey?: string;
  /** Normalized model name — the index identity used for memory_embeddings
   *  matching and storage. BAAI/bge-small-en-v1.5 and bge-small-en-v1.5 are
   *  the same model; normalizing keeps one model → one index identity, so two
   *  eval runs pinning different spellings no longer split into duplicate
   *  vectors. */
  readonly model: string;
  /** Raw model name exactly as configured — what the API receives. */
  readonly #apiModel: string;
  readonly indexId: string;
  readonly providerIdentity: string;
  readonly dimensions?: number;
  readonly mrlPrefixDim?: number;
  readonly modelCard?: EmbeddingModelCard;
  private requestBatchSize: number;
  readonly chunkConcurrency: number;
  readonly profile: EmbeddingProfileName;
  readonly queryInstruction: string;
  readonly queryTemplate: string;
  readonly documentTemplate: string;
  readonly queryBody: Record<string, unknown>;
  readonly documentBody: Record<string, unknown>;
  readonly timeoutMs: number;
  readonly #formats?: EmbeddingFormats;
  readonly #packedDocuments: boolean;
  private readonly observeAttempt?: EmbeddingAttemptObserver;

  constructor(options: OpenAIEmbeddingClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? "http://127.0.0.1:8000/v1").replace(/\/$/u, "");
    this.apiKey = options.apiKey;
    const rawModel = options.model ?? "Qwen/Qwen3-Embedding-0.6B";
    this.#apiModel = rawModel;
    this.model = rawModel.replace(/^BAAI\//i, "");
    this.dimensions = options.dimensions;
    this.mrlPrefixDim = normalizeMrlPrefixDim(options.mrlPrefixDim);
    this.modelCard = options.modelCard ?? resolveEmbeddingModelCard(rawModel);
    this.requestBatchSize = initialBatchSize(options.batchSize, this.modelCard);
    this.chunkConcurrency = initialChunkConcurrency(options.chunkConcurrency, this.modelCard);
    this.profile = options.profile ?? "qwen3";
    this.queryInstruction =
      options.queryInstruction ??
      "Given a memory recall query, retrieve relevant personal history passages that answer it";
    const profile = EMBEDDING_PROFILES[this.profile];
    if (!profile) throw new Error(`unknown embedding profile: ${this.profile}`);
    this.queryTemplate = requireTextTemplate(options.queryTemplate ?? profile.queryTemplate);
    this.documentTemplate = requireTextTemplate(
      options.documentTemplate ?? profile.documentTemplate,
    );
    this.queryBody = options.queryBody ?? {};
    this.documentBody = options.documentBody ?? {};
    this.#packedDocuments = options.packedDocuments === true;
    this.indexId = indexIdentity({
      model: this.model,
      ...(options.indexNamespace ? { indexNamespace: options.indexNamespace } : {}),
      dimensions: this.dimensions,
      documentTemplate: this.documentTemplate,
      documentBody: this.documentBody,
      profile: this.profile,
      queryTemplate: this.queryTemplate,
      queryInstruction: this.queryInstruction,
      queryBody: this.queryBody,
    });
    this.timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? 10_000));
    const formatScope = {
      endpoint: `${this.baseUrl}/embeddings`,
      model: this.#apiModel,
      indexId: this.indexId,
      credential: this.apiKey,
      dimensions: this.dimensions,
    };
    this.providerIdentity = embeddingProviderIdentity(formatScope);
    this.#formats = embeddingFormats(options.formatStore, formatScope);
    this.observeAttempt = options.observeAttempt;
  }

  get batchSize(): number {
    return this.requestBatchSize;
  }

  async embedQueries(inputs: string[], options?: EmbeddingRequestOptions): Promise<number[][]> {
    const vectors = await this.request(
      inputs.map((input) => this.render(this.queryTemplate, input)),
      this.queryBody,
      false,
      options,
    );
    return vectors.map(toNumberArray);
  }

  private canMixQueryAndDocuments(): boolean {
    return JSON.stringify(this.queryBody) === JSON.stringify(this.documentBody);
  }

  async embedQueryWithDocuments(
    query: string,
    documents: readonly string[],
    options?: EmbeddingRequestOptions,
  ): Promise<{ query: number[]; documents: EmbeddingStorageVector[] }> {
    if (documents.length === 0 || !this.canMixQueryAndDocuments() || this.batchSize <= 1) {
      const [q] = await this.embedQueries([query], options);
      if (documents.length === 0) return { query: q!, documents: [] };
      const docs = await this.embedDocumentsForStorage([...documents], options);
      return { query: q!, documents: docs };
    }
    const cappedDocs = documents.slice(0, this.batchSize - 1);
    const inputs = [
      this.render(this.queryTemplate, query),
      ...cappedDocs.map((doc) => this.render(this.documentTemplate, doc)),
    ];
    const vectors = await this.request(inputs, this.queryBody, false, options);
    if (vectors.length !== inputs.length) {
      throw new Error("Invalid combined query-document vector batch");
    }
    return { query: toNumberArray(vectors[0]!), documents: vectors.slice(1) };
  }

  embedDocuments(inputs: string[], options?: EmbeddingRequestOptions): Promise<number[][]> {
    return this.embed(inputs, options);
  }

  private render(template: string, text: string): string {
    return template.replaceAll("{instruction}", this.queryInstruction).replaceAll("{text}", text);
  }

  backgroundLingerMs(input: BackgroundLingerInput): number {
    return embeddingHttpTransport(
      `${this.baseUrl}/embeddings`,
      this.apiKey,
      this.chunkConcurrency,
      this.modelCard,
    ).lingerMs(input);
  }

  async embed(inputs: string[], options?: EmbeddingRequestOptions): Promise<number[][]> {
    return (await this.embedDocumentsForStorage(inputs, options)).map(toNumberArray);
  }

  embedDocumentsForStorage(
    inputs: string[],
    options?: EmbeddingRequestOptions,
  ): Promise<EmbeddingStorageVector[]> {
    return this.request(
      inputs.map((input) => this.render(this.documentTemplate, input)),
      this.documentBody,
      true,
      options,
    );
  }

  /**
   * Some compatible-mode providers reject batches above a small cap (DashScope
   * text-embedding-v4: "batch size is invalid, it should not be larger than 10"),
   * so inputs are chunked here instead of relying on the server.
   */
  private async request(
    inputs: string[],
    extraBody: Record<string, unknown>,
    background: boolean,
    options: EmbeddingRequestOptions = {},
  ): Promise<EmbeddingStorageVector[]> {
    if (inputs.length === 0) return [];
    const request = () =>
      inputs.length <= this.batchSize
        ? this.requestBatch(inputs, extraBody, background, options)
        : this.requestChunked(inputs, extraBody, background, options);
    const attemptedSize = Math.min(inputs.length, this.batchSize);
    try {
      return await request();
    } catch (error) {
      // BGE declares its actual limit in a 400 response. Learn it for the
      // lifetime of this client and retry the prepared batch at most once.
      const limit = bgeBatchLimit(error);
      if (limit === undefined || limit >= attemptedSize) throw error;
      options.signal?.throwIfAborted();
      this.requestBatchSize = Math.min(this.requestBatchSize, limit);
      return request();
    }
  }

  /**
   * Chunks are independent HTTP calls, so a few of them run concurrently.
   * Sequential chunking serializes a large Add behind provider round trips;
   * under 16 concurrent writers that is the difference between ~30 serial calls
   * and ~8 rounds. Results are stitched back in input order.
   */
  private async requestChunked(
    inputs: string[],
    extraBody: Record<string, unknown>,
    background: boolean,
    options: EmbeddingRequestOptions,
  ): Promise<EmbeddingStorageVector[]> {
    const chunks: string[][] = [];
    for (let offset = 0; offset < inputs.length; offset += this.batchSize) {
      chunks.push(inputs.slice(offset, offset + this.batchSize));
    }
    const results: EmbeddingStorageVector[][] = new Array(chunks.length);
    const controller = new AbortController();
    const signal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
    const concurrency = Math.max(
      1,
      Math.min(this.chunkConcurrency, options.chunkConcurrency ?? this.chunkConcurrency),
    );
    let next = 0;
    const worker = async () => {
      while (next < chunks.length) {
        const index = next++;
        results[index] = await this.requestBatch(chunks[index], extraBody, background, {
          ...options,
          signal,
        });
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(concurrency, chunks.length) }, worker));
      return results.flat();
    } catch (error) {
      controller.abort(error);
      throw error;
    }
  }

  private async requestBatch(
    inputs: string[],
    extraBody: Record<string, unknown>,
    background: boolean,
    options: EmbeddingRequestOptions,
  ): Promise<EmbeddingStorageVector[]> {
    const load = (base64: boolean) =>
      this.requestRows(inputs, extraBody, background, base64, options.signal);
    if (background && this.#packedDocuments && !Object.hasOwn(extraBody, "encoding_format")) {
      const rows = await load(true);
      if (rows.every(({ embedding }) => Array.isArray(embedding))) return numericVectors(rows);
      const packed = packedVectors(rows, this.dimensions);
      if (!packed) throw new Error("Invalid packed document embeddings");
      return packed;
    }
    if (!this.#formats || Object.hasOwn(extraBody, "encoding_format"))
      return numericVectors(await load(false));
    return this.#formats.load(
      background ? "document" : "query",
      load,
      options.probeEncoding !== false,
      options.signal,
    );
  }

  private async requestRows(
    inputs: string[],
    extraBody: Record<string, unknown>,
    background: boolean,
    base64: boolean,
    signal?: AbortSignal,
  ): Promise<OpenAIEmbeddingRow[]> {
    const body = JSON.stringify({
      model: this.#apiModel,
      input: inputs,
      ...(this.dimensions ? { dimensions: this.dimensions } : {}),
      ...extraBody,
      ...(base64 ? { encoding_format: "base64" } : {}),
    });
    const url = `${this.baseUrl}/embeddings`;
    const payload = await embeddingHttpTransport(
      url,
      this.apiKey,
      this.chunkConcurrency,
      this.modelCard,
    ).json<{
      data?: OpenAIEmbeddingRow[];
    }>(
      url,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body,
      },
      {
        background,
        timeoutMs: this.timeoutMs,
        signal,
        rateLimit: buildCardRateLimit(this.modelCard, inputs),
        observation: this.observeAttempt && {
          model: typeof extraBody.model === "string" ? extraBody.model : this.#apiModel,
          observe: this.observeAttempt,
        },
      },
    );
    const rows = payload.data ?? [];
    if (rows.length !== inputs.length) {
      throw new Error(
        `embedding server returned ${rows.length} vectors for ${inputs.length} inputs`,
      );
    }
    return rows.sort((left, right) => left.index - right.index);
  }
}

function toNumberArray(vector: EmbeddingStorageVector): number[] {
  return vector instanceof Float32Array ? Array.from(vector) : vector;
}

function bgeBatchLimit(error: unknown): number | undefined {
  if (!(error instanceof EmbeddingHttpError) || error.status !== 400) return;
  const match =
    /^\s*\{\s*"detail"\s*:\s*"one request may contain at most ([1-9]\d*) strings"\s*\}\s*$/u.exec(
      error.detail,
    );
  const limit = Number(match?.[1]);
  if (Number.isSafeInteger(limit)) return limit;
}

/**
 * The stored-vector identity: any change to the model, dimensions, templates or
 * per-call bodies means existing embeddings cannot be reused. Serialisation order
 * is part of the contract, so keep the spread order identical when editing.
 */
function indexIdentity(input: {
  model: string;
  indexNamespace?: string;
  dimensions?: number;
  documentTemplate: string;
  documentBody: Record<string, unknown>;
  profile: EmbeddingProfileName;
  queryTemplate: string;
  queryInstruction: string;
  queryBody: Record<string, unknown>;
}): string {
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        ...(input.indexNamespace ? { indexNamespace: input.indexNamespace } : {}),
        dimensions: input.dimensions ?? null,
        documentTemplate: input.documentTemplate,
        ...(Object.keys(input.documentBody).length ? { documentBody: input.documentBody } : {}),
        profile: input.profile,
        queryInstruction: input.queryTemplate.includes("{instruction}")
          ? input.queryInstruction
          : null,
        queryTemplate: input.queryTemplate,
        ...(Object.keys(input.queryBody).length ? { queryBody: input.queryBody } : {}),
      }),
    )
    .digest("hex")
    .slice(0, 12);
  return `${input.model}@${fingerprint}`;
}

function requireTextTemplate(template: string): string {
  if (!template.includes("{text}")) {
    throw new Error('embedding template must include "{text}"');
  }
  return template;
}
