import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { latch } from "../../helpers/latch.ts";
import { OpenAIEmbeddingClient } from "../../../src/providers/openai-embedding.ts";

import {
  configuredProvider,
  createEmbeddingClientFromEnv,
} from "../../../src/providers/embedding-provider.ts";
import type { EmbeddingAttempt } from "../../../src/providers/embedding-providers/types.ts";

test("provider registry preserves legacy OpenAI-compatible configuration", () => {
  const environment = {
    NMG_EMBED_BASE_URL: "https://embedding.example/v1",
    NMG_EMBED_MODEL: "custom/model",
  };
  assert.equal(configuredProvider(environment), "openai");
  assert.equal(createEmbeddingClientFromEnv(environment)?.model, "custom/model");
});

test("BGE models default to the bge-en prompt profile", () => {
  const environment = {
    NMG_EMBED_BASE_URL: "https://embedding.example/v1",
    NMG_EMBED_MODEL: "BAAI/bge-small-en-v1.5",
  };
  const client = createEmbeddingClientFromEnv(environment)!;
  assert.equal(client.profile, "bge-en");
  // explicit NMG_EMBED_PROFILE still wins over the model-derived default
  const pinned = createEmbeddingClientFromEnv({
    ...environment,
    NMG_EMBED_PROFILE: "qwen3",
  })!;
  assert.equal(pinned.profile, "qwen3");
  // non-BGE models keep the qwen3 default
  const qwen = createEmbeddingClientFromEnv({
    NMG_EMBED_BASE_URL: "https://embedding.example/v1",
    NMG_EMBED_MODEL: "Qwen/Qwen3-Embedding-0.6B",
  })!;
  assert.equal(qwen.profile, "qwen3");
  assert.notEqual(client.indexId, qwen.indexId);
});

test("Cloudflare and Jina presets own their defaults and index namespaces", () => {
  const cloudflare = createEmbeddingClientFromEnv({
    NMG_EMBED_PROVIDER: "cloudflare",
    CLOUDFLARE_ACCOUNT_ID: "account",
    CLOUDFLARE_API_TOKEN: "secret",
  })!;
  assert.equal(cloudflare.model, "@cf/baai/bge-m3");
  assert.match(cloudflare.indexId, /^@cf\/baai\/bge-m3@/u);

  const jina = createEmbeddingClientFromEnv({
    NMG_EMBED_PROVIDER: "jina",
    JINA_API_KEY: "secret",
  })!;
  assert.equal(jina.model, "jina-embeddings-v3");
  assert.notEqual(jina.indexId, cloudflare.indexId);
});

const query = "查什么？";
const documents = ["第一条", "第二条"];
const dimensions = 2;
const key = "fixture-only";
const geminiModel = "models/gemini-embedding-001";

function geminiBody(inputs: string[], taskType: string) {
  return {
    requests: inputs.map((text) => ({
      model: geminiModel,
      content: { parts: [{ text }] },
      taskType,
      outputDimensionality: dimensions,
    })),
  };
}

const requestContracts = {
  openai: {
    environment: {
      NMG_EMBED_BASE_URL: "https://embedding.example/v1/",
      NMG_EMBED_MODEL: "example/text-embedding",
      NMG_EMBED_QUERY_TEMPLATE: "Q>{text}",
    },
    url: "https://embedding.example/v1/embeddings",
    queryBody: { model: "example/text-embedding", input: [`Q>${query}`], dimensions },
    documentBody: { model: "example/text-embedding", input: documents, dimensions },
  },
  cloudflare: {
    environment: { CLOUDFLARE_ACCOUNT_ID: "fixture-account" },
    url: "https://api.cloudflare.com/client/v4/accounts/fixture-account/ai/v1/embeddings",
    queryBody: { model: "@cf/baai/bge-m3", input: [query], dimensions },
    documentBody: { model: "@cf/baai/bge-m3", input: documents, dimensions },
  },
  jina: {
    environment: {},
    url: "https://api.jina.ai/v1/embeddings",
    queryBody: {
      model: "jina-embeddings-v3",
      input: [query],
      task: "retrieval.query",
      dimensions,
    },
    documentBody: {
      model: "jina-embeddings-v3",
      input: documents,
      task: "retrieval.passage",
      dimensions,
    },
  },
  gemini: {
    environment: { NMG_EMBED_MODEL: geminiModel },
    url: `https://generativelanguage.googleapis.com/v1beta/${geminiModel}:batchEmbedContents`,
    queryBody: geminiBody([query], "RETRIEVAL_QUERY"),
    documentBody: geminiBody(documents, "RETRIEVAL_DOCUMENT"),
  },
};

