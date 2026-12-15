import assert from "node:assert/strict";
import test from "node:test";
import { direct } from "../../evals/retrieval/joint-cost.mts";
import { evaluateSyncComputeGraph } from "../../src/compute/compute-graph.ts";
import { SegmentedVectorSoa } from "../../src/compute/segmented-vector-soa.ts";
import {
  addressConvergedResponses,
  evaluateConvergedColumns,
  matchConvergedResponses,
  materializeConverged,
} from "../../src/engine/operators/converged-features.ts";
import {
  CONVERGED_RERANK_GRAPH,
  createConvergedRerankGraph,
} from "../../src/engine/operators/converged-rerank.ts";
import {
  computeBidirTailResponse,
  computeBipartiteBridgeResponse,
  computeConstrainedBidirTailResponse,
  computeGapIdfResponse,
  computeKdaMultiStepResponse,
  computeKdaTreeResponse,
  computeSemanticHyperedgeResponse,
  computeSparseBridgeResponse,
  extractEntityPhrases,
  rerankSetHypergraph,
} from "../../src/engine/operators/hypergraph-joint.ts";
import { contractEdges, jointEdges } from "../../src/engine/operators/joint-match.ts";
import { RERANK_COMPUTE_REGISTRY } from "../../src/engine/operators/piecewise-rerank.ts";
import type {
  RerankCandidate,
  RerankContext,
  ScoredRanking,
} from "../../src/engine/operators/rerank-types.ts";

function makeCand(
  id: string,
  statement: string,
  combinedScore: number,
  extra: Partial<RerankCandidate> = {},
): RerankCandidate {
  return {
    id,
    statement,
    combinedScore,
    markers: [],
    createdAt: "2025-10-01T12:00:00.000Z",
    nodeId: `node-${id}`,
    eventTime: extra.eventTime ?? null,
    sessionId: extra.sessionId ?? null,
    ...extra,
  };
}

test("sparse joint matches agree with distinct donor enumeration including overlap and null roles", () => {
  let state = 249;
  const draw = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) >>> 16;
  for (let round = 0; round < 100; round++) {
    const n = 3 + (draw() % 10);
    const width = 1 + (draw() % 14);
    const rows = Array.from({ length: n }, () =>
      draw() % 5 === 0
        ? undefined
        : Array.from({ length: width }, (_, i) => i).filter(() => draw() % 3 === 0),
    );
    const all = rows.map((_, i) => i);
    const edges = [all, all.slice(2), all.slice(0, 2), all.slice(0, 3), all.slice(0, 1)];
    const z = Float64Array.from(rows, () => draw() % 3);
    for (const mode of ["pair", "triple", "bridge"] as const) {
      assert.deepEqual(contractEdges(rows, width, edges, mode, z), direct(rows, edges, mode, z));
    }
  }
});

test("a third independent role is necessary for a three-memory match", () => {
  const z = Float64Array.of(0, 1, 0);
  const edges = [[0, 1, 2]];
  const response = (rows: number[][]) => contractEdges(rows, 3, edges, "triple", z)[0];
  assert.equal(response([[0], [1, 2], []]), 0);
  assert.equal(response([[0], [1], [1]]), 0);
  assert.equal(response([[0], [1], [2]]), 0.5);
  assert.equal(contractEdges([[0], [1], []], 2, edges, "bridge", z)[0], 0);
  assert.ok(contractEdges([[0], [], [1]], 2, edges, "bridge", z)[0]! > 0);
});

test("mixed edges resolve references only inside the eligible set and ignore control markers", () => {
  const candidates = ["a", "b", "c"].map((id) => ({
    id,
    statement: "",
    nodeId: "same",
    combinedScore: 0,
    sessionId: null,
    eventTime: null,
    markers: [{ kind: "forget" }],
    relatedMemoryIds: id === "a" ? ["a", "b", "c", "b", "outside"] : [],
  }));
  assert.deepEqual(
    [...jointEdges({ candidates, queryText: "" }, { length: 3, runs: [] }, "mixed")],
    [[0, 1, 2]],
  );
});

test("gap_idf gates out single-row full coverage and high-df chatter while lifting split evidence", () => {
  const edges = [[0, 1]];
  // 1. Single row covers all scarce terms -> returns all zeros
  const fullCovRows = [[0, 1], [1], [], [], [], [], [], [], [], []];
  assert.deepEqual(computeGapIdfResponse(edges, fullCovRows, 2), new Float64Array(10));

  // 2. High-df term (axis 0 in 5/10 = 0.5 > 0.35) is filtered -> only 1 active scarce axis -> zeros
  const highDfRows = [[0, 1], [0], [0], [0], [0], [], [], [], [], []];
  assert.deepEqual(computeGapIdfResponse(edges, highDfRows, 2), new Float64Array(10));

  // 3. Split scarce terms across edge -> lifts both complementary members
  const splitRows = [[0], [1], [], [], [], [], [], [], [], []];
  const out = computeGapIdfResponse(edges, splitRows, 2);
  assert.ok(out[0]! > 0 && out[1]! > 0);
  assert.equal(out[2], 0);
});

