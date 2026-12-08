import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import {
  LOCAL_MEMORY_NAMESPACE,
  SqliteMemoryBackend,
} from "../../src/backends/sqlite/sqlite-backend.ts";
import type { MemoryHybridPage } from "../../src/backends/backend.ts";
import { findParetoOptimalGraphs } from "../../src/compute/compute-graph.ts";
import { MemoryEngine } from "../../src/engine/engine.ts";
import {
  createSnapshotPort,
  hydrateCandidates,
  type MemoryQueryOptions,
} from "../../src/engine/hydration.ts";
import {
  createUnifiedSearchGraph,
  DEFAULT_ENGINE_SEARCH_GRAPH,
} from "../../src/engine/search-compute-graph.ts";
import {
  CONSERVATIVE_SMOOTH_KSENSITIVE_RERANK_GRAPH,
  STATIC_MEAN_CURVE_RERANK_GRAPH,
} from "../../src/engine/operators/smooth-ksensitive-rerank.ts";
import type { MemorySearchResult } from "../../src/engine/types.ts";
import { displayExcerpt, SOURCE_EXCERPT_CHARS } from "../../src/surface/evidence-projection.ts";
import { writeJsonAtomic } from "../../scripts/lib/fs.ts";
import { percentileNearestRank } from "../../scripts/lib/stats.ts";
import { BGE_SMALL_INDEX_ID } from "../associative-gnn/bge-embedder.ts";
import { EVAL_NOW } from "../associative-gnn/worlds.ts";
import { CachedOmniEmbeddingClient } from "../omnimemeval/embedding-cache.ts";
import { removeTempDirectory } from "../../tests/helpers/temp-directory.ts";
import { DATASET_NAMES, loadDataset, type DatasetSpec, type EvalQuestion } from "./datasets.ts";
import { aggregate, scoreQuestion } from "./score.ts";
const rankers = [
  ["position", CONSERVATIVE_SMOOTH_KSENSITIVE_RERANK_GRAPH],
  ["mean-curve", STATIC_MEAN_CURVE_RERANK_GRAPH],
] as const;
const budgets = [4096, 16000] as const;
const ks = [1, 5, 10, 20, 50];
const noRemote = async (): Promise<number[][]> => {
  throw new Error("Embedding cache miss");
};
type MatchParts = (row: MemorySearchResult) => readonly string[];

interface CandidateAudit {
  readonly eligible: number;
  readonly hits: number;
  readonly pageReads: number;
  readonly exhaustiveReads: number;
}

interface DatasetRun {
  readonly name: string;
  readonly sha256: string;
  readonly rows: ReturnType<typeof score>[][];
}

