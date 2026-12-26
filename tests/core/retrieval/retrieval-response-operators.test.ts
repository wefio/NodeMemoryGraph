import assert from "node:assert/strict";
import test from "node:test";
import { boundaries, range, seededRandom } from "../../helpers/boundaries.ts";
import { DEFAULT_SEGMENT_CAPACITY } from "../../../src/compute/segmented-vector-soa.ts";
import {
  standardizedPriorCorrection,
  channelPoolOperator,
  channelProfileMixOperator,
  projectChannelDirection,
} from "../../../src/engine/operators/channel-directions.ts";
import { createChannelTopologyGraph } from "../../../src/engine/operators/channel-topology.ts";
import {
  channelPropertyOperator,
  selectChannelColumns,
} from "../../../src/engine/operators/channel-properties.ts";
import {
  selectMmr,
  selectExpectedCoverage,
} from "../../../src/engine/operators/expected-coverage.ts";
import {
  standardizedOffsetColumns,
  offsetResponseColumns,
  offsetResponseOperator,
} from "../../../src/engine/operators/offset-response.ts";
import {
  lengthAwareSelection,
  maxItemsFittingBudget,
  RankScratch,
  reciprocalRankResponse,
  standardizeResponse,
  tensorIdfStats,
  tensorIdfResponse,
} from "../../../src/engine/operators/response-readout.ts";
import { RetrievalVocabulary } from "../../../src/engine/operators/retrieval-vocabulary.ts";
import { rerankCandidatesWithGraph } from "../../../src/engine/operators/piecewise-rerank.ts";
import {
  CONSERVATIVE_SMOOTH_KSENSITIVE_RERANK_GRAPH,
  createResidualRetrievalGraph,
} from "../../../src/engine/operators/smooth-ksensitive-rerank.ts";
import { eventDateIndexText, normalize } from "../../../src/engine/memory-normalization.ts";
import {
  ftsContentTerms,
  ftsExpression,
  ftsProximityExpression,
} from "../../../src/engine/operators/search-ranking.ts";
import { fusedBm25 } from "../../../src/engine/operators/fused-bm25.ts";
import {
  getRerankCandidateIndex,
  type RerankCandidate,
} from "../../../src/engine/operators/rerank-types.ts";

const channel = (values: number[]) => Float64Array.from(values);

test("channel topology scores retain finite ordered gaps and skip grouped lexical features", () => {
  const candidates = Array.from({ length: 12 }, (_, i) => ({
    ...record(`candidate-${i}`, i % 2 ? "orchid" : "iris", i + 1, "one"),
    bm25: i % 5 === 0 ? i : 0,
    vectorScore: Math.cos(i),
  }));
  for (const topology of ["a", "b", "c", "d"] as const) {
    const trace = new Set<string>();
    const output = rerankCandidatesWithGraph(
      candidates,
      "orchid iris",
      createChannelTopologyGraph(topology, topology),
      (phase) => {
        trace.add(phase);
      },
    );
    assert.equal(new Set(output.map(({ id }) => id)).size, candidates.length);
    assert.ok(output.every(({ combinedScore }) => Number.isFinite(combinedScore)));
    assert.ok(
      output.every(
        ({ combinedScore }, i) => i === 0 || combinedScore <= output[i - 1]!.combinedScore,
      ),
    );
    assert.equal(trace.has("channel_expand_offsets"), topology !== "a");
    assert.equal(trace.has("channel_bidir"), topology === "c" || topology === "d");
    assert.equal(trace.has("channel_query_residual"), topology === "d");
    for (const legacy of ["groupedFeatures", "bm25fAndQtf", "coverageAndProximity"]) {
      assert.equal(trace.has(legacy), false);
    }
  }
  const pooled = createChannelTopologyGraph("pool-only", "c", { refineDirection: false });
  assert.deepEqual(
    pooled.nodes.map(({ id }) => id),
    ["base", "expanded", "pool", "order"],
  );
});

