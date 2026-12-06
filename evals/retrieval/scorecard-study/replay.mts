import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";

import {
  SqliteMemoryBackend,
  LOCAL_MEMORY_NAMESPACE,
} from "./src/backends/sqlite/sqlite-backend.ts";
import { INPUT_NODE_ID, type ComputeGraphSpec } from "./src/compute/compute-graph.ts";
import { createSnapshotPort, readHistoriesBatch } from "./src/engine/hydration.ts";
import { calibrate } from "./src/engine/operators/local-log-odds.ts";
import {
  DEFAULT_ENGINE_SEARCH_GRAPH,
  executeEngineSearchGraph,
  type SearchBatchState,
} from "./src/engine/search-compute-graph.ts";
import {
  rerankCandidatesWithGraph,
  setRerankObserver,
  type RerankCandidate,
} from "./src/engine/operators/piecewise-rerank.ts";
import {
  CONSERVATIVE_SMOOTH_KSENSITIVE_RERANK_GRAPH as baseline,
  setScorecardObserver,
} from "./src/engine/operators/smooth-ksensitive-rerank.ts";
import { displayExcerpt, SOURCE_EXCERPT_CHARS } from "./src/surface/evidence-projection.ts";
import {
  DATASET_NAMES,
  loadDataset,
  type DatasetSpec,
  type EvalQuestion,
} from "./evals/retrieval/datasets.ts";
import { aggregate, normalizeText, scoreQuestion } from "./evals/retrieval/score.ts";
import {
  createStatementCatalogue,
  neighborhoodInput,
} from "./evals/retrieval/scorecard-study/neighborhood-input.mts";
import {
  coarseComponents,
  fullScores,
} from "./evals/retrieval/scorecard-study/full-corpus-input.mts";
import { tensorContent } from "./evals/retrieval/scorecard-study/tensor-content.mts";
import {
  queryScope,
  statementIntervals,
  structuredEventDay,
} from "./evals/retrieval/scorecard-study/temporal-input.mts";
import { BGE_SMALL_INDEX_ID } from "./evals/associative-gnn/bge-embedder.ts";
import { EVAL_NOW } from "./evals/associative-gnn/worlds.ts";
import { CachedOmniEmbeddingClient } from "./evals/omnimemeval/embedding-cache.ts";
import { writeJsonAtomic } from "./scripts/lib/fs.ts";

const window = 100;
const cutoffs = [1, 5, 10, 20, window];
const componentNames = [
  "retrieval",
  "recencyIntercept",
  "bm25f",
  "bm25Qtf",
  "intent",
  "coverage",
  "proximity",
  "recencyAmplitude",
  "turn",
  "chronology",
  "concept",
  "session",
  "temporal",
  "lineage",
];
// Capture the initial hybrid pool before temporal recall and neighborhood expansion.
const recallGraph: ComputeGraphSpec = {
  id: "scorecard-capture-primary-recall",
  nodes: DEFAULT_ENGINE_SEARCH_GRAPH.nodes.slice(0, 2),
  edges: DEFAULT_ENGINE_SEARCH_GRAPH.edges.filter(
    (edge) =>
      [INPUT_NODE_ID, "analyze"].includes(edge.from) && ["analyze", "recall"].includes(edge.to),
  ),
  output: "recall",
};

const { values } = parseArgs({
  options: {
    root: { type: "string" },
    out: { type: "string" },
    sample: { type: "string" },
    revision: { type: "string" },
    temporal: { type: "boolean" },
    neighborhood: { type: "boolean" },
    redundancy: { type: "boolean" },
    "full-corpus": { type: "boolean" },
    "tensor-content": { type: "boolean" },
  },
});
assert(values.root && values.out && values.revision, "Requires --root, --out, --revision");
const root = resolve(values.root);
const out = resolve(values.out);
const fullCorpus = values["full-corpus"] ?? false;
assert(existsSync(dirname(out)), "Output directory must exist");
const sample = values.sample === undefined ? undefined : Number(values.sample);
assert(sample === undefined || (Number.isInteger(sample) && sample > 0));