test("bipartite_bridge links cross-session second hop with zero MLP feature shift and exact bounded Top-K", () => {
  const filler = Array.from({ length: 136 }, (_, i) =>
    makeCand(`f${i}`, `filler note number ${i} about ordinary errands`, 0.1, {
      sessionId: `sf${Math.floor(i / 4)}`,
      turnOrdinal: i % 4,
      bm25: 0.1,
      vectorScore: 0.1,
    }),
  );
  const candidates: RerankCandidate[] = [
    makeCand("hop1", "Elena traveled to Osaka last autumn for conference", 5.0, {
      sessionId: "sA",
      turnOrdinal: 0,
      bm25: 8.0,
      vectorScore: 0.9,
    }),
    makeCand("hop2", "Osaka is famous for takoyaki street stalls", 0.1, {
      sessionId: "sB",
      turnOrdinal: 0,
      bm25: 0.1,
      vectorScore: 0.1,
    }),
    makeCand("distractor", "Osaka train pass guide for Osaka visitors", 0.1, {
      sessionId: "sC",
      turnOrdinal: 0,
      bm25: 0.1,
      vectorScore: 0.1,
    }),
    ...filler,
  ];
  const context: RerankContext = { queryText: "Where did Elena travel in autumn?", candidates };
  const match = matchConvergedResponses(context);
  const turns = addressConvergedResponses(context);

  const zF0 = new Float64Array(candidates.length);
  zF0[0] = 3.0;
  const topo = new Float64Array(candidates.length);
  const bridge = computeBipartiteBridgeResponse(
    context,
    match.normalizedStatements,
    context.queryText,
    zF0,
    topo,
  );
  assert.equal(bridge[0], 0); // anchor itself is excluded
  assert.ok(bridge[1]! > 0); // cross-session hop2 bridged via "osaka"

  // Feature invariance & bounded parity
  const baseMatrix = materializeConverged(evaluateConvergedColumns(context, match, turns, false));
  const readoutMatrix = materializeConverged(
    evaluateConvergedColumns(context, match, turns, false, {
      relation: "session",
      mode: "bipartite_bridge",
      placement: "readout",
      weight: 0.4,
    }),
  );
  assert.deepEqual(readoutMatrix.data, baseMatrix.data);
  assert.ok(readoutMatrix.jointBonus![1]! > 0);

  const fullGraph = createConvergedRerankGraph({
    id: "bridge-full",
    joint: { relation: "session", mode: "bipartite_bridge", placement: "readout", weight: 0.4 },
  });
  const boundedGraph = createConvergedRerankGraph({
    id: "bridge-bounded",
    execution: "bounded",
    joint: { relation: "session", mode: "bipartite_bridge", placement: "readout", weight: 0.4 },
  });
  const evalGraph = (g: ReturnType<typeof createConvergedRerankGraph>, terminalLimit?: number) =>
    evaluateSyncComputeGraph<unknown[], ScoredRanking, RerankContext>(
      g,
      RERANK_COMPUTE_REGISTRY,
      [],
      { ...context, ...(terminalLimit !== undefined ? { terminalLimit } : {}) },
    ).scores;
  assert.deepEqual(evalGraph(boundedGraph, 20), evalGraph(fullGraph).slice(0, 20));
});

test("rerankSetHypergraph locks rank 0, downweights session duplicates, and promotes gap-filling evidence", () => {
  const candidates: RerankCandidate[] = [
    makeCand("anchor", "Elena traveled to Osaka in October", 3.0, { sessionId: "s1" }),
    makeCand("dup1", "Elena enjoyed October snacks in s1", 1.0, { sessionId: "s1" }),
    makeCand("dup2", "Elena packed October luggage in s1", 0.99, { sessionId: "s1" }),
    makeCand("dup3", "Elena booked October hotel in s1", 0.98, { sessionId: "s1" }),
    makeCand("bridge2", "Osaka specialty takoyaki culinary guide", 0.96, { sessionId: "s2" }),
    makeCand("noise", "Unrelated weather forecast", 0.5, { sessionId: "s3" }),
  ];
  const ranking: ScoredRanking = {
    scores: candidates.map((c) => ({ id: c.id, score: c.combinedScore })),
  };
  const reranked = rerankSetHypergraph(
    { candidates, queryText: "Elena Osaka specialty" },
    ranking,
    3,
  );
  assert.equal(reranked.scores.length, 3);
  assert.equal(reranked.scores[0]!.id, "anchor"); // rank 0 locked
  assert.ok(reranked.scores.some((s) => s.id === "bridge2")); // promoted into Top-3

  // Also check createConvergedRerankGraph supports setHypergraph option
  const setGraph = createConvergedRerankGraph({ id: "set-hg", setHypergraph: true });
  assert.notEqual(setGraph.id, CONVERGED_RERANK_GRAPH.id);
});

test("computeSparseBridgeResponse requires >=2 scarce bridges or zVec > 0.5 and filters stopwords", () => {
  const filler = Array.from({ length: 140 }, (_, i) =>
    makeCand(`f${i}`, `filler about other things before number ${i}`, 0.1, {
      sessionId: `sf${Math.floor(i / 4)}`,
      bm25: 0.1,
      vectorScore: 0.1,
    }),
  );
  const candidates: RerankCandidate[] = [
    makeCand("anchor", "Elena traveled to Osaka for Shinkansen festival about other things", 5.0, {
      sessionId: "sA",
      bm25: 8.0,
      vectorScore: 0.9,
    }),
    makeCand("oneBridgeLowVec", "Osaka ordinary weather report", 0.1, {
      sessionId: "sB",
      bm25: 0.1,
      vectorScore: 0.1,
    }),
    makeCand("twoBridgesLowVec", "Osaka Shinkansen pass details", 0.1, {
      sessionId: "sC",
      bm25: 0.1,
      vectorScore: 0.1,
    }),
    makeCand("oneBridgeHighVec", "Shinkansen snack guide", 0.1, {
      sessionId: "sD",
      bm25: 0.1,
      vectorScore: 0.9,
    }),
    makeCand("stopWordOnly", "about other things before", 0.1, {
      sessionId: "sE",
      bm25: 0.1,
      vectorScore: 0.9,
    }),
    ...filler,
  ];
  const ctx: RerankContext = { queryText: "Where did Elena travel?", candidates };
  const match = matchConvergedResponses(ctx);
  const zF0 = new Float64Array(candidates.length);
  zF0[0] = 3.0;
  const zVec = new Float64Array(candidates.length);
  zVec[3] = 1.2;
  zVec[4] = 1.2;
  const topo = new Float64Array(candidates.length);
  const out = computeSparseBridgeResponse(
    ctx,
    match.normalizedStatements,
    ctx.queryText,
    zF0,
    zVec,
    topo,
  );
  assert.equal(out[0], 0); // anchor excluded
  assert.equal(out[1], 0); // 1 scarce bridge + low zVec -> filtered
  assert.ok(out[2]! > 0); // >=2 scarce bridges -> admitted
  assert.ok(out[3]! > 0); // 1 scarce bridge + zVec > 0.5 -> admitted
  assert.equal(out[4], 0); // stopwords only -> filtered
});

