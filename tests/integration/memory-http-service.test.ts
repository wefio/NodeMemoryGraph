import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { EmbeddingClient } from "../../src/providers/embedding-provider.ts";
import { MemoryEngine } from "../../src/engine/engine.ts";
import { openMemoryBackend } from "../../src/backends/open.ts";
import { OpenAIEmbeddingClient } from "../../src/providers/openai-embedding.ts";
import { sourceHttpMessageId } from "../../src/host/http/memory-http-protocol.ts";
import { HttpMemoryService } from "../../src/host/http/memory-http-service.ts";
import { emitText } from "../../src/surface/emitters/text/index.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";

function createStubEmbeddingClient(): EmbeddingClient {
  const vectorFor = (text: string): number[] => {
    if (/\bquartz\b/iu.test(text) && !/\b(?:earlier|later|detail|unrelated)\b/iu.test(text)) {
      return [1, 0];
    }
    if (/\b(?:earlier|later|unrelated)\b/iu.test(text)) return [0, 1];
    return [0.8, 0.6];
  };
  return {
    indexId: "stub-v1",
    model: "stub-embed",
    profile: "default",
    async embed(inputs) {
      return inputs.map(vectorFor);
    },
    async embedDocuments(inputs) {
      return inputs.map(vectorFor);
    },
    async embedQueries(inputs) {
      return inputs.map(vectorFor);
    },
  };
}

test("HTTP statement admission selects before assembly and enforces the rendered ceiling", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-http-statement-admission-"));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(directory, "memory.sqlite"),
    namespace: "http:admission",
  });
  t.after(async () => {
    await backend.close();
    removeTempDirectory(directory);
  });
  const engine = new MemoryEngine(backend, () => "2026-11-22T00:00:00.000Z");
  const service = new HttpMemoryService(engine, createStubEmbeddingClient(), {
    allowBackfill: false,
  });
  for (const [session, content] of [
    ["shipping", "Quartz shipment " + "details ".repeat(140)],
    ["inventory", "Quartz inventory: 12 blue tags."],
    ["returns", "Quartz return window: two weeks."],
  ] as const) {
    await service.rememberBatch("admission", session, "fixture-" + session, [
      { role: "user", content, source_message_id: sourceHttpMessageId(session, 0) },
    ]);
  }
  const budget = { maxCharacters: 450 };
  const statement = await service.searchSingleClause("Quartz", 20, {
    lengthExponent: 0.75,
    budget,
  });
  const rendered = await service.searchSingleClause("Quartz", 20, {
    lengthExponent: 0.75,
    budgetAdmission: "rendered",
    budget,
  });
  assert.ok(statement.raw.results.length > 0);
  assert.ok(statement.raw.results.length < rendered.raw.results.length);
  assert.ok(
    statement.raw.results.every(({ memory }) => memory.statement.length <= budget.maxCharacters),
  );
  assert.ok(emitText(statement.frame).length <= budget.maxCharacters);
});