const noRemote = async () => {
  throw new Error("Remote embeddings disabled");
};
const cachePath = join(root, "shared-embedding-cache.sqlite");
assert(existsSync(cachePath), "Missing local embedding cache");
const cache = new CachedOmniEmbeddingClient(
  cachePath,
  { indexId: BGE_SMALL_INDEX_ID, embedQueries: noRemote, embedDocuments: noRemote },
  { cacheOnly: true },
);

type ObservedPool = { query: string; candidates: readonly RerankCandidate[] };
const intervalCache = new Map<string, ReturnType<typeof statementIntervals>>();

function captureTemporal(query: string, pool: readonly RerankCandidate[]) {
  return {
    query: queryScope(query),
    candidates: pool.map(({ eventTime, statement }) => {
      let mentions = intervalCache.get(statement);
      if (mentions === undefined) {
        mentions = statementIntervals(statement);
        intervalCache.set(statement, mentions);
      }
      return { event: structuredEventDay(eventTime), mentions };
    }),
  };
}

function group(questions: readonly EvalQuestion[]) {
  const groups = new Map<string, Array<{ question: EvalQuestion; ordinal: number }>>();
  questions.forEach((question, ordinal) => {
    if (!groups.has(question.userId)) groups.set(question.userId, []);
    groups.get(question.userId)!.push({ question, ordinal });
  });
  return groups;
}

async function openSnapshot(source: string, snapshot: string) {
  assert(existsSync(source), "Missing benchmark store " + source);
  const original = new DatabaseSync(source, { readOnly: true });
  try {
    await backup(original, snapshot);
  } finally {
    original.close();
  }
  const migration = new SqliteMemoryBackend(snapshot, LOCAL_MEMORY_NAMESPACE, true);
  try {
    migration.activateSnapshot();
    assert(
      migration.vectorIndex.has(BGE_SMALL_INDEX_ID, 384),
      "Missing valid BGE index " + basename(source),
    );
  } finally {
    await migration.close();
  }
  return new SqliteMemoryBackend(snapshot, LOCAL_MEMORY_NAMESPACE);
}

function describeQuery(query: string): number[] {
  return [
    Math.log1p(query.length),
    Math.log1p(query.trim().split(/\s+/).length),
    Number(/\d/.test(query)),
    Number(/\b(when|how long|which year|what year|what date|which day)\b/iu.test(query)),
    Number(/\b(how many|how much|how often)\b/iu.test(query)),
    Number(/\b(who|whose|which person)\b/iu.test(query)),
    Number(/\b(where|which place|what city)\b/iu.test(query)),
  ];
}