function score(
  question: EvalQuestion,
  direction: DatasetSpec["direction"],
  results: readonly MemorySearchResult[],
  durationMs: number,
  parts: MatchParts = matchParts,
  audit?: CandidateAudit,
) {
  return {
    ranked: scoreQuestion({ ...question, candidates: results.map(parts), durationMs }, direction),
    budgeted: budgets.map((budget) => {
      let used = 0;
      const chosen = results.filter((row) => {
        const length = row.memory.statement.length;
        if (used + length > budget) return false;
        used += length;
        return true;
      });
      return scoreQuestion(
        {
          ...question,
          candidates: chosen.map(parts),
          contextText: chosen.map((row) => row.memory.statement).join(""),
        },
        direction,
      );
    }),
    rssBytes: process.memoryUsage.rss(),
    ...(audit ? { audit } : {}),
  };
}
function summarize(rows: readonly ReturnType<typeof score>[]) {
  const ranked = rows.map((row) => row.ranked);
  const metrics = aggregate(ranked, ks);
  const audits = rows.flatMap(({ audit }) => (audit ? [audit] : []));
  const audit = audits.length
    ? {
        priorToRankingCoverage: audits.reduce((sum, row) => sum + row.hits, 0) / metrics.golds,
        meanEligibleRows: audits.reduce((sum, row) => sum + row.eligible, 0) / audits.length,
        readInvocations: audits.reduce((sum, row) => sum + row.pageReads, 0),
        exhaustiveReadInvocations: audits.reduce((sum, row) => sum + row.exhaustiveReads, 0),
      }
    : undefined;
  return {
    ...metrics,
    ...(audit ? { candidateAudit: audit } : {}),
    latencyMs: {
      ...metrics.latencyMs,
      p99: percentileNearestRank(
        ranked.map((row) => row.durationMs!),
        0.99,
      ),
    },
    maxSampledProcessRssBytes: Math.max(...rows.map((row) => row.rssBytes)),
    budgets: Object.fromEntries(
      budgets.map((budget, i) => {
        const selected = rows.map((row) => row.budgeted[i]!);
        const result = aggregate(selected, ks);
        return [
          budget,
          {
            recall:
              selected.flatMap((row) => row.rankedGoldRanks).filter((rank) => rank !== null)
                .length / result.golds,
            used: result.meanContextChars,
          },
        ];
      }),
    ),
  };
}
function summarizeMacro(corpora: readonly ReturnType<typeof summarize>[]) {
  const mean = (read: (corpus: ReturnType<typeof summarize>) => number) =>
    corpora.reduce((sum, corpus) => sum + read(corpus), 0) / corpora.length;
  const atK = (metric: "recallAt" | "ndcgAt" | "anyAt" | "allAt") =>
    Object.fromEntries(ks.map((k) => [k, mean((corpus) => corpus[metric][String(k)]!)]));
  return {
    recallAt: atK("recallAt"),
    ndcgAt: atK("ndcgAt"),
    anyAt: atK("anyAt"),
    allAt: atK("allAt"),
    mrrGold: mean((corpus) => corpus.mrrGold),
    mrrQuestion: mean((corpus) => corpus.mrrQuestion),
    budgets: Object.fromEntries(
      budgets.map((budget) => [
        budget,
        {
          recall: mean((corpus) => corpus.budgets[budget]!.recall),
          used: mean((corpus) => corpus.budgets[budget]!.used),
        },
      ]),
    ),
  };
}
async function runDataset(
  root: string,
  dataset: DatasetSpec,
  cache: CachedOmniEmbeddingClient,
  sample: number | undefined,
) {
  const paths = join(root, "retrieval-stores");
  const manifest = JSON.parse(readFileSync(join(paths, dataset.name + ".ingest.json"), "utf8"));
  assert.equal(manifest.sha256, dataset.sha256);
  assert.equal(manifest.sampleNote, dataset.sampleNote);
  const eligible = dataset.questions.filter((question) => question.golds.length);
  const count = Math.min(sample ?? eligible.length, eligible.length);
  assert(count > 0);
  const questions = Array.from(
    { length: count },
    (_, i) => eligible[Math.floor(((i + 0.5) * eligible.length) / count)]!,
  );
  const vectors = await cache.embedQueries(questions.map(({ query }) => query));
  const groups = new Map<string, number[]>();
  questions.forEach(({ userId }, i) => groups.set(userId, [...(groups.get(userId) ?? []), i]));
  const rows = plans.map(() => [] as ReturnType<typeof score>[]);
  for (const [userId, indices] of groups) {
    const hash = createHash("sha256").update(userId).digest("hex").slice(0, 24);
    await withStore(
      join(paths, dataset.name, hash + ".sqlite"),
      LOCAL_MEMORY_NAMESPACE,
      async (backend) => {
        assert(backend.vectorIndex.has(BGE_SMALL_INDEX_ID, 384));
        const engines = createEngines(backend);
        for (const i of indices) {
          await evaluate(
            backend,
            engines,
            rows,
            questions[i]!,
            i,
            BGE_SMALL_INDEX_ID,
            vectors[i]!,
            dataset.direction,
          );
        }
      },
    );
  }
  return rows;
}
class AuditedBackend extends SqliteMemoryBackend {
  readonly pages: MemoryHybridPage[] = [];

  override allHybridCandidates(...args: Parameters<SqliteMemoryBackend["allHybridCandidates"]>) {
    const page = super.allHybridCandidates(...args);
    if (values["candidate-audit"]) this.pages.push(page);
    return page;
  }

  override hybridCandidates(...args: Parameters<SqliteMemoryBackend["hybridCandidates"]>) {
    const page = super.hybridCandidates(...args);
    if (values["candidate-audit"]) this.pages.push(page);
    return page;
  }
}

const matchParts = (row: MemorySearchResult) => [
  row.memory.statement,
  displayExcerpt(row.evidence.content, SOURCE_EXCERPT_CHARS),
];

async function candidateAudit(
  backend: AuditedBackend,
  pages: readonly MemoryHybridPage[],
  question: EvalQuestion,
  direction: DatasetSpec["direction"],
  parts: MatchParts | undefined,
  options?: MemoryQueryOptions,
): Promise<CandidateAudit> {
  const view = await backend.openRead();
  try {
    const unique = new Map(
      pages.flatMap(({ candidates }) =>
        candidates.map(({ entity }) => [entity.value.id, entity] as const),
      ),
    );
    const port = createSnapshotPort(backend, view, options?.now ?? EVAL_NOW);
    const eligible = await hydrateCandidates(port, [...unique.values()], options ?? {});
    const ranks = scoreQuestion(
      { ...question, candidates: eligible.map(parts ?? matchParts) },
      direction,
    );
    return {
      eligible: eligible.length,
      hits: ranks.rankedGoldRanks.filter((rank) => rank !== null).length,
      pageReads: pages.length,
      exhaustiveReads: pages.filter(({ exhaustive }) => exhaustive).length,
    };
  } finally {
    await backend.closeRead(view);
  }
}

