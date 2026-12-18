import assert from "node:assert/strict";
import { createServer } from "node:http";
import { scenario } from "../helpers/scenario.ts";
import { OpenAIEmbeddingClient } from "../../src/providers/openai-embedding.ts";

scenario("embedding templates require a placeholder and separate queries from documents", {
  unit() {
    assert.throws(
      () => new OpenAIEmbeddingClient({ queryTemplate: "missing placeholder" }),
      /must include "\{text\}"/,
    );
  },
  async integration() {
    const received: string[] = [];
    const server = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        const inputs = (JSON.parse(body) as { input: string[] }).input;
        received.push(...inputs);
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({ data: inputs.map((_input, index) => ({ index, embedding: [index] })) }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const client = new OpenAIEmbeddingClient({
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        model: "a-model-name-with-no-client-meaning",
        queryTemplate: "Q::{text}",
        documentTemplate: "D::{text}",
      });
      await client.embedQueries(["question"]);
      await client.embedDocuments(["passage"]);
      assert.deepEqual(received, ["Q::question", "D::passage"]);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  },
});

scenario("BGE index identity is normalized while HTTP preserves the configured model", {
  cases: ["BAAI/bge-small-en-v1.5", "bge-small-en-v1.5"],
  unit(model) {
    const prefixed = new OpenAIEmbeddingClient({
      model,
      profile: "bge-en",
    });
    const bare = new OpenAIEmbeddingClient({ model: "bge-small-en-v1.5", profile: "bge-en" });
    // Same model, two spellings → same normalized identity (one embedding index).
    assert.equal(prefixed.indexId, bare.indexId);
    assert.equal(prefixed.model, "bge-small-en-v1.5");
    assert.equal(bare.model, "bge-small-en-v1.5");
    assert.match(prefixed.indexId, /^bge-small-en-v1\.5@[0-9a-f]{12}$/);
  },
  async integration(model) {
    let sentModel = "";
    const server = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        sentModel = (JSON.parse(body) as { model: string }).model;
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ data: [{ index: 0, embedding: [1] }] }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const client = new OpenAIEmbeddingClient({
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        model,
        profile: "bge-en",
      });
      await client.embedQueries(["query"]);
      // Normalization only affects the index identity; the endpoint still
      // receives the exact configured model name.
      assert.equal(sentModel, model);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  },
});

scenario("embedding index identity includes the preprocessing contract", {
  unit() {
    const qwen = new OpenAIEmbeddingClient({ model: "shared-model", profile: "qwen3" });
    const plain = new OpenAIEmbeddingClient({ model: "shared-model", profile: "plain" });
    const repeated = new OpenAIEmbeddingClient({ model: "shared-model", profile: "qwen3" });
    assert.notEqual(qwen.indexId, plain.indexId);
    assert.equal(qwen.indexId, repeated.indexId);
    assert.match(qwen.indexId, /^shared-model@[0-9a-f]{12}$/);
  },
});
