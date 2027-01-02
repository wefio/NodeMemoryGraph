import assert from "node:assert/strict";
import test from "node:test";
import {
  deriveBackfillLimitFromCard,
  deriveBackgroundConcurrencyFromCard,
  deriveChunkCharsFromCard,
  deriveChunkConcurrencyFromCard,
  estimateEmbeddingTokens,
  resolveEmbeddingModelCard,
} from "../../src/providers/embedding-model-cards.ts";
import {
  EmbeddingRateLimiter,
  embeddingHttpTransport,
} from "../../src/providers/embedding-providers/http.ts";
import { withQueryCache } from "../../src/providers/embedding-providers/query-cache.ts";
import { OpenAIEmbeddingClient } from "../../src/providers/openai-embedding.ts";
import { resolveEmbedChunkChars } from "../../src/providers/text-chunking.ts";

test("resolveEmbeddingModelCard normalizes names and applies env overrides", () => {
  const v4 = resolveEmbeddingModelCard("text-embedding-v4", {});
  assert.ok(v4);
  assert.equal(v4.contextTokens, 8192);
  assert.equal(v4.maxBatchSize, 10);
  assert.equal(v4.rpmLimit, 1800);
  assert.equal(v4.tpmLimit, 1_200_000);
  assert.equal(v4.defaultDimensions, 1024);

  const qwen = resolveEmbeddingModelCard("Qwen/Qwen3-Embedding-0.6B", {});
  assert.ok(qwen);
  assert.equal(qwen.contextTokens, 32768);
  assert.equal(qwen.maxBatchSize, 32);

  const bge = resolveEmbeddingModelCard("BAAI/bge-small-en-v1.5", {});
  assert.ok(bge);
  assert.equal(bge.contextTokens, 512);
  assert.equal(bge.maxBatchSize, 32);

  assert.equal(resolveEmbeddingModelCard("unknown-local-model", {}), undefined);

  const overridden = resolveEmbeddingModelCard("unknown-local-model", {
    NMG_EMBED_CONTEXT_TOKENS: "4096",
    NMG_EMBED_MAX_BATCH_SIZE: "16",
    NMG_EMBED_RPM_LIMIT: "600",
    NMG_EMBED_TPM_LIMIT: "200000",
  });
  assert.ok(overridden);
  assert.equal(overridden.contextTokens, 4096);
  assert.equal(overridden.maxBatchSize, 16);
  assert.equal(overridden.rpmLimit, 600);
  assert.equal(overridden.tpmLimit, 200_000);
});

test("resolveEmbedChunkChars derives from model card and honors explicit env override", () => {
  assert.equal(deriveChunkCharsFromCard({ id: "long", contextTokens: 8192, maxBatchSize: 10 }), 0);
  assert.equal(
    deriveChunkCharsFromCard({ id: "short", contextTokens: 512, maxBatchSize: 32 }),
    1536,
  );
  assert.equal(
    deriveChunkCharsFromCard({ id: "mid", contextTokens: 2048, maxBatchSize: 25 }),
    2000,
  );

  assert.equal(resolveEmbedChunkChars({ NMG_EMBED_MODEL: "text-embedding-v4" }), 0);
  assert.equal(resolveEmbedChunkChars({ NMG_EMBED_MODEL: "BAAI/bge-small-en-v1.5" }), 1536);
  assert.equal(
    resolveEmbedChunkChars({ NMG_EMBED_MODEL: "text-embedding-v4", NMG_EMBED_CHUNK_CHARS: "256" }),
    256,
  );
  assert.equal(resolveEmbedChunkChars({}), 2000);
});

test("OpenAIEmbeddingClient defaults batchSize from resolved model card", () => {
  const v4 = new OpenAIEmbeddingClient({ model: "text-embedding-v4", profile: "plain" });
  assert.equal(v4.batchSize, 10);
  assert.equal(v4.modelCard?.rpmLimit, 1800);

  const openaiSmall = new OpenAIEmbeddingClient({
    model: "text-embedding-3-small",
    profile: "plain",
  });
  assert.equal(openaiSmall.batchSize, 2048);

  const explicit = new OpenAIEmbeddingClient({
    model: "text-embedding-3-small",
    profile: "plain",
    batchSize: 64,
  });
  assert.equal(explicit.batchSize, 64);
});

test("EmbeddingRateLimiter paces RPM and TPM bursts with safety margin and refills over time", () => {
  const limiter = new EmbeddingRateLimiter();
  const limit = { rpmLimit: 10, tpmLimit: 1000, estimatedTokens: 500 };
  // Effective capacity = 8.5 requests, 850 tokens.
  assert.equal(limiter.reserve(limit, 0), 0); // consumes 500 tokens -> 350 left
  const waitMs = limiter.reserve(limit, 0); // needs 500 tokens, only 350 left -> wait > 0
  assert.ok(waitMs > 0);
  // After 15 seconds (25% of 1 min -> +212.5 tokens), 562.5 >= 500 -> allowed immediately.
  assert.equal(limiter.reserve(limit, 15_000), 0);

  assert.equal(estimateEmbeddingTokens(["a".repeat(22), "hi"]), 11);
});

test("a one-request-per-minute quota can eventually grant one whole permit", () => {
  const limiter = new EmbeddingRateLimiter();
  const limit = { rpmLimit: 1 };
  assert.equal(limiter.reserve(limit, 0), 0);
  const wait = limiter.reserve(limit, 0);
  assert.ok(wait >= 60_000 && wait <= 71_000);
  assert.equal(limiter.reserve(limit, wait), 0);
});

