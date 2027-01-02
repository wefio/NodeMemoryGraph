import { feedbackResponse } from "../../../src/engine/operators/evidence-feedback.ts";
import assert from "node:assert/strict";
import { seededRandom } from "../../helpers/boundaries.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openMemoryBackend } from "../../../src/backends/open.ts";
import { evaluateSyncComputeGraph } from "../../../src/compute/compute-graph.ts";
import { RetrievalVocabulary } from "../../../src/engine/operators/retrieval-vocabulary.ts";
import { MemoryEngine } from "../../../src/engine/engine.ts";
import {
  CONVERGED_FEATURE_DIM,
  CONVERGED_FEATURE_NAMES,
  extractConvergedFeatureMatrix,
  evaluateConvergedColumns,
  matchConvergedResponses,
  addressConvergedResponses,
  materializeConverged,
  type ConvergedFeatureMatrix,
} from "../../../src/engine/operators/converged-features.ts";
import {
  CONVERGED_RERANK_GRAPH,
  convergedRerankOperator,
  createConvergedRerankGraph,
} from "../../../src/engine/operators/converged-rerank.ts";
import {
  CONVERGED_RESIDUAL_ALPHA,
  CONVERGED_MODEL_SPEC,
  CONVERGED_TOPOB_WEIGHT,
  prepareOrdinaryPrefix,
  scoreConvergedCandidates,
  scoreSmoothHypergraphPrefix,
} from "../../../src/engine/operators/converged-scorer.ts";
import type { MarginalSelectionOptions } from "../../../src/engine/operators/marginal-selection.ts";
import { smoothSlotWeight } from "../../../src/engine/operators/hypergraph-joint.ts";
import {
  reciprocalRankResponse,
  standardizeResponse,
} from "../../../src/engine/operators/response-readout.ts";
import { boundedPrefix } from "../../../src/engine/operators/bounded-readout.ts";
import {
  rerankCandidatesWithGraph,
  RERANK_COMPUTE_REGISTRY,
} from "../../../src/engine/operators/piecewise-rerank.ts";
import {
  filterCandidateMass,
  partitionAddress,
  partitionPpr,
  pprResponseGraph,
  walkCandidateMass,
} from "../../../src/engine/operators/retrieval-alternatives.ts";
import type {
  RerankCandidate,
  RerankContext,
  ScoredRanking,
} from "../../../src/engine/operators/rerank-types.ts";
import {
  NMG_NAMED_RECIPES,
  resolveEffectiveNmgConfig,
} from "../../../src/config/runtime-config.ts";
import { removeTempDirectory } from "../../helpers/temp-directory.ts";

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
    markers: [],
    createdAt: "2025-10-01T12:00:00.000Z",
    nodeId: `node-${id}`,
    ...extra,
    eventTime: extra.eventTime ?? null,
    sessionId: extra.sessionId ?? null,
  };
}

// Reference fixtures exported by Python `M3_mlp_bounded + 0.15 * clip(topoBTidf, -4, 4)`.
const PARITY_FIXTURES: ReadonlyArray<{
  readonly queryId: string;
  readonly features: readonly (readonly number[])[];
  readonly expectedScores: readonly number[];
}> = [
  {
    queryId: "locomo_0_0",
    features: [
      [
        0.0, 0.99, 42.0, 7.0044331550598145, 3.0590476989746094, 4.41090726852417,
        3.7487173080444336, 1.0, -0.8664962649345398, 1.71611487865448, 0.9975054264068604,
        1.380800724029541, 1.410329818725586, 1.7821153402328491, -0.5202310085296631,
        0.06063525006175041, 2.9578261375427246, 2.2604434490203857, 5.1698760986328125,
        7.581419944763184, 3.3710713386535645, 2.3996164798736572, 3.6821131706237793, 0.0, 1.0,
        0.0, 0.0, -1.979013442993164, -1.1153929233551025, 0.01012103445827961, 0.55719184875488,
        1.7917594909667969,
      ],
      [
        3.14, 0.99, 42.0, 5.073195457458496, 2.7566614151000977, 3.6493136882781982,
        3.6304612159729004, 1.0, 1.781202793121338, 0.5743548274040222, 2.4270122051239014,
        0.9242585897445679, 0.953243613243103, -0.9112831354141235, -0.8767017126083374,
        0.5824931859970093, 2.660107374191284, 2.0819249153137207, 5.1698760986328125,
        4.141357421875, 3.3710713386535645, 5.347981929779053, 4.666402816772461, 0.0, 0.0, 0.0,
        0.0, -0.33281585574150085, 1.7036917209625244, 0.01012103445827961, 0.55719184875488,
        1.7917594909667969,
      ],
      [
        6.28, 0.99, 42.0, 4.056825637817383, 2.3436391353607178, 3.0339691638946533,
        3.36128306388855, 1.0, -0.866496205329895, 2.5614562034606934, 2.7948572635650635,
        1.3570901155471802, 1.2516988515853882, 1.4554450511932373, -0.8231775164604187,
        0.31018930673599243, 2.663024663925171, 2.2190401554107666, 5.1698760986328125,
        3.403127431869507, 3.3710713386535645, 3.563026428222656, 2.7368106842041016, 0.0, 0.0, 0.0,
        0.0, -0.33281585574150085, 1.8395270109176636, 0.01012103445827961, 0.55719184875488,
        1.7917594909667969,
      ],
      [
        9.42, 0.99, 42.0, 3.7344205379486084, 2.378589630126953, 2.979017496109009,
        3.227599859237671, 1.0, -0.35186707973480225, -0.26446694135665894, -0.14915011823177338,
        -0.6971672177314758, -0.7033883333206177, 0.5703409910202026, 0.44516521692276,
        -0.13008899986743927, 0.8735344409942627, 1.084031581878662, 2.6918272972106934,
        3.4330828189849854, 2.1470861434936523, 1.3017512559890747, 1.7066556215286255, 0.0, 0.0,
        0.0, 0.0, -1.5978330373764038, -0.22073453664779663, 0.01012103445827961, 0.55719184875488,
        1.7917594909667969,
      ],
    ],
    expectedScores: [5.6142959361777525, 4.432955923529972, 4.151945633828514, 3.0400049739805093],
  },
  {
    queryId: "locomo_0_10",
    features: [
      [
        0.0, 0.99, 42.0, 2.4117980003356934, 2.899677038192749, 3.3380672931671143,
        3.170405864715576, 1.0, 0.8310372233390808, 0.6466661691665649, 2.637491464614868,
        1.1771873235702515, 1.3191555738449097, -0.7014428973197937, 0.8270190954208374,
        1.1194137334823608, 2.202571392059326, 1.9685771465301514, 3.3943698406219482,
        2.2135767936706543, 2.7427468299865723, 2.209739923477173, 1.716829538345337, 0.0, 0.0, 0.0,
        0.0, -1.254664659500122, 1.5581293106079102, 0.05488820746541023, 0.41705936193466187,
        1.945910096168518,
      ],
      [
        3.14, 0.99, 42.0, 3.300208806991577, 2.1779704093933105, 2.923912286758423,
        3.4137113094329834, 1.0, 2.3386242389678955, -0.6545723676681519, 1.8755443096160889,
        1.2223206758499146, 1.3112884759902954, -0.8781132102012634, 0.43049851059913635,
        1.1190966367721558, 2.155280351638794, 1.9316606521606445, 3.7181618213653564,
        3.447526693344116, 2.7427468299865723, 3.3450911045074463, 2.842140197753906, 0.0, 0.0, 0.0,
        0.0, -0.33281585574150085, 0.6379728317260742, 0.05488820746541023, 0.41705936193466187,
        1.945910096168518,
      ],
      [
        6.28, 0.99, 42.0, 2.75034761428833, 2.211859703063965, 2.800083637237549,
        3.2939741611480713, 1.0, 0.8499851226806641, 1.5636183023452759, 2.758413314819336,
        1.4125522375106812, 1.5455836057662964, 1.5738247632980347, 0.4259163737297058,
        0.8387341499328613, 2.688493490219116, 2.3786051273345947, 3.7181618213653564,
        3.0070576667785645, 2.7427468299865723, 4.872171878814697, 3.6521780490875244, 0.0, 0.0,
        0.0, 0.0, -0.33281585574150085, 1.0460447072982788, 0.05488820746541023,
        0.41705936193466187, 1.945910096168518,
      ],
      [
        9.42, 0.99, 42.0, 2.5337979793548584, 1.967369556427002, 2.5138635635375977,
        2.923607349395752, 1.0, -0.020467033609747887, -0.6545724272727966, -0.7104654312133789,
        0.7272087931632996, 0.6985512375831604, -1.7384220361709595, -0.8669615983963013,
        -0.14370271563529968, 0.4605392515659332, 0.981092631816864, 2.2598531246185303,
        1.584089756011963, 1.2345960140228271, 1.021898627281189, 0.4403981566429138, 0.0, 0.0, 0.0,
        0.0, 0.883083701133728, 1.3302561044692993, 0.05488820746541023, 0.41705936193466187,
        1.945910096168518,
      ],
    ],
    expectedScores: [4.31773230784895, 3.801883700842157, 4.002172335754234, 1.7415898323566799],
  },
  {
    queryId: "locomo_0_25",
    features: [
      [
        0.0, 0.99, 42.0, 4.7824883460998535, 3.221803903579712, 4.04856014251709,
        3.8035402297973633, 1.0, -0.12290465831756592, 1.224649429321289, 1.5350172519683838,
        0.5948289036750793, 0.3579661250114441, 0.7177980542182922, 0.605787456035614,
        1.5375813245773315, 2.415224552154541, 2.1630430221557617, 8.48818302154541,
        5.865603446960449, 4.434871673583984, 5.972316265106201, 4.0530195236206055, 0.0, 0.0, 0.0,
        0.0, -0.5166053771972656, 2.478565216064453, 0.032319508492946625, 0.454821765422821,
        1.6094379425048828,
      ],
      [
        3.14, 0.99, 42.0, 6.5459675788879395, 2.2412519454956055, 3.664351463317871,
        3.5211398601531982, 1.0, -0.6417604088783264, -0.5508497953414917, -0.7703120708465576,
        0.3321533203125, 0.3102633059024811, -1.1451483964920044, -0.45406174659729004,
        -0.24065272510051727, 1.407779574394226, 1.2755298614501953, 5.77265739440918,
        7.414843559265137, 2.9129951000213623, 2.4138264656066895, 3.365865707397461, 0.0, 0.0, 0.0,
        0.0, -0.7215144038200378, 0.6037948727607727, 0.032319508492946625, 0.454821765422821,
        1.6094379425048828,
      ],
      [
        6.28, 0.99, 42.0, 3.0915465354919434, 2.8545494079589844, 3.2829530239105225,
        3.445034980773926, 1.0, 0.14047887921333313, 0.7140969038009644, 0.834713339805603,
        0.6955452561378479, 0.6990583539009094, 0.3932746350765228, 1.3585636615753174,
        1.1170607805252075, 1.8451133966445923, 2.069615364074707, 2.2599270343780518,
        2.352001905441284, 1.3911186456680298, 0.5739797949790955, 0.475236713886261, 0.0, 0.0, 0.0,
        0.0, 0.2225925475358963, 0.47331902384757996, 0.032319508492946625, 0.454821765422821,
        1.6094379425048828,
      ],
      [
        9.42, 0.99, 42.0, 3.817673921585083, 2.5475573539733887, 3.2086734771728516,
        3.5113794803619385, 1.0, -0.6417601108551025, -0.5508503317832947, -0.7759726643562317,
        -0.4440903663635254, -0.3844590485095978, 0.44078123569488525, -0.8304714560508728,
        -0.1390966922044754, 0.5784434676170349, 1.1113327741622925, 2.2599270343780518,
        3.4922969341278076, 1.3911186456680298, 1.403468370437622, 2.1806418895721436, 0.0, 1.0,
        0.0, 0.0, -1.979013442993164, -1.1153929233551025, 0.032319508492946625, 0.454821765422821,
        1.6094379425048828,
      ],
    ],
    expectedScores: [5.012658407860267, 3.4758616737996286, 3.1453850079139074, 3.313928920599349],
  },
];