async function runQuestion(
  backend: SqliteMemoryBackend,
  question: EvalQuestion,
  vector: readonly number[],
  direction: DatasetSpec["direction"],
  catalogue?: ReturnType<typeof createStatementCatalogue>,
  observePool?: (pool: readonly RerankCandidate[]) => void,
) {
  assert(vector.length === 384 && vector.every(Number.isFinite), "Invalid vector " + question.id);
  const observed: ObservedPool[] = [];
  const view = await backend.openRead();
  setRerankObserver((candidates, query) => observed.push({ query, candidates }));
  let recall: SearchBatchState;
  const port = createSnapshotPort(backend, view, EVAL_NOW);
  const byId = new Map<string, string[]>();
  try {
    recall = (await executeEngineSearchGraph(
      {
        text: question.query,
        callerNow: EVAL_NOW,
        options: { limit: window },
        semantic: { indexId: BGE_SMALL_INDEX_ID, vector, mode: "hybrid" },
      },
      port,
      recallGraph,
    )) as unknown as SearchBatchState;
    for (const { memory, evidence } of recall.results) {
      byId.set(memory.id, [
        memory.statement,
        displayExcerpt(evidence.content, SOURCE_EXCERPT_CHARS),
      ]);
    }
    const remaining = (observed[0]?.candidates ?? []).filter(({ id }) => !byId.has(id));
    const ids = [
      ...new Set(
        remaining.map(({ evidenceId }) => {
          assert(evidenceId, "Missing primary evidence reference " + question.id);
          return evidenceId;
        }),
      ),
    ];
    const histories = new Map(
      (await readHistoriesBatch(port, ids)).map(({ id, content }) => [id, content]),
    );
    for (const candidate of remaining) {
      const content = histories.get(candidate.evidenceId!);
      assert(content !== undefined, "Missing evidence " + candidate.evidenceId);
      byId.set(candidate.id, [candidate.statement, displayExcerpt(content, SOURCE_EXCERPT_CHARS)]);
    }
  } finally {
    setRerankObserver(undefined);
    await backend.closeRead(view);
  }
  assert(observed.length <= 1, "More than one candidate pool " + question.id);
  assert(observed.length || !recall.results.length, "Results bypassed reranker " + question.id);
  const pool = observed[0]?.candidates ?? [];
  observePool?.(pool);
  const query = observed[0]?.query ?? question.query;
  const es = recall.results;
  assert.equal(
    es.length,
    Math.min(pool.length, window),
    "Expected standard primary selection " + question.id,
  );
  assert.equal(byId.size, pool.length, "Duplicate ID in candidate pool " + question.id);
  let features: number[][] | undefined;
  let curves: number[][] | undefined;
  let components: readonly number[][] | undefined;
  setScorecardObserver((f, slots) => {
    assert(f.precision === undefined, "Default precision curve must be shared");
    features = pool.map((_, i) => [
      f.base[i]!,
      f.fine[i]!,
      f.recency[i]!,
      f.turn[i]!,
      f.session[i]!,
    ]);
    curves = slots.map((slot) => [1, slot.fine, slot.recency, slot.turn, slot.session]);
    components = f.components;
  });
  let ranked: RerankCandidate[];
  try {
    ranked = rerankCandidatesWithGraph(pool, query, baseline);
  } finally {
    setScorecardObserver(undefined);
  }
  assert(features && curves, "Expected one candidate feature matrix " + question.id);
  assert(
    features.every((row) => row.every(Number.isFinite)),
    "Non-finite coefficients " + question.id,
  );
  if (components) {
    assert.equal(components.length, pool.length);
    assert(
      components.every((row) => row.length === componentNames.length && row.every(Number.isFinite)),
    );
  }
  assert.deepEqual(
    ranked.slice(0, window).map(({ id }) => id),
    es.map(({ memory }) => memory.id),
    "Baseline replay drift " + question.id,
  );
  const indices = new Map(pool.map(({ id }, i) => [id, i]));
  const order = ranked.map(({ id }) => indices.get(id)!);
  assert.equal(new Set(order).size, pool.length);
  const golds = question.golds.map(normalizeText).filter(Boolean);
  const matches = pool.map(({ id }) => {
    const normalized = byId.get(id)!.map(normalizeText).filter(Boolean);
    return golds.flatMap((gold, g) =>
      normalized.some((part) =>
        direction === "gold-in-candidate" ? part.includes(gold) : gold.includes(part),
      )
        ? [g]
        : [],
    );
  });
  const scored = scoreQuestion(
    {
      ...question,
      candidates: ranked.map(({ id }) => byId.get(id)!),
      rankedCandidateCount: window,
    },
    direction,
  );
  const verify = golds.map((_, g) => {
    const rank = order.findIndex((row) => matches[row]!.includes(g));
    return rank < 0 ? null : rank + 1;
  });
  assert.deepEqual(verify, scored.goldRanks, "Gold-matching parity " + question.id);
  return {
    id: question.id,
    userId: question.userId,
    category: question.category,
    features,
    curves,
    components,
    ...(fullCorpus && {
      coarse: coarseComponents(pool, calibrate),
      idOrder: pool
        .map(({ id }, i) => ({ id, i }))
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .map(({ i }) => i),
      scanned: fullScores.size,
    }),
    ...(values.temporal && { temporal: captureTemporal(query, pool) }),
    ...((values.neighborhood || values.redundancy) && {
      neighborhood: neighborhoodInput(query, pool),
    }),
    ...(catalogue && { statementRows: catalogue.register(pool) }),
    matches,
    order,
    goldCount: golds.length,
    queryInfo: describeQuery(query),
    scored,
  };
}

