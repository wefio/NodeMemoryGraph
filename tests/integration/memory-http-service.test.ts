import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { EmbeddingClient } from "../../src/providers/embedding-provider.ts";
import { withQueryCache } from "../../src/providers/embedding-providers/query-cache.ts";
import { estimateEmbeddingTokens } from "../../src/providers/embedding-model-cards.ts";
import { MemoryEngine } from "../../src/engine/engine.ts";
import { openMemoryBackend } from "../../src/backends/open.ts";
import { OpenAIEmbeddingClient } from "../../src/providers/openai-embedding.ts";
import { sourceHttpMessageId } from "../../src/host/http/memory-http-protocol.ts";
import { HttpMemoryService } from "../../src/host/http/memory-http-service.ts";
import { emitJson } from "../../src/surface/emitters/json.ts";
import { emitText } from "../../src/surface/emitters/text/index.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";
import { latch } from "../helpers/latch.ts";
import { observeLexicalScans, setupProgressive } from "../helpers/sqlite-vector-fixture.ts";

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

test("HTTP overlaps an 80 ms query embedding with a single progressive FTS pass and skips precompute on cache hits", async (t) => {
  const { backend, clock, engine } = setupProgressive(t);
  const serialEngine = new MemoryEngine(backend, clock);
  serialEngine.precomputeProgressiveLexical = async () => undefined;
  const stub = createStubEmbeddingClient();
  await engine.rememberMany([{ statement: "quartz crystal" }, { statement: "ordinary granite" }]);
  const docs = backend.vectorIndex.pending(stub.indexId, 8);
  backend.vectorIndex.save(stub.indexId, docs, await stub.embedDocuments(docs.map((d) => d.text)));
  await engine.search(
    "quartz",
    { limit: 2 },
    { indexId: stub.indexId, vector: [1, 0], mode: "hybrid" },
  );

  const events: string[] = [];
  const client = () =>
    withQueryCache({
      ...stub,
      async embedQueries(inputs) {
        // Transport admission can defer socket dispatch until the next event-loop turn.
        await sleep(0);
        events.push("dispatch");
        await sleep(80);
        events.push("response");
        return stub.embedQueries(inputs);
      },
    });
  const delay = new Int32Array(new SharedArrayBuffer(4));
  observeLexicalScans(t, () => {
    events.push("fts");
    // Model a synchronous SQLite cursor on a large corpus, with real FTS5 underneath.
    Atomics.wait(delay, 0, 0, 35);
  });
  const precompute = t.mock.method(engine, "precomputeProgressiveLexical");
  const cache = client();
  const service = new HttpMemoryService(engine, cache);
  const serial = new HttpMemoryService(serialEngine, client());
  const start = performance.now();
  const control = await serial.searchFeature("quartz", 2);
  const serialMs = performance.now() - start;
  assert.deepEqual(events.splice(0), ["dispatch", "response", "fts"]);
  const cold = performance.now();
  const result = await service.searchFeature("quartz", 2);
  const overlapMs = performance.now() - cold;
  assert.deepEqual(events.splice(0), ["dispatch", "fts", "response"]);
  assert.equal(result.retrieval?.mode, "hybrid");
  assert.deepEqual(result.results, control.results);
  assert.ok(overlapMs < serialMs, `overlapped ${overlapMs} ms, serial ${serialMs} ms`);
  const opened = t.mock.method(backend, "openRead");
  await service.searchFeature("quartz", 2);
  assert.deepEqual(events, ["fts"]);
  assert.equal(opened.mock.callCount(), 1);
  assert.equal(precompute.mock.callCount(), 1);
  assert.equal(cache.queryCacheSnapshot!().hits, 1);
  assert.equal(cache.queryCacheSnapshot!().misses, 1);
});