test("scoreConvergedCandidates matches exported Python MLP parity within 1e-6 and satisfies bounded residual", () => {
  for (const fx of PARITY_FIXTURES) {
    const numCandidates = fx.features.length;
    const data = new Float64Array(numCandidates * CONVERGED_FEATURE_DIM);
    for (let i = 0; i < numCandidates; i++) {
      data.set(fx.features[i]!, i * CONVERGED_FEATURE_DIM);
    }
    const matrix: ConvergedFeatureMatrix = {
      numCandidates,
      numFeatures: CONVERGED_FEATURE_DIM,
      featureNames: CONVERGED_FEATURE_NAMES,
      data,
    };
    const scores = scoreConvergedCandidates(matrix);
    assert.equal(scores.length, numCandidates);
    for (let i = 0; i < numCandidates; i++) {
      const diff = Math.abs(scores[i]! - fx.expectedScores[i]!);
      assert.ok(diff < 1e-6, `${fx.queryId}[${i}] diff ${diff} exceeded 1e-6`);
      const row = fx.features[i]!;
      const topoClip = Math.max(-4, Math.min(4, row[16]!));
      const anchor = row[5]! + CONVERGED_TOPOB_WEIGHT * topoClip;
      assert.ok(
        Math.abs(scores[i]! - anchor) <= CONVERGED_RESIDUAL_ALPHA + 1e-12,
        `${fx.queryId}[${i}] residual exceeded bound ${CONVERGED_RESIDUAL_ALPHA}`,
      );
    }
  }
});

test("anchor-only projection equals zero residual and skips feature rows for normal pools", () => {
  const rows = Array.from({ length: 250 }, (_, i) =>
    makeCandidate(String(i), ["oak", "pine", "elm"][i % 3]!, Math.sin(i), {
      sessionId: "group",
      turnOrdinal: i,
      bm25: i % 7,
      vectorScore: Math.cos(i),
    }),
  );
  for (const joint of [undefined, { relation: "session", mode: "triple" }] as const) {
    const graph = createConvergedRerankGraph({ id: "matrix", joint });
    const zero = {
      ...graph,
      nodes: graph.nodes.map((node) =>
        node.op === "converged_rerank" ? { ...node, params: { residualScale: 0 } } : node,
      ),
    };
    const fast = NMG_NAMED_RECIPES[joint ? "joint-anchor-v1" : "converged-anchor-v1"]!;
    for (const n of [3, 5, 250]) {
      const counts = new Map<string, number>();
      const trace = Object.assign(() => {}, { count: (k: string, v: number) => counts.set(k, v) });
      const pool = rows.slice(0, n);
      const expected = rerankCandidatesWithGraph(pool, "oak pine elm", zero);
      const actual = rerankCandidatesWithGraph(pool, "oak pine elm", fast, trace);
      assert.deepEqual(actual, expected);
      assert.equal(counts.get("mlp"), 0);
      if (n >= 5) assert.equal(counts.get("featureRows"), 0);
    }
  }
});

test("paired literal windows average the same neighbors before standardization", () => {
  const candidates = ["red red blue", "red", "blue green", "red blue", "green"].map((text, i) =>
    makeCandidate(String(i), text, 0, { sessionId: "s", turnOrdinal: [2, 1, 3, 5, 6][i]! }),
  );
  const matrix = extractConvergedFeatureMatrix({ candidates, queryText: "red blue" });
  const column = (name: string) =>
    Float64Array.from(
      candidates,
      (_, i) => matrix.data[i * matrix.numFeatures + matrix.featureNames.indexOf(name)]!,
    );
  const neighbors = [
    [1, 0, 2],
    [1, 0],
    [0, 2],
    [3, 4],
    [3, 4],
  ];
  for (const [source, target] of [
    ["litIdf", "litTurnProp"],
    ["litSatTfIdf", "litSatTurnProp"],
  ] as const) {
    // Averaging commutes with the affine part of standardization.
    const raw = column(source);
    const expected = standardizeResponse(
      neighbors.map((group) => group.reduce((sum, i) => sum + raw[i]!, 0) / group.length),
    );
    const actual = column(target);
    assert.ok(expected.some((value) => value !== 0));
    assert.ok(actual.every((value, i) => Math.abs(value - expected[i]!) < 1e-12));
  }
});

test("joint QKV kernels keep non-terminal evidence and exact terminal scores", () => {
  const candidates = Array.from({ length: 256 }, (_, i) =>
    makeCandidate(String(i), ["oak", "pine", "elm", "sand"][i % 4]!, i % 17 === 0 ? 3 : 0, {
      sessionId: "s" + Math.floor(i / 4),
      turnOrdinal: i % 4,
      vectorScore: i % 4 === 3 ? 1 : 0,
    }),
  );
  const run = (graph: ReturnType<typeof createConvergedRerankGraph>, limit?: number) =>
    rerankCandidatesWithGraph(candidates, "oak pine elm", graph, undefined, undefined, limit);
  const baseline = run(CONVERGED_RERANK_GRAPH);
  for (const mode of ["pair", "triple", "bridge"] as const) {
    const graph = createConvergedRerankGraph({
      id: "joint-" + mode,
      execution: "bounded",
      joint: { mode, relation: "session" },
    });
    const full = run(graph);
    assert.equal(full.length, candidates.length);
    assert.notDeepEqual(full, baseline);
    assert.deepEqual(run(graph, 20), full.slice(0, 20));
    const absent = createConvergedRerankGraph({
      id: "missing-" + mode,
      joint: { mode, relation: "day" },
    });
    assert.deepEqual(run(absent), baseline);
  }
});

test("readout joint placement preserves 32-feature distribution and exact bounded Top-K", () => {
  const candidates = Array.from({ length: 256 }, (_, i) => {
    const session = Math.floor(i / 4);
    const term = session % 2 === 0 ? ["oak", "pine", "elm", "sand"][i % 4]! : "oak";
    return makeCandidate(String(i), term, i % 17 === 0 ? 3 : 0, {
      sessionId: "s" + session,
      turnOrdinal: i % 4,
      vectorScore: i % 4 === 3 ? 1 : 0,
    });
  });
  const scoreGraph = (
    graph: ReturnType<typeof createConvergedRerankGraph>,
    pool = candidates,
    terminalLimit?: number,
  ) =>
    evaluateSyncComputeGraph<unknown[], ScoredRanking, RerankContext>(
      graph,
      RERANK_COMPUTE_REGISTRY,
      [],
      {
        candidates: pool,
        queryText: "oak pine elm",
        ...(terminalLimit !== undefined ? { terminalLimit } : {}),
      },
    ).scores;

  // 1. weight: 0 matches baseline exactly (normal and tiny pools)
  const zeroGraph = createConvergedRerankGraph({
    id: "joint-readout-zero",
    joint: { relation: "session", mode: "triple", placement: "readout", weight: 0 },
  });
  assert.deepEqual(scoreGraph(zeroGraph), scoreGraph(CONVERGED_RERANK_GRAPH));
  assert.deepEqual(
    scoreGraph(zeroGraph, candidates.slice(0, 3)),
    scoreGraph(CONVERGED_RERANK_GRAPH, candidates.slice(0, 3)),
  );

  // 2. 32-dim feature matrix (including zF0, qGap20, qHeadStd) has zero distribution shift
  const context: RerankContext = { queryText: "oak pine elm", candidates };
  const match = matchConvergedResponses(context);
  const turns = addressConvergedResponses(context);
  const baseMatrix = materializeConverged(evaluateConvergedColumns(context, match, turns));
  const readoutCols = evaluateConvergedColumns(context, match, turns, {
    relation: "session",
    mode: "triple",
    placement: "readout",
    weight: 0.25,
  });
  const readoutMatrix = materializeConverged(readoutCols);
  assert.deepEqual(readoutMatrix.data, baseMatrix.data);
  assert.ok(readoutMatrix.jointBonus?.some((v) => v > 0));

  // 3. bounded Top-20 matches full evaluation Top-20 bit-for-bit (both IDs and scores)
  const fullGraph = createConvergedRerankGraph({
    id: "joint-readout-full",
    joint: { relation: "session", mode: "triple", placement: "readout", weight: 0.25 },
  });
  const boundedGraph = createConvergedRerankGraph({
    id: "joint-readout-bounded",
    execution: "bounded",
    joint: { relation: "session", mode: "triple", placement: "readout", weight: 0.25 },
  });
  const baseline = scoreGraph(CONVERGED_RERANK_GRAPH);
  const full = scoreGraph(fullGraph);
  assert.notDeepEqual(full, baseline);
  assert.deepEqual(scoreGraph(boundedGraph, candidates, 20), full.slice(0, 20));
});

