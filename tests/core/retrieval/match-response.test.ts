import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SqliteMemoryBackend } from "../../../src/backends/sqlite/sqlite-backend.ts";
import { MemoryEngine } from "../../../src/engine/engine.ts";
import {
  statementSimilarity,
  statementSimilarityFromTokens,
  statementSimilarityTokens,
} from "../../../src/engine/operators/search-ranking.ts";
import { removeTempDirectory } from "../../helpers/temp-directory.ts";
import {
  collectTermFrequencyFrame,
  readTermFrequencyFrame,
} from "../../../src/engine/operators/incremental-bm25.ts";
import {
  createMatchStudyGraph,
  matchStudyOperators,
  propagateMatchColumn,
  reduceBinaryPostings,
  reduceMatchColumns,
  type MatchColumn,
} from "../../../src/engine/operators/match-response.ts";
import { rerankCandidatesWithGraph } from "../../../src/engine/operators/piecewise-rerank.ts";
import type { RerankCandidate } from "../../../src/engine/operators/rerank-types.ts";

const col = Float64Array.from.bind(Float64Array);

function record(id: string, statement: string): RerankCandidate {
  return { id, statement, combinedScore: 0, eventTime: null, sessionId: id, nodeId: id };
}

test("term matching exposes counts, document lengths, and query frequencies before saturation", () => {
  const candidates = [record("a", "orchid orchid fern"), record("b", "fern"), record("c", "")];
  const frame = collectTermFrequencyFrame(candidates, "orchid orchid fern")!;
  assert.deepEqual(frame.qTerms, [
    ["orchid", 2],
    ["fern", 1],
  ]);
  assert.deepEqual([...frame.tfGrid], [2, 1, 0, 1, 0, 0]);
  assert.deepEqual([...frame.dlArr], [3, 1, 0]);
  assert.deepEqual([...frame.dfArr], [1, 2]);
  const sat = (tf: number, len: number) => tf / (tf + 1.5 * (0.25 + (0.75 * len) / (4 / 3)));
  const expected = Math.log(4 / 1.5) * (18 / 10) * sat(2, 3) + Math.log(4 / 2.5) * sat(1, 3);
  assert.ok(
    Math.abs(readTermFrequencyFrame(frame, { variant: "bm25_qtf" }).scores[0]! - expected) < 1e-15,
  );
  assert.equal(readTermFrequencyFrame(frame).scores[2], 0);
  assert.equal(collectTermFrequencyFrame(candidates, ""), undefined);
  assert.equal(collectTermFrequencyFrame(candidates, "orchid", []), undefined);
  const subset = collectTermFrequencyFrame(candidates, "orchid", [1, 0])!;
  assert.deepEqual([...subset.tfGrid], [0, 2]);
  const order = rerankCandidatesWithGraph(
    candidates,
    "orchid",
    createMatchStudyGraph("exact", { exactControl: true }),
  );
  assert.deepEqual(
    order.map(({ id }) => id),
    ["a", "b", "c"],
  );
});

test("weighted FTS5 phrases reproduce native BM25 on a bounded independent fixture", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE ft USING fts5(body, cue)");
    const rows = [
      ["red rose red rose", "rose"],
      ["rose yellow rose", "red rose"],
      ["orchid", ""],
      ["fern", ""],
      ["tulip", ""],
      ["", ""],
    ];
    for (const [body, cue] of rows) db.prepare("INSERT INTO ft VALUES (?, ?)").run(body!, cue!);
    const native = db
      .prepare(
        "SELECT rowid, -bm25(ft, 1.0, 1.5) AS score FROM ft WHERE ft MATCH ? ORDER BY score DESC, rowid",
      )
      .all('"red rose" OR rose');
    const frequency = [
      [2, 3.5],
      [1.5, 3.5],
    ];
    const averageLength = 13 / 6;
    const idf = Math.log((6 - 2 + 0.5) / (2 + 0.5));
    const expected = frequency
      .map((matches, i) => {
        const length = 5;
        const factor = 1.2 * (0.25 + (0.75 * length) / averageLength);
        return {
          rowid: i + 1,
          score: matches.reduce((sum, tf) => sum + idf * ((tf * 2.2) / (tf + factor)), 0),
        };
      })
      .sort((a, b) => b.score - a.score);
    assert.deepEqual(
      native.map(({ rowid }) => rowid),
      expected.map(({ rowid }) => rowid),
    );
    for (const [i, row] of native.entries())
      assert.ok(Math.abs(Number(row.score) - expected[i]!.score) < 1e-12);
  } finally {
    db.close();
  }
});

test("fixed addressing preserves missingness and exposes saturation order", () => {
  const address = [[0, 1], [1], []];
  const x = { values: col([1, 0, 8]), observed: Uint8Array.of(1, 0, 1) };
  const propagated = propagateMatchColumn(x, address);
  assert.deepEqual([...propagated.values], [1, 0, 0]);
  assert.deepEqual([...propagated.observed!], [1, 0, 0]);
  const h = (value: number) => value / (1 + value);
  const known = { values: col([1, 0, 0]) };
  assert.equal(h(propagateMatchColumn(known, address).values[0]!), 1 / 3);
  assert.equal(propagateMatchColumn({ values: known.values.map(h) }, address).values[0], 1 / 4);
});