test("HTTP query and document embedding uses the same cache decision for lexical overlap", async (t) => {
  const { engine } = setupProgressive(t);
  const stub = createStubEmbeddingClient();
  const client = withQueryCache({
    ...stub,
    async embedQueryWithDocuments(query, documents) {
      await sleep(15);
      return {
        query: (await stub.embedQueries([query]))[0]!,
        documents: await stub.embedDocuments([...documents]),
      };
    },
  });
  const service = new HttpMemoryService(engine, client, {
    asyncBackfill: true,
    allowBackfill: false,
  });
  const precompute = t.mock.method(engine, "precomputeProgressiveLexical");
  let scans = 0;
  observeLexicalScans(t, () => scans++);
  await engine.remember({ statement: "quartz storage" });
  assert.equal((await service.searchFeature("quartz", 5)).retrieval?.mode, "hybrid");
  assert.equal(precompute.mock.callCount(), 1);
  assert.equal(scans, 1, "publishing the first vectors does not invalidate lexical scores");
  await engine.remember({ statement: "quartz inventory" });
  await service.searchFeature("quartz", 5);
  assert.equal(client.queryCacheSnapshot!().hits, 1);
  assert.equal(precompute.mock.callCount(), 1);
  assert.equal(scans, 2);
});

test("HTTP reads writes made during embedding and keeps hybrid retrieval on a speculative error", async (t) => {
  const { engine, backend } = setupProgressive(t);
  const stub = createStubEmbeddingClient();
  await engine.remember({ statement: "quartz crystal" });
  backend.vectorIndex.save(stub.indexId, backend.vectorIndex.pending(stub.indexId, 8), [[1, 0]]);
  const ready = latch();
  const precompute = engine.precomputeProgressiveLexical.bind(engine);
  t.mock.method(
    engine,
    "precomputeProgressiveLexical",
    async (...args: Parameters<typeof precompute>) => {
      const handle = await precompute(...args);
      ready.resolve();
      return handle;
    },
  );
  const service = new HttpMemoryService(engine, {
    ...stub,
    async embedQueries(inputs) {
      await ready.promise;
      await engine.remember({ statement: "quartz inventory" });
      return stub.embedQueries(inputs);
    },
  });
  let scans = 0;
  observeLexicalScans(t, () => scans++);
  const fresh = await service.searchFeature("quartz", 5);
  assert.equal(scans, 2);
  assert.ok(fresh.results.some(({ memory }) => memory.statement === "quartz inventory"));

  const failed = t.mock.method(backend, "precomputeProgressiveLexical", () => {
    throw new Error("speculative read unavailable");
  });
  const fallback = new HttpMemoryService(engine, {
    ...stub,
    async embedQueries(inputs) {
      await sleep(15);
      return stub.embedQueries(inputs);
    },
  });
  const retried = await fallback.searchFeature("quartz", 5);
  assert.equal(failed.mock.callCount(), 1);
  assert.equal(scans, 3);
  assert.equal(retried.retrieval?.mode, "hybrid");
  assert.ok(retried.results.some(({ memory }) => memory.statement === "quartz inventory"));
});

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

test("HTTP single-clause search hides ref keys by default and supports shortReferences opt-in", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-http-short-refs-"));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(directory, "memory.sqlite"),
    namespace: "http:short-refs",
  });
  t.after(async () => {
    await backend.close();
    removeTempDirectory(directory);
  });
  const service = new HttpMemoryService(new MemoryEngine(backend));
  await service.rememberBatch("u1", "s1", "req-short-refs", [
    {
      role: "user",
      content: "Cobalt storage keeps snapshot indexes compact.",
      source_message_id: sourceHttpMessageId("short-ref", 0),
    },
  ]);

  const defaultResult = await service.searchSingleClause("Cobalt storage", 5);
  const defaultRows = emitJson(defaultResult.frame).filter(
    (row) => row.kind === "search_candidate",
  );
  const defaultText = emitText(defaultResult.frame);
  assert.equal(defaultRows.length, 1);
  assert.equal(defaultRows[0]!.refKey, undefined);
  assert.ok(!defaultText.includes("`ref:"));
  assert.ok(!defaultText.includes(defaultRows[0]!.id));
  assert.ok(!defaultText.includes("activeGraphId="));

  const enabled = await service.searchSingleClause("Cobalt storage", 5, {
    shortReferences: true,
  });
  const enabledRows = emitJson(enabled.frame).filter((row) => row.kind === "search_candidate");
  const enabledText = emitText(enabled.frame);
  assert.equal(enabledRows.length, 1);
  assert.equal(enabledRows[0]!.id, defaultRows[0]!.id);
  assert.ok(enabledRows[0]!.refKey?.startsWith("ref:"));
  assert.ok(enabledText.includes(`\`${enabledRows[0]!.refKey}\``));
  assert.ok(!enabledText.includes(enabledRows[0]!.id));
  assert.ok(!enabledText.includes("activeGraphId="));
});