test("smoothHypergraph lifts deep rank >80 sparse second hop into Top-20 with exact bounded parity", () => {
  const highFillers = Array.from({ length: 80 }, (_, i) =>
    makeCand(`hf${i}`, `ordinary weekly errand log ${i}`, 2.5 - i * 0.005, {
      sessionId: `sh${i}`,
      bm25: 2.0,
      vectorScore: 0.5,
    }),
  );
  const lowFillers = Array.from({ length: 80 }, (_, i) =>
    makeCand(`lf${i}`, `distant background log ${i}`, 0.1, {
      sessionId: `sl${i}`,
      bm25: 0.05,
      vectorScore: 0.05,
    }),
  );
  const candidates: RerankCandidate[] = [
    makeCand("anchor1", "Elena traveled to Osaka for Shinkansen festival", 6.0, {
      sessionId: "sA",
      bm25: 8.0,
      vectorScore: 0.9,
    }),
    ...highFillers,
    makeCand("hop2Deep", "Osaka Shinkansen museum pass guide", 1.0, {
      sessionId: "sZ",
      bm25: 0.1,
      vectorScore: 0.1,
    }),
    ...lowFillers,
  ];
  const ctx: RerankContext = { queryText: "Where did Elena travel?", candidates };
  const baseEval = evaluateSyncComputeGraph<unknown[], ScoredRanking, RerankContext>(
    CONVERGED_RERANK_GRAPH,
    RERANK_COMPUTE_REGISTRY,
    [],
    { ...ctx, terminalLimit: 20 },
  ).scores.slice(0, 20);
  assert.equal(baseEval[0]!.id, "anchor1");
  assert.ok(!baseEval.some((s) => s.id === "hop2Deep")); // buried past rank 80 in baseline

  const smoothOpts = { lambda: 3.0, onsetK: 4, tau: 2.0 };
  const fullGraph = createConvergedRerankGraph({
    id: "smooth-hg-full",
    smoothHypergraph: smoothOpts,
  });
  const boundedGraph = createConvergedRerankGraph({
    id: "smooth-hg-bounded",
    execution: "bounded",
    smoothHypergraph: smoothOpts,
  });
  const fullScores = evaluateSyncComputeGraph<unknown[], ScoredRanking, RerankContext>(
    fullGraph,
    RERANK_COMPUTE_REGISTRY,
    [],
    ctx,
  ).scores;
  const boundedScores = evaluateSyncComputeGraph<unknown[], ScoredRanking, RerankContext>(
    boundedGraph,
    RERANK_COMPUTE_REGISTRY,
    [],
    { ...ctx, terminalLimit: 20 },
  ).scores;

  assert.equal(boundedScores[0]!.id, "anchor1"); // rank 1 preserved
  assert.ok(boundedScores.some((s) => s.id === "hop2Deep")); // deep rank >80 lifted into Top-20
  assert.deepEqual(boundedScores, fullScores.slice(0, 20)); // exact bounded/full parity
});

test("computeSemanticHyperedgeResponse projects out query direction to rank orthogonal second hop", () => {
  const fillers = Array.from({ length: 12 }, (_, i) =>
    makeCand(`f${i}`, `filler note ${i}`, 0.1, { sessionId: `sf${i}` }),
  );
  const candidates: RerankCandidate[] = [
    makeCand("anchor", "Elena drinks oat latte", 5.0, { sessionId: "s1" }),
    makeCand("hop2Ortho", "Lactose intolerance dietary note", 0.2, { sessionId: "s2" }),
    makeCand("queryDup", "Elena coffee shop receipt", 0.2, { sessionId: "s3" }),
    ...fillers,
  ];
  const vectors = new Map<string, Float32Array>();
  // Query direction e0 = [1, 0, 0, 0]
  // Anchor = [cos, sin, 0, 0] = [1, 1, 0, 0] (normalized inside)
  // hop2Ortho = [0, 1, 0, 0] (pure orthogonal bridge e1)
  // queryDup = [1, 0, 0, 0] (pure query direction e0)
  // fillers = [0, 0, 1, 0] and [0, 0, 0, 1]
  vectors.set("anchor", Float32Array.of(Math.SQRT1_2, Math.SQRT1_2, 0, 0));
  vectors.set("hop2Ortho", Float32Array.of(0, 1, 0, 0));
  vectors.set("queryDup", Float32Array.of(1, 0, 0, 0));
  for (let i = 0; i < fillers.length; i++) {
    vectors.set(
      fillers[i]!.id,
      i % 2 === 0 ? Float32Array.of(0, 0, 1, 0) : Float32Array.of(0, 0, 0, 1),
    );
  }
  const zF0 = new Float64Array(candidates.length);
  zF0[0] = 3.0;
  const topo = new Float64Array(candidates.length);
  const out = computeSemanticHyperedgeResponse(
    {
      candidates,
      queryText: "Elena drinks",
      feedbackVectors: vectors,
      queryVector: Float32Array.of(1, 0, 0, 0),
    },
    zF0,
    topo,
  );
  assert.equal(out[0], 0); // anchor excluded
  assert.ok(out[1]! > out[2]!); // orthogonal hop2 strictly outscores queryDup
  assert.ok(out[1]! > 0);
});

test("extractEntityPhrases captures mid-sentence proper nouns and semantic_entity preserves bounded parity", () => {
  assert.deepEqual(
    extractEntityPhrases("Elena visited San Francisco and met Dr Smith on Tuesday"),
    ["san francisco", "smith", "tuesday"],
  );
  const highFillers = Array.from({ length: 80 }, (_, i) =>
    makeCand(`hf${i}`, `ordinary weekly errand log ${i}`, 2.5 - i * 0.005, {
      sessionId: `sh${i}`,
      bm25: 2.0,
      vectorScore: 0.5,
    }),
  );
  const lowFillers = Array.from({ length: 80 }, (_, i) =>
    makeCand(`lf${i}`, `distant background log ${i}`, 0.1, {
      sessionId: `sl${i}`,
      bm25: 0.05,
      vectorScore: 0.05,
    }),
  );
  const candidates: RerankCandidate[] = [
    makeCand("anchor1", "Elena visited San Francisco with Kyoto guide", 6.0, {
      sessionId: "sA",
      bm25: 8.0,
      vectorScore: 0.9,
    }),
    ...highFillers,
    makeCand("hop2Entity", "Best ramen in San Francisco and Kyoto", 1.0, {
      sessionId: "sZ",
      bm25: 0.1,
      vectorScore: 0.1,
    }),
    ...lowFillers,
  ];
  const feedbackVectors = new Map<string, Float32Array>(
    candidates.map((c) => {
      if (c.id === "anchor1") return [c.id, Float32Array.of(Math.SQRT1_2, Math.SQRT1_2, 0, 0)];
      if (c.id === "hop2Entity") return [c.id, Float32Array.of(0, 1, 0, 0)];
      return [c.id, Float32Array.of(0, 0, 1, 0)];
    }),
  );
  const ctx: RerankContext = {
    queryText: "Where did Elena go?",
    candidates,
    feedbackVectors,
    queryVector: Float32Array.of(1, 0, 0, 0),
  };
  const smoothOpts = {
    lambda: 2.5,
    onsetK: 4,
    tau: 2.0,
    mode: "semantic_entity" as const,
  };
  const fullScores = evaluateSyncComputeGraph<unknown[], ScoredRanking, RerankContext>(
    createConvergedRerankGraph({ id: "sem-ent-full", smoothHypergraph: smoothOpts }),
    RERANK_COMPUTE_REGISTRY,
    [],
    ctx,
  ).scores;
  const boundedScores = evaluateSyncComputeGraph<unknown[], ScoredRanking, RerankContext>(
    createConvergedRerankGraph({
      id: "sem-ent-bounded",
      execution: "bounded",
      smoothHypergraph: smoothOpts,
    }),
    RERANK_COMPUTE_REGISTRY,
    [],
    { ...ctx, terminalLimit: 20 },
  ).scores;
  assert.ok(boundedScores.some((s) => s.id === "hop2Entity"));
  assert.deepEqual(boundedScores, fullScores.slice(0, 20));
});

