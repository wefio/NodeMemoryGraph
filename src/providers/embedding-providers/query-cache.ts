import { createHash } from "node:crypto";
import type { EmbeddingClient, EmbeddingRequestOptions, QueryCacheSnapshot } from "./types.ts";

const MAX_ENTRIES = 2048;
const MAX_PAYLOAD_BYTES = 24 * 1024 * 1024;

/** The lifetime of the configured client defines the cache's provider identity. */
class QueryCache {
  private readonly entries = new Map<string, { vector: readonly number[]; expires: number }>();
  private readonly ttlMs: number;
  private payloadBytes = 0;
  private hits = 0;
  private misses = 0;

  constructor(ttlMs = Infinity) {
    this.ttlMs = ttlMs;
  }

  get(text: string): readonly number[] | undefined {
    const entry = this.entries.get(text);
    if (!entry) {
      this.misses++;
      return;
    }
    if (entry.expires <= Date.now()) {
      this.remove(text);
      this.misses++;
      return;
    }
    this.hits++;
    this.entries.delete(text);
    this.entries.set(text, entry);
    return entry.vector;
  }

  snapshot(): QueryCacheSnapshot {
    return {
      size: this.entries.size,
      maxEntries: MAX_ENTRIES,
      payloadBytes: this.payloadBytes,
      maxPayloadBytes: MAX_PAYLOAD_BYTES,
      hits: this.hits,
      misses: this.misses,
    };
  }

  set(text: string, vector: readonly number[]): void {
    const size = this.sizeOf(text, vector);
    if (size > MAX_PAYLOAD_BYTES || !vector.length || !vector.every(Number.isFinite)) return;
    this.remove(text);
    while (this.entries.size >= MAX_ENTRIES || this.payloadBytes + size > MAX_PAYLOAD_BYTES) {
      this.remove(this.entries.keys().next().value!);
    }
    this.entries.set(text, { vector: [...vector], expires: Date.now() + this.ttlMs });
    this.payloadBytes += size;
  }

  private remove(text: string): void {
    const entry = this.entries.get(text);
    if (!entry) return;
    this.entries.delete(text);
    this.payloadBytes -= this.sizeOf(text, entry.vector);
  }

  private sizeOf(text: string, vector: readonly number[]): number {
    return text.length * 2 + vector.length * 8;
  }
}

// Share completed values only. A request's I/O and cancellation stay with its client.
const sharedQueries = new QueryCache(10 * 60 * 1000);

export function withQueryCache(
  client: EmbeddingClient,
  scope?: string,
  defaultAutoRecallBudgetMs?: number,
): EmbeddingClient {
  const cache = scope === undefined ? new QueryCache() : sharedQueries;
  const cacheKey = (text: string) =>
    scope === undefined
      ? text
      : createHash("sha256").update(scope).update(text, "utf16le").digest("hex");
  return {
    indexId: client.indexId,
    model: client.model,
    profile: client.profile,
    get timeoutMs() {
      return client.timeoutMs;
    },
    get defaultAutoRecallBudgetMs() {
      return defaultAutoRecallBudgetMs ?? client.defaultAutoRecallBudgetMs;
    },
    get batchSize() {
      return client.batchSize;
    },
    get modelCard() {
      return client.modelCard;
    },
    backgroundLingerMs: client.backgroundLingerMs?.bind(client),
    embed: client.embed.bind(client),
    queryCacheSnapshot: () => cache.snapshot(),
    embedDocuments: client.embedDocuments.bind(client),
    embedDocumentsForStorage: client.embedDocumentsForStorage?.bind(client),
    async embedQueries(inputs: string[], options?: EmbeddingRequestOptions) {
      options?.signal?.throwIfAborted();
      const vectorsByText = new Map<string, readonly number[]>();
      const misses: string[] = [];
      const missingKeys: string[] = [];
      for (const text of new Set(inputs)) {
        const key = cacheKey(text);
        const cached = cache.get(key);
        if (cached) vectorsByText.set(text, cached);
        else {
          misses.push(text);
          missingKeys.push(key);
        }
      }
      if (misses.length) {
        const vectors = await client.embedQueries(misses, options);
        options?.signal?.throwIfAborted();
        if (vectors.length !== misses.length) throw new Error("Invalid query vector batch");
        misses.forEach((text, index) => {
          const vector = vectors[index]!;
          vectorsByText.set(text, vector);
          cache.set(missingKeys[index]!, vector);
        });
      } else if (inputs.length) options?.onQueryCacheHit?.();
      return inputs.map((text) => [...vectorsByText.get(text)!]);
    },
    ...(client.embedQueryWithDocuments
      ? {
          async embedQueryWithDocuments(
            query: string,
            documents: readonly string[],
            options?: EmbeddingRequestOptions,
          ) {
            options?.signal?.throwIfAborted();
            const key = cacheKey(query);
            const cached = cache.get(key);
            if (cached) {
              options?.onQueryCacheHit?.();
              return { query: [...cached], documents: [] };
            }
            const result = await client.embedQueryWithDocuments!(query, documents, options);
            options?.signal?.throwIfAborted();
            cache.set(key, result.query);
            return { query: [...result.query], documents: result.documents };
          },
        }
      : {}),
  };
}