test("HTTP stablePromptPrefix keeps earlier rendered lines identical across Dynamic Update turns", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-http-stable-prefix-"));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(directory, "memory.sqlite"),
    namespace: "http:stable-prefix",
  });
  t.after(async () => {
    await backend.close();
    removeTempDirectory(directory);
  });
  const service = new HttpMemoryService(new MemoryEngine(backend));
  const statementA =
    "Cobalt office record alpha " +
    "baseline background notes ".repeat(12) +
    "relocated to Building North with badge 104.";
  await service.rememberBatch("u1", "s1", "req-a", [
    {
      role: "user",
      content: statementA,
      chat_time: "2026-11-01T10:00:00.000Z",
      source_message_id: sourceHttpMessageId("dynamic-a", 0),
    },
  ]);

  const first = await service.searchSingleClause("Cobalt office badge", 5, {
    stablePromptPrefix: true,
    budget: { maxCharacters: 4000, previewCodePoints: 160 },
  });
  const firstText = emitText(first.frame);
  const firstRows = emitJson(first.frame).filter((row) => row.kind === "search_candidate");
  assert.equal(firstRows.length, 1);
  assert.ok(firstRows[0]!.relativeScore !== undefined);
  assert.doesNotMatch(firstText, /\brel=/u);

  const statementAPrime =
    "Cobalt office update: moved from Building North to Building West with badge 209.";
  await service.rememberBatch("u1", "s2", "req-a-prime", [
    {
      role: "user",
      content: statementAPrime,
      chat_time: "2026-11-02T10:00:00.000Z",
      source_message_id: sourceHttpMessageId("dynamic-a-prime", 0),
    },
  ]);

  const second = await service.searchSingleClause("Cobalt Building West relocated 104", 5, {
    stablePromptPrefix: true,
    budget: { maxCharacters: 4000, previewCodePoints: 160 },
  });
  const secondText = emitText(second.frame);
  const secondRows = emitJson(second.frame).filter((row) => row.kind === "search_candidate");
  assert.equal(secondRows.length, 2);
  assert.equal(secondRows[0]!.id, firstRows[0]!.id);
  assert.ok(secondRows[0]!.relativeScore !== undefined);
  assert.doesNotMatch(secondText, /\brel=/u);

  const firstLineA = firstText.split("\n").find((line) => line.startsWith("- "));
  const secondLines = secondText.split("\n").filter((line) => line.startsWith("- "));
  assert.ok(firstLineA);
  assert.equal(secondLines[0], firstLineA);
  assert.ok(secondLines[1]?.includes("Building West"));

  assert.ok(firstText.startsWith("query=Cobalt office badge\n"));
  assert.ok(secondText.startsWith("query=Cobalt Building West relocated 104\n"));

  const sameQueryAfter = await service.searchSingleClause("Cobalt office badge", 5, {
    stablePromptPrefix: true,
    budget: { maxCharacters: 4000, previewCodePoints: 160 },
  });
  const sameQueryAfterText = emitText(sameQueryAfter.frame);
  assert.ok(sameQueryAfterText.startsWith(firstText + "\n"));
});