test("computeKdaMultiStepResponse chains q -> A -> B -> C across orthogonal second hop", () => {
  const candidates: RerankCandidate[] = [
    makeCand("anchorA", "Elena visited San Francisco", 6.0, {
      sessionId: "sA",
      bm25: 7.0,
      vectorScore: 0.9,
    }),
    makeCand("bridgeB", "San Francisco conference with Dr Lin", 3.0, {
      sessionId: "sB",
      bm25: 1.0,
      vectorScore: 0.2,
    }),
    makeCand("targetC", "Dr Lin recommended oolong tea", 0.5, {
      sessionId: "sC",
      bm25: 0.05,
      vectorScore: 0.01,
    }),
    ...Array.from({ length: 12 }, (_, i) =>
      makeCand(`dist${i}`, `routine note ${i}`, 0.2, { sessionId: `sd${i}` }),
    ),
  ];
  const vectors = new Map<string, Float32Array>([
    ["anchorA", Float32Array.of(Math.SQRT1_2, Math.SQRT1_2, 0, 0)],
    ["bridgeB", Float32Array.of(0, Math.SQRT1_2, Math.SQRT1_2, 0)],
    ["targetC", Float32Array.of(0, 0, 1, 0)],
    ...candidates.slice(3).map((c) => [c.id, Float32Array.of(0, 0, 0, 1)] as const),
  ]);
  const zF0 = new Float64Array(candidates.length);
  zF0[0] = 3.2;
  const topo = new Float64Array(candidates.length);
  const ctx: RerankContext = {
    candidates,
    queryText: "Where did Elena go?",
    feedbackVectors: vectors,
    queryVector: Float32Array.of(1, 0, 0, 0),
  };

  for (const orthogonal of [false, true]) {
    const out = computeKdaMultiStepResponse(ctx, zF0, topo, orthogonal);
    assert.equal(out[0], 0); // anchor excluded
    assert.ok(out[1]! > out[3]!); // bridge B above distractors
    assert.ok(out[2]! > out[3]!); // target C above distractors via step-2 state
    assert.ok(out[2]! > 0.3);
  }
});

test("smoothHypergraph kda_ortho_2step preserves exact bounded vs full Top-K parity", () => {
  const highFillers = Array.from({ length: 80 }, (_, i) =>
    makeCand(`hf${i}`, `ordinary weekly errand log ${i}`, 2.5 - i * 0.005, {
      sessionId: `sh${i}`,
      bm25: 2.0,
      vectorScore: 0.5,
    }),
  );
  const lowFillers = Array.from({ length: 80 }, (_, i) =>
    makeCand(`lf${i}`, `distant background log ${i}`, 0.1, {
      sessionId: `sl${i}`,
      bm25: 0.05,
      vectorScore: 0.05,
    }),
  );
  const candidates: RerankCandidate[] = [
    makeCand("anchorA", "Elena visited San Francisco", 6.0, {
      sessionId: "sA",
      bm25: 8.0,
      vectorScore: 0.9,
    }),
    ...highFillers,
    makeCand("bridgeB", "San Francisco conference with Dr Lin", 1.8, {
      sessionId: "sB",
      bm25: 0.3,
      vectorScore: 0.2,
    }),
    makeCand("targetC", "Dr Lin recommended oolong tea", 1.2, {
      sessionId: "sC",
      bm25: 0.05,
      vectorScore: 0.05,
    }),
    ...lowFillers,
  ];
  const feedbackVectors = new Map<string, Float32Array>(
    candidates.map((c) => {
      if (c.id === "anchorA") return [c.id, Float32Array.of(Math.SQRT1_2, Math.SQRT1_2, 0, 0)];
      if (c.id === "bridgeB") return [c.id, Float32Array.of(0, Math.SQRT1_2, Math.SQRT1_2, 0)];
      if (c.id === "targetC") return [c.id, Float32Array.of(0, 0, 1, 0)];
      return [c.id, Float32Array.of(0, 0, 0, 1)];
    }),
  );
  const ctx: RerankContext = {
    queryText: "Where did Elena go?",
    candidates,
    feedbackVectors,
    queryVector: Float32Array.of(1, 0, 0, 0),
  };
  const smoothOpts = {
    lambda: 2.5,
    onsetK: 4,
    tau: 2.0,
    mode: "kda_ortho_2step" as const,
  };
  const fullScores = evaluateSyncComputeGraph<unknown[], ScoredRanking, RerankContext>(
    createConvergedRerankGraph({ id: "kda-ortho-full", smoothHypergraph: smoothOpts }),
    RERANK_COMPUTE_REGISTRY,
    [],
    ctx,
  ).scores;
  const boundedScores = evaluateSyncComputeGraph<unknown[], ScoredRanking, RerankContext>(
    createConvergedRerankGraph({
      id: "kda-ortho-bounded",
      execution: "bounded",
      smoothHypergraph: smoothOpts,
    }),
    RERANK_COMPUTE_REGISTRY,
    [],
    { ...ctx, terminalLimit: 20 },
  ).scores;
  assert.ok(boundedScores.some((s) => s.id === "targetC"));
  assert.deepEqual(boundedScores, fullScores.slice(0, 20));
});

test("computeKdaTreeResponse suppresses clear single-hop queries to zero", () => {
  const candidates: RerankCandidate[] = [
    makeCand("anchorA", "Elena visited San Francisco and drank oolong tea", 6.0, {
      sessionId: "sA",
      bm25: 8.0,
      vectorScore: 0.95,
    }),
    ...Array.from({ length: 12 }, (_, i) =>
      makeCand(`dist${i}`, `routine note ${i}`, 0.2, { sessionId: `sd${i}` }),
    ),
  ];
  const vectors = new Map<string, Float32Array>([
    ["anchorA", Float32Array.of(Math.SQRT1_2, Math.SQRT1_2, 0, 0)],
    ...candidates.slice(1).map((c) => [c.id, Float32Array.of(0, 0, 0, 1)] as const),
  ]);
  const zF0 = new Float64Array(candidates.length);
  zF0[0] = 3.2;
  const topo = new Float64Array(candidates.length);
  const normStatements = candidates.map((c) => c.statement.toLowerCase());
  const out = computeKdaTreeResponse(
    {
      candidates,
      queryText: "Elena San Francisco tea",
      feedbackVectors: vectors,
      queryVector: Float32Array.of(1, 0, 0, 0),
    },
    normStatements,
    "Elena San Francisco tea",
    zF0,
    topo,
  );
  for (const val of out) assert.equal(val, 0);
});

