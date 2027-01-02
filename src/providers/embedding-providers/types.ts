import type { EmbeddingFormatStore, EmbeddingStorageVector } from "./formats.ts";
import type { EmbeddingModelCard } from "../embedding-model-cards.ts";

export interface EmbeddingRequestOptions {
  signal?: AbortSignal;
  /** Called synchronously when the entire query request is served from the cache. */
  onQueryCacheHit?: () => void;
  /** An optional lower parallelism bound for this call's document chunks. */
  chunkConcurrency?: number;
  /** Use an already verified format, but skip new probes on a latency-sensitive request. */
  probeEncoding?: boolean;
}

export interface QueryCacheSnapshot {
  readonly size: number;
  readonly maxEntries: number;
  readonly payloadBytes: number;
  readonly maxPayloadBytes: number;
  readonly hits: number;
  readonly misses: number;
}

export interface BackgroundLingerInput {
  readonly depth: number;
  readonly ageMs: number;
  readonly itemTokens: number;
  readonly arrivalsPerMs: number;
  readonly batchSize?: number;
}

export interface EmbeddingClient {
  readonly indexId: string;
  readonly model: string;
  readonly profile: string;
  /** Transport attempt timeout, when the provider exposes it. */
  readonly timeoutMs?: number;
  /** Provider-suggested default automatic-recall budget when callers omit autoRecallBudgetMs. */
  readonly defaultAutoRecallBudgetMs?: number;
  /** Maximum items in one provider request, when the client splits a larger batch. */
  readonly batchSize?: number;
  /** Optional Matryoshka prefix dimension supported by this embedding adapter. */
  readonly mrlPrefixDim?: number;
  /** Resolved embedding model card metadata, when available. */
  readonly modelCard?: EmbeddingModelCard;
  /** Optional adaptive background microbatch linger duration in ms. */
  backgroundLingerMs?(input: BackgroundLingerInput): number;
  queryCacheSnapshot?(): QueryCacheSnapshot;
  embed(inputs: string[], options?: EmbeddingRequestOptions): Promise<number[][]>;
  embedDocuments(inputs: string[], options?: EmbeddingRequestOptions): Promise<number[][]>;
  embedDocumentsForStorage?(
    inputs: string[],
    options?: EmbeddingRequestOptions,
  ): Promise<EmbeddingStorageVector[]>;
  embedQueries(inputs: string[], options?: EmbeddingRequestOptions): Promise<number[][]>;
  /** Embed one query and piggybacked documents in a single foreground request when supported. */
  embedQueryWithDocuments?(
    query: string,
    documents: readonly string[],
    options?: EmbeddingRequestOptions,
  ): Promise<{ query: number[]; documents: EmbeddingStorageVector[] }>;
}

export interface EmbeddingProviderFactory {
  readonly name: string;
  create(
    environment: NodeJS.ProcessEnv,
    options?: { formatStore?: EmbeddingFormatStore; observeAttempt?: EmbeddingAttemptObserver },
  ): EmbeddingClient & { readonly providerIdentity: string };
}
export interface EmbeddingAttempt {
  model: string;
  durationMs: number;
  outcome: "success" | "failure" | "cancelled";
}

export type EmbeddingAttemptObserver = (attempt: EmbeddingAttempt) => void;