test("HTTP cold namespace stays hybrid via foreground OFDMA piggyback and large backlog skips wait", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-http-ofdma-piggyback-"));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(directory, "memory.sqlite"),
    namespace: "http:ofdma",
  });
  t.after(async () => {
    await backend.close();
    removeTempDirectory(directory);
  });

  const combinedCalls: Array<{ query: string; docs: string[] }> = [];
  const docCalls: string[][] = [];
  let releaseBackground!: () => void;
  const backgroundGate = new Promise<void>((resolve) => {
    releaseBackground = resolve;
  });
  let blockBackground = true;
  const client: EmbeddingClient = {
    indexId: "ofdma-v1",
    model: "ofdma-embed",
    profile: "plain",
    batchSize: 4,
    async embed(inputs) {
      return inputs.map(() => [1, 0]);
    },
    async embedDocuments(inputs) {
      docCalls.push(inputs);
      if (blockBackground) await backgroundGate;
      return inputs.map(() => [1, 0]);
    },
    async embedQueries(inputs) {
      return inputs.map(() => [1, 0]);
    },
    async embedQueryWithDocuments(query, docs) {
      combinedCalls.push({ query, docs: [...docs] });
      return { query: [1, 0], documents: docs.map(() => [1, 0]) };
    },
  };

  const engine = new MemoryEngine(backend);
  const writer = new HttpMemoryService(engine);
  await writer.rememberBatch(
    "u1",
    "s1",
    "req-cold",
    Array.from({ length: 8 }, (_, index) => ({
      role: "user" as const,
      content: `Cobalt memo ${index} about OFDMA piggybacking`,
      source_message_id: sourceHttpMessageId("ofdma", index),
    })),
  );
  assert.deepEqual(backend.vectorIndex!.stats(client.indexId), { indexed: 0, pending: 8 });

  const service = new HttpMemoryService(engine, client, {
    asyncBackfill: true,
    searchBackfillWaitMs: 500,
  });
  t.after(async () => {
    blockBackground = false;
    releaseBackground();
    await service.close();
  });

  // Cold 0-vector namespace: must return hybrid immediately via one foreground OFDMA batch
  // without stalling for searchBackfillWaitMs (500ms).
  const t0 = performance.now();
  const cold = await service.searchSingleClause("Cobalt memo", 5);
  const coldMs = performance.now() - t0;
  assert.equal(cold.raw.retrieval?.mode, "hybrid");
  assert.ok(coldMs < 350, `expected fast foreground OFDMA seed, got ${coldMs.toFixed(1)}ms`);
  assert.equal(combinedCalls.length, 1);
  assert.equal(combinedCalls[0]!.docs.length, 3);
  assert.equal(backend.vectorIndex!.stats(client.indexId).indexed, 3);

  // Already indexed with pending (5) > batchSize (4): skips searchBackfillWaitMs and does not
  // duplicate-embed docs currently held in-flight by the background backfill.
  const t1 = performance.now();
  const warmLarge = await service.searchSingleClause("Cobalt memo", 5);
  const warmLargeMs = performance.now() - t1;
  assert.equal(warmLarge.raw.retrieval?.mode, "hybrid");
  assert.ok(warmLargeMs < 350, `expected 0ms backlog wait, got ${warmLargeMs.toFixed(1)}ms`);
  assert.equal(combinedCalls.length, 2);
  assert.equal(combinedCalls[1]!.docs.length, 0);

  // Release background to finish the 5 in-flight docs, then add 2 more so pending <= batchSize.
  blockBackground = false;
  releaseBackground();
  await service.scheduleBackfill();
  assert.deepEqual(backend.vectorIndex!.stats(client.indexId), { indexed: 8, pending: 0 });
  assert.ok(docCalls.length >= 1);

  await writer.rememberBatch(
    "u1",
    "s1",
    "req-small",
    Array.from({ length: 2 }, (_, index) => ({
      role: "user" as const,
      content: `Cobalt follow-up ${index} for bounded wait`,
      source_message_id: sourceHttpMessageId("ofdma-small", index),
    })),
  );
  blockBackground = true;
  let releaseSecond!: () => void;
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  client.embedDocuments = async (inputs) => {
    docCalls.push(inputs);
    if (blockBackground) await secondGate;
    return inputs.map(() => [1, 0]);
  };
  t.after(() => {
    blockBackground = false;
    releaseSecond();
  });

  // Now pending (2) <= batchSize (4): search waits boundedly up to searchBackfillWaitMs.
  assert.equal(backend.vectorIndex!.stats(client.indexId).pending, 2);
  const t2 = performance.now();
  const warmSmall = await service.searchSingleClause("Cobalt memo", 5);
  const warmSmallMs = performance.now() - t2;
  assert.equal(warmSmall.raw.retrieval?.mode, "hybrid");
  assert.ok(
    warmSmallMs >= 400,
    `expected bounded wait for small pending batch, got ${warmSmallMs.toFixed(1)}ms`,
  );

  blockBackground = false;
  releaseSecond();
  await service.scheduleBackfill();
  assert.deepEqual(backend.vectorIndex!.stats(client.indexId), { indexed: 10, pending: 0 });
});