test("HttpMemoryService retrieves cross-chunk session neighbors in hybrid mode without score inversion", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-http-service-neighbors-"));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(directory, "memory.sqlite"),
    namespace: "http:u1",
  });
  t.after(async () => {
    await backend.close();
    removeTempDirectory(directory);
  });

  const engine = new MemoryEngine(backend, () => "2026-11-22T00:00:00.000Z");
  const client = createStubEmbeddingClient();
  const hybrid = new HttpMemoryService(engine, client);

  await hybrid.rememberBatch("u1", "sample:0", "req-chunk-0", [
    {
      role: "user",
      content: "Quartz earlier context " + "filler ".repeat(70),
      source_message_id: sourceHttpMessageId("hash0", 0),
    },
  ]);
  await hybrid.rememberBatch("u1", "sample:other", "req-other", [
    {
      role: "user",
      content: "Quartz unrelated session " + "filler ".repeat(70),
      source_message_id: sourceHttpMessageId("hashother", 0),
    },
  ]);
  await hybrid.rememberBatch("u1", "sample:0", "req-chunk-1", [
    {
      role: "user",
      content: "Quartz",
      source_message_id: sourceHttpMessageId("hash1", 0),
    },
  ]);
  await hybrid.rememberBatch("u1", "sample:0", "req-chunk-2", [
    {
      role: "user",
      content: "Quartz later followup " + "filler ".repeat(70),
      source_message_id: sourceHttpMessageId("hash2", 0),
    },
  ]);
  await hybrid.rememberBatch(
    "u1",
    "sample:details",
    "req-details",
    Array.from({ length: 21 }, (_, index) => ({
      role: "user" as const,
      content: `Quartz detail number ${index}`,
      source_message_id: sourceHttpMessageId("hashdetails", index),
    })),
  );

  // Hybrid search at limit >= 10 pulls the matching previous/next chunks to the tail.
  const expanded = await hybrid.search(["quartz"], 10);
  assert.equal(expanded.retrievalMode, "records");
  assert.equal(expanded.memories.length, 10);
  assert.ok(
    expanded.memories.slice(0, 2).some((row) => row.raw_content === "Quartz"),
    "expected exact Quartz match in top head results",
  );

  const tailContents = expanded.memories.slice(8).map((row) => row.raw_content);
  assert.ok(
    tailContents.some((text) => text.startsWith("Quartz earlier context")),
    "expected previous chunk turn in tail neighbors",
  );
  assert.ok(
    tailContents.some((text) => text.startsWith("Quartz later followup")),
    "expected next chunk turn in tail neighbors",
  );
  assert.ok(
    !expanded.memories.some((row) => row.raw_content.startsWith("Quartz unrelated session")),
    "different session_id should never be pulled as adjacent source",
  );
  for (let i = 0; i < expanded.memories.length - 1; i += 1) {
    assert.ok(
      expanded.memories[i]!.score >= expanded.memories[i + 1]!.score,
      `expected monotonic score at index ${i}: ${expanded.memories[i]!.score} < ${expanded.memories[i + 1]!.score}`,
    );
  }

  // Hybrid search below limit 10 keeps the existing limit >= 10 gate.
  const smallPage = await hybrid.search(["quartz"], 5);
  assert.equal(smallPage.memories.length, 5);
  assert.ok(
    !smallPage.memories.some((row) => row.raw_content.startsWith("Quartz earlier context")),
  );
  assert.ok(!smallPage.memories.some((row) => row.raw_content.startsWith("Quartz later followup")));

  // Lexical-only service shares the unified session-neighbor rerank pipeline.
  const lexical = new HttpMemoryService(engine);
  const lexicalPage = await lexical.search(["quartz"], 10);
  assert.equal(lexicalPage.retrievalMode, "lexical");
  assert.equal(lexicalPage.memories.length, 10);
  assert.ok(
    lexicalPage.memories.some((row) => row.raw_content.startsWith("Quartz later followup")),
    "expected next chunk turn in unified lexical mode",
  );
  assert.ok(
    !lexicalPage.memories.some((row) => row.raw_content.startsWith("Quartz unrelated session")),
    "different session_id should never be pulled as adjacent source",
  );
  for (let i = 0; i < lexicalPage.memories.length - 1; i += 1) {
    assert.ok(
      lexicalPage.memories[i]!.score >= lexicalPage.memories[i + 1]!.score,
      `expected monotonic lexical score at index ${i}: ${lexicalPage.memories[i]!.score} < ${lexicalPage.memories[i + 1]!.score}`,
    );
  }
});

test("HttpMemoryService surfaces due-today commitments at the tail only when now is supplied", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-http-service-due-today-"));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(directory, "memory.sqlite"),
    namespace: "http:u-due",
  });
  t.after(async () => {
    await backend.close();
    removeTempDirectory(directory);
  });

  const engine = new MemoryEngine(backend, () => "2026-10-06T00:00:00.000Z");
  const service = new HttpMemoryService(engine);
  await service.rememberBatch("u-due", "sample:0", "req-due-1", [
    {
      role: "user",
      content: "约好下周二去老周修车摊换黄铜车铃",
      chat_time: "2026-10-03T10:00:00+08:00",
      source_message_id: sourceHttpMessageId("due1", 0),
    },
    {
      role: "user",
      content: "阳台地上昨夜下雨有点湿",
      chat_time: "2026-10-06T07:30:00+08:00",
      source_message_id: sourceHttpMessageId("due2", 1),
    },
  ]);

  const withNow = await service.search(["阳台下雨有点湿"], 10, [], undefined, {
    now: "2026-10-06T08:00:00+08:00",
  });
  assert.equal(withNow.memories[0]?.raw_content, "阳台地上昨夜下雨有点湿");
  assert.ok(withNow.memories.some((row) => row.raw_content.includes("换黄铜车铃")));
  assert.ok(withNow.memories[0]!.score >= withNow.memories[1]!.score);

  const withoutNow = await service.search(["阳台下雨有点湿"], 10);
  assert.ok(!withoutNow.memories.some((row) => row.raw_content.includes("换黄铜车铃")));
});