async function withStore(
  source: string,
  namespace: string,
  run: (backend: AuditedBackend) => Promise<void>,
) {
  const directory = mkdtempSync(join(tmpdir(), "nmg-retrieval-frontier-"));
  const copied = join(directory, "store.sqlite");
  try {
    const db = new DatabaseSync(source, { readOnly: true });
    try {
      await backup(db, copied);
    } finally {
      db.close();
    }
    const backend = new AuditedBackend(copied, namespace, true);
    try {
      if (namespace === LOCAL_MEMORY_NAMESPACE) backend.activateSnapshot();
      await run(backend);
    } finally {
      await backend.close();
    }
  } finally {
    removeTempDirectory(directory);
  }
}
function createEngines(backend: SqliteMemoryBackend) {
  return plans.map((plan) => new MemoryEngine(backend, () => EVAL_NOW, plan));
}
async function evaluate(
  backend: AuditedBackend,
  engines: readonly MemoryEngine[],
  rows: ReturnType<typeof score>[][],
  question: EvalQuestion,
  rotation: number,
  indexId: string,
  vector: number[],
  direction: DatasetSpec["direction"],
  options?: MemoryQueryOptions,
  parts?: MatchParts,
) {
  const ids: string[][] = [];
  for (let offset = 0; offset < engines.length; offset++) {
    const arm = (offset + rotation) % engines.length;
    backend.pages.length = 0;
    const started = performance.now();
    const page = await engines[arm]!.search(
      question.query,
      { ...options, limit: 100 },
      { mode: "hybrid", indexId, vector },
    );
    const elapsed = performance.now() - started;
    const audit = values["candidate-audit"]
      ? await candidateAudit(backend, backend.pages, question, direction, parts, options)
      : undefined;
    rows[arm]!.push(score(question, direction, page.results, elapsed, parts, audit));
    ids[arm] = page.results.map(({ memory }) => memory.id);
  }
  if (ids.length > 1) assert.deepEqual(ids[1], ids[0], "Shortlist graph drift on " + question.id);
}
function readJsonl<T>(path: string): T[] {
  return readFileSync(path, "utf8")
    .trim()
    .split(/\r?\n/u)
    .map((line) => JSON.parse(line) as T);
}
interface ChineseExam {
  readonly id: string;
  readonly persona: string;
  readonly question: string;
  readonly now: string;
  readonly cutoff_turn: number;
}
interface ChineseKey {
  readonly id: string;
  readonly evidence_turns?: readonly number[];
}
interface ChineseTurn {
  readonly 轮次: number;
  readonly 逻辑时间: string;
}
async function runChinese(release: string, stores: string, vectorPath: string, sample?: number) {
  const examPath = join(release, "exam-inputs.jsonl");
  const keys = new Map(
    readJsonl<ChineseKey>(join(release, "review-only/answer-key.jsonl")).map(
      ({ id, evidence_turns }) => [id, evidence_turns ?? []],
    ),
  );
  const exams = readJsonl<ChineseExam>(examPath).filter(({ id }) => keys.get(id)?.length);
  const vectors = JSON.parse(readFileSync(vectorPath, "utf8")) as Record<string, number[]>;
  const corpora: DatasetRun[] = [];
  for (const name of ["M01", "M02"]) {
    const history = readJsonl<ChineseTurn>(join(release, "histories", name + ".jsonl"));
    const times = new Map(
      history.map((turn) => [turn.轮次, new Date(turn.逻辑时间).toISOString()]),
    );
    const turns = new Map([...times].map(([turn, time]) => [time, turn]));
    const rows = plans.map(() => [] as ReturnType<typeof score>[]);
    const queries = exams.filter(({ persona }) => persona === name).slice(0, sample);
    await withStore(join(stores, name + ".sqlite"), "bench22-" + name, async (backend) => {
      const indexId = "Qwen/Qwen3-Embedding-0.6B@e84bb38b824d";
      assert(backend.vectorIndex.has(indexId, 1024));
      const engines = createEngines(backend);
      for (const [i, query] of queries.entries()) {
        const cutoff = times.get(query.cutoff_turn);
        assert(cutoff && vectors[query.id]);
        await evaluate(
          backend,
          engines,
          rows,
          {
            id: query.id,
            userId: name,
            query: query.question,
            category: name,
            golds: keys.get(query.id)!.map(turnLabel),
          },
          i,
          indexId,
          vectors[query.id]!,
          "gold-in-candidate",
          { now: query.now, eventTimeTo: cutoff },
          ({ memory }) => {
            const turn = turns.get(memory.eventTime ?? "");
            assert(turn === undefined || turn <= query.cutoff_turn);
            return turn === undefined ? [] : [turnLabel(turn)];
          },
        );
      }
    });
    process.stdout.write(name + " " + queries.length + "\n");
    corpora.push({
      name,
      sha256: createHash("sha256").update(readFileSync(examPath)).digest("hex"),
      rows,
    });
  }
  return corpora;
}
function turnLabel(turn: number): string {
  return "t" + turn + "x";
}
const { values } = parseArgs({
  options: {
    root: { type: "string" },
    out: { type: "string" },
    sample: { type: "string" },
    dataset: { type: "string" },
    "shortlist-widths": { type: "string" },
    plan: { type: "string" },
    "candidate-audit": { type: "boolean" },
    "chinese-release": { type: "string" },
    "chinese-stores": { type: "string" },
    "chinese-vectors": { type: "string" },
  },
});
assert(values.out);
const widths = [...new Set(values["shortlist-widths"]?.split(",").map(Number) ?? [])];
const candidatePlans = [
  {
    id: "legacy",
    searchGraph: DEFAULT_ENGINE_SEARCH_GRAPH,
    rerankGraph: CONSERVATIVE_SMOOTH_KSENSITIVE_RERANK_GRAPH,
  },
  ...(["shortlist", "snapshot"] as const).flatMap((extent) =>
    rankers.map(([ranker, rerankGraph]) => ({
      id: `${extent}/${ranker}`,
      searchGraph: createUnifiedSearchGraph(extent),
      rerankGraph,
    })),
  ),
  ...widths.flatMap((width) =>
    rankers.map(([ranker, rerankGraph]) => ({
      id: `shortlist-${width}/${ranker}`,
      searchGraph: createUnifiedSearchGraph("shortlist", width),
      rerankGraph,
    })),
  ),
];