test("extractConvergedFeatureMatrix and scorer are deterministic, finite, and embedder-scale invariant", () => {
  const baseCandidates: RerankCandidate[] = [
    makeCandidate("a", "Elena booked an autumn bullet train to Osaka in 2025.", 3.5, {
      bm25: 12.2,
      vectorScore: 0.88,
      sessionId: "s1",
      turnOrdinal: 1,
      eventTime: "2025-10-14T09:00:00.000Z",
    }),
    makeCandidate("b", "Bought drip coffee filters on Saturday.", 1.2, {
      bm25: 0,
      vectorScore: 0.42,
      sessionId: "s1",
      turnOrdinal: 2,
    }),
    makeCandidate("c", "Confirmed Osaka hotel check-in details for 2025.", 2.4, {
      bm25: 6.4,
      vectorScore: 0.75,
      sessionId: "s1",
      turnOrdinal: 3,
      eventTime: "2025-10-14T10:00:00.000Z",
    }),
    makeCandidate("d", "Unrelated reminder about watering plants.", 0.1, {
      bm25: 0,
      vectorScore: 0.11,
      sessionId: "s2",
      turnOrdinal: 1,
    }),
    makeCandidate("e", "Osaka shinkansen seat 4A confirmed for October 2025.", 3.1, {
      bm25: 9.8,
      vectorScore: 0.84,
      sessionId: "s1",
      turnOrdinal: 4,
      eventTime: "2025-10-14T11:00:00.000Z",
    }),
  ];

  const m1 = extractConvergedFeatureMatrix({
    queryText: "When did Elena travel to Osaka in 2025?",
    candidates: baseCandidates,
  });
  const m2 = extractConvergedFeatureMatrix({
    queryText: "When did Elena travel to Osaka in 2025?",
    candidates: baseCandidates,
  });
  assert.equal(m1.numCandidates, 5);
  assert.equal(m1.numFeatures, 32);
  assert.deepEqual(Array.from(m1.data), Array.from(m2.data));
  for (const val of m1.data) assert.ok(Number.isFinite(val));

  // Scale raw bm25 / vectorScore / combinedScore by positive factors -> z-scored features & MLP scores invariant.
  const scaledCandidates = baseCandidates.map((c) => ({
    ...c,
    bm25: (c.bm25 ?? 0) * 100,
    vectorScore: (c.vectorScore ?? 0) * 10,
    combinedScore: c.combinedScore * 50,
  }));
  const mScaled = extractConvergedFeatureMatrix({
    queryText: "When did Elena travel to Osaka in 2025?",
    candidates: scaledCandidates,
  });
  const s1 = scoreConvergedCandidates(m1);
  const sScaled = scoreConvergedCandidates(mScaled);
  for (let i = 0; i < s1.length; i++) {
    assert.ok(Math.abs(s1[i]! - sScaled[i]!) < 1e-9);
  }
});

test("convergedRerankOperator handles empty, single, tiny-pool, ties, and residualScale=0", () => {
  const empty = evaluateSyncComputeGraph<Record<string, never>, ScoredRanking, RerankContext>(
    CONVERGED_RERANK_GRAPH,
    RERANK_COMPUTE_REGISTRY,
    {},
    { queryText: "anything", candidates: [] },
  );
  assert.deepEqual(empty.scores, []);

  const single = evaluateSyncComputeGraph<Record<string, never>, ScoredRanking, RerankContext>(
    CONVERGED_RERANK_GRAPH,
    RERANK_COMPUTE_REGISTRY,
    {},
    { queryText: "mars", candidates: [makeCandidate("only", "Mars landing log", 2.0)] },
  );
  assert.equal(single.scores.length, 1);
  assert.equal(single.scores[0]!.id, "only");
  assert.ok(single.scores[0]!.score >= 1);

  // Tiny pool (< 5) respects exact lexical match even on strong ties
  const tiny = evaluateSyncComputeGraph<Record<string, never>, ScoredRanking, RerankContext>(
    CONVERGED_RERANK_GRAPH,
    RERANK_COMPUTE_REGISTRY,
    {},
    {
      queryText: "scheduled on Mars",
      candidates: [
        makeCandidate("a2", "Project config value A is 2.", 0.5, { bm25: 0, vectorScore: 0.7 }),
        makeCandidate("mars", "Planned future event scheduled on Mars.", 0.5, {
          bm25: 1.2,
          vectorScore: 0.7,
        }),
        makeCandidate("a1", "Project config value A is 1.", -1.5, { bm25: 0, vectorScore: 0.69 }),
      ],
    },
  );
  assert.equal(tiny.scores[0]!.id, "mars");
  assert.ok(tiny.scores.every((item) => item.score >= 1));

  // Exact ties preserve original order deterministically & residualScale=0 disables MLP delta
  const noDelta = convergedRerankOperator(
    {},
    {
      queryText: "tie test",
      candidates: [
        makeCandidate("first", "identical alpha beta", 1.0, { bm25: 2, vectorScore: 0.8 }),
        makeCandidate("second", "identical alpha beta", 1.0, { bm25: 2, vectorScore: 0.8 }),
      ],
    },
    { residualScale: 0 },
  ) as ScoredRanking;
  assert.deepEqual(
    noDelta.scores.map((s) => s.id),
    ["first", "second"],
  );
  assert.equal(noDelta.scores[0]!.score, noDelta.scores[1]!.score);
  assert.equal(createConvergedRerankGraph({ id: "custom-conv" }).id, "custom-conv");
});

test("converged match-address-kernel graph preserves direct operator scores and ties", () => {
  const candidates = Array.from({ length: 9 }, (_, i) =>
    makeCandidate(String(i), i % 2 ? "relay temperature note" : "relay warning", 2 / (i + 1), {
      bm25: i % 3,
      vectorScore: 0.8 - i / 20,
      turnOrdinal: i,
      sessionId: "shared",
    }),
  );
  for (const rows of [[], candidates.slice(0, 3), candidates]) {
    const context = { queryText: "relay temperature", candidates: rows };
    const factored = evaluateSyncComputeGraph<Record<string, never>, ScoredRanking, RerankContext>(
      CONVERGED_RERANK_GRAPH,
      RERANK_COMPUTE_REGISTRY,
      {},
      context,
    );
    assert.deepEqual(factored, convergedRerankOperator({}, context, {}));
  }
});

test("independent QKV kernels keep X once and evaluate each relation from X", () => {
  const candidates = [
    makeCandidate("a", "one", 1, {
      sessionId: "s",
      turnOrdinal: 1,
      bm25: 4,
      vectorScore: 0.1,
      eventTime: "2026-01-01",
      relatedMemoryIds: ["c"],
    }),
    makeCandidate("b", "two", 0.5, {
      sessionId: "s",
      turnOrdinal: 2,
      bm25: 2,
      vectorScore: 0.6,
      eventTime: "2026-01-02",
    }),
    makeCandidate("c", "three", 0.25, {
      sessionId: "s",
      turnOrdinal: 3,
      vectorScore: 0.9,
      eventTime: "2026-01-01",
    }),
    makeCandidate("d", "four", 0),
  ];
  const context = { candidates, queryText: "test" };
  const graph = pprResponseGraph("test", ["turn", "session", "day", "reference", "turn"]);
  const space = evaluateSyncComputeGraph<Record<string, never>, Float64Array[], RerankContext>(
    {
      ...graph,
      output: "space",
      nodes: graph.nodes.filter((n) => n.id !== "order"),
      edges: graph.edges.filter((e) => e.to !== "order"),
    },
    RERANK_COMPUTE_REGISTRY,
    {},
    context,
  );
  const x = Float64Array.of(4, 2, 0, 0);
  assert.equal(space.length, 10);
  assert.deepEqual(space[0], x);
  assert.deepEqual(space[2], filterCandidateMass(x, [[0, 1], [0, 1, 2], [1, 2], [3]], "ppr"));
  for (const [i, relation] of (["session", "day"] as const).entries()) {
    const groups = partitionAddress(context, relation);
    const expected = filterCandidateMass(x, groups, "ppr");
    const folded = partitionPpr(x, groups);
    assert.deepEqual(space[4 + i * 2], folded);
    assert.ok(folded.every((v, j) => Math.abs(v - expected[j]!) < 1e-12));
  }
  assert.deepEqual(space[8], filterCandidateMass(x, [[0, 2], [1], [2], [3]], "ppr"));
  const run = (name: string) =>
    rerankCandidatesWithGraph(candidates, "test", NMG_NAMED_RECIPES[name]!);
  assert.notDeepEqual(run("ppr-after-v1"), run("match-ppr-v1"));
  assert.notDeepEqual(run("match-ppr-v1"), run("ppr-multi-v1"));
});