test("reciprocal rank response preserves competition ties and ignores constant coordinates", () => {
  const result = reciprocalRankResponse([channel([5, 5, 1]), channel([8, 8, 8])]);
  assert.deepEqual(result, standardizeResponse(channel([1.5 / 61, 1.5 / 61, 1.5 / 63])));
});

test("tensor IDF normalizes the active direction and preserves constant masks", () => {
  const result = tensorIdfResponse([channel([3, 5, 7]), channel([2, 2, 2])]);
  assert.deepEqual(result, channel([0, 0.5, 1]));
});

test("rank scratch can be overwritten by literal hits without changing published scores", () => {
  const n = DEFAULT_SEGMENT_CAPACITY + 1;
  const scratch = new RankScratch(n);
  const dense = Float64Array.from({ length: n }, (_, i) => i % 5);
  const sparse = new Float64Array(n);
  sparse[0] = 1;
  sparse[n - 1] = 2;
  let prefix: Float64Array | undefined;
  const result = reciprocalRankResponse(
    [dense, sparse],
    {
      length: 1,
      write: (values) => {
        prefix = values;
      },
    },
    scratch,
  );
  const saved = result.slice();
  scratch.order.fill(-1);
  scratch.maxima.fill(1234);
  assert.deepEqual(result, saved);
  assert.deepEqual(prefix, reciprocalRankResponse([dense]));
  assert.deepEqual(
    reciprocalRankResponse([sparse, dense], undefined, scratch),
    reciprocalRankResponse([sparse, dense]),
  );
  assert.deepEqual(result, saved);
  assert.throws(
    () => reciprocalRankResponse([dense], undefined, new RankScratch(n - 1)),
    /size mismatch/,
  );
});

test("TensorIDF preserves global weights and accumulation order across partial blocks", () => {
  for (const length of boundaries(1, 512, DEFAULT_SEGMENT_CAPACITY, 2 * DEFAULT_SEGMENT_CAPACITY)) {
    const random = seededRandom(42 + length);
    const columns = [
      Float64Array.from({ length }, (_, i) => Math.sin(i)),
      Float64Array.from({ length }, () => 2 * random() - 1),
      Float64Array.from({ length }, (_, i) => (i === length - 1 ? 100 : (i % 7) - 3)),
      new Float64Array(length).fill(8),
    ];
    const original = columns.map((col) => col.slice());
    const expected = new Float64Array(length);
    let squared = 0;
    for (const column of columns) {
      const min = Math.min(...column);
      const span = Math.max(...column) - min;
      if (span <= 1e-12) continue;
      const normalized = column.map((x) => (x - min) / span);
      const df = normalized.reduce((sum, x) => sum + x, 0);
      const weight = Math.log((column.length + 1) / (df + 1));
      squared += weight * weight;
      for (let i = 0; i < column.length; i++) expected[i] = expected[i]! + weight * normalized[i]!;
    }
    assert.deepEqual(
      tensorIdfResponse(columns),
      squared ? expected.map((x) => x / Math.sqrt(squared)) : expected,
      `rows=${length}`,
    );
    assert.deepEqual(columns, original);
  }
});

test("TensorIDF fits only observed rows across segment boundaries", () => {
  const values = new Float64Array(1025).fill(NaN);
  const mask = new Uint8Array(values.length);
  assert.equal(tensorIdfStats(values, mask), undefined);
  for (const [i, value] of [
    [0, 2],
    [511, 4],
    [512, 6],
    [1024, 10],
  ] as const) {
    mask[i] = 1;
    values[i] = value;
  }
  assert.deepEqual(tensorIdfStats(values, mask), { min: 2, span: 8, weight: Math.log(5 / 2.75) });
});