test("HTTP cold QueryCache hit respects preselected 600-token seed budget instead of full batchSize", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-http-cached-seed-"));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(directory, "memory.sqlite"),
    namespace: "http:cached-seed",
  });
  t.after(async () => {
    await backend.close();
    removeTempDirectory(directory);
  });

  const seededDocTokens: number[] = [];
  const client: EmbeddingClient = {
    indexId: "test-cached-seed-v1",
    model: "test-cached-seed",
    profile: "plain",
    batchSize: 10,
    embed: async (texts) => texts.map(() => [1, 0]),
    embedQueries: async (texts) => texts.map(() => [1, 0]),
    embedDocuments: async (texts) => {
      seededDocTokens.push(estimateEmbeddingTokens(texts));
      return texts.map(() => [1, 0]);
    },
    embedQueryWithDocuments: async () => ({
      // Simulate QueryCache hit: query vector returned with empty document vectors.
      query: [1, 0],
      documents: [],
    }),
  };

  const engine = new MemoryEngine(backend);
  // Ten 500-token records would cost 5,000 tokens if a cache hit widened the seed.
  await new HttpMemoryService(engine).rememberBatch(
    "u1",
    "s1",
    "req-long",
    Array.from({ length: 10 }, (_, index) => ({
      role: "user" as const,
      content: (`long document ${index} ` + "cobalt memory token ".repeat(90)).slice(0, 1100),
      source_message_id: sourceHttpMessageId("cached-seed", index),
    })),
  );

  const coldService = new HttpMemoryService(engine, client, {
    allowBackfill: false,
    asyncBackfill: true,
    searchBackfillWaitMs: 0,
  });
  t.after(async () => {
    await coldService.close();
  });
  const res = await coldService.searchSingleClause("cobalt memory", 5);
  assert.equal(res.raw.retrieval?.mode, "hybrid");
  assert.deepEqual(seededDocTokens, [500]);
});

test("HTTP cold foreground leaves an oversized document to the background owner", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-http-over-budget-"));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(directory, "memory.sqlite"),
    namespace: "http:oversized",
  });
  const engine = new MemoryEngine(backend);
  const client = createStubEmbeddingClient();
  const foreground: string[] = [];
  const background: string[] = [];
  client.embedQueryWithDocuments = async (_query, docs) => {
    foreground.push(...docs);
    return { query: [1, 0], documents: docs.map(() => [1, 0]) };
  };
  client.embedDocuments = async (docs) => {
    background.push(...docs);
    await sleep(20);
    return client.embed(docs);
  };
  const service = new HttpMemoryService(engine, client, {
    asyncBackfill: true,
    searchBackfillWaitMs: 0,
  });
  t.after(async () => {
    await service.close();
    removeTempDirectory(directory);
  });
  const content = "cobalt ".repeat(200).slice(0, 1322);
  assert.equal(estimateEmbeddingTokens([content]), 601);
  await new HttpMemoryService(engine).rememberBatch("u", "s", "oversized", [
    {
      role: "user",
      content,
      source_message_id: sourceHttpMessageId("oversized", 1),
    },
  ]);
  const result = await service.searchSingleClause("cobalt", 5);
  assert.equal(result.raw.retrieval?.mode, "hybrid");
  assert.deepEqual(foreground, []);
  assert.deepEqual(background, [content]);
});