test("QKV late interaction distinguishes reduction order and enforces address boundaries", () => {
  const candidates = [
    makeCandidate("a", "orchid", 0, { sessionId: "s", turnOrdinal: 1 }),
    makeCandidate("b", "rose", 0, { sessionId: "s", turnOrdinal: 2 }),
    makeCandidate("c", "orchid rose", 0, { sessionId: "other", turnOrdinal: 3 }),
  ];
  const rank = (id: string) =>
    rerankCandidatesWithGraph(candidates, "orchid rose", NMG_NAMED_RECIPES[id]!);
  assert.equal(rank("late-turn-v1")[0]!.id, "a");
  assert.equal(rank("late-project-v1")[0]!.id, "c");
  assert.equal(rank("late-relation-v1")[0]!.id, "c");
  const context = { candidates, queryText: "orchid rose" };
  assert.throws(
    () => RERANK_COMPUTE_REGISTRY.get("late_interaction")!({ address: [[0]] }, context, {}),
    /axis mismatch/,
  );
});

test("the structure gate evaluates only one expert and late responses preserve full-pool results", () => {
  const flat = Array.from({ length: 300 }, (_, i) =>
    makeCandidate(String(i), i % 3 ? "orchid" : "rose", Math.log(i + 1), {
      bm25: i,
      vectorScore: i / 300,
    }),
  );
  const structured = flat.map((row, i) => ({ ...row, sessionId: "s", turnOrdinal: i }));
  const counts: Record<string, number> = {};
  const trace = Object.assign(() => {}, {
    count: (key: string, value: number) => {
      counts[key] = value;
    },
  });
  for (const candidates of [flat, structured]) {
    const run = (name: string, k?: number) =>
      rerankCandidatesWithGraph(
        candidates,
        "orchid rose",
        NMG_NAMED_RECIPES[name]!,
        trace,
        undefined,
        k,
      );
    const expert = candidates === flat ? "channel-topology-b-v1" : "converged-retrieval-v1";
    const routed = run("structure-router-v1", 15);
    if (candidates === flat) assert.equal(counts.mlp, undefined);
    else assert.ok(counts.mlp! < candidates.length);
    assert.deepEqual(routed, run(expert).slice(0, 15));
    for (const graph of ["late-turn-v1", "late-relation-v1", "late-project-v1"]) {
      const full = run(graph);
      assert.deepEqual(run(graph, 15), full.slice(0, 15));
      assert.ok(counts.lateRows! < candidates.length);
    }
  }
});

test("bounded readout retains ties after the minimum shift and evaluates a row only once", () => {
  for (const anchors of [
    Float64Array.of(0, 2, -5),
    Float64Array.of(0, 2.0000000000000004, -1e10),
  ]) {
    const visited = new Set<number>();
    const result = boundedPrefix(
      {
        bounds: { anchors, radius: 1 },
        evaluate: (i) => {
          assert(!visited.has(i));
          visited.add(i);
          return anchors[i]! + (i === 0 ? 1 : -1);
        },
      },
      1,
    );
    assert.equal(result.rows[0]!.index, 0);
    assert.equal(visited.size, 3);
  }
});

test("terminal prefix matches the full readout including nonfinite inputs and minimum shifts", () => {
  const n = 401;
  const candidates = Array.from({ length: n }, (_, i) => makeCandidate(String(i), "alpha", i));
  const random = seededRandom(42);
  const matrix: ConvergedFeatureMatrix = {
    numCandidates: n,
    numFeatures: CONVERGED_FEATURE_DIM,
    featureNames: CONVERGED_FEATURE_NAMES,
    data: Float64Array.from({ length: n * CONVERGED_FEATURE_DIM }, () => random() * 10 - 5),
  };
  matrix.data[5] = NaN;
  matrix.data[16] = Infinity;
  let mlp = 0;
  const trace = Object.assign(() => {}, {
    count: (key: string, n: number) => {
      if (key === "mlp") mlp = n;
    },
  });
  const feedbackVectors = new Map(
    candidates.map(({ id }, i) => [id, Float32Array.of(i % 13, 1, Math.sin(i))]),
  );
  const run = (residualScale: number, terminalLimit?: number, feedback = false) =>
    (
      convergedRerankOperator(
        { default: matrix },
        { queryText: "alpha", candidates, terminalLimit, trace, feedbackVectors },
        { execution: "bounded", residualScale, feedback },
      ) as ScoredRanking
    ).scores;
  for (const scale of [1, 0.5, 0, -1, NaN, 2]) {
    const full = run(scale);
    for (const k of [1, 20, 100, 201, 401]) {
      assert.deepEqual(run(scale, k).slice(0, k), full.slice(0, k));
      if (k === 20 && scale === 1) assert.ok(mlp < n / 2);
      if (k > n / 2 || scale === 2) assert.equal(mlp, n);
    }
  }
  for (const scale of [1, 0, -1, 2]) {
    const reference = run(scale, undefined, true);
    for (const k of [1, 2, 3, 20, 100, 201]) {
      assert.deepEqual(run(scale, k, true).slice(0, k), reference.slice(0, k));
      if (k === 20 && scale === 1) assert.ok(mlp < n / 2);
    }
  }
  feedbackVectors.delete("3");
  assert.deepEqual(run(1, 20, true).slice(0, 20), run(1).slice(0, 20));
  matrix.data.fill(0);
  assert.deepEqual(run(1, 20), run(1));
  matrix.data[5] = Number.MAX_VALUE;
  assert.deepEqual(run(1, 20), run(1));
});

const marginal = { sessionDecay: 0.04, unmetTailSlots: 1, neighborTailSlots: 1 };

function marginalFixture(n = 100) {
  const candidates = Array.from({ length: n }, (_, i) =>
    makeCandidate(String(i), "ordinary", 0, { sessionId: i < 5 ? "a" : "b", turnOrdinal: i }),
  );
  const anchors = Array.from({ length: n }, (_, i) => Math.max(1, 30 - i));
  const run = (
    k: number,
    selection?: MarginalSelectionOptions,
    queryText = "",
    cjkPostings?: RerankContext["cjkPostings"],
    capture = true,
  ) => {
    const context = { candidates: candidates.slice(), queryText, cjkPostings };
    const matrix = materializeConverged(
      evaluateConvergedColumns(
        context,
        matchConvergedResponses(context),
        addressConvergedResponses(context),
        undefined,
        undefined,
        capture,
      ),
    );
    matrix.data.fill(0);
    anchors.forEach((v, i) => {
      matrix.data[i * CONVERGED_FEATURE_DIM + 5] = v;
    });
    return scoreSmoothHypergraphPrefix(
      matrix,
      new Float64Array(n),
      candidates,
      k,
      0,
      { lambda: 1.5, onsetK: 6, tau: 2, selection },
      undefined,
      context,
    ).scores;
  };
  return { candidates, anchors, run };
}

test("marginal selection preserves single-stream rankings and scores including rare conjunctions", () => {
  const { candidates, run } = marginalFixture();
  for (const sessionId of ["one", null]) {
    for (const [i, c] of candidates.entries())
      candidates[i] = { ...c, sessionId, statement: i === 90 ? "quartz opal" : "ordinary" };
    assert.deepEqual(run(10, marginal, "quartz opal"), run(10));
  }
});

test("soft decay admits challengers below the old cutoff and never caps strong sessions", () => {
  const { anchors, run } = marginalFixture();
  anchors.splice(0, 6, 50, 47, 46, 45, 44, 43);
  const rows = run(5, { sessionDecay: 0.04 });
  assert.deepEqual(
    rows.map((r) => r.id),
    ["0", "1", "5", "2", "3"],
  );
  assert.equal(rows[1]!.score, 47 / 1.04);
  assert.equal(rows[2]!.score, 43);
  assert.deepEqual(run(5, { sessionDecay: -1 }), run(5));
});

test("rare bigrams use eligible posting rows and cannot displace the protected five", () => {
  const { candidates, run } = marginalFixture();
  candidates[90] = { ...candidates[90]!, statement: "星尘" };
  const postings = {
    recordCount: 102,
    idToProjRow: new Map(candidates.map((c, i) => [c.id, 99 - i])),
    postings: new Map([["星尘", Int32Array.of(9, 100, 101)]]),
  };
  const opt = { unmetTailSlots: 1, neighborTailSlots: 1 };
  const rows = run(10, opt, "星尘", postings);
  assert.deepEqual(rows.slice(0, 8), run(10).slice(0, 8));
  assert.equal(rows[8]!.id, "90");
  assert.deepEqual(rows, run(10, opt, "星尘", postings, false));
  assert.deepEqual(rows, run(10, opt, "星尘"));
  assert.deepEqual(run(5, opt, "星尘"), run(5));
  assert.deepEqual(run(6, opt, "星尘").slice(0, 5), run(5));
  candidates[0] = { ...candidates[0]!, statement: "星尘" };
  assert.deepEqual(run(10, opt, "星尘"), run(10));
});

test("repeated CJK reads with remapped postings exactly match candidate-order scores", () => {
  const queryText = "上海灯塔";
  const candidates = Array.from({ length: 7 }, (_, i) => {
    const term = i < 5 ? queryText : i === 5 ? "上海" : "普通";
    return makeCandidate(String(i), term + "a".repeat(i * 2 + 1), 1 / (i + 1));
  });
  const cjkPostings = {
    recordCount: candidates.length,
    idToProjRow: new Map(candidates.map((c, i) => [c.id, 6 - i])),
    postings: new Map([
      ["上海", Int32Array.of(1, 2, 3, 4, 5, 6)],
      ["海灯", Int32Array.of(2, 3, 4, 5, 6)],
      ["灯塔", Int32Array.of(2, 3, 4, 5, 6)],
    ]),
  };
  const expected = extractConvergedFeatureMatrix({ candidates, queryText });
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(
      extractConvergedFeatureMatrix({ candidates, queryText, cjkPostings }),
      expected,
    );
  }
});