test("computeKdaTreeResponse backpropagates closure to bridge + leaf and preserves bounded parity", () => {
  const highFillers = Array.from({ length: 80 }, (_, i) =>
    makeCand(`hf${i}`, `ordinary weekly errand log ${i}`, 2.5 - i * 0.005, {
      sessionId: `sh${i}`,
      bm25: 2.0,
      vectorScore: 0.5,
    }),
  );
  const lowFillers = Array.from({ length: 80 }, (_, i) =>
    makeCand(`lf${i}`, `distant background log ${i}`, 0.1, {
      sessionId: `sl${i}`,
      bm25: 0.05,
      vectorScore: 0.05,
    }),
  );
  const candidates: RerankCandidate[] = [
    makeCand("anchorA", "Elena visited San Francisco", 6.0, {
      sessionId: "sA",
      bm25: 8.0,
      vectorScore: 0.9,
    }),
    ...highFillers,
    makeCand("bridgeB", "San Francisco conference with Dr Lin", 1.8, {
      sessionId: "sB",
      bm25: 0.3,
      vectorScore: 0.2,
    }),
    makeCand("targetC", "Dr Lin recommended oolong tea", 1.2, {
      sessionId: "sC",
      bm25: 0.05,
      vectorScore: 0.05,
    }),
    ...lowFillers,
  ];
  const feedbackVectors = new Map<string, Float32Array>(
    candidates.map((c) => {
      if (c.id === "anchorA") return [c.id, Float32Array.of(Math.SQRT1_2, Math.SQRT1_2, 0, 0)];
      if (c.id === "bridgeB") return [c.id, Float32Array.of(0, Math.SQRT1_2, Math.SQRT1_2, 0)];
      if (c.id === "targetC") return [c.id, Float32Array.of(0, 0, 1, 0)];
      return [c.id, Float32Array.of(0, 0, 0, 1)];
    }),
  );
  const zF0 = new Float64Array(candidates.length);
  zF0[0] = 3.5;
  const topo = new Float64Array(candidates.length);
  const normStatements = candidates.map((c) => c.statement.toLowerCase());
  const treeOut = computeKdaTreeResponse(
    {
      candidates,
      queryText: "Elena tea",
      feedbackVectors,
      queryVector: Float32Array.of(1, 0, 0, 0),
    },
    normStatements,
    "Elena tea",
    zF0,
    topo,
  );
  const bridgeIdx = candidates.findIndex((c) => c.id === "bridgeB");
  const targetIdx = candidates.findIndex((c) => c.id === "targetC");
  assert.ok(treeOut[targetIdx]! > 0.3);
  assert.ok(treeOut[bridgeIdx]! > 0.2);
  assert.equal(treeOut[1], 0); // unclosed distractor pruned

  const ctx: RerankContext = {
    queryText: "Elena tea",
    candidates,
    feedbackVectors,
    queryVector: Float32Array.of(1, 0, 0, 0),
  };
  const smoothOpts = {
    lambda: 2.5,
    onsetK: 5,
    tau: 2.0,
    mode: "kda_tree" as const,
  };
  const fullScores = evaluateSyncComputeGraph<unknown[], ScoredRanking, RerankContext>(
    createConvergedRerankGraph({ id: "kda-tree-full", smoothHypergraph: smoothOpts }),
    RERANK_COMPUTE_REGISTRY,
    [],
    ctx,
  ).scores;
  const boundedScores = evaluateSyncComputeGraph<unknown[], ScoredRanking, RerankContext>(
    createConvergedRerankGraph({
      id: "kda-tree-bounded",
      execution: "bounded",
      smoothHypergraph: smoothOpts,
    }),
    RERANK_COMPUTE_REGISTRY,
    [],
    { ...ctx, terminalLimit: 20 },
  ).scores;
  assert.ok(boundedScores.some((s) => s.id === "targetC"));
  assert.deepEqual(boundedScores, fullScores.slice(0, 20));
});

test("computeBidirTailResponse lifts orthogonal target via neighbor memory tail where sem-ortho misses", () => {
  const candidates: RerankCandidate[] = [
    makeCand("anchorA", "Elena childhood friend is Chen", 6.0, {
      sessionId: "sA",
      turnOrdinal: 0,
      bm25: 8.0,
      vectorScore: 0.9,
    }),
    makeCand("neighborB", "Chen visited yesterday", 2.0, {
      sessionId: "sB",
      turnOrdinal: 1,
      bm25: 0.5,
      vectorScore: 0.2,
    }),
    makeCand("targetC", "He loved the mechanical keyboard", 0.5, {
      sessionId: "sB",
      turnOrdinal: 2,
      bm25: 0.05,
      vectorScore: 0.02,
    }),
    ...Array.from({ length: 12 }, (_, i) =>
      makeCand(`dist${i}`, `routine note ${i}`, 0.2, {
        sessionId: `sd${i}`,
        turnOrdinal: 0,
      }),
    ),
  ];
  const vectors = new Map<string, Float32Array>([
    ["anchorA", Float32Array.of(Math.SQRT1_2, Math.SQRT1_2, 0, 0)],
    ["neighborB", Float32Array.of(0, 1, 0, 0)],
    ["targetC", Float32Array.of(0, 0, 1, 0)],
    ...candidates.slice(3).map((c) => [c.id, Float32Array.of(0, 0, 0, 1)] as const),
  ]);
  const zF0 = new Float64Array(candidates.length);
  zF0[0] = 3.2;
  const topo = new Float64Array(candidates.length);
  const normStatements = candidates.map((c) => c.statement.toLowerCase());
  const ctx: RerankContext = {
    candidates,
    queryText: "Elena gift",
    feedbackVectors: vectors,
    queryVector: Float32Array.of(1, 0, 0, 0),
  };

  const semOut = computeSemanticHyperedgeResponse(ctx, zF0, topo);
  const tailOut = computeBidirTailResponse(ctx, normStatements, "Elena gift", zF0, topo, false);
  assert.ok(tailOut[2]! > semOut[2]! + 0.2); // targetC lifted by neighborB memory tail
  assert.ok(tailOut[2]! > 0.5);
  assert.equal(tailOut[3], 0);
});

