/** Exhaustive document control for the retrieval graph. No synthetic turns. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { writeJsonAtomic } from "../../scripts/lib/fs.ts";
import { percentileNearestRank } from "../../scripts/lib/stats.ts";
import { cosineScorer } from "../../src/compute/vector.ts";
import { ftsExpression } from "../../src/engine/operators/search-ranking.ts";
import { rankLocalLogOdds } from "../../src/engine/operators/local-log-odds.ts";
import { rerankCandidatesWithGraph } from "../../src/engine/operators/piecewise-rerank.ts";
import { createConvergedRerankGraph } from "../../src/engine/operators/converged-rerank.ts";
import { NMG_NAMED_RECIPES } from "../../src/scheduler/config/runtime-config.ts";
import { openLocalBgeEmbedder } from "../associative-gnn/bge-embedder.ts";
import { aggregate, type ScoredQuestion } from "./score.ts";

const {
  values: { root, out, cache, plan, runs, dataset },
} = parseArgs({
  options: {
    dataset: { type: "string" },
    runs: { type: "string" },
    root: { type: "string" },
    out: { type: "string" },
    cache: { type: "string" },
    plan: { type: "string" },
  },
});
assert(root && out && cache && plan, "Pass --root --cache --out --plan");
const arms = plan.split(",");
const rankings: Record<string, Record<string, string[][]>> = {};
const recipes: typeof NMG_NAMED_RECIPES = {
  ...NMG_NAMED_RECIPES,
  "bidir-control": createConvergedRerankGraph({
    id: "bidir-control",
    execution: "bounded",
    smoothHypergraph: { lambda: 1.5, onsetK: 6, tau: 2, mode: "bidir_cross" },
  }),
};
const baseline = arms.includes("bidir-control") ? "bidir-control" : "converged-retrieval-v1";
const exactPeers =
  baseline === "bidir-control"
    ? ["converged-bidir-cross-v1"]
    : ["converged-bounded-v1", "converged-columns-v1"];
assert(arms.includes(baseline) && new Set(arms).size === arms.length);
for (const id of arms) assert(["bm25", "dense", "hybrid"].includes(id) || recipes[id], id);
const embedder = openLocalBgeEmbedder(cache, root);
assert(embedder);

function records(
  file: string,
): { _id: string; text: string; excluded?: string[]; title?: string }[] {
  return readFileSync(file, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
}

function loadCorpus(path: string) {
  const docs = records(join(path, "corpus.jsonl")).map((r) => ({
    id: r._id,
    statement: [r.title, r.text].filter(Boolean).join(" "),
    nodeId: r._id,
    sessionId: null,
    eventTime: null,
  }));
  const ids = new Set(docs.map((d) => d.id));
  assert(ids.size === docs.length && ids.size > 0);
  const golds = new Map<string, string[]>();
  for (const line of readFileSync(join(path, "qrels/test.tsv"), "utf8")
    .trim()
    .split(/\r?\n/)
    .slice(1)) {
    const [q, d, s] = line.split("\t");
    assert(q && d && ids.has(d) && Number.isFinite(Number(s)), line);
    if (Number(s) > 0) golds.set(q, [...(golds.get(q) ?? []), d]);
  }
  const queries = records(join(path, "queries.jsonl")).filter((q) => golds.has(q._id));
  assert(queries.length === golds.size && queries.length);
  return { docs, queries, golds };
}

async function evaluate(path: string, model: NonNullable<typeof embedder>) {
  const { docs, queries, golds } = loadCorpus(path);
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE docs USING fts5(body)");
    const insert = db.prepare("INSERT INTO docs(body) VALUES (?)");
    for (const doc of docs) insert.run(doc.statement);
    const search = db.prepare("SELECT rowid, -bm25(docs) AS score FROM docs WHERE docs MATCH ?");
    const vectors: Float32Array[] = [];
    for (let i = 0; i < docs.length; i += 256) {
      const batch = await model.embedDocuments(docs.slice(i, i + 256).map((d) => d.statement));
      vectors.push(...batch.map((v) => Float32Array.from(v)));
    }
    const byId = new Map(docs.map((doc, i) => [doc.id, vectors[i]!]));
    const qv = await model.embedQueries(queries.map((q) => q.text));
    assert(qv.length === queries.length && vectors.length === docs.length);
    const results = arms.map(() => [] as ScoredQuestion[]);
    const counts = arms.map(() => ({}) as Record<string, number>);
    const mismatches = arms.map(() => 0);
    const common: number[] = [];
    const ranking: Record<string, string[][]> = {};
    rankings[path] = ranking;
    for (const [i, q] of queries.entries()) {
      const t = performance.now();
      const cosine = cosineScorer(qv[i]!);
      const lexical = new Float64Array(docs.length);
      const expr = ftsExpression(q.text);
      if (expr)
        for (const row of search.all(expr)) lexical[Number(row.rowid) - 1] = Number(row.score);
      const excluded = new Set(q.excluded);
      const pool = rankLocalLogOdds(
        docs
          .map((doc, j) => ({ ...doc, bm25: lexical[j]!, vectorScore: cosine(vectors[j]!) }))
          .filter((r) => !excluded.has(r.id)),
        (r) => r,
      ).map(({ candidate, score }) => ({ ...candidate, combinedScore: score }));
      common.push(performance.now() - t);
      const heads = arms.map(() => [] as [string, number][]);
      for (let a = 0; a < arms.length; a++) {
        const j = (a + i) % arms.length,
          id = arms[j]!,
          counter = counts[j]!;
        const count = (key: string, n: number) => {
          counter[key] = (counter[key] ?? 0) + n;
        };
        const trace = Object.assign((phase: string) => count("calls." + phase, 1), { count });
        const start = performance.now();
        const rows =
          id === "hybrid"
            ? pool.slice(0, 20)
            : ["bm25", "dense"].includes(id)
              ? pool
                  .slice()
                  .sort(
                    (a, b) =>
                      (id === "bm25" ? b.bm25 - a.bm25 : b.vectorScore - a.vectorScore) ||
                      (a.id < b.id ? -1 : 1),
                  )
                  .slice(0, 20)
              : rerankCandidatesWithGraph(
                  pool,
                  q.text,
                  recipes[id]!,
                  trace,
                  undefined,
                  20,
                  undefined,
                  byId,
                );
        const durationMs = performance.now() - start;
        assert(rows.length === 20 && rows.every((row) => Number.isFinite(row.combinedScore)));
        heads[j] = rows.map((row) => [row.id, row.combinedScore]);
        const positions = new Map(rows.map((r, rank) => [r.id, rank + 1]));
        const ranks = golds.get(q._id)!.map((d) => positions.get(d) ?? null);
        results[j]!.push({
          category: "document",
          goldRanks: ranks,
          rankedGoldRanks: ranks,
          legacyHits: ranks.map((x) => x !== null),
          contextChars: rows.reduce((n, row) => n + row.statement.length, 0),
          durationMs,
        });
      }
      if (runs) ranking[q._id] = heads.map((head) => head.map(([id]) => id));
      const ref = heads[arms.indexOf(baseline)]!;
      for (const [j, id] of arms.entries()) {
        if (exactPeers.includes(id)) assert.deepEqual(heads[j], ref, q._id);
        if (heads[j]!.some(([d], p) => ref[p]![0] !== d)) mismatches[j]!++;
      }
    }
    return {
      path,
      documents: docs.length,
      commonP50: percentileNearestRank(common, 0.5),
      arms: arms.map((id, j) => ({
        id,
        counts: counts[j],
        differentHeads: mismatches[j],
        ...aggregate(results[j]!),
        p99: percentileNearestRank(
          results[j]!.map((r) => r.durationMs!),
          0.99,
        ),
      })),
    };
  } finally {
    db.close();
  }
}
try {
  const datasets = [];
  for (const name of dataset ? [dataset] : ["scifact", "nfcorpus"]) {
    datasets.push(await evaluate(join(root, "beir", name), embedder));
    process.stderr.write(name + "\n");
  }
  if (runs) writeJsonAtomic(runs, { arms, rankings });
  writeJsonAtomic(out, {
    at: new Date().toISOString(),
    model: embedder.indexId,
    scope:
      "Binary test qrels, full pool. Arm latency excludes shared SQLite, vector matching and hybrid calibration.",
    datasets,
    maxRssKiB: process.resourceUsage().maxRSS,
  });
} finally {
  embedder.close();
}