test("local token pacing may outlast the per-attempt HTTP timeout", async (t) => {
  const endpoint = "https://local-pacing.test/v1/embeddings";
  const transport = embeddingHttpTransport(endpoint, undefined, 1);
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true }));
  const send = (estimatedTokens: number) =>
    transport.json(
      endpoint,
      {},
      {
        background: true,
        timeoutMs: 40,
        rateLimit: { tpmLimit: 1_200, estimatedTokens },
      },
    );
  await send(1_020);
  const start = performance.now();
  assert.deepEqual(await send(5), { ok: true });
  assert.equal(fetch.mock.callCount(), 2);
  assert.ok(performance.now() - start >= 60);
});

test("withQueryCache exposes hit/miss and size telemetry via queryCacheSnapshot", async () => {
  let providerCalls = 0;
  const cached = withQueryCache({
    indexId: "qc-v1",
    model: "qc-model",
    profile: "plain",
    async embed(texts: string[]) {
      return texts.map(() => [1, 0]);
    },
    async embedDocuments(texts: string[]) {
      return texts.map(() => [1, 0]);
    },
    async embedQueries(texts: string[]) {
      providerCalls += texts.length;
      return texts.map((text) => [text.length, 1]);
    },
  });

  let cacheHits = 0;
  const options = { onQueryCacheHit: () => cacheHits++ };
  await cached.embedQueries(["alpha", "beta"], options);
  assert.equal(cacheHits, 0);
  assert.deepEqual(
    {
      size: cached.queryCacheSnapshot!().size,
      hits: cached.queryCacheSnapshot!().hits,
      misses: cached.queryCacheSnapshot!().misses,
      providerCalls,
    },
    { size: 2, hits: 0, misses: 2, providerCalls: 2 },
  );

  const hit = cached.embedQueries(["alpha", "beta"], options);
  assert.equal(cacheHits, 1, "a full hit is known before the caller schedules concurrent work");
  await hit;
  assert.deepEqual(
    {
      size: cached.queryCacheSnapshot!().size,
      hits: cached.queryCacheSnapshot!().hits,
      misses: cached.queryCacheSnapshot!().misses,
      providerCalls,
    },
    { size: 2, hits: 2, misses: 2, providerCalls: 2 },
  );
  await cached.embedQueries(["alpha", "gamma"], options);
  assert.equal(cacheHits, 1, "a partial hit still contacts the provider");
});

test("model card derives backfill limit, chunk concurrency, and scheduler background concurrency", () => {
  const v4 = resolveEmbeddingModelCard("text-embedding-v4", {})!;
  assert.equal(deriveBackfillLimitFromCard(v4), 60);
  assert.equal(deriveChunkConcurrencyFromCard(v4), 16);
  assert.equal(deriveBackgroundConcurrencyFromCard(v4), 4);

  const client = new OpenAIEmbeddingClient({ model: "text-embedding-v4", profile: "plain" });
  assert.equal(client.chunkConcurrency, 16);
  const explicit = new OpenAIEmbeddingClient({
    model: "text-embedding-v4",
    profile: "plain",
    chunkConcurrency: 2,
  });
  assert.equal(explicit.chunkConcurrency, 2);

  const cached = withQueryCache({
    indexId: "qc-card",
    model: "text-embedding-v4",
    profile: "plain",
    modelCard: v4,
    async embed(texts: string[]) {
      return texts.map(() => [1, 0]);
    },
    async embedDocuments(texts: string[]) {
      return texts.map(() => [1, 0]);
    },
    async embedQueries(texts: string[]) {
      return texts.map(() => [1, 0]);
    },
  });
  assert.equal(cached.modelCard?.id, "text-embedding-v4");

  const small = {
    id: "tiny",
    contextTokens: 512,
    maxBatchSize: 8,
    rpmLimit: 120,
    tpmLimit: 50_000,
  };
  assert.equal(deriveBackfillLimitFromCard(small), 32);
  assert.equal(deriveChunkConcurrencyFromCard(small), 2);
  assert.equal(deriveBackgroundConcurrencyFromCard(small), 1);

  const openaiSmall = resolveEmbeddingModelCard("text-embedding-3-small", {})!;
  assert.equal(deriveBackfillLimitFromCard(openaiSmall), 128);
});

test("embeddingHttpTransport unifies quota domain per (origin, apiKey) and attaches admission controller", async (t) => {
  const url = "https://admission-test.example/v1/embeddings";
  const key = "test-unified-key-1";
  const card = resolveEmbeddingModelCard("text-embedding-v4", {})!;
  const t1 = embeddingHttpTransport(url, key, 2);
  const t2 = embeddingHttpTransport(url, key, 16, card);
  assert.equal(t1, t2);
  assert.equal(
    typeof t2.lingerMs({
      depth: 2,
      ageMs: 0,
      itemTokens: 64,
      arrivalsPerMs: 0.1,
      batchSize: 10,
    }),
    "number",
  );

  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      return new Response("rate limited", {
        status: 429,
        headers: { "retry-after": "0" },
      });
    }
    return new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const ok = await t2.json<{ data: Array<{ index: number; embedding: number[] }> }>(
    url,
    { method: "POST", body: "{}" },
    {
      background: false,
      timeoutMs: 5_000,
      rateLimit: { rpmLimit: card.rpmLimit, tpmLimit: card.tpmLimit, estimatedTokens: 16 },
    },
  );
  assert.equal(calls, 2);
  assert.equal(ok.data[0]!.index, 0);
});