const plans = candidatePlans.filter(({ id }) => !values.plan || values.plan === id);
assert(plans.length, "Unknown plan " + values.plan);
const sample = values.sample === undefined ? undefined : Number(values.sample);
assert(sample === undefined || (Number.isInteger(sample) && sample > 0));
assert(!values.dataset || DATASET_NAMES.some((name) => name === values.dataset));
const root = values.root ? resolve(values.root) : undefined;
const release = values["chinese-release"];
assert(root || release);
const cache = release
  ? undefined
  : new CachedOmniEmbeddingClient(
      join(root!, "shared-embedding-cache.sqlite"),
      {
        indexId: BGE_SMALL_INDEX_ID,
        embedQueries: noRemote,
        embedDocuments: noRemote,
      },
      { cacheOnly: true },
    );
try {
  const datasets: DatasetRun[] = [];
  if (release) {
    assert(values["chinese-stores"] && values["chinese-vectors"]);
    datasets.push(
      ...(await runChinese(release, values["chinese-stores"], values["chinese-vectors"], sample)),
    );
  }
  for (const name of DATASET_NAMES.filter(
    (name) => !release && (!values.dataset || name === values.dataset),
  )) {
    const dataset = loadDataset(name, {}, join(root!, "official/OmniMemEval/data"));
    const rows = await runDataset(root!, dataset, cache!, sample);
    datasets.push({ name, sha256: dataset.sha256, rows });
    process.stdout.write(`${name} ${rows[0]!.length}\n`);
  }
  const arms = plans.map(({ id, searchGraph, rerankGraph }, index) => {
    const corpora = Object.fromEntries(
      datasets.map(({ name, rows }) => [name, summarize(rows[index]!)]),
    );
    const micro = summarize(datasets.flatMap(({ rows }) => rows[index]!));
    const macro = summarizeMacro(Object.values(corpora));
    return {
      id,
      searchGraph: searchGraph.id,
      rerankGraph: rerankGraph.id,
      macroR20: macro.recallAt[20],
      macro,
      micro,
      corpora,
    };
  });
  const frontier = findParetoOptimalGraphs(arms, [
    (arm) => arm.macroR20,
    (arm) => arm.micro.budgets[16000]!.recall,
    (arm) => -arm.micro.latencyMs.p95,
  ]).map(({ id }) => id);
  writeJsonAtomic(resolve(values.out), {
    at: new Date().toISOString(),
    language: release ? "zh" : "en",
    sample,
    maxProcessRssBytes: process.resourceUsage().maxRSS * 1024,
    node: process.version,
    shortlistOrderedIdParity: plans.length > 1 ? true : null,
    termPool: "snapshot exhausts the terms; shortlist preserves the historical cap",
    candidateAudit: values["candidate-audit"] ?? false,
    scope: "Complete MemoryEngine search with cached query embeddings supplied before timing.",
    datasets: datasets.map(({ name, sha256 }) => ({ name, sha256 })),
    arms,
    frontier,
  });
} finally {
  cache?.close();
}