test("long CJK runs supply sliding bigrams to distinct unmet slots with remapped postings", () => {
  const { candidates, run } = marginalFixture();
  candidates[90] = { ...candidates[90]!, statement: "星尘" };
  candidates[91] = { ...candidates[91]!, statement: "巨鲸" };
  const postings = {
    recordCount: 100,
    idToProjRow: new Map(candidates.map((c, i) => [c.id, 99 - i])),
    postings: new Map([
      ["星尘", Int32Array.of(9)],
      ["巨鲸", Int32Array.of(8)],
    ]),
  };
  const query = "请查星尘计划和巨鲸项目的日期";
  const one = run(10, marginal, query, postings);
  const two = run(10, { sessionDecay: 0.04, unmetTailSlots: 2 }, query, postings);
  assert.deepEqual(two.slice(0, 9), one.slice(0, 9));
  assert.equal(one.filter((row) => row.tailPick).length, 1);
  assert.deepEqual(
    two.filter((row) => row.tailPick).map((row) => row.id),
    ["90", "91"],
  );
  assert.deepEqual(two, run(10, { sessionDecay: 0.04, unmetTailSlots: 2 }, query));
});

test("unmet English evidence needs two distinct uncovered terms", () => {
  const { candidates, run } = marginalFixture();
  candidates[91] = { ...candidates[91]!, statement: "quartz opal" };
  const opt = { unmetTailSlots: 1 };
  assert.deepEqual(run(8, opt, "quartz quartz"), run(8));
  assert.equal(run(8, opt, "quartz opal").at(-1)!.id, "91");
  candidates[2] = { ...candidates[2]!, statement: "quartz" };
  assert.deepEqual(run(8, opt, "quartz opal"), run(8));
});

test("unmet takes priority and a shared neighbor is skipped for the other adjacent turn", () => {
  const { candidates, run } = marginalFixture();
  candidates[0] = { ...candidates[0]!, turnOrdinal: 21 };
  candidates[98] = {
    ...candidates[98]!,
    sessionId: "a",
    turnOrdinal: 20,
    statement: "quartz opal",
  };
  candidates[95] = { ...candidates[95]!, sessionId: "a", turnOrdinal: 22 };
  const rows = run(10, marginal, "quartz opal");
  assert.deepEqual(rows.slice(0, 8), run(8, { sessionDecay: 0.04 }));
  assert.deepEqual(
    rows.slice(8).map((r) => r.id),
    ["98", "95"],
  );
});

test("neighbor supplements recover pruned rows in turn order, with no duplicates or score increase", () => {
  const { candidates, run } = marginalFixture();
  candidates[0] = { ...candidates[0]!, turnOrdinal: 21 };
  candidates[99] = { ...candidates[99]!, sessionId: "a", turnOrdinal: 20 };
  candidates[95] = { ...candidates[95]!, sessionId: "a", turnOrdinal: 22 };
  const rows = run(10, { neighborTailSlots: 2 });
  assert.deepEqual(rows.slice(0, 8), run(8));
  assert.deepEqual(
    rows.slice(8).map((r) => r.id),
    ["99", "95"],
  );
  assert.equal(new Set(rows.map((r) => r.id)).size, 10);
  assert.ok(rows.every((row, i) => !i || row.score <= rows[i - 1]!.score));
});

test("per-slot upper bounds reproduce exhaustive session decay with signed residuals and ties", () => {
  const n = 257;
  const candidates = Array.from({ length: n }, (_, i) =>
    makeCandidate(String(i), "", 0, {
      sessionId: i % 11 ? String(i % 4) : null,
    }),
  );
  const data = new Float64Array(n * CONVERGED_FEATURE_DIM);
  const matrix = {
    numCandidates: n,
    numFeatures: CONVERGED_FEATURE_DIM,
    featureNames: CONVERGED_FEATURE_NAMES,
    data,
  };
  const opt = { lambda: 1.5, onsetK: 6, tau: 2, selection: { sessionDecay: 0.04 } };
  const h2 = Float64Array.from(candidates, (_, i) => (i % 7) / 2);
  for (let i = 0; i < n; i++) data[i * CONVERGED_FEATURE_DIM + 5] = (i % 49) - 30;
  for (const scale of [0, -1, 1]) {
    const exact = scoreConvergedCandidates(matrix, scale);
    const shift = 1 - (-30 - Math.abs(scale) * CONVERGED_RESIDUAL_ALPHA);
    const sessions = new Map<string, number>();
    const remaining = new Set(candidates.keys());
    let previous = Infinity;
    const expected = Array.from({ length: 20 }, (_, slot) => {
      const weight = smoothSlotWeight(slot + 1, opt);
      const score = (i: number) =>
        (exact[i]! + weight * h2[i]! + shift) /
        (1 + 0.04 * (sessions.get(candidates[i]!.sessionId ?? "") ?? 0));
      const best = [...remaining].sort(
        (a, b) => score(b) - score(a) || exact[b]! - exact[a]! || a - b,
      )[0]!;
      previous = Math.min(previous, score(best));
      remaining.delete(best);
      const { sessionId, id } = candidates[best]!;
      if (sessionId) sessions.set(sessionId, (sessions.get(sessionId) ?? 0) + 1);
      return { id, score: previous };
    });
    let evaluated = 0;
    const actual = scoreSmoothHypergraphPrefix(
      matrix,
      h2,
      candidates,
      20,
      scale,
      opt,
      (name, count) => {
        if (name === "mlp") evaluated += count;
      },
      { candidates },
    );
    assert.deepEqual(actual.scores, expected);
    assert.ok(evaluated >= 20 && evaluated < n);
  }
});

test("zero-weight projection skips raw inputs without changing the public feature matrix", () => {
  const { candidates } = marginalFixture();
  const context = { candidates, queryText: "test" };
  const columns = evaluateConvergedColumns(
    context,
    matchConvergedResponses(context),
    addressConvergedResponses(context),
  );
  const matrix = materializeConverged(columns);
  const scores = scoreConvergedCandidates(matrix);
  assert.equal(CONVERGED_MODEL_SPEC.firstActiveFeature, 3);
  for (let i = 0; i < candidates.length; i++) {
    const row = new Float64Array(CONVERGED_FEATURE_DIM).fill(NaN);
    columns.write(i, row, 0, true);
    assert.ok(row.subarray(0, 3).every(Number.isNaN));
    const start = i * CONVERGED_FEATURE_DIM;
    assert.deepEqual(
      row.subarray(3),
      matrix.data.subarray(start + 3, start + CONVERGED_FEATURE_DIM),
    );
    matrix.data.set([1e300, -1e300, Infinity], start);
  }
  assert.deepEqual(scoreConvergedCandidates(matrix), scores);
});

test("v2 substitutes the raw Offset3 value only inside the smooth residual", () => {
  const { candidates } = marginalFixture();
  const context = { candidates, queryText: "test" };
  const columns = evaluateConvergedColumns(
    context,
    matchConvergedResponses(context),
    addressConvergedResponses(context),
  );
  const matrix = materializeConverged(columns);
  const before = matrix.data.slice();
  const run = (input: typeof columns | typeof matrix, offset4From3: boolean) =>
    scoreSmoothHypergraphPrefix(input, new Float64Array(candidates.length), candidates, 10, 1, {
      lambda: 1,
      onsetK: 6,
      tau: 2,
      offset4From3,
    });
  const expected = run(columns, true);
  assert.deepEqual(run(matrix, true), expected);
  assert.deepEqual(matrix.data, before);
  const a = matrix.featureNames.indexOf("offset3"),
    b = matrix.featureNames.indexOf("offset4");
  for (let i = 0; i < before.length; i += matrix.numFeatures) matrix.data[i + b] = before[i + a]!;
  assert.deepEqual(run(matrix, false), expected);
  for (let i = 0; i < before.length; i += matrix.numFeatures) matrix.data[i + b] = 10;
  assert.deepEqual(run(matrix, true), expected);
  assert.notDeepEqual(run(matrix, false), expected);
});

test("zero bridge keeps smooth selection and materializes as an independent dense signal", () => {
  const { candidates } = marginalFixture();
  const context = { candidates, queryText: "ordinary" };
  const match = matchConvergedResponses(context);
  const turns = addressConvergedResponses(context);
  const columns = evaluateConvergedColumns(context, match, turns, undefined, "bidir_cross");
  const dense = materializeConverged(columns);
  const zeros = new Float64Array(candidates.length);
  assert.deepEqual(dense.sparseBridge, zeros);
  const opt = { lambda: 1.5, onsetK: 6, tau: 2, selection: { sessionDecay: 0.04 } };
  const run = (signal: Float64Array | 0) =>
    scoreSmoothHypergraphPrefix(columns, signal, candidates, 20, 1, opt, undefined, context);
  assert.deepEqual(run(0), run(zeros));
  const invalid = Float64Array.from(candidates, (_, i) => [-1, NaN, Infinity, -Infinity][i % 4]!);
  const before = invalid.slice();
  assert.deepEqual(run(invalid), run(zeros));
  assert.deepEqual(invalid, before);
  dense.sparseBridge![0] = 10;
  assert.deepEqual(materializeConverged(columns).sparseBridge, zeros);
});

test("alternate smooth residuals obey the pruning radius and survive materialization", () => {
  const { candidates } = marginalFixture();
  const context = { candidates, queryText: "test" };
  const columns = evaluateConvergedColumns(
    context,
    matchConvergedResponses(context),
    addressConvergedResponses(context),
  );
  const run = (value: number, dense = false) => {
    const input = { ...columns, smoothResidual: (i: number) => (i % 2 ? value : -value) };
    return scoreSmoothHypergraphPrefix(
      dense ? materializeConverged(input) : input,
      new Float64Array(candidates.length),
      candidates,
      10,
      1,
      { lambda: 1, onsetK: 6, tau: 2 },
    );
  };
  assert.deepEqual(run(20), run(CONVERGED_RESIDUAL_ALPHA, true));
  assert.notDeepEqual(run(20), run(-20));
  assert.throws(() => run(NaN), /Non-finite residual/);
});