// Keep the constructor probe synchronous and exclude fixtures from the count.
function float64Scratch(run: () => Float64Array[]) {
  const Native = globalThis.Float64Array;
  const allocated: Float64Array[] = [];
  globalThis.Float64Array = new Proxy(Native, {
    construct(target, args) {
      const array = Reflect.construct(target, args) as Float64Array;
      allocated.push(array);
      return array;
    },
  });
  try {
    const outputs = run();
    const scratch = allocated.filter((a) => !outputs.includes(a));
    return { outputs, words: scratch.reduce((sum, a) => sum + a.length, 0) };
  } finally {
    globalThis.Float64Array = Native;
  }
}

test("TensorIDF avoids full normalized columns", () => {
  const length = 4097;
  const columns = Array.from({ length: 10 }, (_, j) =>
    Float64Array.from({ length }, (_, i) => Math.sin(i + j)),
  );
  const tensor = float64Scratch(() => [tensorIdfResponse(columns)]);
  assert.ok(tensor.outputs[0]!.some((x) => x > 0));
  assert.ok(tensor.words < length);
});

test("offset scratch stays within three blocks for a long session", () => {
  const length = 4097;
  const lexical = Float64Array.from({ length }, (_, i) => Math.sin(i));
  const semantic = Float64Array.from({ length }, (_, i) => Math.cos(i));
  const run = Array.from({ length }, (_, index) => ({ index, turn: index }));
  const offsets = float64Scratch(() => standardizedOffsetColumns(lexical, semantic, [run]));
  assert.equal(new Set(offsets.outputs).size, 8);
  assert.ok(offsets.outputs.some((col) => col.some((x) => x > 0)));
  assert.ok(offsets.words <= 3 * 512);
});

test("PoolA projects TensorIDF and the folded family mix preserves direction norm", () => {
  const columns = [channel([0, 1, 0]), channel([0, 0, 1]), channel([1, 1, 0])];
  const context = { queryText: "", candidates: [] };
  type Direction = Parameters<typeof projectChannelDirection>[0];
  const base = channelPoolOperator({ default: columns }, context, {}) as Direction;
  const rare = Math.log(2);
  const common = Math.log(4 / 3);
  const norm = Math.hypot(rare, rare, common);
  const expected = [common, rare + common, rare].map((x) => x / norm);
  assert.ok(
    projectChannelDirection(base).every((score, i) => Math.abs(score - expected[i]!) < 1e-12),
  );
  const mixed = channelProfileMixOperator({ default: base }, context, {}) as Direction;
  assert.ok(Math.abs(Math.hypot(...mixed.weights.slice(0, 2)) - Math.SQRT1_2) < 1e-12);
  assert.ok(Math.abs(Math.hypot(...mixed.weights.slice(2)) - Math.SQRT1_2) < 1e-12);
});

test("anchored Bidir is centered and perpendicular to the score prior", () => {
  const columns = [channel([0, 1, 0, 3]), channel([0, 0, 1, 2]), channel([1, 1, 0, 1])];
  const context = { queryText: "", candidates: [] };
  const base = channelPoolOperator({ default: columns }, context, {}) as Parameters<
    typeof standardizedPriorCorrection
  >[0];
  const prior = channel([0.2, -0.3, 0.5, 1]);
  const delta = standardizedPriorCorrection(base, standardizeResponse(prior));
  assert.ok(Math.hypot(...delta) > 1e-6);
  assert.ok(Math.abs(delta.reduce((sum, value, i) => sum + value * prior[i]!, 0)) < 1e-12);
  assert.ok(Math.abs(delta.reduce((sum, value) => sum + value, 0)) < 1e-12);
  const disabled = createChannelTopologyGraph("off", "b", {
    anchoredRay: { prior: "anchor", gain: 0 },
  });
  assert.deepEqual(disabled, createChannelTopologyGraph("off", "b"));
});

