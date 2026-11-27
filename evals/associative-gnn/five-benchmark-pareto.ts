import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { findParetoOptimalGraphs, type ComputeGraphSpec } from "../../src/core/compute-graph.ts";
import {
  ASSOCIATIVE_CMR_SEARCH_GRAPH,
  ASSOCIATIVE_GNN_SEARCH_GRAPH,
  ASSOCIATIVE_OUTLET_SLOTTED_SEARCH_GRAPH,
  ASSOCIATIVE_SPREADING_SEARCH_GRAPH,
  ASSOCIATIVE_TAVERN_RESIDUAL_SEARCH_GRAPH,
  ASSOCIATIVE_WORLD_INFO_SEARCH_GRAPH,
  createAssociativeSessionState,
} from "../../src/core/memory/associative-activation.ts";
import type { MemoryVectorQuery } from "../../src/core/memory/backend.ts";
import { MemoryEngine } from "../../src/core/memory/engine.ts";
import type { MemoryQueryOptions } from "../../src/core/memory/hydration.ts";
import { DEFAULT_ENGINE_SEARCH_GRAPH } from "../../src/core/memory/search-compute-graph.ts";
import {
  LOCAL_MEMORY_NAMESPACE,
  SqliteMemoryBackend,
} from "../../src/core/memory/sqlite-backend.ts";
import { displayExcerpt, SOURCE_EXCERPT_CHARS } from "../../src/integration/evidence-rendering.ts";
import { fitExplicitSearchPage } from "../../src/integration/explicit-search-page.ts";
import { renderSearchHeaders } from "../../src/integration/search-tool.ts";
import { AssociativeGraphNetwork } from "../../src/lab/associative-gnn.ts";
import { removeTempDirectory } from "../../tests/helpers/temp-directory.ts";
import { writeJsonAtomic } from "../../tools/parts/fs.ts";
import { requirePositiveInteger } from "../../tools/parts/numbers.ts";
import { mean, percentileNearestRank } from "../../tools/parts/stats.ts";
import { CachedOmniEmbeddingClient } from "../omnimemeval/embedding-cache.ts";
import {
  DATASET_NAMES,
  loadDataset,
  type DatasetSpec,
  type EvalQuestion,
} from "../retrieval/datasets.ts";
import { aggregate, scoreQuestion, type MatchDirection } from "../retrieval/score.ts";
import { BGE_SMALL_INDEX_ID, openLocalBgeEmbedder } from "./bge-embedder.ts";
import {
  buildLongMemTrainSamples,
  hasLongMemTrainingEvidence,
  loadLongMemMultiSessionSlice,
} from "./real-corpus-slice.ts";
import { buildCounterfactualTrainSamples, trainAssociativeModel } from "./run.ts";
import { createDomainWorld, EVAL_NOW, TRAIN_DOMAINS } from "./worlds.ts";

const LIMIT = 20;
// The explicit page supplies the shared text cap. Let all 20 slots admit tier-2 evidence.
const PRIMARY_BUDGET = { maxNodes: LIMIT, maxTierBudget: LIMIT, maxTokens: 100_000 };
const EPOCHS = 24;
const DIMENSIONS = 384;
const KS = [1, 5, 10, 20];

interface Arm {
  readonly id: string;
  readonly graph: ComputeGraphSpec;
  readonly model?: AssociativeGraphNetwork;
  readonly params?: MemoryQueryOptions["associativeParams"];
}

const noEmbedding = () =>
  Promise.reject(new Error("Evaluation embeddings must come from the cache"));