test("HTTP async backfill retries timeouts, throttling, server and network errors until empty", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-http-retry-"));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(directory, "memory.sqlite"),
    namespace: "http:retry",
  });
  const errors = [
    new DOMException("provider took too long", "TimeoutError"),
    Object.assign(new Error("HTTP 429 throttled"), { status: 429 }),
    Object.assign(new Error("HTTP 503 unavailable"), { statusCode: 503 }),
    new TypeError("fetch failed"),
  ];
  const attempts: number[] = [];
  const seen: (string | null)[] = [];
  let credits = 0;
  const client = createStubEmbeddingClient();
  client.embedDocuments = async (texts) => {
    seen.push(service.backfillStatus);
    attempts.push(performance.now());
    const error = errors.shift();
    if (error) throw error;
    return client.embed(texts);
  };
  const service = new HttpMemoryService(new MemoryEngine(backend), client, {
    asyncBackfill: true,
    backfillLimit: 2,
    onVectorsEmbedded: (count) => {
      credits += count;
    },
  });
  t.after(async () => {
    await service.close();
    removeTempDirectory(directory);
  });
  await service.rememberBatch(
    "u",
    "s",
    "retry",
    Array.from({ length: 5 }, (_, i) => ({
      role: "user" as const,
      content: `cobalt document ${i}`,
      source_message_id: sourceHttpMessageId("retry", i),
    })),
  );
  await service.scheduleBackfill();
  assert.deepEqual(backend.vectorIndex!.stats(client.indexId), { indexed: 5, pending: 0 });
  assert.equal(credits, 5);
  assert.equal(attempts.length, 7);
  assert.match(seen[1] ?? "", /TimeoutError: provider took too long/u);
  assert.match(seen[2] ?? "", /Error: HTTP 429/u);
  assert.match(seen[3] ?? "", /Error: HTTP 503/u);
  assert.match(seen[4] ?? "", /TypeError: fetch failed/u);
  const delays = attempts.slice(1, 5).map((at, i) => at - attempts[i]!);
  t.diagnostic(`backfill retry intervals (ms): ${delays.map(Math.round).join(", ")}`);
  assert.ok(delays[0]! >= 20 && delays[3]! > delays[0]! * 2, JSON.stringify(delays));
  assert.equal(service.backfillStatus, null);
});

test("HTTP close interrupts async backoff without waiting on an unavailable provider", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-http-close-"));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(directory, "memory.sqlite"),
    namespace: "http:close",
  });
  const failed = latch();
  const client = createStubEmbeddingClient();
  let attempts = 0;
  client.embedDocuments = async () => {
    attempts++;
    failed.resolve();
    throw Object.assign(new Error("HTTP 429 throttled"), { status: 429, retryAfterMs: 30_000 });
  };
  const service = new HttpMemoryService(new MemoryEngine(backend), client, { asyncBackfill: true });
  t.after(() => removeTempDirectory(directory));
  await service.rememberBatch("u", "s", "close", [
    {
      role: "user",
      content: "pending during shutdown",
      source_message_id: sourceHttpMessageId("close", 1),
    },
  ]);
  await failed.promise;
  await sleep(10);
  const retrying = service.isBackfilling;
  const start = performance.now();
  await service.close();
  assert.ok(performance.now() - start < 400);
  assert.ok(retrying);
  assert.equal(attempts, 1);
  assert.equal(service.isBackfilling, false);
});

