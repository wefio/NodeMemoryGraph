import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  LOCAL_MEMORY_NAMESPACE,
  SqliteMemoryBackend,
} from "../../../src/backends/sqlite/sqlite-backend.ts";
import { MemoryEngine } from "../../../src/engine/engine.ts";
import {
  bm25fFieldScoreOperator,
  computeBm25fPoolScores,
  computeConceptPivotDeltas,
  conceptPivotOperator,
} from "../../../src/engine/operators/bm25f-neighborhoods.ts";
import { fusedBm25 } from "../../../src/engine/operators/fused-bm25.ts";
import {
  computeIncrementalBm25PoolScores,
  incrementalBm25ScoreOperator,
} from "../../../src/engine/operators/incremental-bm25.ts";
import {
  CONSERVATIVE_SMOOTH_KSENSITIVE_RERANK_GRAPH,
  DEFAULT_SMOOTH_KSENSITIVE_RERANK_GRAPH,
  createSmoothKSensitiveRerankGraph,
  rankCandidatesForSearch,
  rerankCandidatesWithGraph,
} from "../../../src/engine/operators/piecewise-rerank.ts";
import { baseScored, type RerankCandidate } from "../../../src/engine/operators/rerank-types.ts";
import {
  NMG_NAMED_RECIPES,
  resolveEffectiveNmgConfig,
} from "../../../src/scheduler/config/runtime-config.ts";

function makeCandidate(
  id: string,
  statement: string,
  combinedScore: number,
  extra: Partial<RerankCandidate> = {},
): RerankCandidate {
  return {
    id,
    statement,
    combinedScore,
    eventTime: "2026-06-01T10:00:00.000Z",
    sessionId: "sess-1",
    nodeId: "node-1",
    ...extra,
  };
}

test("exhaustive term statistics let a memory beyond the base score pool win", () => {
  const candidates = Array.from({ length: 200 }, (_, i) =>
    makeCandidate("filler-" + i, "A mundane weather note.", 0.5),
  );
  candidates.push(makeCandidate("match", "Espresso grinder bearing.", 0.4));
  const options = {
    bm25fWeight: 1,
    coverageWeight: 0,
    proximityWeight: 0,
    recencyStart: 0,
    recencyPeak: 0,
    turnMax: 0,
    sessionMax: 0,
    lineageMax: 0,
    conceptMax: 0,
  };
  const winner = (fullCandidateTermPool: boolean) =>
    rerankCandidatesWithGraph(
      candidates,
      "espresso grinder",
      createSmoothKSensitiveRerankGraph({ ...options, fullCandidateTermPool }),
    )[0]?.id;
  assert.notEqual(winner(false), "match");
  assert.equal(winner(true), "match");
});

test("DEFAULT_SMOOTH_KSENSITIVE_RERANK_GRAPH preserves candidates/score scale, boosts head precision, and lifts adjacent turns", async () => {
  const candidates: RerankCandidate[] = [
    makeCandidate("anchor", "Alice visited Kyoto with her sister in spring.", 0.95, {
      turnOrdinal: 5,
    }),
    makeCandidate("filler-1", "Random weather note from Tuesday.", 0.89, {
      sessionId: "sess-a",
      turnOrdinal: 1,
    }),
    makeCandidate("filler-2", "Another unrelated shopping list note.", 0.88, {
      sessionId: "sess-b",
      turnOrdinal: 1,
    }),
    makeCandidate("prec-winner", "Alice booked her Kyoto ryokan and train pass in Kyoto.", 0.91, {
      sessionId: "sess-trip",
      turnOrdinal: 1,
    }),
    makeCandidate("adj-turn", "She bought a green matcha tin near the station there.", 0.72, {
      turnOrdinal: 6,
    }),
  ];

  const ordered = await rankCandidatesForSearch(
    candidates,
    "Where did Alice book her Kyoto ryokan and train?",
    DEFAULT_SMOOTH_KSENSITIVE_RERANK_GRAPH,
  );
  assert.equal(ordered.length, candidates.length);
  assert.deepEqual(new Set(ordered.map((c) => c.id)), new Set(candidates.map((c) => c.id)));
  assert.equal(ordered[0]?.id, "prec-winner");
  for (let i = 1; i < ordered.length; i += 1) {
    assert.ok(ordered[i - 1]!.combinedScore >= ordered[i]!.combinedScore);
  }
  const adjIdx = ordered.findIndex((c) => c.id === "adj-turn");
  assert.ok(adjIdx >= 0 && adjIdx < 4);
});