async function trainModels(datasets: readonly DatasetSpec[], root: string, out: string) {
  const worlds = await Promise.all(TRAIN_DOMAINS.map(createDomainWorld));
  const training = await buildCounterfactualTrainSamples(worlds).finally(async () => {
    for (const world of worlds) {
      await world.backend.close();
      removeTempDirectory(world.dir);
    }
  });
  const structural = new AssociativeGraphNetwork({
    id: "gat-trained",
    hiddenDim: 16,
    numLayers: 2,
  });
  const structuralLoss = trainAssociativeModel(structural, training, EPOCHS);
  const lme = datasets.find(({ name }) => name === "longmemeval")!;
  const heldout = new Set(lme.questions.map(({ id }) => id));
  const trainCases = loadLongMemMultiSessionSlice(lme.dataPath, 500)
    .filter((item) => !heldout.has(item.question_id) && hasLongMemTrainingEvidence(item))
    .slice(0, 8);
  if (trainCases.length !== 8)
    throw new Error("Expected eight disjoint LongMemEval training cases");
  const embedder = openLocalBgeEmbedder(join(out, "training-embeddings.sqlite"), root);
  if (!embedder) throw new Error("Joint GAT training requires the local offline BGE environment");
  const conversation = await buildLongMemTrainSamples(trainCases, embedder).finally(() =>
    embedder.close(),
  );
  if (conversation.length !== trainCases.length)
    throw new Error("Incomplete conversation training");
  const joint = new AssociativeGraphNetwork({ id: "gat-joint-dense", hiddenDim: 16, numLayers: 2 });
  const jointLoss = trainAssociativeModel(joint, [...training, ...conversation], EPOCHS);
  const manifest = {
    epochs: EPOCHS,
    structuralSamples: training.length,
    conversationTrainingIds: trainCases.map(({ question_id }) => question_id),
    structuralLoss,
    jointLoss,
  };
  writeJsonAtomic(join(out, "models.json"), {
    ...manifest,
    structural: structural.toJSON(),
    joint: joint.toJSON(),
  });
  return { structural, joint, manifest };
}

function comparisonArms(
  structural: AssociativeGraphNetwork,
  joint: AssociativeGraphNetwork,
): Arm[] {
  return [
    { id: "default", graph: DEFAULT_ENGINE_SEARCH_GRAPH },
    { id: "recursive", graph: ASSOCIATIVE_WORLD_INFO_SEARCH_GRAPH },
    { id: "spreading", graph: ASSOCIATIVE_SPREADING_SEARCH_GRAPH },
    { id: "cmr-fresh", graph: ASSOCIATIVE_CMR_SEARCH_GRAPH },
    { id: "gat-structural", graph: ASSOCIATIVE_GNN_SEARCH_GRAPH, model: structural },
    { id: "gat-joint", graph: ASSOCIATIVE_GNN_SEARCH_GRAPH, model: joint },
    { id: "residual-900-spreading", graph: ASSOCIATIVE_TAVERN_RESIDUAL_SEARCH_GRAPH },
    { id: "slotted-160-spreading", graph: ASSOCIATIVE_OUTLET_SLOTTED_SEARCH_GRAPH },
    ...[160, 320].map((outletMaxChars) => ({
      id: `slotted-${outletMaxChars}-gat-joint`,
      graph: ASSOCIATIVE_OUTLET_SLOTTED_SEARCH_GRAPH,
      model: joint,
      params: { outletMaxChars },
    })),
  ];
}

async function migrateStore(source: string, snapshot: string) {
  if (!existsSync(source)) throw new Error(`Missing indexed benchmark store: ${source}`);
  const original = new DatabaseSync(source, { readOnly: true });
  try {
    await backup(original, snapshot);
  } finally {
    original.close();
  }
  const migration = new SqliteMemoryBackend(snapshot, LOCAL_MEMORY_NAMESPACE, true);
  try {
    migration.activateSnapshot();
    if (!migration.vectorIndex.has(BGE_SMALL_INDEX_ID, DIMENSIONS)) {
      throw new Error(`Missing ${DIMENSIONS}d ${BGE_SMALL_INDEX_ID} index in ${source}`);
    }
  } finally {
    await migration.close();
  }
  return new SqliteMemoryBackend(snapshot, LOCAL_MEMORY_NAMESPACE);
}

async function measure(
  engine: MemoryEngine,
  question: EvalQuestion,
  direction: MatchDirection,
  semantic: MemoryVectorQuery,
  arm: Arm,
) {
  const start = performance.now();
  const result = await engine.search(
    question.query,
    {
      limit: LIMIT,
      activeGraphBudget: PRIMARY_BUDGET,
      searchGraph: arm.graph,
      associativeModel: arm.model,
      associativeParams: arm.params,
      ...(arm.graph === ASSOCIATIVE_CMR_SEARCH_GRAPH
        ? { associativeSession: createAssociativeSessionState(question.id) }
        : {}),
    },
    semantic,
  );
  const page = fitExplicitSearchPage(result, { query: question.query, limit: LIMIT });
  const contextText = renderSearchHeaders(page);
  const durationMs = performance.now() - start;
  const ranked = page.results.map(({ memory, evidence }) => [
    memory.statement,
    displayExcerpt(evidence.content, SOURCE_EXCERPT_CHARS),
  ]);
  const cues = (page.associativeCues ?? []).map(({ cue }) => [cue]);
  return scoreQuestion(
    {
      ...question,
      candidates: [...ranked, ...cues],
      rankedCandidateCount: ranked.length,
      contextText,
      durationMs,
    },
    direction,
  );
}

