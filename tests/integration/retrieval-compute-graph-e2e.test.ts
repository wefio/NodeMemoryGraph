import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ComputeRegistry,
  INPUT_NODE_ID,
  evaluateSyncComputeGraph,
  findParetoOptimalGraphs,
  replaceGraphNode,
  runGraphExperiments,
  type ComputeGraphSpec,
} from "../../src/compute/compute-graph.ts";
import type { EmbeddingClient } from "../../src/providers/embedding-provider.ts";
import { createMatchStudyGraph } from "../../src/engine/operators/match-response.ts";
import { createChannelResponseGraph } from "../../src/engine/operators/channel-response-graph.ts";
import { MemoryEngine } from "../../src/engine/engine.ts";
import {
  createUnifiedSearchGraph,
  DEFAULT_ENGINE_SEARCH_GRAPH,
} from "../../src/engine/search-compute-graph.ts";
import { openMemoryBackend } from "../../src/backends/open.ts";
import { SqliteMemoryBackend } from "../../src/backends/sqlite/sqlite-backend.ts";
import {
  DEFAULT_PIECEWISE_RERANK_GRAPH,
  RERANK_COMPUTE_REGISTRY,
  type RerankCandidate,
  type RerankContext,
  type ScoredCandidateId,
} from "../../src/engine/operators/piecewise-rerank.ts";
import { DEFAULT_HTTP_SEARCH_GRAPH } from "../../src/host/http/http-search-graph.ts";
import { sourceHttpMessageId } from "../../src/host/http/memory-http-protocol.ts";
import { HttpMemoryService } from "../../src/host/http/memory-http-service.ts";
import {
  NMG_NAMED_RECIPES,
  resolveEffectiveNmgConfig,
} from "../../src/scheduler/config/runtime-config.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";

