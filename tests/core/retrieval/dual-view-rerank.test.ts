import assert from "node:assert/strict";
import test from "node:test";

import {
  HostLoadGovernor,
  LocalWorkerThreadPool,
  SchedulingDomain,
  UnifiedRuntimeScheduler,
  withRuntimePolicy,
} from "../../../src/compute/runtime/index.ts";
import { SegmentedVectorSoa } from "../../../src/compute/segmented-vector-soa.ts";
import { resolveEffectiveNmgConfig } from "../../../src/config/runtime-config.ts";
import {
  packCandidateFrame,
  unpackCandidateFrame,
} from "../../../src/engine/operators/candidate-frame.ts";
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
  snapshotWhiteningFrame,
} from "../../../src/engine/operators/dual-view-rerank.ts";
import {
  rankCandidatesForSearch,
  rerankCandidatesWithGraph,
} from "../../../src/engine/operators/piecewise-rerank.ts";
import type { RerankCandidate, RerankContext } from "../../../src/engine/operators/rerank-types.ts";

function unexpectedBridge(): never {
  assert.fail("Rocchio must not request bridge feedback");
}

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

  // Mutating SegmentedVectorSoa increments mutationVersion and refreshes cached basis for tiny stores (<64 rows).
  const vBefore = soa.mutationVersion;
  assert.equal(soa.upsert("c4", makeUnitVec([0.9, 0.9, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0])), true);
  assert.ok(soa.mutationVersion > vBefore);
  const wAfter = computeWhitenedScores(ctxSoa);
  assert.ok(wAfter[4]! > wSoa[4]!);
});

test("computeWhitenedScores matches direct whitening identity and supports DataFusion precomputed views", () => {
  const { candidates, queryVector, vectors, soa } = makeFixture();
  const dim = queryVector.length;
  const basis = computeWhiteningBasis([...vectors.values()], dim, 5);
  const project = (v: Float32Array) => {
    const out = new Float32Array(dim);
    for (let d = 0; d < dim; d++) out[d] = v[d]! - basis.mu[d]!;
    for (const u of basis.pcs) {
      let p = 0;
      for (let d = 0; d < dim; d++) p += out[d]! * u[d]!;
      for (let d = 0; d < dim; d++) out[d] = out[d]! - p * u[d]!;
    }
    return makeUnitVec(Array.from(out));
  };
  const qW = project(queryVector);
  const rawWhite = new Map<string, number>();
  for (const c of candidates) {
    const vW = project(vectors.get(c.id)!);
    let dot = 0;
    for (let d = 0; d < dim; d++) dot += qW[d]! * vW[d]!;
    rawWhite.set(c.id, dot);
  }
  const zIdentity = computeWhitenedScores({
    candidates,
    queryText: "Kyoto bullet train",
    queryVector,
    vectorSoa: soa,
  });
  const zPrecomputed = computeWhitenedScores({
    candidates,
    queryText: "Kyoto bullet train",
    queryVector,
    precomputedWhiteScores: rawWhite,
  });
  for (let i = 0; i < candidates.length; i++) {
    assert.ok(
      Math.abs(zIdentity[i]! - zPrecomputed[i]!) < 1e-4,
      `identity mismatch at ${i}: ${zIdentity[i]} vs ${zPrecomputed[i]}`,
    );
  }

  // DataFusion Rocchio path fetches only top-K anchor vectors and scores in backend.
  const fetchedIds: string[] = [];
  let scoredIdsCount = 0;
  const rDf = computeRocchioScores({
    candidates,
    queryText: "Kyoto bullet train",
    queryVector,
    datafusionVectors: {
      resolveSlots: unexpectedBridge,
      feedbackMean: unexpectedBridge,
      feedbackMax: unexpectedBridge,
      getVectorsByIds(ids) {
        fetchedIds.push(...ids);
        const out = new Map<string, Float32Array>();
        for (const id of ids) {
          const v = vectors.get(id);
          if (v) out.set(id, v);
        }
        return out;
      },
      scoreQueryForIds(q, ids) {
        scoredIdsCount = ids.length;
        return Float64Array.from(
          ids.map((id) => {
            const v = vectors.get(id);
            if (!v) return Number.NaN;
            let s = 0;
            for (let d = 0; d < dim; d++) s += q[d]! * v[d]!;
            return s;
          }),
        );
      },
    },
  });
  const rSoa = computeRocchioScores({
    candidates,
    queryText: "Kyoto bullet train",
    queryVector,
    vectorSoa: soa,
  });
  assert.equal(fetchedIds.length, 5);
  assert.equal(scoredIdsCount, candidates.length);
  for (let i = 0; i < candidates.length; i++) {
    assert.ok(Math.abs(rDf[i]! - rSoa[i]!) < 1e-5);
  }
});