test("HTTP isolates 413 and 422 by id, retries a transient isolation failure and credits all windows once", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-http-windows-"));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(directory, "memory.sqlite"),
    namespace: "http:windows",
  });
  const engine = new MemoryEngine(backend);
  const client = createStubEmbeddingClient();
  const previous = process.env.NMG_EMBED_CHUNK_CHARS;
  process.env.NMG_EMBED_CHUNK_CHARS = "128";
  const confirmed = new Set<number>();
  const sent: string[] = [];
  let credits = 0;
  let interrupted = false;
  const service = new HttpMemoryService(engine, client, {
    asyncBackfill: true,
    onVectorsEmbedded: (n) => {
      credits += n;
    },
  });
  t.after(async () => {
    if (previous === undefined) delete process.env.NMG_EMBED_CHUNK_CHARS;
    else process.env.NMG_EMBED_CHUNK_CHARS = previous;
    await service.close();
    removeTempDirectory(directory);
  });
  const texts = ["poison413", "poison422", "cobalt ".repeat(30), "healthy"];
  await new HttpMemoryService(engine).rememberBatch(
    "u",
    "s",
    "bad",
    texts.map((content, i) => ({
      role: "user" as const,
      content,
      source_message_id: sourceHttpMessageId("bad", i),
    })),
  );
  const pending = backend.vectorIndex!.pending(client.indexId, 4);
  const windows = pending.filter((doc) => doc.text.includes("cobalt"));
  assert.equal(windows.length, 2);
  client.embedDocuments = async (inputs) => {
    if (!interrupted && inputs.length === 1) {
      interrupted = true;
      throw Object.assign(new Error("socket closed"), { code: "ECONNRESET" });
    }
    const poison = inputs.find((text) => text.startsWith("poison"));
    if (poison) {
      const status = Number(poison.slice(6));
      if (inputs.length === 1) confirmed.add(status);
      throw Object.assign(new Error(`HTTP ${status} invalid input`), { status });
    }
    sent.push(...inputs);
    return client.embed(inputs);
  };
  await service.scheduleBackfill();
  await service.scheduleBackfill();
  assert.ok(interrupted);
  assert.deepEqual(confirmed, new Set([413, 422]));
  assert.deepEqual(sent.toSorted(), ["healthy", ...windows.map((doc) => doc.text)].toSorted());
  assert.equal(credits, 2);
  assert.deepEqual(backend.vectorIndex!.stats(client.indexId), { indexed: 2, pending: 2 });
  assert.match(service.backfillStatus ?? "", /Error: HTTP (413|422) invalid input/u);
});

test("HTTP foreground and background backfill deduplicate in-flight docs and quarantine 400 poison pills", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-http-inflight-poison-"));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(directory, "memory.sqlite"),
    namespace: "http:inflight-poison",
  });
  t.after(async () => {
    await backend.close();
    removeTempDirectory(directory);
  });

  const engine = new MemoryEngine(backend);
  await new HttpMemoryService(engine).rememberBatch("u1", "s1", "req-poison", [
    {
      role: "user",
      content: "anchor cobalt document already indexed",
      source_message_id: sourceHttpMessageId("poison", 99),
    },
    {
      role: "user",
      content: "POISON_DOC_400 oversized payload",
      source_message_id: sourceHttpMessageId("poison", 0),
    },
    {
      role: "user",
      content: "healthy cobalt document one",
      source_message_id: sourceHttpMessageId("poison", 1),
    },
    {
      role: "user",
      content: "healthy cobalt document two",
      source_message_id: sourceHttpMessageId("poison", 2),
    },
  ]);
  const anchorDoc = backend
    .vectorIndex!.pending("test-poison-v1", 10)
    .find((doc) => doc.text.includes("anchor cobalt document already indexed"));
  assert.ok(anchorDoc);
  backend.vectorIndex!.save("test-poison-v1", [anchorDoc], [[1, 0]]);

  let releaseBg!: () => void;
  const bgGate = new Promise<void>((resolve) => {
    releaseBg = resolve;
  });
  const embeddedDocTexts: string[] = [];
  let releasedCredits = 0;
  let sawBgStart!: () => void;
  const bgStarted = new Promise<void>((resolve) => {
    sawBgStart = resolve;
  });

  const client: EmbeddingClient = {
    indexId: "test-poison-v1",
    model: "test-poison",
    profile: "plain",
    batchSize: 10,
    embed: async (texts) => texts.map(() => [1, 0]),
    embedQueries: async (texts) => texts.map(() => [1, 0]),
    embedDocuments: async (texts) => {
      if (texts.some((text) => text.includes("POISON_DOC_400"))) {
        if (texts.length > 1) {
          sawBgStart();
          await bgGate;
        }
        const error = new Error("Embedding HTTP 400: InvalidParameter input length exceeded");
        (error as { status?: number }).status = 400;
        throw error;
      }
      embeddedDocTexts.push(...texts);
      return texts.map(() => [1, 0]);
    },
    embedQueryWithDocuments: async (_query, docs) => {
      embeddedDocTexts.push(...docs);
      return { query: [1, 0], documents: docs.map(() => [1, 0]) };
    },
  };

  const service = new HttpMemoryService(engine, client, {
    asyncBackfill: true,
    searchBackfillWaitMs: 0,
    onVectorsEmbedded: (count) => {
      releasedCredits += count;
    },
  });
  t.after(async () => {
    releaseBg();
    await service.close();
  });

  const bgPromise = service.scheduleBackfill();
  await bgStarted;
  // While background holds all 3 docs in-flight, foreground must not re-embed them.
  await service.searchSingleClause("healthy cobalt", 5);
  assert.equal(embeddedDocTexts.length, 0);

  releaseBg();
  await bgPromise;

  // Poison doc quarantined, both healthy docs embedded exactly once with exact credit release.
  assert.equal(embeddedDocTexts.length, 2);
  assert.equal(releasedCredits, 2);
  assert.deepEqual(backend.vectorIndex!.stats(client.indexId), { indexed: 3, pending: 1 });
  assert.match(service.backfillStatus ?? "", /400/u);
});