for (const [provider, contract] of Object.entries(requestContracts)) {
  test(`${provider} embedding request contract runs without external fetch`, async (t) => {
    const bodies: unknown[] = [];
    const observations: Array<{ provider: string; attempt: EmbeddingAttempt }> = [];
    const gemini = provider === "gemini";
    const captureRequest: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      assert.equal(request.url, contract.url);
      assert.equal(request.method, "POST");
      assert.equal(request.headers.get("content-type"), "application/json");
      assert.equal(request.headers.get("authorization"), gemini ? null : `Bearer ${key}`);
      assert.equal(request.headers.get("x-goog-api-key"), gemini ? key : null);
      bodies.push(await request.json());
      const vectors =
        bodies.length === 1
          ? [[0, 1]]
          : [
              [0, 1],
              [1, 1],
            ];
      return Response.json(
        gemini
          ? { embeddings: vectors.map((values) => ({ values })) }
          : { data: vectors.map((embedding, index) => ({ index, embedding })) },
      );
    };
    const fetch = t.mock.method(globalThis, "fetch", captureRequest);
    const client = createEmbeddingClientFromEnv(
      {
        ...contract.environment,
        NMG_EMBED_PROVIDER: provider,
        NMG_EMBED_API_KEY: key,
        NMG_EMBED_DIMENSIONS: String(dimensions),
      },
      { observeAttempt: (provider, attempt) => observations.push({ provider, attempt }) },
    )!;
    assert.deepEqual(await client.embedQueries([]), []);
    await assert.rejects(client.embedQueries([query], { signal: AbortSignal.abort() }), {
      name: "AbortError",
    });
    assert.equal(fetch.mock.callCount(), 0);
    const [firstVector] = await client.embedQueries([query]);
    assert.deepEqual(firstVector, [0, 1]);
    firstVector![0] = 42;
    assert.deepEqual(await client.embedQueries([query, query]), [
      [0, 1],
      [0, 1],
    ]);
    await assert.rejects(client.embedQueries([query], { signal: AbortSignal.abort() }), {
      name: "AbortError",
    });
    assert.equal(fetch.mock.callCount(), 1);
    assert.deepEqual(await client.embedDocuments(documents), [
      [0, 1],
      [1, 1],
    ]);
    assert.deepEqual(bodies, [contract.queryBody, contract.documentBody]);
    const model = "model" in contract.queryBody ? contract.queryBody.model : geminiModel;
    assert.equal(observations.length, 2);
    for (const { provider: actual, attempt } of observations) {
      assert.equal(actual, provider);
      assert.equal(attempt.model, model);
      assert.equal(attempt.outcome, "success");
      assert.ok(Number.isFinite(attempt.durationMs) && attempt.durationMs >= 0);
    }
  });
}

test("Gemini HTTP refusals can be reproduced with synthetic responses", async (t) => {
  const client = createEmbeddingClientFromEnv({
    NMG_EMBED_PROVIDER: "gemini",
    NMG_EMBED_API_KEY: key,
  })!;
  let status = 403;
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: { message: "fixture provider diagnostic" } }, { status }),
  );
  for (const code of [403, 429]) {
    status = code;
    await assert.rejects(
      client.embedQueries([query]),
      new RegExp(`^Error: embedding server returned ${code}:`, "u"),
    );
  }
  assert.equal(fetch.mock.callCount(), 2);
});

test("query cache batches misses in order and isolates configured clients", async (t) => {
  const environment = {
    NMG_EMBED_PROVIDER: "openai",
    NMG_EMBED_API_KEY: key,
    NMG_EMBED_BASE_URL: "http://127.0.0.1:12345/v1",
    NMG_EMBED_QUERY_TEMPLATE: "{text}",
  };
  const batches: string[][] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { input: texts } = (await new Request(input, init).json()) as { input: string[] };
    batches.push(texts);
    return Response.json({
      data: texts.map((text, index) => ({ index, embedding: [text.length, 1] })),
    });
  });
  const client = createEmbeddingClientFromEnv(environment)!;
  await client.embedQueries(["a"]);
  assert.deepEqual(await client.embedQueries(["bbb", "a", "bbb", "cc"]), [
    [3, 1],
    [1, 1],
    [3, 1],
    [2, 1],
  ]);
  await createEmbeddingClientFromEnv(environment)!.embedQueries(["a"]);
  assert.deepEqual(batches, [["a"], ["bbb", "cc"], ["a"]]);
});