test("smoothHypergraph bidir_tail_gated preserves exact bounded vs full Top-K parity", () => {
  const highFillers = Array.from({ length: 80 }, (_, i) =>
    makeCand(`hf${i}`, `ordinary weekly errand log ${i}`, 2.5 - i * 0.005, {
      sessionId: `sh${i}`,
      turnOrdinal: 0,
      bm25: 2.0,
      vectorScore: 0.5,
    }),
  );
  const lowFillers = Array.from({ length: 80 }, (_, i) =>
    makeCand(`lf${i}`, `distant background log ${i}`, 0.1, {
      sessionId: `sl${i}`,
      turnOrdinal: 0,
      bm25: 0.05,
      vectorScore: 0.05,
    }),
  );
  const candidates: RerankCandidate[] = [
    makeCand("anchorA", "Elena childhood friend is Chen", 6.0, {
      sessionId: "sA",
      turnOrdinal: 0,
      bm25: 8.0,
      vectorScore: 0.9,
    }),
    ...highFillers,
    makeCand("neighborB", "Chen visited yesterday", 2.0, {
      sessionId: "sB",
      turnOrdinal: 1,
      bm25: 0.3,
      vectorScore: 0.2,
    }),
    makeCand("targetC", "He loved the mechanical keyboard", 1.2, {
      sessionId: "sB",
      turnOrdinal: 2,
      bm25: 0.05,
      vectorScore: 0.05,
    }),
    ...lowFillers,
  ];
  const feedbackVectors = new Map<string, Float32Array>(
    candidates.map((c) => {
      if (c.id === "anchorA") return [c.id, Float32Array.of(Math.SQRT1_2, Math.SQRT1_2, 0, 0)];
      if (c.id === "neighborB") return [c.id, Float32Array.of(0, 1, 0, 0)];
      if (c.id === "targetC") return [c.id, Float32Array.of(0, 0, 1, 0)];
      return [c.id, Float32Array.of(0, 0, 0, 1)];
    }),
  );
  const ctx: RerankContext = {
    queryText: "Elena gift",
    candidates,
    feedbackVectors,
    queryVector: Float32Array.of(1, 0, 0, 0),
  };
  const smoothOpts = {
    lambda: 2.5,
    onsetK: 4,
    tau: 2.0,
    mode: "bidir_tail_gated" as const,
  };
  const fullScores = evaluateSyncComputeGraph<unknown[], ScoredRanking, RerankContext>(
    createConvergedRerankGraph({ id: "bidir-full", smoothHypergraph: smoothOpts }),
    RERANK_COMPUTE_REGISTRY,
    [],
    ctx,
  ).scores;
  const boundedScores = evaluateSyncComputeGraph<unknown[], ScoredRanking, RerankContext>(
    createConvergedRerankGraph({
      id: "bidir-bounded",
      execution: "bounded",
      smoothHypergraph: smoothOpts,
    }),
    RERANK_COMPUTE_REGISTRY,
    [],
    { ...ctx, terminalLimit: 20 },
  ).scores;
  assert.ok(boundedScores.some((s) => s.id === "targetC"));
  assert.deepEqual(boundedScores, fullScores.slice(0, 20));
});

test("computeConstrainedBidirTailResponse blocks incoherent filler tail while keeping gap-closing neighbor", () => {
  const candidates: RerankCandidate[] = [
    makeCand("anchorA", "Elena childhood friend is Chen", 6.0, {
      sessionId: "sA",
      turnOrdinal: 0,
      bm25: 8.0,
      vectorScore: 0.9,
    }),
    makeCand("bridgeB", "Chen talked about hobbies", 2.0, {
      sessionId: "sB",
      turnOrdinal: 1,
      bm25: 0.4,
      vectorScore: 0.2,
    }),
    makeCand("gapNeighbor", "He liked the keyboard gift", 0.5, {
      sessionId: "sB",
      turnOrdinal: 0,
    }),
    makeCand("bridgeD", "Chen also chatted online", 2.0, {
      sessionId: "sD",
      turnOrdinal: 1,
      bm25: 0.4,
      vectorScore: 0.2,
    }),
    makeCand("incoherentFiller", "Unrelated weather noise", 0.5, {
      sessionId: "sD",
      turnOrdinal: 0,
    }),
    makeCand("bridgeExtra", "Chen mentioned work", 2.0, {
      sessionId: "sE",
      turnOrdinal: 0,
    }),
    makeCand("bridgeExtra2", "Chen likes coffee", 2.0, {
      sessionId: "sF",
      turnOrdinal: 0,
    }),
    makeCand("bridgeExtra3", "Chen plays chess", 2.0, {
      sessionId: "sG",
      turnOrdinal: 0,
    }),
    ...Array.from({ length: 12 }, (_, i) =>
      makeCand(`dist${i}`, `routine note ${i}`, 0.2, {
        sessionId: `sd${i}`,
        turnOrdinal: 0,
      }),
    ),
  ];
  const vectors = new Map<string, Float32Array>([
    ["anchorA", Float32Array.of(Math.SQRT1_2, Math.SQRT1_2, 0, 0)],
    ["bridgeB", Float32Array.of(0, 0.98, 0.199, 0)],
    ["gapNeighbor", Float32Array.of(0, 0, 1, 0)],
    ["bridgeD", Float32Array.of(0, 0.98, 0.199, 0)],
    ["incoherentFiller", Float32Array.of(0, 0, 1, 0)],
    ["bridgeExtra", Float32Array.of(0, 0.98, 0.199, 0)],
    ["bridgeExtra2", Float32Array.of(0, 0.98, 0.199, 0)],
    ["bridgeExtra3", Float32Array.of(0, 0.98, 0.199, 0)],
    ...candidates.slice(8).map((c) => [c.id, Float32Array.of(0, 0, 0, 1)] as const),
  ]);
  const zF0 = new Float64Array(candidates.length);
  zF0[0] = 3.2;
  const topo = new Float64Array(candidates.length);
  const normStatements = candidates.map((c) => c.statement.toLowerCase());
  const ctx: RerankContext = {
    candidates,
    queryText: "Elena gift",
    feedbackVectors: vectors,
    queryVector: Float32Array.of(1, 0, 0, 0),
  };

  const rawTail = computeBidirTailResponse(ctx, normStatements, "Elena gift", zF0, topo, false);
  const constrained = computeConstrainedBidirTailResponse(
    ctx,
    normStatements,
    "Elena gift",
    zF0,
    topo,
    false,
  );
  // Both rawTail[gapNeighbor] and rawTail[incoherentFiller] get unconditional neighbor spillover,
  // whereas constrained keeps gapNeighbor ("gift") and blocks incoherentFiller (cos = 0.199 < 0.25, z < 1.8).
  assert.ok(rawTail[4]! > 0);
  assert.ok(constrained[2]! > constrained[4]!);
});

