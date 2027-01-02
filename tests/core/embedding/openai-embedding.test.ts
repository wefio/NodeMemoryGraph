import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { OpenAIEmbeddingClient } from "../../../src/providers/openai-embedding.ts";
import { withQueryCache } from "../../../src/providers/embedding-providers/query-cache.ts";

import { listenEmbeddingServer, recordEmbeddings } from "../../helpers/embedding-server.ts";

test("OpenAI embedding client preserves server result order", async (t) => {
  const { baseUrl, requests } = await recordEmbeddings(t);
  const client = new OpenAIEmbeddingClient({ baseUrl });
  assert.deepEqual(await client.embed(["first", "second"]), [[0], [1]]);
  assert.equal(requests[0]?.url, "/v1/embeddings");
  assert.equal(requests[0]?.model, "Qwen/Qwen3-Embedding-0.6B");
});

for (const { title, options, query, expected } of [
  {
    title: "Qwen query embedding adds a retrieval instruction",
    options: { queryInstruction: "Retrieve agent memories" },
    query: "What did I choose?",
    expected: "Instruct: Retrieve agent memories\nQuery:What did I choose?",
  },
  {
    title: "English BGE query embedding uses the model's retrieval prefix",
    options: { model: "BAAI/bge-small-en-v1.5", profile: "bge-en" },
    query: "What did Caroline research?",
    expected:
      "Represent this sentence for searching relevant passages: What did Caroline research?",
  },
] as const) {
  test(title, async (t) => {
    const { baseUrl, requests } = await recordEmbeddings(t);
    const client = new OpenAIEmbeddingClient({ baseUrl, ...options });
    await client.embedQueries([query]);
    assert.deepEqual(
      requests.map((r) => r.input),
      [[expected]],
    );
  });
}

test("embedding requests stop at the configured timeout", async (t) => {
  const server = createServer(() => {});
  const baseUrl = await listenEmbeddingServer(t, server);
  const client = new OpenAIEmbeddingClient({ baseUrl, timeoutMs: 20 });
  await assert.rejects(client.embedQueries(["timeout test"]));
});

test("a timeout is not retried, because the caller runs inside an invocation ceiling", async (t) => {
  let attempts = 0;
  const server = createServer((_request, response) => {
    attempts += 1;
    // Slower than the client's budget, then answered so the socket can close.
    setTimeout(() => {
      if (!response.writableEnded) response.end("{}");
    }, 600).unref();
  });
  const baseUrl = await listenEmbeddingServer(t, server);
  const client = new OpenAIEmbeddingClient({ baseUrl, timeoutMs: 100 });
  await assert.rejects(() => client.embed(["slow"]));
  // The retry delays are 150 ms and 500 ms: waiting past both proves none landed.
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal(
    attempts,
    1,
    "a timeout must surface at once: retrying it multiplies the time the invocation spends before it dies",
  );
});

test("a dropped connection is still retried", async (t) => {
  let attempts = 0;
  const server = createServer((request, response) => {
    attempts += 1;
    if (attempts === 1) {
      request.socket.destroy();
      return;
    }
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const payload = JSON.parse(body) as { input: string[] };
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          data: payload.input.map((_text, index) => ({ index, embedding: [index] })),
        }),
      );
    });
  });
  const baseUrl = await listenEmbeddingServer(t, server);
  const client = new OpenAIEmbeddingClient({ baseUrl });
  assert.deepEqual(await client.embed(["first", "second"]), [[0], [1]]);
  assert.equal(attempts, 2, "a reset says nothing about the endpoint being slow");
});

test("embedQueryWithDocuments packs query and documents in one request with distinct templates", async (t) => {
  const { baseUrl, requests } = await recordEmbeddings(t);
  const client = new OpenAIEmbeddingClient({
    baseUrl,
    queryInstruction: "Find memories",
    batchSize: 4,
  });
  const result = await client.embedQueryWithDocuments("my query", [
    "doc A",
    "doc B",
    "doc C",
    "doc D",
  ]);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]?.input, [
    "Instruct: Find memories\nQuery:my query",
    "doc A",
    "doc B",
    "doc C",
  ]);
  assert.deepEqual(result.query, [0]);
  assert.deepEqual(result.documents, [[1], [2], [3]]);
});

test("embedQueryWithDocuments falls back to separate calls when queryBody differs from documentBody", async (t) => {
  const { baseUrl, requests } = await recordEmbeddings(t);
  const client = new OpenAIEmbeddingClient({
    baseUrl,
    profile: "plain",
    queryBody: { input_type: "query" },
    documentBody: { input_type: "passage" },
  });
  const result = await client.embedQueryWithDocuments("my query", ["doc A", "doc B"]);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0]?.input, ["my query"]);
  assert.deepEqual(requests[1]?.input, ["doc A", "doc B"]);
  assert.deepEqual(result.query, [0]);
  assert.deepEqual(result.documents, [[0], [1]]);
});

test("withQueryCache returns cached query without HTTP call for embedQueryWithDocuments", async (t) => {
  const { baseUrl, requests } = await recordEmbeddings(t);
  const cached = withQueryCache(
    new OpenAIEmbeddingClient({ baseUrl, profile: "plain", batchSize: 4 }),
  );
  let cacheHits = 0;
  const options = { onQueryCacheHit: () => cacheHits++ };
  const first = await cached.embedQueryWithDocuments!("cached q", ["doc 1"], options);
  assert.equal(cacheHits, 0);
  assert.equal(requests.length, 1);
  assert.deepEqual(first.query, [0]);
  assert.deepEqual(first.documents, [[1]]);
  const hit = cached.embedQueryWithDocuments!("cached q", ["doc 2"], options);
  assert.equal(cacheHits, 1);
  const second = await hit;
  assert.equal(requests.length, 1);
  assert.deepEqual(second.query, [0]);
  assert.deepEqual(second.documents, []);
});
