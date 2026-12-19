import assert from "node:assert/strict";
import test from "node:test";
import { INPUT_NODE_ID, evaluateSyncComputeGraph } from "../../../src/compute/compute-graph.ts";
import {
  RERANK_COMPUTE_REGISTRY,
  createPiecewiseRerankGraph,
  rerankCandidatesWithGraph,
} from "../../../src/engine/operators/piecewise-rerank.ts";
import {
  baseScored,
  type RerankCandidate,
  type RerankContext,
  type ScoredCandidateId,
} from "../../../src/engine/operators/rerank-types.ts";

function makeCandidate(id: string, statement: string, combinedScore: number): RerankCandidate {
  return {
    id,
    statement,
    combinedScore,
    eventTime: "2026-06-01T10:00:00.000Z",
    sessionId: "sess-1",
    nodeId: "node-1",
  };
}

test("query_coverage_score prioritizes higher distinct term coverage over single-term hits", () => {
  const candidates = [
    makeCandidate("single", "Alice visited the market yesterday morning.", 0.9),
    makeCandidate("multi", "Alice adopted a tabby kitten in Seattle.", 0.85),
  ];
  const spec = {
    id: "test-qcov",
    nodes: [
      {
        id: "qcov",
        op: "query_coverage_score",
        params: { coverageWeight: 0.4, proximityWeight: 0.1 },
      },
    ],
    edges: [{ from: INPUT_NODE_ID, to: "qcov" }],
    output: "qcov",
  };
  const ranked = evaluateSyncComputeGraph<
    readonly ScoredCandidateId[],
    ScoredCandidateId[],
    RerankContext
  >(spec, RERANK_COMPUTE_REGISTRY, baseScored(candidates), {
    queryText: "Where did Alice adopt a kitten?",
    candidates,
  });

  assert.equal(ranked[0]?.id, "multi");
  assert.ok(ranked[0]!.score > ranked[1]!.score);
});

test("query_coverage_score rewards closer term proximity on equal coverage while ignoring stopwords", () => {
  const filler = Array.from({ length: 24 }, (_, idx) => `filler${idx}`).join(" ");
  const candidates = [
    makeCandidate("far", `Alice bought ${filler} kitten from the shelter.`, 0.8),
    makeCandidate("near", "Alice adopted a kitten near the shelter.", 0.8),
  ];
  const spec = {
    id: "test-qcov-prox",
    nodes: [
      {
        id: "qcov",
        op: "query_coverage_score",
        params: { coverageWeight: 0.4, proximityWeight: 0.2 },
      },
    ],
    edges: [{ from: INPUT_NODE_ID, to: "qcov" }],
    output: "qcov",
  };
  const ranked = evaluateSyncComputeGraph<
    readonly ScoredCandidateId[],
    ScoredCandidateId[],
    RerankContext
  >(spec, RERANK_COMPUTE_REGISTRY, baseScored(candidates), {
    queryText: "the Alice with the kitten",
    candidates,
  });

  assert.equal(ranked[0]?.id, "near");
  assert.ok(ranked[0]!.score > ranked[1]!.score);
});

test("createPiecewiseRerankGraph composes query_coverage_score, concept, and lineage pivots on opt-in", () => {
  const candidates: RerankCandidate[] = [
    makeCandidate("a", "Bob prefers espresso in the morning.", 0.92),
    makeCandidate("b", "Bob switched his morning espresso routine to decaf in Rome.", 0.88),
    makeCandidate("c", "The weather was rainy all week.", 0.7),
  ];
  const graph = createPiecewiseRerankGraph({
    id: "test-optin-operators",
    coverageWeight: 0.4,
    proximityWeight: 0.1,
    conceptWeight: 0.25,
    lineageWeight: 0.25,
  });
  const ordered = rerankCandidatesWithGraph(
    candidates,
    "When did Bob switch his espresso routine in Rome?",
    graph,
  );
  assert.equal(ordered.length, 3);
  assert.equal(ordered[0]?.id, "b");
  assert.equal(
    graph.nodes
      .find((n) => n.id === "head_r3")
      ?.subgraph?.nodes.some((n) => n.op === "query_coverage_score"),
    true,
  );
});