test("HttpMemoryService respects default, explicit, and env-configured backfill limits", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-http-service-backfill-"));
  const backends: Array<Awaited<ReturnType<typeof openMemoryBackend>>> = [];
  t.after(async () => {
    for (const backend of backends) await backend.close();
    removeTempDirectory(directory);
  });

  const makeBatch = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, index) => ({
      role: "user" as const,
      content: `${prefix} memory item ${index}`,
      source_message_id: sourceHttpMessageId(prefix, index),
    }));

  const savedEnv = process.env.NMG_EMBED_BACKFILL_LIMIT;
  delete process.env.NMG_EMBED_BACKFILL_LIMIT;
  try {
    const defaultBackend = await openMemoryBackend({
      kind: "sqlite",
      path: join(directory, "default.sqlite"),
      namespace: "http:default",
    });
    backends.push(defaultBackend);
    const defaultService = new HttpMemoryService(
      new MemoryEngine(defaultBackend),
      createStubEmbeddingClient(),
    );
    await defaultService.rememberBatch("u-default", "s0", "req-default", makeBatch("def", 40));
    assert.deepEqual(defaultBackend.vectorIndex!.stats("stub-v1"), { indexed: 32, pending: 8 });

    const explicitBackend = await openMemoryBackend({
      kind: "sqlite",
      path: join(directory, "explicit.sqlite"),
      namespace: "http:explicit",
    });
    backends.push(explicitBackend);
    const explicitService = new HttpMemoryService(
      new MemoryEngine(explicitBackend),
      createStubEmbeddingClient(),
      { backfillLimit: 128 },
    );
    await explicitService.rememberBatch("u-explicit", "s0", "req-explicit", makeBatch("exp", 64));
    assert.deepEqual(explicitBackend.vectorIndex!.stats("stub-v1"), { indexed: 64, pending: 0 });

    process.env.NMG_EMBED_BACKFILL_LIMIT = "64";
    const envBackend = await openMemoryBackend({
      kind: "sqlite",
      path: join(directory, "env.sqlite"),
      namespace: "http:env",
    });
    backends.push(envBackend);
    const envService = new HttpMemoryService(
      new MemoryEngine(envBackend),
      createStubEmbeddingClient(),
    );
    await envService.rememberBatch("u-env", "s0", "req-env", makeBatch("env", 50));
    assert.deepEqual(envBackend.vectorIndex!.stats("stub-v1"), { indexed: 50, pending: 0 });
  } finally {
    if (savedEnv === undefined) delete process.env.NMG_EMBED_BACKFILL_LIMIT;
    else process.env.NMG_EMBED_BACKFILL_LIMIT = savedEnv;
  }
});

test("HTTP backfill splits expanded windows at the BGE server cap and retains the learned cap", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-http-embedding-cap-"));
  const path = join(directory, "memory.sqlite");
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path,
    namespace: "http:cap",
    vectorOptions: { storageMode: "fp32" },
  });
  const previous = process.env.NMG_EMBED_CHUNK_CHARS;
  process.env.NMG_EMBED_CHUNK_CHARS = "256";
  t.after(async () => {
    if (previous === undefined) delete process.env.NMG_EMBED_CHUNK_CHARS;
    else process.env.NMG_EMBED_CHUNK_CHARS = previous;
    await backend.close();
    removeTempDirectory(directory);
  });
  const requests: string[][] = [];
  const cap = 4;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const { input } = JSON.parse(String(init.body)) as { input: string[] };
    requests.push(input);
    if (input.length > cap) {
      return Response.json(
        { detail: `one request may contain at most ${cap} strings` },
        { status: 400 },
      );
    }
    return Response.json({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) });
  });
  const client = new OpenAIEmbeddingClient({
    model: "bge-fixture",
    profile: "plain",
    batchSize: 64,
  });
  const engine = new MemoryEngine(backend);
  const writer = new HttpMemoryService(engine);
  const search = new HttpMemoryService(engine, client, { backfillLimit: 2 });
  const ingest = async (request: string) => {
    await writer.rememberBatch(
      "cap",
      "session",
      request,
      Array.from({ length: 2 }, (_, index) => ({
        role: "user",
        content: Array.from(
          { length: 25 },
          (_, line) =>
            `${request} record ${index} includes a separate quartz observation number ${line}.`,
        ).join(" "),
        source_message_id: sourceHttpMessageId(request, index),
      })),
    );
    const pending = backend.vectorIndex!.pending(client.indexId, 2);
    assert.equal(pending.filter(({ chunkIndex }) => chunkIndex === undefined).length, 2);
    assert.ok(new Set(pending.map(({ text }) => text)).size > cap);
    assert.equal((await search.searchSingleClause("quartz", 2)).raw.retrieval?.mode, "hybrid");
    return pending.filter(({ chunkIndex }) => chunkIndex !== undefined).length;
  };
  const chunksFirst = await ingest("first");
  assert.ok(requests[0]!.length > cap);
  assert.ok(requests.slice(1).every((batch) => batch.length <= cap));
  const afterFirst = requests.length;
  const chunksNext = await ingest("second");
  assert.ok(requests.slice(afterFirst).every((batch) => batch.length <= cap));
  assert.deepEqual(backend.vectorIndex!.stats(client.indexId), { indexed: 4, pending: 0 });
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM nmg_memory_vector_chunks").get()!.n,
      chunksFirst + chunksNext,
    );
  } finally {
    db.close();
  }
});