test("SOA whitening cache uses drift-threshold lazy invalidation for corpora >= 64 rows", () => {
  const dim = 8;
  const count = 80;
  const soa = new SegmentedVectorSoa({ dimensions: dim, segmentCapacity: 128 });
  const candidates: RerankCandidate[] = [];
  for (let i = 0; i < count; i++) {
    const raw = Array.from({ length: dim }, (_, d) =>
      d === 0 ? 1.0 : Math.sin((i + 1) * (d + 1) * 0.37),
    );
    const id = `doc_${i}`;
    soa.upsert(id, makeUnitVec(raw));
    candidates.push({
      id,
      statement: `doc ${i}`,
      combinedScore: 1 - i * 0.01,
      eventTime: "2025-10-01T08:00:00.000Z",
      sessionId: `s${i % 4}`,
      turnOrdinal: i,
      nodeId: id,
    });
  }
  const queryVector = makeUnitVec([1, 0.5, 0.2, 0, 0, 0, 0, 0]);
  const ctx: RerankContext = { candidates, queryText: "drift", queryVector, vectorSoa: soa };
  const initial = computeWhitenedScores(ctx);

  // One mutation (< max(64, 5% * 80) = 64) reuses the cached basis without refitting.
  soa.upsert("doc_80", makeUnitVec([0, 0, 0, 0, 0, 0, 0, 1]));
  const afterOne = computeWhitenedScores(ctx);
  for (let i = 0; i < count; i++) {
    assert.equal(afterOne[i], initial[i]);
  }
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

  // Rank-collapse guard: N <= 6 centered vectors have rank <= 5 and must degrade zWhite5 to zero.
  const tinyCandidates = candidates.slice(0, 6);
  const tinySoa = new SegmentedVectorSoa({ dimensions: queryVector.length, segmentCapacity: 16 });
  for (const c of tinyCandidates) tinySoa.upsert(c.id, vectors.get(c.id)!);
  assert.deepEqual(
    computeWhitenedScores({
      candidates: tinyCandidates,
      queryText: "Kyoto bullet train",
      queryVector,
      vectorSoa: tinySoa,
    }),
    new Float64Array(6),
  );
  assert.deepEqual(computeWhiteningBasis([...vectors.values()].slice(0, 6), 8, 5).pcs, []);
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

  // N=6 DataFusion path without precomputedWhiteScores must still evaluate zRocchio via datafusionVectors.
  const tinyCandidates = candidates.slice(0, 6);
  const tinyVectors = new Map(
    tinyCandidates.map((c) => [
      c.id,
      makeUnitVec(
        [...Array(queryVector.length)].map((_, d) => ((c.id.charCodeAt(1) + d) % 7) + 0.1),
      ),
    ]),
  );
  const tinySoa = new SegmentedVectorSoa({ dimensions: queryVector.length, segmentCapacity: 16 });
  for (const [id, vec] of tinyVectors) tinySoa.upsert(id, vec);
  const tinySoaCtx: RerankContext = {
    candidates: tinyCandidates,
    queryText: "Kyoto bullet train",
    queryVector,
    vectorSoa: tinySoa,
  };
  const tinyDfCtx: RerankContext = {
    candidates: tinyCandidates,
    queryText: "Kyoto bullet train",
    queryVector,
    datafusionVectors: {
      resolveSlots: unexpectedBridge,
      feedbackMean: unexpectedBridge,
      feedbackMax: unexpectedBridge,
      getVectorsByIds(ids) {
        const out = new Map<string, Float32Array>();
        for (const id of ids) {
          const v = tinyVectors.get(id);
          if (v) out.set(id, v);
        }
        return out;
      },
      scoreQueryForIds(q, ids) {
        return Float64Array.from(
          ids.map((id) => {
            const v = tinyVectors.get(id);
            if (!v) return Number.NaN;
            let s = 0;
            for (let d = 0; d < q.length; d++) s += q[d]! * v[d]!;
            return s;
          }),
        );
      },
    },
  };
  const tinyCols = evaluateConvergedColumns(
    tinySoaCtx,
    matchConvergedResponses(tinySoaCtx),
    addressConvergedResponses(tinySoaCtx),
  );
  const tinyMatrix = materializeConverged(tinyCols);
  const evalTinySoa = createMlpV3Residual(tinyMatrix, tinySoaCtx);
  const evalTinyDf = createMlpV3Residual(tinyMatrix, tinyDfCtx);
  for (let i = 0; i < tinyCandidates.length; i++) {
    assert.ok(
      Math.abs(evalTinySoa(i) - evalTinyDf(i)) < 1e-5,
      `tiny DF vs SOA residual mismatch at ${i}: ${evalTinyDf(i)} vs ${evalTinySoa(i)}`,
    );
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

test("Rocchio merges unordered and tied feedback probes without excluding any scoring rows", () => {
  const fixture = makeFixture();
  const candidates = Array.from({ length: 67 }, (_, i) => ({
    ...fixture.candidates[0]!,
    id: String(i),
    combinedScore: (i * 23) % 9,
  }));
  const expected = candidates
    .map((_, i) => i)
    .sort((a, b) => candidates[b]!.combinedScore - candidates[a]!.combinedScore || a - b)
    .slice(0, 20)
    .map(String);
  const probed: string[] = [];
  let scored = 0;
  computeRocchioScores({
    candidates,
    queryText: "test",
    queryVector: fixture.queryVector,
    datafusionVectors: {
      resolveSlots: unexpectedBridge,
      feedbackMean: unexpectedBridge,
      feedbackMax: unexpectedBridge,
      getVectorsByIds(ids) {
        probed.push(...ids);
        return new Map(
          ids.filter((id) => expected.indexOf(id) >= 15).map((id) => [id, fixture.queryVector]),
        );
      },
      scoreQueryForIds(_query, ids) {
        scored = ids.length;
        return new Float64Array(ids.length);
      },
    },
  });
  assert.deepEqual(probed, expected);
  assert.equal(scored, candidates.length);
});

test("computeWhitenedScores matches explicit residual norm and invalidates cached invNorm on mutation", () => {
  const { candidates, queryVector, soa } = makeFixture();
  const dim = queryVector.length;
  // Build reference scores via explicit residual vector subtraction.
  const vecs = candidates.map((c) => soa.getNormalizedRow(c.id)!);
  const basis = computeWhiteningBasis(vecs, dim);
  const mu = basis.mu;
  const pcs = basis.pcs;
  const qCentered = new Float64Array(dim);
  for (let d = 0; d < dim; d++) qCentered[d] = queryVector[d]! - mu[d]!;
  for (const u of pcs) {
    let p = 0;
    for (let d = 0; d < dim; d++) p += qCentered[d]! * u[d]!;
    for (let d = 0; d < dim; d++) qCentered[d] = qCentered[d]! - p * u[d]!;
  }
  let qNorm = 0;
  for (let d = 0; d < dim; d++) qNorm += qCentered[d]! * qCentered[d]!;
  qNorm = Math.sqrt(qNorm);
  const rawRef = vecs.map((v) => {
    const res = new Float64Array(dim);
    for (let d = 0; d < dim; d++) res[d] = v[d]! - mu[d]!;
    for (const u of pcs) {
      let p = 0;
      for (let d = 0; d < dim; d++) p += res[d]! * u[d]!;
      for (let d = 0; d < dim; d++) res[d] = res[d]! - p * u[d]!;
    }
    let dotProd = 0;
    let rNorm = 0;
    for (let d = 0; d < dim; d++) {
      dotProd += qCentered[d]! * res[d]!;
      rNorm += res[d]! * res[d]!;
    }
    return dotProd / (qNorm * Math.sqrt(rNorm));
  });
  const mean = rawRef.reduce((a, b) => a + b, 0) / rawRef.length;
  const std = Math.sqrt(rawRef.reduce((a, b) => a + (b - mean) ** 2, 0) / rawRef.length);
  const expected = rawRef.map((s) => (s - mean) / std);

  const ctx: RerankContext = { candidates, queryText: "kyoto", queryVector, vectorSoa: soa };
  const first = computeWhitenedScores(ctx);
  const second = computeWhitenedScores(ctx);
  for (let i = 0; i < candidates.length; i++) {
    assert.ok(Math.abs(first[i]! - expected[i]!) < 1e-4, `mismatch at ${i}`);
    assert.equal(second[i], first[i]);
  }

  // Mutating one row invalidates cached invNorms even when basis is reused (below drift refit).
  const flipped = makeUnitVec([0.9, -0.8, 0.2, 0.1, 0.0, 0.0, 0.0, 0.0]);
  assert.equal(soa.upsert("c0", flipped), true);
  const afterMutate = computeWhitenedScores(ctx);
  assert.ok(Math.abs(afterMutate[0]! - first[0]!) > 0.1);
});

function buildOffloadCorpus(totalRows: number, dim: number) {
  const soa = new SegmentedVectorSoa({ dimensions: dim, segmentCapacity: 128 });
  const candidates: RerankCandidate[] = [];
  for (let i = 0; i < totalRows; i++) {
    const raw = Array.from({ length: dim }, (_, d) =>
      d === 0 ? 1.0 : Math.sin((i + 1) * (d + 2) * 0.41) + Math.cos((i + 3) * (d + 1) * 0.17),
    );
    const id = `doc_${i}`;
    soa.upsert(id, makeUnitVec(raw));
    candidates.push({
      id,
      statement: `Session ${i % 6} turn ${i}: discussion about sqlite vector pipeline ${i % 5 === 0 ? "kyoto train" : "deploy budget"}`,
      combinedScore: 2 - i * 0.005,
      bm25: i % 3 === 0 ? 4.5 - i * 0.01 : 0,
      vectorScore: 0.9 - i * 0.002,
      eventTime: i % 4 === 0 ? "2026-06-01T10:00:00.000Z" : null,
      createdAt: "2026-06-01T10:00:00.000Z",
      sessionId: `s${i % 6}`,
      turnOrdinal: i % 7 === 0 ? null : i,
      nodeId: `n${i}`,
    });
  }
  const queryVector = makeUnitVec([0.9, 0.4, -0.2, 0.3, 0.1, -0.5, 0.2, 0.1]);
  return { soa, candidates, queryVector };
}

test("CandidateFrame round-trips all fields, whitening snapshot, and preserves caller queryVector", () => {
  const { soa, candidates, queryVector } = buildOffloadCorpus(24, 8);
  const queryCopy = new Float32Array(queryVector);
  const sparseCandidate: RerankCandidate = {
    id: candidates[1]!.id,
    statement: candidates[1]!.statement,
    combinedScore: candidates[1]!.combinedScore,
    eventTime: null,
    sessionId: null,
    nodeId: candidates[1]!.nodeId,
  };
  const rich: RerankCandidate[] = [
    {
      ...candidates[0]!,
      tailPick: true,
      normalizedStatement: "norm 0",
      markers: [{ kind: "aml_session", attributes: { session_id: "s0" } }],
      matchedTerms: ["kyoto"],
      evidenceId: "ev_0",
      stateKey: "k0",
      predicateKey: "p0",
      supersedesId: "old_0",
      relatedMemoryIds: ["doc_1"],
    },
    sparseCandidate,
    { ...candidates[2]!, turnOrdinal: null },
    { ...candidates[3]!, turnOrdinal: 0 },
    ...candidates.slice(4),
  ];
  const whiteningSnapshot = snapshotWhiteningFrame(soa, rich, 8);
  assert.ok(whiteningSnapshot);
  const { frame, transferables } = packCandidateFrame(rich, {
    queryVector,
    vectorSoa: soa,
    whiteningSnapshot,
  });
  assert.ok(transferables.every((buf) => buf !== queryVector.buffer));
  assert.equal(queryVector.byteLength, queryCopy.byteLength);
  assert.deepEqual(queryVector, queryCopy);

  const unpacked = unpackCandidateFrame(frame);
  assert.deepEqual(unpacked.candidates, rich);
  assert.deepEqual(unpacked.queryVector, queryCopy);
  assert.ok(unpacked.vectorSoa);
  assert.ok(unpacked.whiteningFrame);
  assert.deepEqual(unpacked.vectorSoa.computeMean(), soa.computeMean());

  const zInline = computeWhitenedScores({
    candidates: rich,
    queryText: "kyoto train",
    queryVector,
    vectorSoa: soa,
  });
  const zFrame = computeWhitenedScores({
    candidates: unpacked.candidates,
    queryText: "kyoto train",
    queryVector: unpacked.queryVector,
    vectorSoa: unpacked.vectorSoa,
    whiteningFrame: unpacked.whiteningFrame,
  });
  assert.deepEqual(zFrame, zInline);

  // Feedback vectors round-trip preserves exact map entries without detaching queryVector.
  const fbMap = new Map<string, Float32Array>();
  for (let i = 0; i < 6; i++) fbMap.set(rich[i]!.id, soa.getNormalizedRow(rich[i]!.id)!);
  const fbPacked = packCandidateFrame(rich, { queryVector, feedbackVectors: fbMap });
  const fbUnpacked = unpackCandidateFrame(fbPacked.frame);
  assert.equal(fbUnpacked.feedbackVectors?.size, 6);
  for (const [id, vec] of fbMap) assert.deepEqual(fbUnpacked.feedbackVectors?.get(id), vec);
});

test("CONVERGED_BIDIR_CROSS_V3_GRAPH offloads bit-identically via CandidateFrame on exhaustive and shortlisted pools", async () => {
  const governor = new HostLoadGovernor();
  governor.sampleHost = () => ({
    ...governor.evaluateSample({ eventLoopUtilization: 0, p99DelayMs: 0, nowMs: Date.now() }),
    recommendedWorkers: 2,
    preferWorkerOffload: true,
  });
  const pool = new LocalWorkerThreadPool({ maxWorkers: 1, minWarmWorkers: 1 });
  pool.estimatedQueueWaitMs = () => 0;
  const scheduler = new UnifiedRuntimeScheduler({
    domain: new SchedulingDomain("bidir-host", [pool]),
    governor,
    objective: "throughput",
    minOffloadCpuMs: 0.1,
  });
  const policy = resolveEffectiveNmgConfig({
    l1: { runtime: { objective: "throughput", minOffloadCpuMs: 0.1, maxWorkers: 1 } },
  }).runtime;
  try {
    for (const [totalRows, takeCount] of [
      [48, 48],
      [300, 180],
    ] as const) {
      // Seed deterministic CPU estimate per pool size (the dim=8 fixture runs in ~1ms).
      scheduler.costModel.observe("converged_bidir_rank_batch", {
        cpuMs: 2_000,
        serializedBytes: 1_000_000,
        communicationMs: 0.1,
        itemCount: takeCount,
      });
      const { soa, candidates, queryVector } = buildOffloadCorpus(totalRows, 8);
      const poolCandidates = candidates.slice(0, takeCount);
      const inline = rerankCandidatesWithGraph(
        poolCandidates,
        "kyoto train sqlite",
        CONVERGED_BIDIR_CROSS_V3_GRAPH,
        undefined,
        undefined,
        20,
        undefined,
        undefined,
        queryVector,
        soa,
        undefined,
        undefined,
        undefined,
        soa,
      );
      const counts = new Map<string, number>();
      const trace = Object.assign(() => {}, {
        count: (key: string, value: number) => counts.set(key, value),
      });
      const offloaded = await withRuntimePolicy(
        policy,
        () =>
          rankCandidatesForSearch(
            poolCandidates,
            "kyoto train sqlite",
            CONVERGED_BIDIR_CROSS_V3_GRAPH,
            trace,
            undefined,
            20,
            undefined,
            undefined,
            queryVector,
            soa,
            undefined,
            undefined,
            undefined,
            soa,
          ),
        scheduler,
      );
      assert.equal(counts.get("ranking.workerNodes"), 1);
      assert.deepEqual(offloaded, inline);
      assert.equal(queryVector.byteLength, 8 * 4);
    }

    // Verify CJK query parity when caller passes optional cjkPostings (worker scans full text).
    const { soa, candidates, queryVector } = buildOffloadCorpus(48, 8);
    const cjkCandidates: RerankCandidate[] = candidates.map((c, i) => ({
      ...c,
      statement: i % 3 === 0 ? `京都 新干线 sqlite 讨论 ${i}` : `部署 预算 vector pipeline ${i}`,
    }));
    const idToProjRow = new Map(cjkCandidates.map((c, i) => [c.id, i]));
    const kyotoRows = Int32Array.from(cjkCandidates.flatMap((_, i) => (i % 3 === 0 ? [i] : [])));
    const cjkPostings = {
      recordCount: cjkCandidates.length,
      idToProjRow,
      postings: new Map([
        ["京都", kyotoRows],
        ["新干", kyotoRows],
        ["干线", kyotoRows],
      ]),
    };
    scheduler.costModel.observe("converged_bidir_rank_batch", {
      cpuMs: 2_000,
      serializedBytes: 1_000_000,
      communicationMs: 0.1,
      itemCount: 48,
    });
    const inlineCjk = rerankCandidatesWithGraph(
      cjkCandidates,
      "京都 新干线 sqlite",
      CONVERGED_BIDIR_CROSS_V3_GRAPH,
      undefined,
      undefined,
      20,
      undefined,
      undefined,
      queryVector,
      soa,
      cjkPostings,
      undefined,
      undefined,
      soa,
    );
    const cjkCounts = new Map<string, number>();
    const cjkTrace = Object.assign(() => {}, {
      count: (key: string, value: number) => cjkCounts.set(key, value),
    });
    const offloadedCjk = await withRuntimePolicy(
      policy,
      () =>
        rankCandidatesForSearch(
          cjkCandidates,
          "京都 新干线 sqlite",
          CONVERGED_BIDIR_CROSS_V3_GRAPH,
          cjkTrace,
          undefined,
          20,
          undefined,
          undefined,
          queryVector,
          soa,
          cjkPostings,
          undefined,
          undefined,
          soa,
        ),
      scheduler,
    );
    assert.equal(cjkCounts.get("ranking.workerNodes"), 1);
    assert.deepEqual(offloadedCjk, inlineCjk);
  } finally {
    await scheduler.close();
  }
});