test("column readout matches dense features with ties, constant prefixes and linked targets", () => {
  for (const constant of [false, true]) {
    const candidates = Array.from({ length: 327 }, (_, i) =>
      makeCandidate(String(i), "alpha 2022 " + i, i % 23, {
        bm25: constant ? 0 : i % 5,
        vectorScore: constant ? 1 : i % 17,
        sessionId: "s",
        turnOrdinal: i,
        eventTime: "2022-04-21",
        relatedMemoryIds: ["0", "3", "3", String(i), "absent"],
        supersedesId: "2",
      }),
    );
    const context = { candidates, queryText: "how many days in 2022?" };
    const columns = evaluateConvergedColumns(
      context,
      matchConvergedResponses(context),
      addressConvergedResponses(context),
    );
    assert.deepEqual(materializeConverged(columns), extractConvergedFeatureMatrix(context));
    const graph = createConvergedRerankGraph({ execution: "bounded", columnar: true });
    const full = rerankCandidatesWithGraph(candidates, context.queryText, CONVERGED_RERANK_GRAPH);
    for (const k of [1, 5, 20, 160, 164, 327])
      assert.deepEqual(
        rerankCandidatesWithGraph(candidates, context.queryText, graph, undefined, undefined, k),
        full.slice(0, k),
      );
  }
});

test("terminal demand skips local relation gathers while retaining losing targets", () => {
  const candidates = Array.from({ length: 512 }, (_, i) =>
    makeCandidate(String(i), "alpha", i, {
      bm25: i % 3,
      vectorScore: i / 512,
      relatedMemoryIds: ["5", "11"],
    }),
  );
  const full = rerankCandidatesWithGraph(candidates, "alpha", CONVERGED_RERANK_GRAPH);
  let reads = 0;
  const observed = candidates.map((row) => ({
    ...row,
    get relatedMemoryIds() {
      reads++;
      return row.relatedMemoryIds;
    },
  }));
  const counts: Record<string, number> = {};
  const trace = Object.assign(() => {}, {
    count: (key: string, n: number) => {
      counts[key] = n;
    },
  });
  const graph = createConvergedRerankGraph({ execution: "bounded", columnar: true });
  // Inspect graph scores before the public API copies winner metadata.
  const top = evaluateSyncComputeGraph<unknown[], ScoredRanking, RerankContext>(
    graph,
    RERANK_COMPUTE_REGISTRY,
    [],
    { candidates: observed, queryText: "alpha", trace, terminalLimit: 10 },
  );
  assert.deepEqual(
    top.scores,
    full.slice(0, 10).map(({ id, combinedScore }) => ({ id, score: combinedScore })),
  );
  assert.equal(counts.responses, 512);
  assert.equal(counts.featureRows, counts.mlp);
  assert.equal(reads, counts.mlp);
  assert.ok(reads < 512);
});

test("a downstream rank consumer or unbounded selection requires the entire response", () => {
  const candidates = Array.from({ length: 300 }, (_, i) =>
    makeCandidate(String(i), "alpha", i, { bm25: i, vectorScore: i / 300 }),
  );
  let count = 0;
  const trace = Object.assign(() => {}, {
    count: (name: string, n: number) => {
      if (name === "mlp") count = n;
    },
  });
  for (const fusion of [undefined, "rrf", "residual"] as const) {
    const graph = createConvergedRerankGraph({ execution: "bounded", fusion, columnar: true });
    const full = rerankCandidatesWithGraph(candidates, "alpha", graph, trace);
    assert.equal(count, candidates.length);
    assert.deepEqual(
      rerankCandidatesWithGraph(candidates, "alpha", graph, trace, undefined, 10),
      full.slice(0, 10),
    );
    if (fusion) assert.equal(count, candidates.length);
    else assert.ok(count < candidates.length);
  }
});

test("retrieval alternatives preserve membership and graph walks conserve mass", () => {
  const seed = Float64Array.of(1, 0, 0, 2);
  const addresses = [[0, 1], [0, 1, 2], [1, 2], []];
  assert.deepEqual(walkCandidateMass(seed, addresses), Float64Array.of(0.5, 0.5, 0, 2));
  for (const filter of ["heat", "ppr", "polynomial"] as const) {
    const response = filterCandidateMass(seed, addresses, filter);
    assert.ok(Math.abs(response.reduce((a, b) => a + b, 0) - 3) < 1e-12);
    assert.ok(response[2]! > 0 && Math.abs(response[3]! - 2) < 1e-12);
  }
  const twice = walkCandidateMass(walkCandidateMass(seed, addresses), addresses);
  assert.ok(Math.abs(twice[2]! - 1 / 6) < 1e-12);
  assert.equal(twice[3], 2);
  assert.equal(
    twice.reduce((sum, value) => sum + value, 0),
    3,
  );

  const candidates = [
    makeCandidate("lexical", "relay temperature", 1, { bm25: 2 }),
    makeCandidate("vector", "heat warning", 0.5, { vectorScore: 0.8 }),
    makeCandidate("missing", "maintenance", 0.25),
  ];
  for (const id of [
    "adaptive-fusion-v1",
    "converged-ppr-v1",
    "adaptive-polynomial-v1",
    "match-ppr-v1",
    "match-heat-v1",
    "offset-heat-v1",
    "entropy-v1",
    "final-heat-v1",
    "rrf-residual-v1",
  ]) {
    const result = evaluateSyncComputeGraph<Record<string, never>, ScoredRanking, RerankContext>(
      NMG_NAMED_RECIPES[id]!,
      RERANK_COMPUTE_REGISTRY,
      {},
      { candidates, queryText: "relay temperature" },
    );
    assert.deepEqual(
      new Set(result.scores.map(({ id }) => id)),
      new Set(candidates.map(({ id }) => id)),
    );
    assert.ok(result.scores.every(({ score }) => Number.isFinite(score) && score > 0));
  }
});

test("converged default MemoryEngine search preserves version priority, provenance, neighbors, and 4K budget", async (t) => {
  const resolved = resolveEffectiveNmgConfig({ environment: {} });
  assert.equal(resolved.resolveGraph("memory.candidate_rerank").id, "converged-bidir-cross-v3");
  assert.equal(
    resolved.resolveGraph("memory.search").id,
    NMG_NAMED_RECIPES["unified-search-converged-v1"]!.id,
  );

  const dir = mkdtempSync(join(tmpdir(), "nmg-converged-e2e-"));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(dir, "memory.sqlite"),
    namespace: "conv-e2e",
    vectorOptions: { storageMode: "fp32" },
  });
  t.after(async () => {
    await backend.close();
    removeTempDirectory(dir);
  });

  const engine = new MemoryEngine(backend);
  const older = await engine.remember({
    statement: "Deploy port configuration is 3000.",
    memoryType: "state",
    stateKey: "deploy.port",
    evidenceSource: { actor: "user", content: "Old port 3000", sourceMessageId: "m1" },
  });
  const newer = await engine.remember({
    statement: "Deploy port configuration is 8080.",
    memoryType: "state",
    stateKey: "deploy.port",
    evidenceSource: { actor: "user", content: "Updated port 8080", sourceMessageId: "m2" },
  });
  // Long verbose records to test budgeted selection (4096 cap)
  for (let i = 0; i < 12; i++) {
    await engine.remember({
      statement: `Deploy port audit log entry ${i}: ` + "padding ".repeat(60),
      evidenceSource: { actor: "user", content: `Audit ${i}`, sourceMessageId: `a${i}` },
    });
  }

  const pending = backend.vectorIndex!.pending("conv-v1", 64);
  backend.vectorIndex!.save(
    "conv-v1",
    pending,
    pending.map((doc) => (doc.statement.includes("8080") ? [1, 0] : [0.7, 0.7])),
  );

  const defaultSearch = await engine.search(
    "deploy port configuration",
    { limit: 5 },
    { mode: "hybrid", indexId: "conv-v1", vector: [1, 0] },
  );
  assert.equal(defaultSearch.results[0]?.memory.id, newer.memory.id);
  assert.equal(
    defaultSearch.results.some((r) => r.memory.id === older.memory.id),
    false,
  );
  assert.equal(defaultSearch.results[0]?.evidence?.sourceMessageId, "m2");

  const budgeted = await engine.search(
    "deploy port configuration",
    {
      limit: 20,
      searchGraph: NMG_NAMED_RECIPES["unified-converged-4096-v1"],
    },
    { mode: "hybrid", indexId: "conv-v1", vector: [1, 0] },
  );
  const totalChars = budgeted.results.reduce((sum, r) => sum + r.memory.statement.length, 0);
  assert.ok(totalChars <= 4096, `Expected <= 4096 chars, got ${totalChars}`);
  assert.ok(budgeted.results.length >= 1);

  for (let i = 0; i < 20; i++) {
    await engine.remember({
      statement: `Lexical budget probe record ${i}: ` + "padding ".repeat(125),
      evidenceSource: { actor: "user", content: `Probe ${i}`, sourceMessageId: `p${i}` },
    });
  }
  await engine.remember({
    statement: "lexical budget probe ".repeat(300),
    evidenceSource: {
      actor: "user",
      content: "Oversized lexical probe",
      sourceMessageId: "oversized",
    },
  });
  const compactProbe = await engine.remember({
    statement: "lexical budget probe compact eligible result",
    evidenceSource: { actor: "user", content: "Compact lexical probe", sourceMessageId: "compact" },
  });
  const vectorHigh = await engine.remember({
    statement: "semantic budget match high score",
    evidenceSource: { actor: "user", content: "Semantic high", sourceMessageId: "vector-high" },
  });
  const vectorLow = await engine.remember({
    statement: "semantic budget match low score",
    evidenceSource: { actor: "user", content: "Semantic low", sourceMessageId: "vector-low" },
  });
  const vectorIndex = backend.vectorIndex!;
  const vectorPending = vectorIndex.pending("conv-v1", 64);
  vectorIndex.save(
    "conv-v1",
    vectorPending,
    vectorPending.map((doc) =>
      doc.id === vectorHigh.memory.id
        ? [1, 0]
        : doc.id === vectorLow.memory.id
          ? [0.8, 0.6]
          : [0, 1],
    ),
  );
  for (const objective of ["coverage", "mmr"]) {
    const counts: Record<string, number> = {};
    const phases = new Map<string, number>();
    const evaluationTrace = Object.assign(
      (key: string, ms: number) => {
        phases.set(key, ms);
      },
      {
        count: (key: string, value: number) => {
          counts[key] = value;
        },
      },
    );
    const result = await engine.search(
      "semantic budget",
      {
        limit: 2,
        searchGraph: NMG_NAMED_RECIPES["unified-search-" + objective + "-v1"],
        rerankGraph: NMG_NAMED_RECIPES["late-needs-v1"],
        statementBudget: { characters: 4096, lengthExponent: 0.75 },
        evaluationTrace,
      },
      { mode: "hybrid", indexId: "conv-v1", vector: [1, 0] },
    );
    assert.ok(result.results.length > 0);
    assert.ok(counts.reusedNeedRows! > 2);
    assert.ok(counts["scheduler.executedNodes"]! > 0);
    for (const phase of ["queueMs", "inlineCpuMs", "resourceWaitMs", "workerQueueMs"])
      assert.ok(phases.get("scheduler." + phase)! >= 0);
    assert.equal(counts.reusedNeedRows, counts.lateRows);
  }

  const vectorBudgeted = await engine.search(
    "unrelated vector budget probe",
    {
      limit: 1,
      searchGraph: NMG_NAMED_RECIPES["unified-converged-4096-v1"],
    },
    { mode: "vector", indexId: "conv-v1", vector: [1, 0] },
  );
  assert.equal(vectorBudgeted.results[0]?.memory.id, vectorHigh.memory.id);

  const shortlistBudgeted = await engine.search(
    "deploy port configuration",
    {
      limit: 10,
      evidenceShortlist: true,
      searchGraph: NMG_NAMED_RECIPES["unified-converged-4096-v1"],
    },
    { mode: "hybrid", indexId: "conv-v1", vector: [1, 0] },
  );
  assert.ok(shortlistBudgeted.results.every((result) => result.memory.statement.length <= 4096));

  for (const [recipeId, characterBudget] of [["unified-converged-16000-v1", 16000]] as const) {
    const lexicalFallback = await engine.search("lexical budget probe", {
      limit: 30,
      searchGraph: NMG_NAMED_RECIPES[recipeId],
    });
    const packedOne = await engine.search("lexical budget probe", {
      limit: 1,
      searchGraph: NMG_NAMED_RECIPES[recipeId],
    });
    assert.equal(packedOne.results[0]?.memory.id, compactProbe.memory.id);
    assert.ok(
      packedOne.results[0]!.memory.statement.length <= characterBudget,
      `${recipeId} should skip an oversized first match before applying limit`,
    );
    const lexicalChars = lexicalFallback.results.reduce(
      (sum, result) => sum + result.memory.statement.length,
      0,
    );
    assert.ok(lexicalChars <= characterBudget, `${recipeId} returned ${lexicalChars} characters`);
    assert.ok(lexicalFallback.results.length > 0, recipeId);
  }
});

