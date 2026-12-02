import { createHash } from "node:crypto";
import { cloudflareEmbeddingProvider } from "./embedding-providers/cloudflare.ts";
import { geminiEmbeddingProvider } from "./embedding-providers/gemini.ts";
import { jinaEmbeddingProvider } from "./embedding-providers/jina.ts";
import { openAiEmbeddingProvider } from "./embedding-providers/openai.ts";
import { withQueryCache } from "./embedding-providers/query-cache.ts";
import type { EmbeddingFormatStore } from "./embedding-providers/formats.ts";
import type {
  EmbeddingAttempt,
  EmbeddingClient,
  EmbeddingProviderFactory,
} from "./embedding-providers/types.ts";

const PROVIDERS = {
  cloudflare: cloudflareEmbeddingProvider,
  gemini: geminiEmbeddingProvider,
  jina: jinaEmbeddingProvider,
  openai: openAiEmbeddingProvider,
} satisfies Record<string, EmbeddingProviderFactory>;

export type EmbeddingProvider = keyof typeof PROVIDERS;
export type { EmbeddingClient } from "./embedding-providers/types.ts";

export const DEFAULT_LOCAL_AUTO_RECALL_BUDGET_MS = 850;
export const DEFAULT_REMOTE_AUTO_RECALL_BUDGET_MS = 2_500;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);

/**
 * Resolves the provider's suggested automatic-recall deadline prior based on locality
 * (loopback local server vs external remote API) or explicit NMG_EMBED_AUTO_RECALL_BUDGET_MS.
 */
export function resolveDefaultAutoRecallBudgetMs(
  provider: EmbeddingProvider,
  environment: NodeJS.ProcessEnv = process.env,
): number {
  const configured = Number.parseInt(environment.NMG_EMBED_AUTO_RECALL_BUDGET_MS?.trim() ?? "", 10);
  if (Number.isFinite(configured) && configured >= 1) {
    return Math.min(4_500, configured);
  }
  if (provider === "openai" && environment.NMG_EMBED_BASE_URL) {
    try {
      const host = new URL(environment.NMG_EMBED_BASE_URL.trim()).hostname.toLowerCase();
      if (LOOPBACK_HOSTS.has(host)) return DEFAULT_LOCAL_AUTO_RECALL_BUDGET_MS;
    } catch {
      // Malformed base URLs fall back to remote default; client construction validates URLs.
    }
  }
  return DEFAULT_REMOTE_AUTO_RECALL_BUDGET_MS;
}

/** Builds the configured local or hosted embedding client without exposing keys. */
export function createEmbeddingClientFromEnv(
  environment: NodeJS.ProcessEnv = process.env,
  options: {
    required?: boolean;
    formatStore?: EmbeddingFormatStore;
    observeAttempt?: (provider: EmbeddingProvider, attempt: EmbeddingAttempt) => void;
    /** Explicit data isolation boundary for completed query vectors across client instances. */
    queryCacheScope?: string;
  } = {},
): EmbeddingClient | undefined {
  const name = configuredProvider(environment) ?? (options.required ? "openai" : undefined);
  if (!name) return undefined;
  const observe = options.observeAttempt;
  const client = PROVIDERS[name].create(environment, {
    formatStore: options.formatStore,
    observeAttempt: observe && ((attempt) => observe(name, attempt)),
  });
  const scope = options.queryCacheScope;
  return withQueryCache(
    client,
    scope === undefined
      ? undefined
      : createHash("sha256")
          .update(JSON.stringify([name, scope, client.providerIdentity]))
          .digest("hex"),
    resolveDefaultAutoRecallBudgetMs(name, environment),
  );
}

export function configuredProvider(
  environment: NodeJS.ProcessEnv = process.env,
): EmbeddingProvider | undefined {
  const value = environment.NMG_EMBED_PROVIDER?.trim().toLowerCase();
  if (!value) return environment.NMG_EMBED_BASE_URL ? "openai" : undefined;
  if (value in PROVIDERS) return value as EmbeddingProvider;
  throw new Error(`unknown embedding provider: ${value}`);
}
