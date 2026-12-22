import assert from "node:assert/strict";
import test from "node:test";

import { SegmentedVectorSoa } from "../../../src/compute/segmented-vector-soa.ts";
import {
  addressConvergedResponses,
  evaluateConvergedColumns,
  matchConvergedResponses,
  materializeConverged,
} from "../../../src/engine/operators/converged-features.ts";
import { CONVERGED_BIDIR_CROSS_V3_GRAPH } from "../../../src/engine/operators/converged-rerank.ts";
import {
  CONVERGED_MLP_V3_SPEC,
  CONVERGED_MLP_V3_VERSION,
  computeRocchioScores,
  computeWhitenedScores,
  computeWhiteningBasis,
  createMlpV3Residual,
} from "../../../src/engine/operators/dual-view-rerank.ts";
import { rerankCandidatesWithGraph } from "../../../src/engine/operators/piecewise-rerank.ts";
import type { RerankCandidate, RerankContext } from "../../../src/engine/operators/rerank-types.ts";

function makeUnitVec(values: number[]): Float32Array {
  const norm = Math.sqrt(values.reduce((s, v) => s + v * v, 0)) || 1;
  return Float32Array.from(values.map((v) => v / norm));
}

function makeFixture(): {
  candidates: RerankCandidate[];
  queryVector: Float32Array;
  vectors: Map<string, Float32Array>;
  soa: SegmentedVectorSoa;
} {
  const dim = 8;
  // Shared anisotropic bias along axis 0 + distinct topic components along axes 1..7.
  const rawVectors: Record<string, number[]> = {
    c0: [0.9, 0.8, 0.0, 0.0, 0.1, 0.0, 0.0, 0.0],
    c1: [0.9, 0.75, 0.15, 0.0, 0.0, 0.1, 0.0, 0.0],
    c2: [0.9, 0.0, 0.8, 0.0, 0.0, 0.0, 0.1, 0.0],
    c3: [0.9, 0.0, 0.0, 0.8, 0.0, 0.0, 0.0, 0.1],
    c4: [0.9, -0.5, 0.2, 0.1, 0.3, 0.0, 0.0, 0.0],
    c5: [0.9, 0.1, -0.5, 0.2, 0.0, 0.3, 0.0, 0.0],
    c6: [0.9, 0.0, 0.1, -0.4, 0.0, 0.0, 0.4, 0.0],
    c7: [0.9, 0.2, 0.0, 0.0, 0.0, 0.0, 0.0, 0.5],
  };
  const candidates: RerankCandidate[] = [
    {
      id: "c0",
      statement: "Alice scheduled the Kyoto bullet train ticket for Monday.",
      combinedScore: 2.1,
      bm25: 5.0,
      vectorScore: 0.92,
      eventTime: "2025-10-01T08:00:00.000Z",
      sessionId: "s1",
      turnOrdinal: 1,
      nodeId: "c0",
    },
    {
      id: "c1",
      statement: "Alice confirmed her Kyoto rail pass seat assignment.",
      combinedScore: 1.7,
      bm25: 3.1,
      vectorScore: 0.88,
      eventTime: "2025-10-01T08:05:00.000Z",
      sessionId: "s1",
      turnOrdinal: 2,
      nodeId: "c1",
    },
    {
      id: "c2",
      statement: "Bob bought fresh coffee beans and espresso filters.",
      combinedScore: 0.4,
      bm25: 0.5,
      vectorScore: 0.42,
      eventTime: "2025-10-02T09:00:00.000Z",
      sessionId: "s2",
      turnOrdinal: 1,
      nodeId: "c2",
    },
    {
      id: "c3",
      statement: "Weekend hiking plan at Mount Rainier with rain jackets.",
      combinedScore: 0.2,
      bm25: 0.2,
      vectorScore: 0.35,
      eventTime: "2025-10-03T09:00:00.000Z",
      sessionId: "s3",
      turnOrdinal: 1,
      nodeId: "c3",
    },
    {
      id: "c4",
      statement: "Unrelated note about repainting the garage door.",
      combinedScore: -0.3,
      bm25: 0,
      vectorScore: 0.15,
      eventTime: "2025-10-04T09:00:00.000Z",
      sessionId: "s4",
      turnOrdinal: 1,
      nodeId: "c4",
    },
    {
      id: "c5",
      statement: "Dentist appointment rescheduled to next Friday afternoon.",
      combinedScore: -0.5,
      bm25: 0,
      vectorScore: 0.12,
      eventTime: "2025-10-05T09:00:00.000Z",
      sessionId: "s5",
      turnOrdinal: 1,
      nodeId: "c5",
    },
    {
      id: "c6",
      statement: "Database backup completed successfully on staging host.",
      combinedScore: -0.7,
      bm25: 0,
      vectorScore: 0.08,
      eventTime: "2025-10-06T09:00:00.000Z",
      sessionId: "s6",
      turnOrdinal: 1,
      nodeId: "c6",
    },
    {
      id: "c7",
      statement: "Booked hotel near Kyoto station for the autumn trip.",
      combinedScore: 0.8,
      bm25: 1.5,
      vectorScore: 0.61,
      eventTime: "2025-10-01T08:10:00.000Z",
      sessionId: "s1",
      turnOrdinal: 3,
      nodeId: "c7",
    },
  ];

  const vectors = new Map<string, Float32Array>();
  const soa = new SegmentedVectorSoa({ dimensions: dim, segmentCapacity: 16 });
  for (const [id, raw] of Object.entries(rawVectors)) {
    const unit = makeUnitVec(raw);
    vectors.set(id, unit);
    assert.equal(soa.upsert(id, unit), true);
  }
  const queryVector = makeUnitVec([0.9, 0.85, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]);
  return { candidates, queryVector, vectors, soa };
}

