import assert from "node:assert/strict";
import { scenario } from "../../helpers/scenario.ts";
import { OpenAIEmbeddingClient } from "../../../src/providers/openai-embedding.ts";

scenario("embedding templates require a placeholder and separate queries from documents", {
  unit() {
    assert.throws(
      () => new OpenAIEmbeddingClient({ queryTemplate: "missing placeholder" }),
      /must include "\{text\}"/,
    );
  },
  async integration(_, t) {
    const { recordEmbeddings } = await import("../../helpers/embedding-server.ts");
    const { baseUrl, requests } = await recordEmbeddings(t);
    const client = new OpenAIEmbeddingClient({
      baseUrl,
      model: "a-model-name-with-no-client-meaning",
      queryTemplate: "Q::{text}",
      documentTemplate: "D::{text}",
    });
    await client.embedQueries(["question"]);
    await client.embedDocuments(["passage"]);
    assert.deepEqual(
      requests.map((r) => r.input),
      [["Q::question"], ["D::passage"]],
    );
  },
  e2e: {
    exempt:
      "Template expansion ends at the provider request body, outside the CLI output contract.",
    evidence:
      "Unit rejects a missing placeholder and the loopback server checks both rendered inputs.",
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
  async integration(model, t) {
    const { recordEmbeddings } = await import("../../helpers/embedding-server.ts");
    const { baseUrl, requests } = await recordEmbeddings(t);
    const client = new OpenAIEmbeddingClient({ baseUrl, model, profile: "bge-en" });
    await client.embedQueries(["query"]);
    assert.deepEqual(
      requests.map((r) => r.model),
      [model],
    );
  },
  e2e: {
    exempt:
      "The two model spellings are observable at index construction and the provider endpoint.",
    evidence: "Unit compares index IDs and the HTTP assertion checks each original spelling.",
  },
});

scenario("embedding index identity includes the preprocessing contract", {
  unit: {
    run() {
      const qwen = new OpenAIEmbeddingClient({ model: "shared-model", profile: "qwen3" });
      const plain = new OpenAIEmbeddingClient({ model: "shared-model", profile: "plain" });
      const repeated = new OpenAIEmbeddingClient({ model: "shared-model", profile: "qwen3" });
      assert.notEqual(qwen.indexId, plain.indexId);
      assert.equal(qwen.indexId, repeated.indexId);
      assert.match(qwen.indexId, /^shared-model@[0-9a-f]{12}$/);
    },
  },
  integration: {
    exempt: "The constructor computes the index ID without storage or network access.",
    evidence: "Unit holds the model fixed and checks that changing the profile changes the ID.",
  },
  e2e: {
    exempt:
      "This identity calculation takes no process or service input beyond the client configuration.",
    evidence:
      "Unit recreates the same profile and checks the exact ID is stable and differs from plain.",
  },
});