test("CONSERVATIVE_SMOOTH_KSENSITIVE_RERANK_GRAPH and custom overrides compose in rerankCandidatesWithGraph", () => {
  const candidates: RerankCandidate[] = [
    makeCandidate("a", "Carol ordered Ethiopian roast coffee beans online.", 0.9),
    makeCandidate("b", "Carol prefers pour-over coffee over espresso.", 0.86),
    makeCandidate("c", "Unrelated reminder about dentist appointment.", 0.5),
  ];

  const conservative = rerankCandidatesWithGraph(
    candidates,
    "What coffee roast did Carol order?",
    CONSERVATIVE_SMOOTH_KSENSITIVE_RERANK_GRAPH,
  );
  assert.equal(conservative[0]?.id, "a");

  const custom = createSmoothKSensitiveRerankGraph({
    id: "custom-smooth",
    coverageWeight: 0.9,
    bm25fWeight: 0,
    turnMax: 0,
    sessionMax: 0,
    conceptMax: 0,
    lineageMax: 0,
  });
  const customRanked = rerankCandidatesWithGraph(
    candidates,
    "Does Carol prefer pour-over over espresso?",
    custom,
  );
  assert.equal(customRanked[0]?.id, "b");
});

test("SQLite MemoryEngine.search executes smooth-ksensitive named recipes cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-smooth-rerank-"));
  const dbPath = join(dir, "memory.sqlite");
  const backend = new SqliteMemoryBackend(dbPath, LOCAL_MEMORY_NAMESPACE);
  try {
    const engine = new MemoryEngine(backend, () => "2026-06-15T12:00:00.000Z");
    await engine.remember({
      nodeName: "Travel",
      statement: "Elena reserved a window seat on the Osaka bullet train.",
      memoryType: "event",
      importedEvidence: {
        role: "user",
        sessionId: "s-trip",
        sourceMessageId: "1",
        sourceRef: "test://trip/1",
        content: "Elena reserved a window seat on the Osaka bullet train.",
      },
    });
    await engine.remember({
      nodeName: "Travel",
      statement: "The bento box cost twelve dollars at the platform.",
      memoryType: "event",
      importedEvidence: {
        role: "user",
        sessionId: "s-trip",
        sourceMessageId: "2",
        sourceRef: "test://trip/2",
        content: "The bento box cost twelve dollars at the platform.",
      },
    });

    assert.ok(NMG_NAMED_RECIPES["smooth-ksensitive-v1"]);
    assert.ok(NMG_NAMED_RECIPES["smooth-ksensitive-conservative"]);

    const res = await engine.search("Osaka bullet train reservation", {
      limit: 5,
      rerankGraph: NMG_NAMED_RECIPES["smooth-ksensitive-v1"],
    });
    assert.ok(res.results.length >= 1);
    assert.match(res.results[0]!.memory.statement, /Osaka bullet train/);
  } finally {
    await backend.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("memory.candidate_rerank defaults to converged-bidir-cross-v3 while preserving v2, v1, converged-retrieval-v1 and smooth-packed-lexical rollback", () => {
  const resolved = resolveEffectiveNmgConfig({ environment: {} }).resolveGraph(
    "memory.candidate_rerank",
  );
  assert.equal(resolved.id, "converged-bidir-cross-v3");
  assert.equal(NMG_NAMED_RECIPES["converged-bidir-cross-v2"]?.id, "converged-bidir-cross-v2");
  assert.equal(NMG_NAMED_RECIPES["converged-bidir-cross-v1"]?.id, "converged-bidir-cross-v1");
  assert.equal(NMG_NAMED_RECIPES["converged-retrieval-v1"]?.id, "converged-retrieval-v1");
  assert.equal(NMG_NAMED_RECIPES["smooth-packed-lexical-v1"]?.id, "smooth-packed-lexical-v1");
});

test("fast unsorted pool helpers match operator score deltas on ASCII and CJK candidates", () => {
  const candidates: RerankCandidate[] = [
    makeCandidate("c1", "Elena booked a window seat on the Tokyo bullet train in autumn.", 0.92, {
      markers: [{ kind: "recall_cue", attributes: { text: "shinkansen ticket" } }],
      eventTime: "2025-10-14T08:00:00.000Z",
    }),
    makeCandidate("c2", "东京新干线车票预订与京都旅馆行程确认。", 0.88, {
      markers: [{ kind: "recall_cue", attributes: { text: "新干线 车票" } }],
      eventTime: "2025-10-15T08:00:00.000Z",
    }),
    makeCandidate("c3", "General grocery list for milk, bread, and apples.", 0.85, {
      eventTime: "2025-10-16T08:00:00.000Z",
    }),
    makeCandidate("c4", "Shinkansen Kyoto bullet train departure schedule from Tokyo.", 0.8, {
      markers: [{ kind: "recall_cue", attributes: { text: "kyoto schedule" } }],
      eventTime: "2025-10-17T08:00:00.000Z",
    }),
  ];

  for (const queryText of ["Tokyo Tokyo train ticket", "东京新干线车票"]) {
    const base = baseScored(candidates);
    const ctx = { queryText, candidates };

    const incFast = computeIncrementalBm25PoolScores(candidates, queryText, {
      variant: "bm25_qtf",
      k1: 1.5,
      b: 0.75,
      k3: 8.0,
    });
    const incOp = incrementalBm25ScoreOperator({ default: base }, ctx, {
      variant: "bm25_qtf",
      k1: 1.5,
      b: 0.75,
      k3: 8.0,
      weight: 1,
    }) as readonly { id: string; score: number }[];
    const incOpMap = new Map(incOp.map((e) => [e.id, e.score]));

    const bm25fFast = computeBm25fPoolScores(candidates, queryText);
    const bm25fOp = bm25fFieldScoreOperator({ default: base }, ctx, { weight: 1 }) as readonly {
      id: string;
      score: number;
    }[];
    const bm25fOpMap = new Map(bm25fOp.map((e) => [e.id, e.score]));
    const bm25fWeight = 0.61;
    const qtfWeight = 0.17;
    const fused = fusedBm25(candidates, queryText, { bm25fWeight, qtfWeight });

    const conceptFast = computeConceptPivotDeltas(
      candidates,
      base.map((e) => e.id),
      1,
      5,
    );
    const conceptOp = conceptPivotOperator({ default: base }, ctx, {
      weight: 1,
      anchorTopK: 5,
    }) as readonly { id: string; score: number }[];
    const conceptOpMap = new Map(conceptOp.map((e) => [e.id, e.score]));

    candidates.forEach((c, idx) => {
      assert.ok(Math.abs(incFast[idx]! - (incOpMap.get(c.id)! - c.combinedScore)) < 1e-12);
      assert.ok(Math.abs(bm25fFast[idx]! - (bm25fOpMap.get(c.id)! - c.combinedScore)) < 1e-12);
      const field = bm25fOpMap.get(c.id)! - c.combinedScore;
      const qtf = incOpMap.get(c.id)! - c.combinedScore;
      assert.ok(Math.abs(fused[idx]! - (bm25fWeight * field + qtfWeight * qtf)) < 1e-12);
      assert.ok(Math.abs(conceptFast[idx]! - (conceptOpMap.get(c.id)! - c.combinedScore)) < 1e-12);
    });
  }
});

test("fused BM25 normalizes each weighted lane over the selected candidate subset", () => {
  const candidates = [
    makeCandidate("field", "running running", 0),
    makeCandidate("outside", "running running running running running running", 0),
    makeCandidate("qtf", "run run run run", 0),
  ];
  const poolIndices = [2, 0];
  const field = fusedBm25(candidates, "running", { bm25fWeight: 0.7, qtfWeight: 0, poolIndices });
  const qtf = fusedBm25(candidates, "running", { bm25fWeight: 0, qtfWeight: 0.3, poolIndices });
  const both = fusedBm25(candidates, "running", { bm25fWeight: 0.7, qtfWeight: 0.3, poolIndices });
  assert.ok(Math.abs(field[0]! - 0.7) < 1e-12);
  assert.deepEqual([...field.slice(1)], [0, 0]);
  assert.ok(qtf[0]! > 0 && qtf[0]! < qtf[2]!);
  assert.ok(Math.abs(qtf[2]! - 0.3) < 1e-12);
  assert.deepEqual([...both], [field[0]! + qtf[0]!, 0, qtf[2]!]);
  assert.deepEqual(
    [...fusedBm25(candidates, "absent", { bm25fWeight: 0.7, qtfWeight: 0.3, poolIndices })],
    [0, 0, 0],
  );
});

test("short precision half-lives keep QTF separate from the BM25F curve", () => {
  const candidates = [
    makeCandidate("anchor", "unrelated", 3),
    makeCandidate("qtf", "run run run run", 0),
    makeCandidate("field", "running", 0),
  ];
  const qtf = computeIncrementalBm25PoolScores(candidates, "running", { variant: "bm25_qtf" });
  const options = {
    precStart: 1,
    bm25fWeight: (qtf[1]! - qtf[2]!) / 2,
    intentRatio: 0,
    coverageWeight: 0,
    proximityWeight: 0,
    recencyStart: 0,
    recencyPeak: 0,
    turnMax: 0,
    sessionMax: 0,
    conceptMax: 0,
    lineageMax: 0,
  };
  const rank = (precDecayK: number) =>
    rerankCandidatesWithGraph(
      candidates,
      "running",
      createSmoothKSensitiveRerankGraph({ ...options, precDecayK }),
    ).map((c) => c.id);
  assert.deepEqual(rank(4), ["anchor", "qtf", "field"]);
  assert.deepEqual(rank(0.5), ["anchor", "field", "qtf"]);
});