test("computeConstrainedBidirTailResponse bidir_cross bridges across 3 sessions with bounded parity", () => {
  const highFillers = Array.from({ length: 80 }, (_, i) =>
    makeCand(`hf${i}`, `ordinary weekly errand log ${i}`, 2.5 - i * 0.005, {
      sessionId: `sh${i}`,
      turnOrdinal: 0,
      bm25: 2.0,
      vectorScore: 0.5,
    }),
  );
  const lowFillers = Array.from({ length: 80 }, (_, i) =>
    makeCand(`lf${i}`, `distant background log ${i}`, 0.1, {
      sessionId: `sl${i}`,
      turnOrdinal: 0,
      bm25: 0.05,
      vectorScore: 0.05,
    }),
  );
  const candidates: RerankCandidate[] = [
    makeCand("anchorA", "Elena childhood friend is Chen", 6.0, {
      sessionId: "sA",
      turnOrdinal: 0,
      bm25: 8.0,
      vectorScore: 0.9,
    }),
    ...highFillers,
    makeCand("bridgeB", "Chen works at Lin Studio", 2.0, {
      sessionId: "sB",
      turnOrdinal: 0,
      bm25: 0.3,
      vectorScore: 0.2,
    }),
    makeCand("targetC", "Lin Studio specializes in mechanical switches", 1.2, {
      sessionId: "sC",
      turnOrdinal: 0,
      bm25: 0.05,
      vectorScore: 0.05,
    }),
    ...lowFillers,
  ];
  const feedbackVectors = new Map<string, Float32Array>(
    candidates.map((c) => {
      if (c.id === "anchorA") return [c.id, Float32Array.of(Math.SQRT1_2, Math.SQRT1_2, 0, 0)];
      if (c.id === "bridgeB") return [c.id, Float32Array.of(0, Math.SQRT1_2, Math.SQRT1_2, 0)];
      if (c.id === "targetC") return [c.id, Float32Array.of(0, 0, 1, 0)];
      return [c.id, Float32Array.of(0, 0, 0, 1)];
    }),
  );
  const ctx: RerankContext = {
    queryText: "Elena switches",
    candidates,
    feedbackVectors,
    queryVector: Float32Array.of(1, 0, 0, 0),
  };
  const smoothOpts = {
    lambda: 2.5,
    onsetK: 4,
    tau: 2.0,
    mode: "bidir_cross" as const,
  };
  const fullScores = evaluateSyncComputeGraph<unknown[], ScoredRanking, RerankContext>(
    createConvergedRerankGraph({ id: "bidir-cross-full", smoothHypergraph: smoothOpts }),
    RERANK_COMPUTE_REGISTRY,
    [],
    ctx,
  ).scores;
  const boundedScores = evaluateSyncComputeGraph<unknown[], ScoredRanking, RerankContext>(
    createConvergedRerankGraph({
      id: "bidir-cross-bounded",
      execution: "bounded",
      smoothHypergraph: smoothOpts,
    }),
    RERANK_COMPUTE_REGISTRY,
    [],
    { ...ctx, terminalLimit: 20 },
  ).scores;
  assert.ok(boundedScores.some((s) => s.id === "targetC"));
  assert.deepEqual(boundedScores, fullScores.slice(0, 20));
});

test("computeConstrainedBidirTailResponse bidir_cross_margin dampens dominant top-1 margin and preserves bounded parity", () => {
  const highFillers = Array.from({ length: 80 }, (_, i) =>
    makeCand(`hf${i}`, `ordinary weekly errand log ${i}`, 2.5 - i * 0.005, {
      sessionId: `sh${i}`,
      turnOrdinal: 0,
      bm25: 2.0,
      vectorScore: 0.5,
    }),
  );
  const lowFillers = Array.from({ length: 80 }, (_, i) =>
    makeCand(`lf${i}`, `distant background log ${i}`, 0.1, {
      sessionId: `sl${i}`,
      turnOrdinal: 0,
      bm25: 0.05,
      vectorScore: 0.05,
    }),
  );
  const candidates: RerankCandidate[] = [
    makeCand("anchorA", "Elena childhood friend is Chen", 6.0, {
      sessionId: "sA",
      turnOrdinal: 0,
      bm25: 8.0,
      vectorScore: 0.9,
    }),
    makeCand("anchorB", "Elena met someone", 4.5, {
      sessionId: "sA2",
      turnOrdinal: 0,
      bm25: 5.0,
      vectorScore: 0.7,
    }),
    ...highFillers,
    makeCand("bridgeB", "Chen works at Lin Studio", 2.0, {
      sessionId: "sB",
      turnOrdinal: 0,
      bm25: 0.3,
      vectorScore: 0.2,
    }),
    makeCand("targetC", "Lin Studio specializes in mechanical switches", 1.2, {
      sessionId: "sC",
      turnOrdinal: 0,
      bm25: 0.05,
      vectorScore: 0.05,
    }),
    ...lowFillers,
  ];
  const feedbackVectors = new Map<string, Float32Array>(
    candidates.map((c) => {
      if (c.id === "anchorA") return [c.id, Float32Array.of(Math.SQRT1_2, Math.SQRT1_2, 0, 0)];
      if (c.id === "anchorB") return [c.id, Float32Array.of(Math.SQRT1_2, 0, 0, Math.SQRT1_2)];
      if (c.id === "bridgeB") return [c.id, Float32Array.of(0, Math.SQRT1_2, Math.SQRT1_2, 0)];
      if (c.id === "targetC") return [c.id, Float32Array.of(0, 0, 1, 0)];
      return [c.id, Float32Array.of(0, 0, 0, 1)];
    }),
  );
  const normStatements = candidates.map((c) => c.statement.toLowerCase());
  const topo = new Float64Array(candidates.length);
  const zTight = new Float64Array(candidates.length);
  zTight[0] = 3.0;
  zTight[1] = 2.8; // margin = 0.2 -> scale = 1.0
  const zDominant = new Float64Array(candidates.length);
  zDominant[0] = 4.5;
  zDominant[1] = 1.1; // margin = 3.4 -> scale < 0.55

  const ctx: RerankContext = {
    queryText: "Elena switches",
    candidates,
    feedbackVectors,
    queryVector: Float32Array.of(1, 0, 0, 0),
  };
  const tightOut = computeConstrainedBidirTailResponse(
    ctx,
    normStatements,
    "Elena switches",
    zTight,
    topo,
    true,
    true,
  );
  const domOut = computeConstrainedBidirTailResponse(
    ctx,
    normStatements,
    "Elena switches",
    zDominant,
    topo,
    true,
    true,
  );
  const targetIdx = candidates.findIndex((c) => c.id === "targetC");
  assert.ok(tightOut[targetIdx]! > domOut[targetIdx]! * 1.4);

  const smoothOpts = {
    lambda: 2.5,
    onsetK: 5,
    tau: 2.0,
    mode: "bidir_cross_margin" as const,
  };
  const fullScores = evaluateSyncComputeGraph<unknown[], ScoredRanking, RerankContext>(
    createConvergedRerankGraph({ id: "bidir-margin-full", smoothHypergraph: smoothOpts }),
    RERANK_COMPUTE_REGISTRY,
    [],
    ctx,
  ).scores;
  const boundedScores = evaluateSyncComputeGraph<unknown[], ScoredRanking, RerankContext>(
    createConvergedRerankGraph({
      id: "bidir-margin-bounded",
      execution: "bounded",
      smoothHypergraph: smoothOpts,
    }),
    RERANK_COMPUTE_REGISTRY,
    [],
    { ...ctx, terminalLimit: 20 },
  ).scores;
  assert.ok(boundedScores.some((s) => s.id === "targetC"));
  assert.deepEqual(boundedScores, fullScores.slice(0, 20));
});

