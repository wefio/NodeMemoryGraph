export interface EmbeddingModelCard {
  readonly id: string;
  readonly contextTokens: number;
  readonly maxBatchSize: number;
  readonly rpmLimit?: number;
  readonly tpmLimit?: number;
  readonly defaultDimensions?: number;
  readonly supportedDimensions?: readonly number[];
}

const BUILTIN_MODEL_CARDS: Readonly<Record<string, EmbeddingModelCard>> = {
  "text-embedding-v4": {
    id: "text-embedding-v4",
    contextTokens: 8192,
    maxBatchSize: 10,
    rpmLimit: 1800,
    tpmLimit: 1_200_000,
    defaultDimensions: 1024,
    supportedDimensions: [2048, 1536, 1024, 768, 512, 256, 128, 64],
  },
  "text-embedding-v3": {
    id: "text-embedding-v3",
    contextTokens: 8192,
    maxBatchSize: 10,
    rpmLimit: 1800,
    tpmLimit: 1_200_000,
    defaultDimensions: 1024,
    supportedDimensions: [1024, 768, 512, 256, 128, 64],
  },
  "text-embedding-v2": {
    id: "text-embedding-v2",
    contextTokens: 2048,
    maxBatchSize: 25,
    rpmLimit: 1800,
    tpmLimit: 1_200_000,
  },
  "text-embedding-v1": {
    id: "text-embedding-v1",
    contextTokens: 2048,
    maxBatchSize: 25,
    rpmLimit: 1800,
    tpmLimit: 1_200_000,
  },
  "qwen3.7-text-embedding": {
    id: "qwen3.7-text-embedding",
    contextTokens: 8192,
    maxBatchSize: 10,
    rpmLimit: 24_000,
    tpmLimit: 1_000_000,
  },
  "qwen3.7-text-embedding-flash": {
    id: "qwen3.7-text-embedding-flash",
    contextTokens: 8192,
    maxBatchSize: 10,
    rpmLimit: 24_000,
    tpmLimit: 1_000_000,
  },
  "text-embedding-3-small": {
    id: "text-embedding-3-small",
    contextTokens: 8191,
    maxBatchSize: 2048,
    rpmLimit: 3000,
    tpmLimit: 1_000_000,
    defaultDimensions: 1536,
  },
  "text-embedding-3-large": {
    id: "text-embedding-3-large",
    contextTokens: 8191,
    maxBatchSize: 2048,
    rpmLimit: 3000,
    tpmLimit: 1_000_000,
    defaultDimensions: 3072,
  },
  "bge-m3": {
    id: "bge-m3",
    contextTokens: 8192,
    maxBatchSize: 32,
  },
  "bge-small-en-v1.5": {
    id: "bge-small-en-v1.5",
    contextTokens: 512,
    maxBatchSize: 32,
  },
  "bge-base-en-v1.5": {
    id: "bge-base-en-v1.5",
    contextTokens: 512,
    maxBatchSize: 32,
  },
  "bge-large-en-v1.5": {
    id: "bge-large-en-v1.5",
    contextTokens: 512,
    maxBatchSize: 32,
  },
  "qwen3-embedding-0.6b": {
    id: "qwen3-embedding-0.6b",
    contextTokens: 32768,
    maxBatchSize: 32,
  },
  "qwen3-embedding-4b": {
    id: "qwen3-embedding-4b",
    contextTokens: 32768,
    maxBatchSize: 32,
  },
  "qwen3-embedding-8b": {
    id: "qwen3-embedding-8b",
    contextTokens: 32768,
    maxBatchSize: 32,
  },
};

function positiveIntEnv(raw: string | undefined): number | undefined {
  if (!raw?.trim()) return undefined;
  const parsed = Number(raw.trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** Normalize provider prefixes (BAAI/, Qwen/) and case before model-card lookup. */
export function normalizeEmbeddingModelId(model: string): string {
  return model
    .trim()
    .replace(/^(?:BAAI|Qwen)\//iu, "")
    .toLowerCase();
}

interface CardOverrides {
  contextTokens?: number;
  maxBatchSize?: number;
  rpmLimit?: number;
  tpmLimit?: number;
}

function readCardOverrides(env: NodeJS.ProcessEnv): CardOverrides | undefined {
  const overrides: CardOverrides = {
    contextTokens: positiveIntEnv(env.NMG_EMBED_CONTEXT_TOKENS),
    maxBatchSize: positiveIntEnv(env.NMG_EMBED_MAX_BATCH_SIZE),
    rpmLimit: positiveIntEnv(env.NMG_EMBED_RPM_LIMIT),
    tpmLimit: positiveIntEnv(env.NMG_EMBED_TPM_LIMIT),
  };
  return Object.values(overrides).some((v) => v !== undefined) ? overrides : undefined;
}

function mergeCard(
  id: string,
  base: EmbeddingModelCard | undefined,
  overrides: CardOverrides | undefined,
): EmbeddingModelCard {
  const defined = Object.fromEntries(
    Object.entries(overrides ?? {}).filter(([, value]) => value !== undefined),
  ) as Partial<CardOverrides>;
  return {
    id,
    contextTokens: 2048,
    maxBatchSize: 10,
    ...base,
    ...defined,
  };
}

/**
 * Resolve a built-in embedding model card and apply optional NMG_EMBED_* overrides.
 * Returns undefined for unknown models when no override env vars are provided.
 */
export function resolveEmbeddingModelCard(
  model: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): EmbeddingModelCard | undefined {
  const normalized = model ? normalizeEmbeddingModelId(model) : "";
  const base = normalized ? BUILTIN_MODEL_CARDS[normalized] : undefined;
  const overrides = readCardOverrides(env);
  if (!base && !overrides) return undefined;
  return mergeCard(normalized || "custom", base, overrides);
}

/**
 * Derive sub-chunk window characters from a model card.
 * Long-context models (>= 4096 tokens) disable redundant double-embedding sub-chunks by default.
 */
export function deriveChunkCharsFromCard(card: EmbeddingModelCard): number {
  if (card.contextTokens >= 4096) return 0;
  if (card.contextTokens <= 1024) return Math.max(512, Math.floor(card.contextTokens * 3));
  return 2000;
}

/** Conservative fast token estimate for TPM pacing (handles mixed CJK and English). */
export function estimateEmbeddingTokens(inputs: readonly string[]): number {
  let total = 0;
  for (const text of inputs) {
    total += Math.max(1, Math.ceil(text.length / 2.2));
  }
  return total;
}