test("metadata responses use explicit years and visible relation targets, and basis selection drops exact duplicates", () => {
  const first = {
    ...record("a", "", 1, "one"),
    eventTime: "2025-03-01",
    relatedMemoryIds: ["b", "hidden", "a"],
  };
  const second = record("b", "", 2, "one");
  const base = [channel([1, 2]), channel([0.25, 0.75])];
  assert.deepEqual(
    channelPropertyOperator(
      { default: base },
      { candidates: [first, second], queryText: "in 2025" },
      { mask: 3 },
    ),
    [...base, channel([1, 0]), channel([0.75, 0])],
  );
  const independent = [channel([0, 1, 1, 0]), channel([1, 0, 1, 0]), channel([1, 1, 0, 0])];
  const duplicate = channel([0, 2, 2, 0]);
  assert.deepEqual(
    selectChannelColumns([...independent.slice(0, 2), duplicate, independent[2]!], 3),
    independent,
  );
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

function directOffsetCoefficients(delta: number): readonly (readonly [number, number])[] {
  const d = Math.abs(delta);
  const decay = Math.exp(-d / 8);
  return [
    [Number(delta < 0 && d <= 8), 0],
    [Number(delta > 0 && d <= 8), 0],
    [Math.exp(-0.5 * (d / 3) ** 2), 0],
    [Math.exp(-0.5 * (d / 12) ** 2), 0],
    [Math.exp(-d / 20), 0],
    [d <= 16 ? Math.sign(delta) : 0, 0],
    [0, 1],
    delta < 0 ? [decay, 0] : [0, decay],
  ];
}

function directOffsetColumns(
  candidates: readonly RerankCandidate[],
  runs: readonly (readonly RerankCandidate[])[],
  positions?: ReadonlySet<number>,
): Float64Array[] {
  const indices = new Map(candidates.map((candidate, i) => [candidate.id, i]));
  const columns = Array.from({ length: 8 }, () => new Float64Array(candidates.length));
  const words = standardizeResponse(candidates.map(({ bm25 }) => bm25 ?? 0));
  const vectors = standardizeResponse(candidates.map(({ vectorScore }) => vectorScore ?? 0));
  for (const run of runs) {
    for (const [i, target] of run.entries()) {
      if (positions && !positions.has(i)) continue;
      const sums = new Float64Array(8);
      const masses = new Float64Array(8);
      for (const [j, source] of run.entries()) {
        if (j === i) continue;
        const index = indices.get(source.id)!;
        for (const [k, [word, vector]] of directOffsetCoefficients(j - i).entries()) {
          sums[k] = sums[k]! + word * words[index]! + vector * vectors[index]!;
          masses[k] = masses[k]! + Math.abs(word) + Math.abs(vector);
        }
      }
      for (const [k, column] of columns.entries()) {
        column[indices.get(target.id)!] = masses[k]! > 0 ? sums[k]! / masses[k]! : 0;
      }
    }
  }
  return columns;
}

test("all offset channels preserve both halos and long-run decay across tiles", () => {
  const edges = boundaries(1, 3, 8, 16, 463, 512, DEFAULT_SEGMENT_CAPACITY);
  for (const length of [...edges, 2051]) {
    const run = Array.from({ length }, (_, i) => ({
      ...record(String(i), "", i, "long"),
      bm25: Math.sin(i * 0.07),
      vectorScore: (i % 23) / 23,
    }));
    const candidates = run.slice().reverse();
    const samples = length
      ? range(0, length - 1, { label: "turn", mode: "boundary+sample", max: 5 }).map((x) => x.value)
      : [];
    const positions = new Set(
      [...edges, ...samples, 273, 676, 1023, 1024, 1536, 2048].filter((i) => i >= 0 && i < length),
    );
    const expected = directOffsetColumns(candidates, [run], positions);
    const actual = offsetResponseColumns(candidates);
    for (const i of positions) {
      const row = run.length - 1 - i;
      for (const [k, column] of expected.entries()) {
        assert.ok(
          Math.abs(column[row]! - actual[k]![row]!) < 1e-11,
          `offset ${k} at turn ${i} of ${length}`,
        );
      }
    }
  }
});

function directOffsetResponse(
  candidates: readonly RerankCandidate[],
  runs: readonly (readonly RerankCandidate[])[],
) {
  const normalized = directOffsetColumns(candidates, runs).map(standardizeResponse);
  return standardizeResponse(
    candidates.map((_, i) => normalized.reduce((sum, col) => sum + Math.max(0, col[i]!), 0) / 8),
  );
}

test("offset convolution and prefix kernels match direct evaluation across masked runs", () => {
  const range = (session: string, start: number, size: number) =>
    Array.from({ length: size }, (_, i) => ({
      ...record(`${session}:${i + start}`, "", i + start, session),
      bm25: (13 * i) % 27,
      vectorScore: Math.sin(0.71 * i),
    }));
  const runs = [
    range("long", 1, 500),
    range("gaps", 3, 2),
    range("gaps", 6, 18),
    range("duplicates", 1, 4),
    range("duplicates", 6, 3),
  ];
  const candidates = [
    ...runs.flat(),
    record("isolated", "", 5, "isolated"),
    record("duplicate-a", "", 5, "duplicates"),
    record("duplicate-b", "", 5, "duplicates"),
    { ...record("missing", "", 5, "gaps"), turnOrdinal: null },
  ].reverse();
  const actual = offsetResponseOperator({}, { queryText: "", candidates }, {}) as Float64Array;
  const reference = directOffsetResponse(candidates, runs);
  for (const [i, score] of actual.entries()) {
    assert.ok(Math.abs(score - reference[i]!) <= 1e-9, candidates[i]!.id);
  }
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

test("MMR trades repeated term coverage for a distinct need within the remaining characters", () => {
  const rows = [
    { statement: "orchid", combinedScore: 1 },
    { statement: "orchid", combinedScore: 1 },
    { statement: "rose", combinedScore: 1 },
  ];
  assert.deepEqual(selectMmr(rows, "orchid rose", 12, 2), [rows[0], rows[2]]);
  assert.deepEqual(selectMmr(rows, "orchid rose", 4, 2), [rows[2]]);
});

test("ASCII fast-path normalize matches NFKC en-US lowercase for ASCII and Unicode", () => {
  const inputs = [
    "",
    "   ",
    "route 45 city 98",
    "  Route 45 CITY 98\t\n",
    "ABC xyz 0123 !@#$%^&*()",
    "Ｆｕｌｌｗｉｄｔｈ　ＡＢＣ",
    "İstanbul İ ß café",
    "中文 テスト 한국어",
  ];
  for (const s of inputs) {
    assert.equal(normalize(s), s.normalize("NFKC").trim().toLocaleLowerCase("en-US"));
  }
});

test("fused Gaussian offset columns match direct full-tail convolution within 1e-12", () => {
  const n = 150;
  const rng = seededRandom(4242);
  const lex = Float64Array.from({ length: n }, () => rng() * 2 - 1);
  const sem = Float64Array.from({ length: n }, () => rng() * 2 - 1);
  const runs = [Array.from({ length: n }, (_, i) => ({ index: i, turn: i }))];
  const cols = standardizedOffsetColumns(lex, sem, runs);
  const refGaussian = (sigma: number, i: number) => {
    let num = 0;
    let den = 0;
    for (let d = 1; ; d++) {
      const w = Math.exp(-0.5 * (d / sigma) ** 2);
      if (w === 0) break;
      if (i - d >= 0) {
        num += w * lex[i - d]!;
        den += w;
      }
      if (i + d < n) {
        num += w * lex[i + d]!;
        den += w;
      }
    }
    return num / den;
  };
  for (let i = 0; i < n; i++) {
    assert.ok(Math.abs(cols[2]![i]! - refGaussian(3, i)) <= 1e-12, `narrow mismatch at ${i}`);
    assert.ok(Math.abs(cols[3]![i]! - refGaussian(12, i)) <= 1e-12, `wide mismatch at ${i}`);
  }
});

test("ftsContentTerms/ftsExpression strip grammatical stopwords and preserve temporal/negation cues", () => {
  assert.deepEqual(ftsContentTerms("What did we decide before the last meeting?"), [
    "decide",
    "before",
    "last",
    "meeting",
  ]);
  assert.equal(ftsExpression("What is not in the report?"), '"not" OR "report"');
  // All-stopword query falls back to original terms so lexical search never empties out.
  assert.equal(ftsExpression("is it that"), '"it" OR "that"');
  assert.equal(
    ftsProximityExpression("What did Alice Alice buy after dinner with Bob?"),
    'NEAR("alice" "buy", 3) OR NEAR("buy" "after", 3) OR NEAR("after" "dinner", 3) OR NEAR("dinner" "bob", 3)',
  );
  assert.equal(ftsProximityExpression("single"), "");
});

test("ftsContentTerms preserves all calendar months, abbreviations, weekdays, and eventDateIndexText tokens", () => {
  const months = [
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
  ];
  const monthAbbrs = [
    "jan",
    "feb",
    "mar",
    "apr",
    "jun",
    "jul",
    "aug",
    "sep",
    "sept",
    "oct",
    "nov",
    "dec",
  ];
  const weekdays = [
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
    "mon",
    "tue",
    "wed",
    "thu",
    "fri",
    "sat",
    "sun",
  ];

  // Pair each calendar token with a non-stopword sentinel so the all-stopword fallback cannot mask a removal.
  for (const token of [...months, ...monthAbbrs, ...weekdays]) {
    assert.ok(
      ftsContentTerms(`${token} bicycle`).includes(token),
      `expected calendar token "${token}" to be preserved`,
    );
  }

  for (let m = 1; m <= 12; m++) {
    const mm = String(m).padStart(2, "0");
    const monthName = months[m - 1]!;
    const expanded = eventDateIndexText(`2023-${mm}-18T10:30:00Z`);
    const terms = new Set(ftsContentTerms(`${expanded} bicycle`));
    assert.ok(terms.has(monthName), `month ${monthName} missing from FTS terms for ${expanded}`);
    assert.ok(terms.has("2023"), `year missing from FTS terms for ${expanded}`);
    assert.ok(terms.has("18"), `day missing from FTS terms for ${expanded}`);
    assert.ok(
      terms.has(`2023年${m}月18日`),
      `Chinese full date missing from FTS terms for ${expanded}`,
    );
    assert.deepEqual(ftsContentTerms(`on 18 ${monthName} 2023`), ["18", monthName, "2023"]);
  }
});

test("maxItemsFittingBudget and lengthAwareSelection stop early with exact packed output", () => {
  assert.equal(maxItemsFittingBudget([50, 20, 30, 100], 60, 10), 2);
  assert.equal(maxItemsFittingBudget([50, 20, 30, 100], 10, 10), 0);
  assert.equal(maxItemsFittingBudget([5, 5, 5, 5], 100, 3), 3);
  assert.equal(maxItemsFittingBudget([], 100, 5), 0);

  const items = [
    { id: "a", score: 5, len: 60 },
    { id: "b", score: 4, len: 30 },
    { id: "c", score: 3, len: 20 },
    { id: "d", score: 2, len: 25 },
  ];
  assert.deepEqual(
    lengthAwareSelection(
      items,
      (x) => x.score,
      (x) => x.len,
      70,
      0,
      10,
    ).map((x) => x.id),
    ["a"],
  );
  assert.deepEqual(
    lengthAwareSelection(
      items,
      (x) => x.score,
      (x) => x.len,
      10,
      0,
      10,
    ),
    [],
  );
  assert.deepEqual(
    lengthAwareSelection(
      items,
      (x) => x.score,
      (x) => x.len,
      60,
      0,
      10,
    ).map((x) => x.id),
    ["a"],
  );
});
