import assert from "node:assert/strict";
import test from "node:test";
import { selectExpectedCoverage } from "../../src/engine/operators/expected-coverage.ts";
import { offsetResponseOperator } from "../../src/engine/operators/offset-response.ts";
import {
  lengthAwareSelection,
  reciprocalRankResponse,
  standardizeResponse,
  tensorIdfResponse,
} from "../../src/engine/operators/response-readout.ts";
import { RetrievalVocabulary } from "../../src/engine/operators/retrieval-vocabulary.ts";
import { rerankCandidatesWithGraph } from "../../src/engine/operators/piecewise-rerank.ts";
import {
  CONSERVATIVE_SMOOTH_KSENSITIVE_RERANK_GRAPH,
  createResidualRetrievalGraph,
} from "../../src/engine/operators/smooth-ksensitive-rerank.ts";
import { fusedBm25 } from "../../src/engine/operators/fused-bm25.ts";
import {
  getRerankCandidateIndex,
  type RerankCandidate,
} from "../../src/engine/operators/rerank-types.ts";

const channel = (values: number[]) => Float64Array.from(values);

test("reciprocal rank response preserves competition ties and ignores constant coordinates", () => {
  const result = reciprocalRankResponse([channel([5, 5, 1]), channel([8, 8, 8])]);
  assert.deepEqual(result, standardizeResponse(channel([1.5 / 61, 1.5 / 61, 1.5 / 63])));
});

test("tensor IDF normalizes the active direction and preserves constant masks", () => {
  const result = tensorIdfResponse([channel([3, 5, 7]), channel([2, 2, 2])]);
  assert.deepEqual(result, channel([0, 0.5, 1]));
});

test("length density and expected coverage select within the hard character budget", () => {
  const items = [
    { statement: "orchid orchid orchid orchid", combinedScore: 1 },
    { statement: "orchid", combinedScore: 1 },
    { statement: "rose", combinedScore: 1 },
  ];
  const length = ({ statement }: (typeof items)[number]) => statement.length;
  const selected = lengthAwareSelection(
    items,
    ({ combinedScore }) => combinedScore,
    length,
    10,
    0.75,
  );
  assert.deepEqual(
    selected.map(({ statement }) => statement),
    ["rose", "orchid"],
  );
  const coverage = selectExpectedCoverage(items, "orchid rose", 10, 2, {
    alpha: 1,
    penalty: 0,
    backfill: true,
  });
  assert.deepEqual(
    coverage.map(({ statement }) => statement),
    ["orchid", "rose"],
  );
});

function record(
  id: string,
  statement: string,
  ordinal: number,
  sessionId: string,
): RerankCandidate {
  return {
    id,
    statement,
    eventTime: "2026-04-01T00:00:00Z",
    combinedScore: ordinal / 10,
    turnOrdinal: ordinal,
    sessionId,
    nodeId: "plants",
    bm25: ordinal,
    vectorScore: 1 / ordinal,
  };
}

test("offset addressing stops at missing ordinals and session boundaries", () => {
  const candidates = [
    record("a", "orchid", 1, "one"),
    record("b", "rose", 3, "one"),
    record("c", "ivy", 2, "two"),
  ];
  const run = (rows: RerankCandidate[]) =>
    offsetResponseOperator({}, { queryText: "", candidates: rows }, {});
  assert.deepEqual(run(candidates), channel([0, 0, 0]));
  assert.notDeepEqual(
    run([candidates[0]!, { ...candidates[1]!, turnOrdinal: 2 }, candidates[2]!]),
    channel([0, 0, 0]),
  );
});

test("the residual graph prunes a zero-strength branch and cached lexical fields preserve live ranking", () => {
  const candidates = [
    record("a", "小满记得韩阿姨回来，带来了新的兰花。", 1, "one"),
    record("b", "韩阿姨浇兰花去了，兰花兰花。", 2, "one"),
    record("c", "The gardener waters orchids every Friday.", 3, "one"),
  ];
  const graph = createResidualRetrievalGraph("no-effect", ["profile-mix", "source-offset"], 0);
  assert.deepEqual(
    graph.nodes.map(({ id }) => id),
    ["features", "order"],
  );
  const baseline = CONSERVATIVE_SMOOTH_KSENSITIVE_RERANK_GRAPH;
  const vocabulary = new RetrievalVocabulary();
  for (const query of ["韩阿姨给兰花浇水", "orchid gardening", "兰花 2026-04-01 orchids"]) {
    const expected = rerankCandidatesWithGraph(candidates, query, baseline);
    assert.deepEqual(rerankCandidatesWithGraph(candidates, query, graph), expected);
    assert.deepEqual(
      rerankCandidatesWithGraph([...candidates], query, graph, undefined, vocabulary),
      expected,
    );
  }
});

test("packed bigrams and cached fields preserve fitted BM25F and QTF scores", () => {
  const candidates = [
    record("a", "𠮷野と韓阿姨が花を持ってきた orchid.", 1, "one"),
    record("b", "韓阿姨给兰花浇水，兰花兰花。", 2, "one"),
    record("c", "The gardener waters orchids each Friday.", 3, "one"),
  ];
  const vocabulary = new RetrievalVocabulary();
  for (const query of ["韓阿姨 ラン 𠮷野", "orchid gardening", "兰花 2026-04-01 orchids"]) {
    const options = { bm25fWeight: 0.186, qtfWeight: 0.125 };
    const normal = fusedBm25(candidates, query, options);
    for (const mode of ["cached", "packed"] as const) {
      const copy = [...candidates];
      getRerankCandidateIndex(copy, mode === "cached" ? vocabulary : undefined, mode === "packed");
      assert.deepEqual(fusedBm25(copy, query, options), normal);
    }
  }
});