type EvaluatedRow = Awaited<ReturnType<typeof measure>>;

function groupQuestions(questions: readonly EvalQuestion[], maxQuestions?: number) {
  const answerable = questions.filter(({ golds }) => golds.length > 0).slice(0, maxQuestions);
  const groups = new Map<string, Array<{ question: EvalQuestion; ordinal: number }>>();
  for (const [ordinal, question] of answerable.entries()) {
    const grouped = groups.get(question.userId) ?? [];
    grouped.push({ question, ordinal });
    groups.set(question.userId, grouped);
  }
  return { answerable, groups };
}

async function evaluateDataset(
  dataset: DatasetSpec,
  arms: readonly Arm[],
  root: string,
  snapshots: string,
  queryCache: CachedOmniEmbeddingClient,
  maxQuestions?: number,
) {
  const { answerable, groups } = groupQuestions(dataset.questions, maxQuestions);
  if (!answerable.length) throw new Error(`No scored questions for ${dataset.name}`);
  const manifestPath = join(root, "retrieval-stores", `${dataset.name}.ingest.json`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    sha256: string;
    sampleNote: string;
  };
  if (manifest.sha256 !== dataset.sha256 || manifest.sampleNote !== dataset.sampleNote) {
    throw new Error(`Dataset and indexed corpus do not match: ${manifestPath}`);
  }
  const vectors = await queryCache.embedQueries(answerable.map(({ query }) => query));
  const byArm = new Map(arms.map(({ id }) => [id, [] as EvaluatedRow[]]));
  let completed = 0;
  for (const [userId, questions] of groups) {
    const filename = createHash("sha256").update(userId).digest("hex").slice(0, 24) + ".sqlite";
    const source = join(root, "retrieval-stores", dataset.name, filename);
    const snapshot = join(snapshots, filename);
    const backend = await migrateStore(source, snapshot);
    try {
      const engine = new MemoryEngine(backend, () => EVAL_NOW);
      for (const { question, ordinal } of questions) {
        const vector = vectors[ordinal]!;
        if (vector.length !== DIMENSIONS || !vector.every(Number.isFinite)) {
          throw new Error(`Invalid dense query vector: ${question.id}`);
        }
        const semantic = { indexId: BGE_SMALL_INDEX_ID, vector, mode: "hybrid" } as const;
        // Rotate arms so the coldest execution is distributed across recipes.
        for (let offset = 0; offset < arms.length; offset += 1) {
          const arm = arms[(ordinal + offset) % arms.length]!;
          byArm
            .get(arm.id)!
            .push(await measure(engine, question, dataset.direction, semantic, arm));
        }
        completed += 1;
        if (completed % 100 === 0)
          console.log(`${dataset.name}: ${completed}/${answerable.length}`);
      }
    } finally {
      await backend.close();
      rmSync(snapshot);
    }
  }
  return {
    byArm,
    questions: answerable.length,
    path: dataset.dataPath,
    sha256: dataset.sha256,
    sampleNote: dataset.sampleNote,
  };
}

function summarize(rows: readonly EvaluatedRow[]) {
  const metrics = aggregate(rows, KS);
  if (metrics.questionsWithGolds !== rows.length || metrics.golds === 0) {
    throw new Error("Incomplete retrieval scores");
  }
  const covered = rows.reduce(
    (sum, row) => sum + row.goldRanks.filter((rank) => rank !== null).length,
    0,
  );
  return { ...metrics, windowEvidenceRecall: covered / metrics.golds };
}

type DatasetResult = Awaited<ReturnType<typeof evaluateDataset>>;