test("row memo depends only on exact statement content and keeps global features live", () => {
  const vocabulary = new RetrievalVocabulary();
  const counters: Record<string, number> = {};
  const trace = Object.assign(() => {}, {
    count: (name: string, n: number) => {
      counters[name] = n;
    },
  });
  const original = Array.from({ length: 12 }, (_, i) => ({
    id: String(i),
    nodeId: "n",
    statement: "Signal " + i,
    sessionId: "s",
    eventTime: null,
    turnOrdinal: i,
    combinedScore: i,
  }));
  function compare(candidates: typeof original, queryText: string, expected: number) {
    const context = { candidates, queryText };
    const actual = extractConvergedFeatureMatrix({ ...context, vocabulary, trace });
    assert.deepEqual(actual, extractConvergedFeatureMatrix(context));
    assert.equal(counters["normalizeStatement.hits"], expected);
  }
  compare(original, "signal", 0);
  const changed = original
    .map((r, i) => ({ ...r, combinedScore: -i, statement: i === 4 ? "other" : r.statement }))
    .reverse();
  compare(changed, "other", 11);
  compare(changed.slice(1), "signal", 11);
  compare(original, "signal", 12);
});

test("shared turn runs preserve gaps, duplicates, missing turns and original candidate order", () => {
  const candidates = [3, 1, 2, 4, 4, 5, 7, null, 6].map((turnOrdinal, i) =>
    makeCandidate(String(i), i % 2 ? "orchid" : "rose", 0, { turnOrdinal, sessionId: "s" }),
  );
  const context = { candidates, queryText: "orchid" };
  const address = addressConvergedResponses(context);
  assert.deepEqual(
    address.runs.map((r) => r.map((t) => t.index)),
    [
      [1, 2, 0],
      [5, 8, 6],
    ],
  );
  const { data, numFeatures } = extractConvergedFeatureMatrix(context);
  const column = (k: number) => Float64Array.from(candidates, (_, i) => data[i * numFeatures + k]!);
  for (const k of [18, 19]) {
    const x = column(k);
    const rows = [[2, 0], [1, 2], [1, 2, 0], [3], [4], [5, 8], [8, 6], [7], [5, 8, 6]];
    const expected = standardizeResponse(
      Float64Array.from(rows, (r) => r.reduce((s, i) => s + x[i]!, 0) / r.length),
    );
    assert.ok(column(k + 3).every((v, i) => Math.abs(v - expected[i]!) < 1e-12));
  }
});

test("feedback response uses normalized primary rows and the full population", () => {
  const scores = Array.from({ length: 10 }, (_, i) => ({ id: String(i), score: 10 - i }));
  const ranking = { scores };
  const vectors = new Map(
    scores.map(({ id }, i) => [id, Float32Array.of(i < 6 ? i + 1 : 0, i < 6 ? 0 : i + 1)]),
  );
  const original = structuredClone(vectors);
  for (const centered of [true, false]) {
    const values = feedbackResponse(ranking, vectors, centered).values!;
    assert.equal(values.length, 10);
    values.forEach((value, i) =>
      assert.ok(Math.abs(value - (i < 6 ? Math.sqrt(2 / 3) : -Math.sqrt(3 / 2))) < 1e-5),
    );
  }
  assert.deepEqual(vectors, original);
  assert.equal(feedbackResponse({ scores: scores.slice(0, 7) }, vectors).values, undefined);
  for (const row of [[0, 0], [1], [NaN, 0], [Infinity, 1]]) {
    vectors.set("9", Float32Array.from(row));
    assert.equal(feedbackResponse(ranking, vectors).values, undefined);
  }
  vectors.delete("9");
  assert.equal(feedbackResponse(ranking, vectors).values, undefined);
});

test("feedback consumes the full ranking even under terminal demand and preserves fallback order", () => {
  const rows = Array.from({ length: 48 }, (_, i) =>
    makeCandidate(String(i), "river " + i, i / 48, { vectorScore: i / 48 }),
  );
  const vectors = new Map(rows.map(({ id }, i) => [id, Float32Array.of(1, i % 3, i % 5)]));
  const base = rerankCandidatesWithGraph(rows, "river", CONVERGED_RERANK_GRAPH);
  const results = ["evidence-feedback-v1", "evidence-raw-v1", "evidence-light-v1"].map((id) => {
    const graph = resolveEffectiveNmgConfig({
      environment: {},
      l1: {
        allowedAlgorithmicVariants: [id],
        bindings: { "memory.candidate_rerank": { recipeId: id } },
      },
    }).resolveGraph("memory.candidate_rerank");
    assert.equal(graph.id, id);
    const run = (limit?: number) =>
      rerankCandidatesWithGraph(
        rows,
        "river",
        graph,
        undefined,
        undefined,
        limit,
        undefined,
        vectors,
      );
    assert.deepEqual(rerankCandidatesWithGraph(rows, "river", graph), base);
    const full = run();
    assert.equal(full.length, rows.length);
    assert.deepEqual(run(5), full.slice(0, 5));
    for (const row of full) {
      const delta = row.combinedScore - base.find((b) => b.id === row.id)!.combinedScore;
      assert.ok(Math.abs(delta) <= (id === "evidence-light-v1" ? 0.75 : 1.5) + 1e-9);
    }
    return full;
  });
  assert.notDeepEqual(results[0], base);
  assert.notDeepEqual(results[0], results[1]);
  assert.notDeepEqual(results[0], results[2]);
});

test("bounded feedback honors stable ties, at most one MLP per row, and full-demand fallback", () => {
  const graph = NMG_NAMED_RECIPES["evidence-bounded-v1"]!;
  const candidates = Array.from({ length: 300 }, (_, i) =>
    makeCandidate(String(i), "alpha", i < 60 ? 1 : 0),
  );
  const vectors = new Map(candidates.map(({ id }, i) => [id, Float32Array.of(1, i % 4)]));
  const counts = new Map<string, number>();
  const trace = Object.assign(() => {}, {
    count: (name: string, value: number) => counts.set(name, value),
  });
  const run = (k?: number) =>
    rerankCandidatesWithGraph(candidates, "alpha", graph, trace, undefined, k, undefined, vectors);
  const full = run();
  assert.equal(full.length, 300);
  assert.equal(counts.get("mlp"), 300);
  assert.equal(counts.has("feedbackHeadRows"), false);
  assert.deepEqual(run(20), full.slice(0, 20));
  assert.ok(counts.has("feedbackHeadRows"));
  assert.equal(counts.get("feedbackRows"), 300);
  assert.ok(counts.get("mlp")! <= 300);
});