function createDeterministicEmbedder(): EmbeddingClient {
  const vectorFor = (text: string): number[] => {
    const lower = text.toLowerCase();
    if (lower.includes("espresso") || lower.includes("grinder") || lower.includes("roast")) {
      return [0.95, 0.25, 0];
    }
    if (lower.includes("telescope") || lower.includes("nebula")) {
      return [0.1, 0.95, 0.2];
    }
    return [0.6, 0.5, 0.6];
  };
  return {
    indexId: "e2e-stub-v1",
    model: "e2e-stub",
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

test("end-to-end retrieval pipeline combines dates FTS5, optional nodes, HTTP service, and hierarchical graph experiments", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-compute-graph-e2e-"));
  const path = join(directory, "memory.sqlite");
  const backend = await openMemoryBackend({ kind: "sqlite", path, namespace: "e2e:user-1" });
  const views: Awaited<ReturnType<typeof backend.openRead>>[] = [];
  t.after(async () => {
    for (const v of views) await backend.closeRead(v);
    await backend.close();
    removeTempDirectory(directory);
  });

  const engine = new MemoryEngine(backend, () => "2023-07-01T00:00:00.000Z");
  const embedder = createDeterministicEmbedder();
  const http = new HttpMemoryService(engine, embedder, { backfillLimit: 32 });

  // 1) Progressive node-less ingestion via engine + HTTP conversation ingestion with timestamps.
  const espressoOld = await engine.remember({
    statement: "Calibrated conical burr grinder for espresso extraction.",
    eventTime: "2023-03-14T08:00:00Z",
    sessionId: null,
  });
  await engine.remember({
    statement: "Bought a brass tamper for the coffee bar.",
    eventTime: "2023-05-08T09:00:00Z",
    sessionId: null,
  });

  await http.rememberBatch("user-1", "sess-roast", "req-1", [
    {
      role: "user",
      content: "Sampled washed Ethiopian light roast coffee beans this morning.",
      chat_time: "2023-06-20T09:00:00Z",
      source_message_id: sourceHttpMessageId("e2e-1", 0),
    },
    {
      role: "assistant",
      content: "Light roast coffee beans taste best with a 1:2.2 espresso ratio.",
      chat_time: "2023-06-20T09:01:00Z",
      source_message_id: sourceHttpMessageId("e2e-1", 1),
    },
  ]);

  // 2) Hybrid HTTP search triggers backfill and surfaces undated content matching May 2023 date query.
  const dateSearch = await http.search(["May 2023 brass tamper"], 5);
  assert.match(String(dateSearch.memories[0]?.content ?? ""), /brass tamper/i);

  // 3) Hybrid MemoryEngine search supports default piecewise rerank graph, swapped recipe, and bypass.
  const semantic = {
    mode: "hybrid" as const,
    indexId: embedder.indexId,
    vector: await embedder.embedQueries(["espresso coffee grinder"]),
  };
  const defaultRes = await engine.search(
    "espresso coffee grinder",
    { limit: 10 },
    {
      ...semantic,
      vector: semantic.vector[0]!,
    },
  );
  assert.ok(defaultRes.results.some((item) => item.memory.id === espressoOld.memory.id));

  const bypassedRes = await engine.search(
    "espresso coffee grinder",
    { limit: 10, rerankGraph: false },
    { ...semantic, vector: semantic.vector[0]! },
  );
  assert.equal(bypassedRes.results.length, defaultRes.results.length);

  // 4) Wrap SQLite hybrid retrieval + rerank subgraph into an end-to-end experiment ComputeGraph
  //    to compare recipes with shared upstream prefix caching and extract the Pareto frontier.
  const view = await backend.openRead();
  views.push(view);

  let recallExecutions = 0;
  const e2eRegistry = new ComputeRegistry<{ query: string }>()
    .register(
      "sqlite_hybrid_candidates",
      () => {
        recallExecutions += 1;
        const hybrid = backend.hybridCandidates!(
          view,
          { kind: "memory", text: "coffee espresso roast", limit: 50 },
          { mode: "hybrid", indexId: embedder.indexId, vector: semantic.vector[0]! },
        );
        return hybrid.candidates.map(({ entity, recordScore, bm25 }): RerankCandidate => ({
          id: entity.value.id,
          statement: entity.value.statement,
          combinedScore: recordScore * 0.75 + bm25 * 0.25,
          eventTime: entity.value.eventTime,
          createdAt: entity.value.createdAt,
          sessionId: entity.value.sessionId,
          nodeId: entity.value.nodeId,
        }));
      },
      { effect: "pure", cacheable: true },
    )
    .register(
      "rerank_subgraph",
      (inputs, ctx, params) => {
        const candidates = inputs.default as readonly RerankCandidate[];
        const rerankSpec = params.spec as ComputeGraphSpec;
        const baseInput: readonly ScoredCandidateId[] = candidates
          .map((c) => ({ id: c.id, score: c.combinedScore }))
          .sort((left, right) => right.score - left.score);
        return evaluateSyncComputeGraph<readonly ScoredCandidateId[], string[], RerankContext>(
          rerankSpec,
          RERANK_COMPUTE_REGISTRY,
          baseInput,
          { queryText: ctx.query, candidates },
        );
      },
      { effect: "pure" },
    );

  const baseRecipe: ComputeGraphSpec = {
    id: "recipe-default",
    nodes: [
      { id: "recall", op: "sqlite_hybrid_candidates" },
      { id: "rerank", op: "rerank_subgraph", params: { spec: DEFAULT_PIECEWISE_RERANK_GRAPH } },
    ],
    edges: [
      { from: INPUT_NODE_ID, to: "recall" },
      { from: "recall", to: "rerank" },
    ],
    output: "rerank",
  };
  const altRecipe = replaceGraphNode(
    baseRecipe,
    "rerank",
    {
      op: "rerank_subgraph",
      params: {
        spec: replaceGraphNode(DEFAULT_PIECEWISE_RERANK_GRAPH, "head_r3", {
          op: "identity_rank",
        }),
      },
    },
    "recipe-no-r3",
  );

  const experimentOutcome = await runGraphExperiments<string, string[], { query: string }>(
    [baseRecipe, altRecipe],
    e2eRegistry,
    "coffee espresso roast",
    { query: "When did I calibrate the espresso grinder?" },
  );
  assert.equal(recallExecutions, 1);
  assert.equal(experimentOutcome.cacheHits, 1);
  assert.ok((experimentOutcome.results.get("recipe-default")?.length ?? 0) >= 3);

  const pareto = findParetoOptimalGraphs(
    [
      { id: "recipe-default", score: 0.9, latencyMs: 0.6 },
      { id: "recipe-no-r3", score: 0.85, latencyMs: 0.5 },
      { id: "recipe-slow-worse", score: 0.85, latencyMs: 2.0 },
    ],
    [(x) => x.score, (x) => -x.latencyMs],
  );
  assert.deepEqual(
    pareto.map((x) => x.id),
    ["recipe-default", "recipe-no-r3"],
  );

  // 5) HttpMemoryService supports swappable HTTP fusion ComputeGraph and on-demand engine.projectGraph.
  const noTailSearchGraph = replaceGraphNode(
    DEFAULT_HTTP_SEARCH_GRAPH,
    "tail",
    { op: "select_supplemental_tail", params: { maxDue: 0, maxNeighbors: 0, maxTotal: 0 } },
    "http-no-tail",
  );
  const httpWithCustomGraph = new HttpMemoryService(engine, embedder, {
    searchGraph: noTailSearchGraph,
  });
  const fused = await httpWithCustomGraph.search(
    ["coffee beans espresso ratio", "brass tamper"],
    4,
  );
  assert.equal(fused.clauses.length, 2);
  assert.ok(fused.memories.length >= 2);

  const projection = await engine.projectGraph({ dimensions: ["session", "memoryType"] });
  assert.ok(projection.nodes.some((n) => n.dimension === "session" && n.key === "sess-roast"));
  assert.ok(projection.nodes.some((n) => n.dimension === "memoryType" && n.key === "event"));
  assert.ok(projection.edges.some((e) => e.kind === "co_occurrence"));
});

async function checkIndexedMatch(
  engine: MemoryEngine,
  query: string,
  snapshot: () => ReturnType<SqliteMemoryBackend["allHybridCandidates"]> | undefined,
) {
  const matchSearch = createUnifiedSearchGraph("snapshot", undefined, {
    channels: "match",
    termPostings: true,
    deferredNodes: true,
    characterBudget: 120,
  });
  assert.equal(engine.usesSearchEmbedding({ searchGraph: matchSearch }), false);
  const indexedTrace = new Set<string>();
  const matchPage = await engine.search(query, {
    limit: 5,
    searchGraph: matchSearch,
    rerankGraph: createMatchStudyGraph("test-indexed", { standalone: true, matcher: "indexed" }),
    evaluationTrace: (name) => indexedTrace.add(name),
  });
  assert.ok(matchPage.results.length > 0);
  assert.equal(matchPage.retrieval?.mode, "lexical");
  assert.ok(indexedTrace.has("sqliteTermPostings"));
  assert.ok(indexedTrace.has("match_response"));
  assert.ok(!indexedTrace.has("sqliteBm25Responses"));
  assert.ok(!indexedTrace.has("sqliteVectorResponses"));
  assert.ok(!indexedTrace.has("channel_anchor_score"));
  const postings = snapshot();
  assert.ok(postings);
  assert.ok(postings.candidates.some(({ matchedTerms }) => matchedTerms?.includes("espresso")));
  assert.ok(postings.candidates.every(({ bm25, vectorObserved }) => bm25 === 0 && !vectorObserved));
}

async function checkDeferredSelection(
  engine: MemoryEngine,
  query: string,
  semantic: NonNullable<Parameters<MemoryEngine["search"]>[2]>,
) {
  const eagerGraph = createUnifiedSearchGraph("snapshot", undefined, { deferredNodes: false });
  const deferredGraph = createUnifiedSearchGraph("snapshot", undefined, { deferredNodes: true });
  for (const rerankGraph of [false, NMG_NAMED_RECIPES["converged-bidir-cross-v3"]!] as const) {
    const opts = { limit: 5, rerankGraph };
    const eager = await engine.search(query, { ...opts, searchGraph: eagerGraph }, semantic);
    const deferred = await engine.search(query, { ...opts, searchGraph: deferredGraph }, semantic);
    // Only the deferred graph receives vector feedback. Compare identical
    // scoring inputs for bypass, then check v3 determinism after another read.
    if (!rerankGraph) assert.deepEqual(deferred.results, eager.results);
    else {
      assert.deepEqual(
        deferred.results.map((row) => row.memory.id),
        eager.results.map((row) => row.memory.id),
      );
      await engine.search("inventory 23", { ...opts, searchGraph: deferredGraph }, semantic);
      const repeated = await engine.search(
        query,
        { ...opts, searchGraph: deferredGraph },
        semantic,
      );
      assert.deepEqual(repeated.results, deferred.results);
    }
  }
}

test("unified SQLite hybrid evaluation scores eligible memories outside the channel shortlist", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-unified-hybrid-"));
  const backend = new SqliteMemoryBackend(join(directory, "memory.sqlite"), "unified:user", false, {
    storageMode: "fp32",
  });
  t.after(async () => {
    await backend.close();
    removeTempDirectory(directory);
  });
  const engine = new MemoryEngine(backend, () => "2025-04-01T00:00:00.000Z");
  const embedder = createDeterministicEmbedder();
  const service = new HttpMemoryService(engine, embedder);
  for (const offset of [0, 60]) {
    await service.rememberBatch(
      "user",
      "shared",
      "batch-" + offset,
      Array.from({ length: 60 }, (_, i) => ({
        role: "user" as const,
        content: `Espresso grinder inventory has serial number ${offset + i}.`,
        source_message_id: sourceHttpMessageId("inventory", offset + i),
      })),
    );
  }
  const query = "espresso grinder";
  const semantic = {
    indexId: embedder.indexId,
    mode: "hybrid" as const,
    vector: (await embedder.embedQueries([query]))[0]!,
  };
  const view = await backend.openRead();
  try {
    const filter = { kind: "memory" as const, text: query, limit: 1 };
    const full = backend.allHybridCandidates(view, filter, semantic);
    const short = backend.hybridCandidates(view, filter, semantic);
    assert.equal(full.candidates.length, 120);
    assert.ok(short.candidates.length < full.candidates.length);
    assert.ok(full.candidates.every(({ bm25 }) => bm25 > 0));
    const outside = full.candidates.find(
      ({ entity }) => !short.candidates.some((row) => row.entity.value.id === entity.value.id),
    );
    assert.ok(outside);
    const restricted = backend.allHybridCandidates(
      view,
      { ...filter, ids: [outside.entity.value.id] },
      semantic,
    );
    assert.deepEqual(
      restricted.candidates.map((row) => row.entity.value.id),
      [outside.entity.value.id],
    );
    assert.equal(restricted.candidates[0]!.bm25, outside.bm25);
    const absent = backend.allHybridCandidates(
      view,
      { ...filter, text: "nonexistenttokenxyz" },
      semantic,
    );
    assert.equal(absent.candidates.length, full.candidates.length);
    assert.ok(absent.candidates.every((row) => row.bm25 === 0));
    assert.ok(outside.bm25 > 0);
  } finally {
    await backend.closeRead(view);
  }
  const baseline = await engine.search(
    query,
    { limit: 5, searchGraph: DEFAULT_ENGINE_SEARCH_GRAPH },
    semantic,
  );
  const shortlistBinding = resolveEffectiveNmgConfig({
    environment: {},
    l1: {
      allowedAlgorithmicVariants: ["unified-search-shortlist-v1"],
      bindings: { "memory.search": { recipeId: "unified-search-shortlist-v1" } },
    },
  }).resolveGraph("memory.search");
  const shortlisted = await engine.search(
    query,
    { limit: 5, searchGraph: shortlistBinding },
    semantic,
  );
  assert.deepEqual(shortlisted, baseline);
  const exhaustive = await engine.search(
    query,
    {
      limit: 5,
      searchGraph: resolveEffectiveNmgConfig({ environment: {} }).resolveGraph("memory.search"),
    },
    semantic,
  );
  const readSnapshot = t.mock.method(backend, "allHybridCandidates");
  const readShortlist = t.mock.method(backend, "hybridCandidates");
  assert.deepEqual(await engine.search(query, { limit: 5 }, semantic), exhaustive);
  assert.equal(readShortlist.mock.callCount(), 0);
  assert.equal(readSnapshot.mock.callCount(), 1);
  assert.equal(readSnapshot.mock.calls[0]!.result?.candidates.length, 120);
  for (const execution of [
    { vectorRead: "eligible-scan" } as const,
    { deferredNodes: true },
    { cacheVocabulary: true },
  ]) {
    const searchGraph = createUnifiedSearchGraph("snapshot", undefined, execution);
    assert.deepEqual(await engine.search(query, { limit: 5, searchGraph }, semantic), exhaustive);
  }
  await checkDeferredSelection(engine, query, semantic);
  for (const channels of ["bm25", "embedding"] as const) {
    const phases = new Set<string>();
    const searchGraph = createUnifiedSearchGraph("snapshot", undefined, {
      channels,
      rawScores: true,
    });
    const retrieval = await engine.search(
      query,
      {
        limit: 5,
        searchGraph,
        evaluationTrace: (phase) => {
          phases.add(phase);
        },
      },
      channels === "embedding" ? semantic : undefined,
    );
    assert.equal(retrieval.results.length, 5);
    assert.equal(phases.has("sqliteBm25Responses"), channels === "bm25");
    assert.equal(phases.has("sqliteVectorResponses"), channels === "embedding");
    assert.equal(phases.has("groupedFeatures"), false);
  }
  const trace = new Set<string>();
  const channelResults = await engine.search(
    query,
    {
      limit: 5,
      searchGraph: NMG_NAMED_RECIPES["unified-snapshot-deferred-v1"]!,
      rerankGraph: NMG_NAMED_RECIPES["channel-residual-readout-v1"]!,
      evaluationTrace: (phase) => {
        trace.add(phase);
      },
    },
    semantic,
  );
  assert.equal(channelResults.results.length, 5);
  assert.equal(readSnapshot.mock.calls.at(-1)?.result?.candidates.length, 120);
  assert.equal(readShortlist.mock.callCount(), 0);
  for (const phase of [
    "sqliteBm25Responses",
    "sqliteVectorResponses",
    "source_offset_response",
    "channel_columns",
    "channel_rank_norm",
    "channel_tensor_idf",
    "channel_readout",
  ]) {
    assert.ok(trace.has(phase), phase);
  }
  for (const phase of ["groupedFeatures", "bm25fAndQtf", "coverageAndProximity"]) {
    assert.equal(trace.has(phase), false, phase);
  }
  const raw = await engine.search(
    query,
    { limit: 5, searchGraph: NMG_NAMED_RECIPES["unified-channel-fusion-v1"]! },
    semantic,
  );
  const anchor = await engine.search(
    query,
    {
      limit: 5,
      searchGraph: NMG_NAMED_RECIPES["unified-snapshot-deferred-v1"]!,
      rerankGraph: createChannelResponseGraph("test-channel-anchor", [], 0),
    },
    semantic,
  );
  assert.deepEqual(
    anchor.results.map(({ memory }) => memory.id),
    raw.results.map(({ memory }) => memory.id),
  );
  const lexicalEngine = new MemoryEngine(backend, undefined, {
    searchGraph: createUnifiedSearchGraph("snapshot", undefined, {
      channels: "bm25",
      rawScores: true,
    }),
  });
  const encode = t.mock.fn(embedder.embedQueries.bind(embedder));
  const lexicalService = new HttpMemoryService(lexicalEngine, {
    ...embedder,
    embedQueries: encode,
  });
  assert.equal((await lexicalService.searchFeature(query, 5)).results.length, 5);
  assert.equal(encode.mock.callCount(), 0);
  assert.equal(await engine.precomputeHybridLexical(query), undefined);

  await checkIndexedMatch(engine, query, () => readSnapshot.mock.calls.at(-1)?.result);
  const budgeted = await engine.search(
    query,
    {
      limit: 5,
      rerankGraph: false,
      searchGraph: createUnifiedSearchGraph("snapshot", undefined, {
        characterBudget: 60,
        lengthExponent: 0.75,
      }),
    },
    semantic,
  );
  assert.equal(budgeted.results.length, 1);
  assert.ok(budgeted.results[0]!.memory.statement.length <= 60);
  const budgetedChannel = await engine.search(query, {
    limit: 5,
    searchGraph: createUnifiedSearchGraph("snapshot", undefined, {
      channels: "bm25",
      rawScores: true,
      characterBudget: 60,
      lengthExponent: 0.5,
    }),
  });
  assert.equal(budgetedChannel.results.length, 1);
  assert.ok(budgetedChannel.results[0]!.memory.statement.length <= 60);
  for (const topology of ["a", "b", "c", "d"] as const) {
    const response = await engine.search(
      query,
      {
        limit: 5,
        searchGraph: createUnifiedSearchGraph("snapshot", undefined, {
          deferredNodes: true,
          characterBudget: 120,
          lengthExponent: 0.5,
          setObjective: topology === "d" ? "expected-coverage" : undefined,
          budgetBackfill: true,
        }),
        rerankGraph: NMG_NAMED_RECIPES[`channel-topology-${topology}-v1`]!,
      },
      semantic,
    );
    assert.ok(response.results.length > 0, topology);
    assert.ok(
      response.results.reduce((chars, { memory }) => chars + memory.statement.length, 0) <= 120,
      topology,
    );
    assert.equal(readSnapshot.mock.calls.at(-1)?.result?.candidates.length, 120);
  }
  assert.equal(readShortlist.mock.callCount(), 0);
  assert.equal(exhaustive.results.length, 5);
  assert.ok(exhaustive.results.every(({ evidence }) => evidence.content.includes("Espresso")));
});