type ReplayRow = Awaited<ReturnType<typeof runQuestion>>;
const snapshots = mkdtempSync(join(realpathSync(dirname(out)), ".scorecard-sqlite-"));
async function runDataset(dataset: DatasetSpec) {
  const store = join(root, "retrieval-stores");
  const manifestPath = join(store, dataset.name + ".ingest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.sha256, dataset.sha256, "Store dataset hash mismatch " + manifestPath);
  assert.equal(
    manifest.sampleNote,
    dataset.sampleNote,
    "Store sample rules differ " + manifestPath,
  );
  const questions = dataset.questions.filter(({ golds }) => golds.length).slice(0, sample);
  assert(questions.length > 0, "No scored questions " + dataset.name);
  const vectors = await cache.embedQueries(questions.map(({ query }) => query));
  const rows: ReplayRow[] = [];
  const scores: ReplayRow["scored"][] = [];
  const catalogue = values.redundancy ? createStatementCatalogue() : undefined;
  if (fullCorpus) appendFileSync(out, JSON.stringify({ dataset: dataset.name }) + "\n");
  for (const [userId, items] of group(questions)) {
    const filename = createHash("sha256").update(userId).digest("hex").slice(0, 24) + ".sqlite";
    const snapshot = join(snapshots, filename);
    const backend = await openSnapshot(join(store, dataset.name, filename), snapshot);
    try {
      if (values["tensor-content"]) {
        const first = items[0]!;
        await runQuestion(
          backend,
          first.question,
          vectors[first.ordinal]!,
          dataset.direction,
          undefined,
          (pool) => {
            const content = tensorContent(
              pool,
              items.map(({ question }) => question),
            );
            appendFileSync(out, JSON.stringify({ userId, ...content }) + "\n");
          },
        );
        continue;
      }
      for (const { question, ordinal } of items) {
        const row = await runQuestion(
          backend,
          question,
          vectors[ordinal]!,
          dataset.direction,
          catalogue,
        );
        scores.push(row.scored);
        if (fullCorpus) appendFileSync(out, JSON.stringify({ row }) + "\n");
        else rows.push(row);
        if (scores.length % 100 === 0) {
          process.stdout.write(`${dataset.name} ${scores.length}/${questions.length}\n`);
        }
      }
    } finally {
      await backend.close();
      rmSync(snapshot, { maxRetries: 5, retryDelay: 100 });
    }
  }
  if (values["tensor-content"]) {
    process.stdout.write(`${dataset.name} content complete ${questions.length}\n`);
    return { dataset: dataset.name, rows };
  }
  assert.equal(scores.length, questions.length);
  const metrics = aggregate(scores, cutoffs);
  assert.equal(metrics.questionsWithGolds, questions.length);
  process.stdout.write(`${dataset.name} complete ${scores.length}\n`);
  if (fullCorpus)
    appendFileSync(out, JSON.stringify({ statementTermRows: catalogue!.records }) + "\n");
  return {
    dataset: dataset.name,
    path: dataset.dataPath,
    manifest: manifestPath,
    sampleNote: dataset.sampleNote,
    sha256: dataset.sha256,
    metrics,
    rows,
    ...(catalogue && { statementTermRows: catalogue.records }),
  };
}

const datasets: Awaited<ReturnType<typeof runDataset>>[] = [];
try {
  if (fullCorpus) {
    assert(!existsSync(out), "Exhaustive capture output must be new");
    appendFileSync(
      out,
      JSON.stringify({
        revision: values.revision,
        componentNames,
        coarseNames: ["vector", "termFts", "trigramFts"],
      }) + "\n",
    );
  }
  for (const name of DATASET_NAMES) {
    const dataset = loadDataset(name, {}, join(root, "official/OmniMemEval/data"));
    datasets.push(await runDataset(dataset));
    if (fullCorpus) continue;
    writeJsonAtomic(out, {
      measuredAt: new Date().toISOString(),
      revision: values.revision,
      node: process.version,
      root,
      cachePath,
      indexId: BGE_SMALL_INDEX_ID,
      window,
      clock: EVAL_NOW,
      sample,
      scope: "Primary hybrid candidate pool and reranker only; no subsequent search stages.",
      featureNames: ["base", "fine", "recency", "turn", "session"],
      ...(datasets[0]?.rows[0]?.components && { componentNames }),
      ...(values.temporal && { temporalSchema: 1 }),
      ...((values.neighborhood || values.redundancy) && { neighborhoodSchema: 1 }),
      ...(values.redundancy && { redundancySchema: 1 }),
      completedDatasets: datasets.length,
      datasets,
    });
  }
} finally {
  cache.close();
  assert.equal(dirname(realpathSync(snapshots)), realpathSync(dirname(out)));
  rmSync(snapshots, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