test("finite query margins avoid sorting the full response", (t) => {
  const candidates = Array.from({ length: 1025 }, (_, i) =>
    makeCandidate(String(i), "red", (i * 13) % 127),
  );
  const sorts = t.mock.method(Float64Array.prototype, "sort");
  const matrix = extractConvergedFeatureMatrix({ candidates, queryText: "red" });
  sorts.mock.restore();
  assert.ok(matrix.data[matrix.featureNames.indexOf("qHeadStd")]! > 0);
  assert.equal(
    sorts.mock.calls.filter((call) => (call.this as Float64Array).length >= candidates.length)
      .length,
    0,
  );
});

test("query margins match full descending sort at the cutoff, ties and nonfinite inputs", () => {
  for (const n of [1, 19, 20, 21, 22, 513]) {
    for (const score of [
      (i: number) => i,
      (i: number) => (i * 13) % 7,
      (i: number) => (i === 2 ? Infinity : -i),
    ]) {
      const candidates = Array.from({ length: n }, (_, i) =>
        makeCandidate(String(i), "red", score(i)),
      );
      const matrix = extractConvergedFeatureMatrix({ candidates, queryText: "red" });
      const values = standardizeResponse(candidates.map((c) => c.combinedScore)).sort(
        (a, b) => b - a,
      );
      const top = values.slice(0, 20);
      const mean = top.reduce((sum, x) => sum + x, 0) / top.length;
      const std = Math.sqrt(top.reduce((sum, x) => sum + (x - mean) ** 2, 0) / top.length);
      assert.equal(matrix.data[matrix.featureNames.indexOf("qHeadStd")], std);
      assert.equal(
        matrix.data[matrix.featureNames.indexOf("qGap20")],
        n > 20 ? values[19]! - values[20]! : 0,
      );
    }
  }
});

test("reciprocalRankResponse sparse and dense fast paths match reference competition ranks", () => {
  const referenceRR = (cols: readonly Float64Array[]) => {
    const size = cols[0]?.length ?? 0;
    const sums = new Float64Array(size);
    const maxima = new Float64Array(size);
    let active = 0;
    for (const col of cols) {
      const order = Array.from({ length: size }, (_, i) => i).sort((a, b) => col[b]! - col[a]!);
      if (!size || Math.abs(col[order[0]!]! - col[order[size - 1]!]!) <= 1e-12) continue;
      active++;
      let rank = 1;
      let prev = col[order[0]!]!;
      for (let i = 0; i < size; i++) {
        const item = order[i]!;
        if (i > 0 && col[item]! !== prev) {
          rank = i + 1;
          prev = col[item]!;
        }
        const rr = 1 / (60 + rank);
        sums[item] = sums[item]! + rr;
        if (rr > maxima[item]!) maxima[item] = rr;
      }
    }
    if (!active) return sums;
    return standardizeResponse(Float64Array.from(sums, (s, i) => s / active + 0.5 * maxima[i]!));
  };

  const n = 90;
  const sparse = new Float64Array(n);
  sparse[3] = 4.2;
  sparse[19] = 4.2;
  sparse[42] = 1.5;
  const constant = new Float64Array(n).fill(7);
  const denseWithNeg = Float64Array.from({ length: n }, (_, i) => Math.sin(i * 0.7) * 3);
  const cols = [sparse, constant, denseWithNeg];
  const expected = referenceRR(cols);
  let prefix: Float64Array | undefined;
  const actual = reciprocalRankResponse(cols, {
    length: 2,
    write: (value) => {
      prefix = value;
    },
  });
  assert.deepEqual(prefix, referenceRR(cols.slice(0, 2)));
  assert.notEqual(prefix!.buffer, actual.buffer);
  for (let i = 0; i < n; i++) {
    assert.ok(Math.abs(actual[i]! - expected[i]!) < 1e-12, `mismatch at ${i}`);
  }
});

function makeTailFixtureCandidate(i: number): RerankCandidate {
  if (i === 0) {
    return makeCandidate("m-0", "fact 0 topic 0", 3.5, {
      sessionId: "sess-anchor",
      turnOrdinal: 10,
      bm25: 30,
      vectorScore: 3.0,
    });
  }
  if (i === 180) {
    return makeCandidate("m-180", "pruned neighbor note", -15, {
      sessionId: "sess-anchor",
      turnOrdinal: 12,
      bm25: 0,
      vectorScore: -10,
    });
  }
  if (i === 181) {
    return makeCandidate("m-181", "promoted neighbor note", 2.0, {
      sessionId: "sess-anchor",
      turnOrdinal: 11,
      bm25: 9.8,
      vectorScore: 0.94,
    });
  }
  if (i === 25) {
    return makeCandidate("m-25", `oversized doc ${"x".repeat(3500)}`, 2.2, {
      sessionId: "sess-25",
      turnOrdinal: 25,
      bm25: 10.5,
      vectorScore: 0.96,
    });
  }
  const high = i < 45;
  return makeCandidate(
    `m-${i}`,
    `fact ${i} topic ${i % 13}`,
    high ? 3.5 - i * 0.02 : 0.2 - (i - 45) * 0.005,
    {
      sessionId: `sess-${i}`,
      turnOrdinal: i % 30,
      bm25: high ? 10 : 5,
      vectorScore: high ? 0.95 : 0.5,
    },
  );
}

function buildBoundedTailFixture() {
  const n = 200;
  const rng = seededRandom(0x5eed1234);
  const candidates = Array.from({ length: n }, (_, i) => makeTailFixtureCandidate(i));
  const context = { candidates, queryText: "topic 0 fact" };
  const columns = evaluateConvergedColumns(
    context,
    matchConvergedResponses(context),
    addressConvergedResponses(context),
    undefined,
    "bidir_cross",
  );
  const baseResidual = Float64Array.from(candidates, (_, i) =>
    i === 0 ? 0.85 : (rng() * 2 - 1) * 0.25,
  );
  const smoothResidual = (i: number) => baseResidual[i]!;
  return { candidates, context, columns, smoothResidual };
}

test("bounded tail keeps limit <= 20 bit-for-bit identical and matches oracle at limit > 20", () => {
  const { candidates, context, columns, smoothResidual } = buildBoundedTailFixture();
  const h2 = new Float64Array(candidates.length);
  const tail = {
    freezeTop: 20,
    turnWeight: 1.5,
    turnRadius: 5,
    lengthWeight: 0.6,
    lengthFloor: 1000,
  };
  const baseOpt = {
    lambda: 1.5,
    onsetK: 6,
    tau: 2.0,
    mode: "bidir_cross" as const,
    speakerPrior: true,
    sessionScatter: true,
    selection: { sessionDecay: 0.04 },
  };
  const tailOpt = { ...baseOpt, tail };
  const runWithTrace = (
    opt: typeof baseOpt | typeof tailOpt,
    limit: number,
    withPrefix: boolean,
  ) => {
    const counts = new Map<string, number>();
    const ordinaryPrefix = withPrefix
      ? prepareOrdinaryPrefix(columns, context, opt, limit)
      : undefined;
    const result = scoreSmoothHypergraphPrefix(
      { ...columns, smoothResidual, ordinaryPrefix },
      h2,
      candidates,
      limit,
      1,
      opt,
      (name, value) => counts.set(name, (counts.get(name) ?? 0) + value),
      context,
    );
    return { result, counts };
  };

  // limit <= 20: zero difference in scores, ordering, prefix size, or residual evaluations.
  const noTail20 = runWithTrace(baseOpt, 20, true);
  const withTail20 = runWithTrace(tailOpt, 20, true);
  assert.deepEqual(withTail20.result.scores, noTail20.result.scores);
  assert.equal(
    withTail20.counts.get("alternateResidual"),
    noTail20.counts.get("alternateResidual"),
  );
  assert.equal(
    withTail20.counts.get("ordinaryPrefixRows"),
    noTail20.counts.get("ordinaryPrefixRows"),
  );

  // limit = 40: bounded pruning + early stop must exactly match unpruned brute-force evaluation.
  const bounded40 = runWithTrace(tailOpt, 40, true);
  const oracle40 = runWithTrace(tailOpt, 40, false);
  assert.deepEqual(
    bounded40.result.scores.map((row) => row.id),
    oracle40.result.scores.map((row) => row.id),
  );
  assert.deepEqual(bounded40.result.scores, oracle40.result.scores);
  // First 20 rows remain frozen compared with no-tail limit=40.
  const noTail40 = runWithTrace(baseOpt, 40, true);
  assert.deepEqual(
    bounded40.result.scores.slice(0, 20).map((row) => row.id),
    noTail40.result.scores.slice(0, 20).map((row) => row.id),
  );
  // Pruning and lazy evaluation skip uncompetitive rows.
  const evalCount = bounded40.counts.get("alternateResidual") ?? 0;
  assert.ok(evalCount < candidates.length, `expected ${evalCount} < ${candidates.length}`);
  assert.ok((bounded40.counts.get("tailNeighborRescued") ?? 0) >= 1);
  // Pruned ±5 neighbor triggers rescue; borderline ±1 neighbor is promoted into 21..40; oversized doc drops out.
  const ids40 = bounded40.result.scores.map((row) => row.id);
  const promotedRank = ids40.indexOf("m-181");
  assert.ok(promotedRank >= 20 && promotedRank < 40, `promoted neighbor rank=${promotedRank}`);
  const noTailIds40 = noTail40.result.scores.map((row) => row.id);
  assert.ok(
    ids40.indexOf("m-25") === -1 || ids40.indexOf("m-25") > noTailIds40.indexOf("m-25"),
    "oversized doc should be demoted",
  );
});