test("CONVERGED_MLP_V3_SPEC exports expected compact 21x24 dual-view metadata", () => {
  assert.equal(CONVERGED_MLP_V3_SPEC.version, CONVERGED_MLP_V3_VERSION);
  assert.equal(CONVERGED_MLP_V3_SPEC.inputDim, 21);
  assert.equal(CONVERGED_MLP_V3_SPEC.hiddenDim, 24);
  assert.equal(CONVERGED_MLP_V3_SPEC.params, 553);
  assert.equal(CONVERGED_MLP_V3_SPEC.alpha, 0.85);
  assert.deepEqual(CONVERGED_MLP_V3_SPEC.featureNames.slice(-2), ["zWhite5", "zRocchio"]);
});

test("computeWhitenedScores is deterministic, matches SOA and Map paths, and reacts to SOA mutations", () => {
  const { candidates, queryVector, vectors, soa } = makeFixture();
  const ctxMap: RerankContext = {
    candidates,
    queryText: "Kyoto bullet train",
    queryVector,
    feedbackVectors: vectors,
  };
  const ctxSoa: RerankContext = {
    candidates,
    queryText: "Kyoto bullet train",
    queryVector,
    vectorSoa: soa,
  };

  const wMap = computeWhitenedScores(ctxMap);
  const wSoa = computeWhitenedScores(ctxSoa);
  assert.equal(wMap.length, candidates.length);
  for (let i = 0; i < candidates.length; i++) {
    assert.ok(Math.abs(wMap[i]! - wSoa[i]!) < 1e-5, `mismatch at ${i}: ${wMap[i]} vs ${wSoa[i]}`);
  }
  // Whitened cosine still ranks Kyoto-aligned candidate c0 clearly above unrelated c4.
  assert.ok(wSoa[0]! > wSoa[4]!);

  // Mean of the whitening basis is non-zero along shared anisotropic axis 0.
  const basis = computeWhiteningBasis([...vectors.values()], 8, 5, 15);
  assert.ok(basis.mu[0]! > 0.5);
  assert.equal(basis.pcs.length, 5);

  // Mutating SegmentedVectorSoa increments mutationVersion and refreshes cached basis.
  const vBefore = soa.mutationVersion;
  assert.equal(soa.upsert("c4", makeUnitVec([0.9, 0.9, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0])), true);
  assert.ok(soa.mutationVersion > vBefore);
  const wAfter = computeWhitenedScores(ctxSoa);
  assert.ok(wAfter[4]! > wSoa[4]!);
});

test("computeRocchioScores expands toward top-5 f0 anchors and degrades cleanly without queryVector", () => {
  const { candidates, queryVector, vectors, soa } = makeFixture();
  const rSoa = computeRocchioScores({
    candidates,
    queryText: "Kyoto bullet train",
    queryVector,
    vectorSoa: soa,
  });
  const rMap = computeRocchioScores({
    candidates,
    queryText: "Kyoto bullet train",
    queryVector,
    feedbackVectors: vectors,
  });
  for (let i = 0; i < candidates.length; i++) {
    assert.ok(Math.abs(rSoa[i]! - rMap[i]!) < 1e-5);
  }
  assert.ok(rSoa[0]! > rSoa[4]!);
  assert.ok(rSoa[1]! > rSoa[5]!);

  const lexicalOnly: RerankContext = { candidates, queryText: "Kyoto bullet train" };
  assert.deepEqual(computeWhitenedScores(lexicalOnly), new Float64Array(candidates.length));
  assert.deepEqual(computeRocchioScores(lexicalOnly), new Float64Array(candidates.length));
});

test("createMlpV3Residual matches between eager matrix and lazy columns and runs via CONVERGED_BIDIR_CROSS_V3_GRAPH", async () => {
  const { candidates, queryVector, soa } = makeFixture();
  const context: RerankContext = {
    candidates,
    queryText: "Kyoto bullet train",
    queryVector,
    vectorSoa: soa,
    terminalLimit: 5,
  };
  const columns = evaluateConvergedColumns(
    context,
    matchConvergedResponses(context),
    addressConvergedResponses(context),
  );
  const matrix = materializeConverged(columns);

  const evalEager = createMlpV3Residual(matrix, context);
  const evalLazy = createMlpV3Residual(columns, context);
  for (let i = 0; i < candidates.length; i++) {
    const a = evalEager(i);
    const b = evalLazy(i);
    assert.ok(Number.isFinite(a) && Math.abs(a) <= 0.85);
    assert.ok(Math.abs(a - b) < 1e-12, `eager vs lazy mismatch at ${i}: ${a} vs ${b}`);
  }

  // Pure lexical path stays bounded and finite.
  const lexContext: RerankContext = { candidates, queryText: "Kyoto bullet train" };
  const lexEval = createMlpV3Residual(matrix, lexContext);
  for (let i = 0; i < candidates.length; i++) {
    const val = lexEval(i);
    assert.ok(Number.isFinite(val) && Math.abs(val) <= 0.85);
  }

  const ranked = rerankCandidatesWithGraph(
    candidates,
    "Kyoto bullet train",
    CONVERGED_BIDIR_CROSS_V3_GRAPH,
    undefined,
    undefined,
    5,
    undefined,
    undefined,
    queryVector,
    soa,
  );
  assert.equal(ranked.length, 5);
  assert.ok(
    ranked.every(({ combinedScore }) => Number.isFinite(combinedScore) && combinedScore > 0),
  );
  assert.equal(ranked[0]?.id, "c0");
});