test("computeConstrainedBidirTailResponse merges ZH OOV gap terms, weights Top-5 anchors, and keeps SoA parity", () => {
  const candidates: RerankCandidate[] = [
    makeCand("anchor1", "我昨天提了周末出行安排", 5.5, { sessionId: "sA", turnOrdinal: 0 }),
    makeCand("anchor2", "好友昨天聊到周末咖啡店", 5.0, { sessionId: "sB", turnOrdinal: 0 }),
    makeCand("anchor3", "上个月公司聚餐照片", 4.2, { sessionId: "sC", turnOrdinal: 0 }),
    makeCand("anchor4", "上个月读书会心得", 3.6, { sessionId: "sD", turnOrdinal: 0 }),
    makeCand("anchor5", "上个月体检报告归档", 3.1, { sessionId: "sE", turnOrdinal: 0 }),
    makeCand("bridge", "朋友说起周末计划", 2.0, { sessionId: "sF", turnOrdinal: 1 }),
    makeCand("oovNeighbor", "晚晴回复了出游消息", 0.4, { sessionId: "sF", turnOrdinal: 0 }),
    makeCand("bridgeNoise", "朋友说起附近天气", 2.0, { sessionId: "sG", turnOrdinal: 1 }),
    makeCand("noiseNeighbor", "今天出门散步了", 0.4, { sessionId: "sG", turnOrdinal: 0 }),
    makeCand("bridgeExtra1", "同事说起安排", 2.0, { sessionId: "sH", turnOrdinal: 0 }),
    makeCand("bridgeExtra2", "邻居谈起旅游", 2.0, { sessionId: "sI", turnOrdinal: 0 }),
    makeCand("bridgeExtra3", "同学提到聚餐", 2.0, { sessionId: "sJ", turnOrdinal: 0 }),
    ...Array.from({ length: 12 }, (_, i) =>
      makeCand(`bg${i}`, `日常备忘记录 ${i}`, 0.1, { sessionId: `sb${i}`, turnOrdinal: 0 }),
    ),
  ];
  const vectors = new Map<string, Float32Array>([
    ["anchor1", Float32Array.of(Math.SQRT1_2, Math.SQRT1_2, 0, 0)],
    ["anchor2", Float32Array.of(Math.SQRT1_2, 0.7, 0, 0.1)],
    ["anchor3", Float32Array.of(Math.SQRT1_2, 0.68, 0, 0.19)],
    ["anchor4", Float32Array.of(Math.SQRT1_2, 0.65, 0, 0.27)],
    ["anchor5", Float32Array.of(Math.SQRT1_2, 0.6, 0, 0.37)],
    ["bridge", Float32Array.of(0, 0.98, 0.199, 0)],
    ["oovNeighbor", Float32Array.of(0, 0, 1, 0)],
    ["bridgeNoise", Float32Array.of(0, 0.98, 0.199, 0)],
    ["noiseNeighbor", Float32Array.of(0, 0, 1, 0)],
    ["bridgeExtra1", Float32Array.of(0, 0.98, 0.199, 0)],
    ["bridgeExtra2", Float32Array.of(0, 0.98, 0.199, 0)],
    ["bridgeExtra3", Float32Array.of(0, 0.98, 0.199, 0)],
    ...candidates.slice(12).map((c) => [c.id, Float32Array.of(0, 0, 0, 1)] as const),
  ]);
  const soa = new SegmentedVectorSoa({ dimensions: 4, segmentCapacity: 16 });
  for (const c of candidates) {
    soa.upsert(c.id, vectors.get(c.id)!);
  }
  const zF0 = new Float64Array(candidates.length);
  zF0[0] = 3.0;
  zF0[1] = 2.6;
  zF0[2] = 2.0;
  zF0[3] = 1.6;
  zF0[4] = 1.2;
  const topo = new Float64Array(candidates.length);
  const normStatements = candidates.map((c) => c.statement.toLowerCase());
  const queryText = "晚晴对周末怎么看";

  const poolOut = computeConstrainedBidirTailResponse(
    {
      candidates,
      queryText,
      feedbackVectors: vectors,
      queryVector: Float32Array.of(1, 0, 0, 0),
    },
    normStatements,
    queryText,
    zF0,
    topo,
    false,
  );
  const soaOut = computeConstrainedBidirTailResponse(
    {
      candidates,
      queryText,
      vectorSoa: soa,
      queryVector: Float32Array.of(1, 0, 0, 0),
    },
    normStatements,
    queryText,
    zF0,
    topo,
    false,
  );

  assert.ok(
    poolOut[6]! > poolOut[8]!,
    "expected Chinese 1-char OOV entity 晚晴 to guide tail propagation",
  );
  for (let i = 0; i < poolOut.length; i++) {
    assert.ok(Math.abs(poolOut[i]! - soaOut[i]!) <= 1e-6, `SoA vs pool mismatch at ${i}`);
  }
});