function summarizeArms(arms: readonly Arm[], results: ReadonlyMap<string, DatasetResult>) {
  return arms.map(({ id }) => {
    const perDataset = Object.fromEntries(
      [...results].map(([name, { byArm, questions }]) => {
        const rows = byArm.get(id)!;
        if (rows.length !== questions) throw new Error(`Incomplete results for ${id} on ${name}`);
        return [name, summarize(rows)];
      }),
    );
    const datasets = Object.values(perDataset);
    const rows = [...results.values()].flatMap(({ byArm }) => byArm.get(id)!);
    return {
      id,
      perDataset,
      macroRecall5: mean(datasets.map((m) => m.recallAt["5"]!)),
      macroRecall20: mean(datasets.map((m) => m.recallAt["20"]!)),
      macroAll20: mean(datasets.map((m) => m.allAt["20"]!)),
      macroNdcg20: mean(datasets.map((m) => m.ndcgAt["20"]!)),
      macroWindowEvidenceRecall: mean(datasets.map((m) => m.windowEvidenceRecall)),
      macroContextChars: mean(datasets.map((m) => m.meanContextChars)),
      p95Ms: percentileNearestRank(
        rows.map(({ durationMs }) => durationMs!),
        0.95,
      ),
    };
  });
}

async function main() {
  const { values } = parseArgs({
    options: {
      root: { type: "string" },
      out: { type: "string" },
      "smoke-per-dataset": { type: "string" },
    },
  });
  if (!values.root || !values.out) {
    throw new Error(
      "Usage: five-benchmark-pareto.ts --root <benchmark directory> --out <report directory>",
    );
  }
  const root = resolve(values.root);
  const out = resolve(values.out);
  const maxQuestions =
    values["smoke-per-dataset"] === undefined
      ? undefined
      : requirePositiveInteger(values["smoke-per-dataset"], "smoke-per-dataset");
  const datasets = DATASET_NAMES.map((name) =>
    loadDataset(name, {}, join(root, "official/OmniMemEval/data")),
  );
  mkdirSync(out, { recursive: true });
  const snapshots = mkdtempSync(join(out, "sqlite-"));
  const cachePath = join(root, "shared-embedding-cache.sqlite");
  if (!existsSync(cachePath)) throw new Error(`Missing BGE query cache: ${cachePath}`);
  const cache = new CachedOmniEmbeddingClient(
    cachePath,
    { indexId: BGE_SMALL_INDEX_ID, embedQueries: noEmbedding, embedDocuments: noEmbedding },
    { cacheOnly: true },
  );
  try {
    console.log("Training structural and joint GAT models");
    const { structural, joint, manifest } = await trainModels(datasets, root, out);
    const arms = comparisonArms(structural, joint);
    const results = new Map<string, DatasetResult>();
    for (const dataset of datasets) {
      const result = await evaluateDataset(dataset, arms, root, snapshots, cache, maxQuestions);
      results.set(dataset.name, result);
      writeJsonAtomic(join(out, `${dataset.name}.json`), {
        ...result,
        byArm: Object.fromEntries([...result.byArm].map(([id, rows]) => [id, summarize(rows)])),
      });
      console.log(`${dataset.name}: completed ${result.questions} questions × ${arms.length} arms`);
    }
    const summaries = summarizeArms(arms, results);
    writeJsonAtomic(join(out, "report.json"), {
      generatedAt: new Date().toISOString(),
      revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
      dirty: execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim() !== "",
      node: process.version,
      benchmarkRoot: root,
      indexId: BGE_SMALL_INDEX_ID,
      primaryLimit: LIMIT,
      primaryActiveGraphBudget: PRIMARY_BUDGET,
      smokePerDataset: maxQuestions ?? null,
      clock: EVAL_NOW,
      training: manifest,
      datasets: Object.fromEntries(
        [...results].map(([name, { byArm: _rows, ...metadata }]) => [name, metadata]),
      ),
      timing:
        "Sequential in-process search, page fitting and rendering. SQLite copies, embeddings, training and scoring excluded.",
      quality:
        "Ranked golds match selected primary records. Window coverage also counts displayed cue text. No simulated or model-generated answers.",
      arms: summaries,
      frontier: {
        rankQualityLatency: findParetoOptimalGraphs(summaries, [
          (m) => m.macroNdcg20,
          (m) => -m.p95Ms,
        ]).map(({ id }) => id),
        disclosureQualityLatencyCost: findParetoOptimalGraphs(summaries, [
          (m) => m.macroWindowEvidenceRecall,
          (m) => -m.p95Ms,
          (m) => -m.macroContextChars,
        ]).map(({ id }) => id),
      },
    });
    console.log(`Wrote ${join(out, "report.json")}`);
  } finally {
    cache.close();
    removeTempDirectory(snapshots);
  }
}

if (import.meta.main) await main();