test("literal matching and directed propagation retain separate event and dense availability", () => {
  const candidates = [
    { ...record("a", "Orchid orchid"), vectorScore: 0.75, relatedMemoryIds: ["b", "missing"] },
    { ...record("b", "orchid"), eventTime: "2025-03-04T00:00:00.000Z", vectorScore: 0.25 },
  ];
  const context = { candidates, queryText: "orchid 2025" };
  const frame = matchStudyOperators.match_frequency({}, context, {
    matcher: "literal",
  }) as NonNullable<ReturnType<typeof collectTermFrequencyFrame>>;
  assert.deepEqual([...frame.tfGrid], [1, 0, 1, 0]);
  const { other } = matchStudyOperators.match_response({ default: frame }, context, {
    address: "relation",
    multi: true,
  }) as { readonly other: readonly MatchColumn[] };
  assert.deepEqual([...other[0]!.values], [0.5, 0.25]);
  assert.deepEqual([...other[1]!.values], [1, 1]);
  assert.deepEqual([...other[1]!.observed!], [1, 1]);
});

test("duplicate match coordinates change ordinary TensorIDF and collapse in the exact dedup variant", () => {
  const one = { values: col([1, 0, 0, 0]), frequency: 1 };
  const two = { values: col([0, 1, 1, 0]), frequency: 2 };
  const base = reduceMatchColumns([one, two], "tensor");
  assert.notDeepEqual(
    reduceMatchColumns([one, { ...one, values: one.values.slice() }, two], "tensor"),
    base,
  );
  assert.deepEqual(
    reduceMatchColumns([one, { ...one, values: one.values.slice() }, two], "tensor", true),
    base,
  );
  const graph = createMatchStudyGraph("zero", { strength: 0, address: "turn", multi: true });
  assert.ok(graph.nodes.every(({ op }) => !op.startsWith("match_")));
});

test("sparse binary projection agrees with dense reduction and saturated binary axes", () => {
  const postings = [[0, 2], [2], [0, 2], [0, 1, 2]];
  const columns = postings.map((indices) => ({
    values: Float64Array.from({ length: 3 }, (_, i) => Number(indices.includes(i))),
    frequency: indices.length,
  }));
  for (const idf of ["none", "tensor", "term"] as const) {
    const sparse = reduceBinaryPostings(postings, 3, idf, true);
    const dense = reduceMatchColumns(columns, idf, true);
    const saturated = reduceMatchColumns(
      columns.map((column) => ({
        ...column,
        values: column.values.map((x) => x / (1.5 + x)),
      })),
      idf,
      true,
    );
    assert.deepEqual(sparse, dense);
    assert.deepEqual(dense, saturated);
  }
});

test("binary Jensen response detects mixing with known-zero neighbors", () => {
  const candidates = [
    { ...record("a", ""), sessionId: "s", turnOrdinal: 1, matchedTerms: ["fern"] },
    { ...record("b", ""), sessionId: "s", turnOrdinal: 2, matchedTerms: [] },
    { ...record("c", ""), sessionId: "other", turnOrdinal: 1, matchedTerms: ["fern"] },
  ];
  const { lexical } = matchStudyOperators.match_response(
    {},
    { candidates, queryText: "fern" },
    {
      matcher: "indexed",
      address: "turn",
      jensen: true,
    },
  ) as { readonly lexical: readonly MatchColumn[] };
  assert.ok(Math.abs(lexical[0]!.values[0]! - 0.05) < 1e-15);
  assert.equal(lexical[0]!.values[0], lexical[0]!.values[1]);
  assert.equal(lexical[0]!.values[2], 0);
  const identity = matchStudyOperators.match_response(
    {},
    { candidates, queryText: "fern" },
    { matcher: "indexed", jensen: true },
  ) as { projected: Float64Array };
  assert.deepEqual(identity.projected, col([0, 0, 0]));
});

test("statementSimilarityFromTokens matches statementSimilarity across edge cases", () => {
  const pairs: Array<[string, string]> = [
    ["", ""],
    ["", "alpha beta"],
    ["alpha beta", ""],
    ["Alpha, Beta!", "alpha beta"],
    ["alpha beta gamma delta", "beta gamma epsilon"],
    ["one two three", "four five six"],
    ["repeated repeated word", "repeated word extra"],
  ];
  for (const [left, right] of pairs) {
    const viaTokens = statementSimilarityFromTokens(
      statementSimilarityTokens(left),
      statementSimilarityTokens(right),
    );
    assert.equal(viaTokens, statementSimilarity(left, right), `mismatch for (${left}, ${right})`);
  }
});

test("rememberMany preserves supersedeCandidates across same-node memories in one batch", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-sup-batch-"));
  const backend = new SqliteMemoryBackend(join(dir, "mem.sqlite"), "sup-batch");
  const engine = new MemoryEngine(backend);
  t.after(async () => {
    await backend.close();
    removeTempDirectory(dir);
  });

  await engine.rememberMany([
    { statement: "Team deploys production releases on Friday afternoons", nodeName: "deploy" },
    { statement: "Database backups run nightly at midnight", nodeName: "ops" },
  ]);
  const followUp = await engine.rememberMany([
    { statement: "Team deploys production releases on Tuesday mornings", nodeName: "deploy" },
    { statement: "Completely unrelated cafeteria note about soup", nodeName: "deploy" },
  ]);

  assert.equal(followUp[0]!.supersedeCandidates?.length, 1);
  assert.equal(
    followUp[0]!.supersedeCandidates![0]!.statement,
    "Team deploys production releases on Friday afternoons",
  );
  assert.equal(followUp[1]!.supersedeCandidates, undefined);
});