test("explicit query cache scope survives client recreation and isolates credentials and namespaces", async (t) => {
  const environment = {
    NMG_EMBED_BASE_URL: "http://127.0.0.1:12345/v1",
    NMG_EMBED_API_KEY: key,
    NMG_EMBED_TIMEOUT_MS: "137",
  };
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: [{ index: 0, embedding: [1, 2] }] }),
  );
  const make = (scope: string, apiKey = key) =>
    createEmbeddingClientFromEnv(
      { ...environment, NMG_EMBED_API_KEY: apiKey },
      { queryCacheScope: scope },
    )!;
  const client = make("namespace-a");
  assert.equal(client.timeoutMs, 137);
  const [vector] = await client.embedQueries(["query"]);
  vector![0] = 99;
  assert.deepEqual(await make("namespace-a").embedQueries(["query"]), [[1, 2]]);
  assert.equal(fetch.mock.callCount(), 1);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(make("namespace-a").embedQueries(["query"], { signal: controller.signal }));
  await make("namespace-b").embedQueries(["query"]);
  await make("namespace-a", "another-key").embedQueries(["query"]);
  assert.equal(fetch.mock.callCount(), 3);
  const expiredAt = Date.now() + 11 * 60 * 1000;
  t.mock.method(Date, "now", () => expiredAt);
  await make("namespace-a").embedQueries(["query"]);
  assert.equal(fetch.mock.callCount(), 4);
});

test("provider configuration reports missing credentials without exposing secrets", () => {
  assert.throws(
    () => createEmbeddingClientFromEnv({ NMG_EMBED_PROVIDER: "cloudflare" }),
    /Cloudflare account ID is required/u,
  );
  assert.throws(
    () => createEmbeddingClientFromEnv({ NMG_EMBED_PROVIDER: "unknown" }),
    /unknown embedding provider/u,
  );
});

test("embedding respects Retry-After across calls to the same provider", async (t) => {
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => {
    attempts += 1;
    return new Response("throttled", { status: 429, headers: { "Retry-After": "60" } });
  });
  const client = new OpenAIEmbeddingClient({
    baseUrl: "https://rate-limit.test/v1",
    timeoutMs: 20,
  });
  await assert.rejects(client.embedQueries(["query"]), /returned 429/);
  await assert.rejects(client.embedDocuments(["document"]), /returned 429/);
  assert.equal(attempts, 1);
});

test("local permit waits do not consume an embedding HTTP attempt timeout", async (t) => {
  const started = latch();
  const release = latch();
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++calls === 1) {
      started.resolve();
      await release.promise;
    }
    return Response.json({ data: [{ index: 0, embedding: [1] }] });
  });
  const config = { baseUrl: "https://queue-time.test/v1", chunkConcurrency: 1 };
  const first = new OpenAIEmbeddingClient(config).embedDocuments(["first"]);
  await started.promise;
  const second = new OpenAIEmbeddingClient({ ...config, timeoutMs: 20 }).embedDocuments(["second"]);
  const unblock = sleep(80).then(() => {
    release.resolve();
    assert.equal(calls, 1);
  });
  const [, vectors] = await Promise.all([first, second, unblock]);
  assert.deepEqual(vectors, [[1]]);
  assert.equal(calls, 2);
});

test("queries share the provider limit with documents and queued cancellation skips HTTP", async (t) => {
  const calls: string[] = [];
  const documentReleased = latch();
  const documentStarted = latch();
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    const text = input[0]!;
    calls.push(text);
    if (text === "first document") {
      documentStarted.resolve();
      await documentReleased.promise;
    }
    return Response.json({ data: [{ index: 0, embedding: [1] }] });
  });
  const config = {
    baseUrl: "https://shared-limit.test/v1",
    profile: "plain",
    chunkConcurrency: 2,
  } as const;
  const documents = new OpenAIEmbeddingClient(config);
  const queries = new OpenAIEmbeddingClient(config);
  const first = documents.embedDocuments(["first document"]);
  await documentStarted.promise;
  try {
    const controller = new AbortController();
    const queued = documents.embedDocuments(["queued document"], { signal: controller.signal });
    const rejected = assert.rejects(queued, { name: "AbortError" });
    await queries.embedQueries(["query"]);
    controller.abort();
    await rejected;
    assert.deepEqual(calls, ["first document", "query"]);
  } finally {
    documentReleased.resolve();
    await first;
  }
});