test("HTTP warm async backfill double-buffers two overlapping batches without duplicate claims", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-http-double-buffer-"));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(directory, "memory.sqlite"),
    namespace: "http:double-buffer",
  });
  t.after(async () => {
    await backend.close();
    removeTempDirectory(directory);
  });

  const engine = new MemoryEngine(backend);
  await new HttpMemoryService(engine).rememberBatch(
    "u1",
    "s1",
    "req-dbuf",
    Array.from({ length: 7 }, (_, i) => ({
      role: "user" as const,
      content: `double buffer doc ${i}`,
      source_message_id: sourceHttpMessageId("dbuf", i),
    })),
  );
  const allPending = backend.vectorIndex!.pending("test-dbuf-v1", 10);
  const anchor = allPending.find((doc) => doc.text.includes("double buffer doc 0"))!;
  backend.vectorIndex!.save("test-dbuf-v1", [anchor], [[1, 0]]);

  let activeCalls = 0;
  let peakCalls = 0;
  const embeddedTexts: string[] = [];
  let releaseBoth!: () => void;
  const bothGate = new Promise<void>((resolve) => {
    releaseBoth = resolve;
  });
  let sawTwoConcurrent = false;
  let markTwoConcurrent!: () => void;
  const twoConcurrent = new Promise<void>((resolve) => {
    markTwoConcurrent = resolve;
  });

  const client: EmbeddingClient = {
    indexId: "test-dbuf-v1",
    model: "test-dbuf",
    profile: "plain",
    batchSize: 2,
    embed: async (texts) => texts.map(() => [1, 0]),
    embedQueries: async (texts) => texts.map(() => [1, 0]),
    embedDocuments: async (texts) => {
      activeCalls += 1;
      peakCalls = Math.max(peakCalls, activeCalls);
      if (activeCalls === 2 && !sawTwoConcurrent) {
        sawTwoConcurrent = true;
        markTwoConcurrent();
      }
      embeddedTexts.push(...texts);
      try {
        if (!sawTwoConcurrent || activeCalls === 2) await bothGate;
        else await new Promise((resolve) => setTimeout(resolve, 5));
        return texts.map(() => [1, 0]);
      } finally {
        activeCalls -= 1;
      }
    },
  };

  const service = new HttpMemoryService(engine, client, {
    asyncBackfill: true,
    backfillLimit: 2,
  });
  t.after(async () => {
    releaseBoth();
    await service.close();
  });

  const bgPromise = service.scheduleBackfill();
  await Promise.race([
    twoConcurrent,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("timed out waiting for two concurrent batches")), 2000),
    ),
  ]);
  releaseBoth();
  await bgPromise;

  assert.equal(peakCalls, 2);
  assert.equal(embeddedTexts.length, 6);
  assert.equal(new Set(embeddedTexts).size, 6);
  assert.equal(service.pendingVectorCount(), 0);
});
