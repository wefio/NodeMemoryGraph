import { createConvergedRerankGraph } from "../../src/engine/operators/converged-rerank.ts";
import { competitionGraphs } from "./readout-competition.mts";
import { extractConvergedFeatureMatrix } from "../../src/engine/operators/converged-features.ts";
import { scoreConvergedCandidates } from "../../src/engine/operators/converged-scorer.ts";
import { secondEvidenceTrial, summarizeTrials } from "./second-evidence.ts";
import { RERANK_COMPUTE_REGISTRY } from "../../src/engine/operators/piecewise-rerank.ts";
import type { RerankCandidate, ScoredRanking } from "../../src/engine/operators/rerank-types.ts";
import assert from "node:assert/strict";
import { listenFetchLoopback } from "../../tests/helpers/fetch-loopback.ts";
import { createLocalMemoryHttpServer } from "../../src/host/http/local-memory-http.ts";
import type { LocalMemoryHttpConfig } from "../../src/host/http/local-memory-http-config.ts";
import { HttpMemoryService } from "../../src/host/http/memory-http-service.ts";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import {
  LOCAL_MEMORY_NAMESPACE,
  SqliteMemoryBackend,
} from "../../src/backends/sqlite/sqlite-backend.ts";
import type { MemoryHybridPage } from "../../src/backends/backend.ts";
import {
  findParetoOptimalGraphs,
  runParetoSearch,
  runTwoStageParetoSearch,
  type ComputeGraphSpec,
  type ParetoSearchStrategy,
} from "../../src/compute/compute-graph.ts";
import { MemoryEngine } from "../../src/engine/engine.ts";
import {
  createSnapshotPort,
  hydrateCandidates,
  inEventWindow,
  type MemoryQueryOptions,
} from "../../src/engine/hydration.ts";
import {
  createUnifiedSearchGraph,
  DEFAULT_ENGINE_SEARCH_GRAPH,
} from "../../src/engine/search-compute-graph.ts";
import {
  CONSERVATIVE_SMOOTH_KSENSITIVE_RERANK_GRAPH,
  createResidualRetrievalGraph,
  type RetrievalResidual,
  STATIC_MEAN_CURVE_RERANK_GRAPH,
} from "../../src/engine/operators/smooth-ksensitive-rerank.ts";
import {
  createChannelTopologyGraph,
  type ChannelTopology,
} from "../../src/engine/operators/channel-topology.ts";
import { createChannelResponseGraph } from "../../src/engine/operators/channel-response-graph.ts";
import { searchableMemory } from "../../src/engine/model.ts";
import { channelPropertyOperator } from "../../src/engine/operators/channel-properties.ts";
import {
  createMatchStudyGraph,
  matchStudyOperators,
  type MatchColumn,
  type MatchStudyOptions,
} from "../../src/engine/operators/match-response.ts";
import { offsetResponseColumns } from "../../src/engine/operators/offset-response.ts";
import { toRerankCandidateFromRecord } from "../../src/engine/operators/page-stitch-operators.ts";
import { standardizeResponse } from "../../src/engine/operators/response-readout.ts";
import type { MemorySearchResult } from "../../src/engine/types.ts";
import { NMG_NAMED_RECIPES } from "../../src/config/runtime-config.ts";
import { displayExcerpt, SOURCE_EXCERPT_CHARS } from "../../src/surface/evidence-projection.ts";
import { writeJsonAtomic } from "../../scripts/lib/fs.ts";
import { percentileNearestRank } from "../../scripts/lib/stats.ts";
import { BGE_SMALL_INDEX_ID } from "../associative-gnn/bge-embedder.ts";
import { EVAL_NOW } from "../associative-gnn/worlds.ts";
import { CachedOmniEmbeddingClient } from "../omnimemeval/embedding-cache.ts";
import { removeTempDirectory } from "../../tests/helpers/temp-directory.ts";
import { DATASET_NAMES, loadDataset, type DatasetSpec, type EvalQuestion } from "./datasets.ts";
import { aggregate, normalizeText, scoreQuestion } from "./score.ts";
const rankers = [
  ["position", CONSERVATIVE_SMOOTH_KSENSITIVE_RERANK_GRAPH],
  ["mean-curve", STATIC_MEAN_CURVE_RERANK_GRAPH],
] as const;
const budgets = [4096, 16000] as const;
const ks = [1, 5, 10, 20, 50, 100];
const noRemote = async (): Promise<number[][]> => {
  throw new Error("Embedding cache miss");
};
type MatchParts = (row: MemorySearchResult) => readonly string[];

interface CandidateAudit {
  readonly denseRanks?: (number | null)[];
  readonly lexicalRanks?: (number | null)[];
  readonly eligible: number;
  readonly hits: number;
  readonly pageReads: number;
  readonly exhaustiveReads: number;
}

interface LivePlan {
  readonly id: string;
  readonly searchGraph: ComputeGraphSpec;
  readonly rerankGraph: ComputeGraphSpec;
  readonly lengthExponent?: number;
  readonly budgetAdmission?: LocalMemoryHttpConfig["searchBudgetAdmission"];
}

interface DatasetRun {
  readonly name: string;
  readonly sha256: string;
  readonly rows: ReturnType<typeof score>[][];
}

function evaluateCoverage(
  question: EvalQuestion,
  direction: DatasetSpec["direction"],
  results: readonly MemorySearchResult[],
  parts: MatchParts,
) {
  const allCandidates = results.map(parts);
  const maximum = scoreQuestion({ ...question, candidates: allCandidates }, direction);
  const ceilingHits = maximum.rankedGoldRanks.filter((rank) => rank !== null).length;
  return { coverageCeilingHits: ceilingHits, coverageGolds: maximum.rankedGoldRanks.length };
}

function score(
  question: EvalQuestion,
  direction: DatasetSpec["direction"],
  results: readonly MemorySearchResult[],
  durationMs: number,
  parts: MatchParts = matchParts,
  audit?: CandidateAudit,
  timings?: ReadonlyMap<string, number>,
  httpChars?: number,
  counts?: Record<string, number>,
  engineRanks?: (number | null)[],
) {
  return {
    engineRanks,
    counts,
    questionId: question.id,
    ...evaluateCoverage(question, direction, results, parts),
    returnedChars:
      httpChars ?? results.reduce((sum, { memory }) => sum + memory.statement.length, 0),
    ranked: scoreQuestion({ ...question, candidates: results.map(parts), durationMs }, direction),
    budgeted: budgets.map((budget) => {
      let used = 0;
      const chosen =
        httpChars === undefined
          ? results.filter((row) => {
              const length = row.memory.statement.length;
              if (used + length > budget) return false;
              used += length;
              return true;
            })
          : results;
      return scoreQuestion(
        {
          ...question,
          candidates: chosen.map(parts),
          contextText:
            httpChars === undefined
              ? chosen.map((row) => row.memory.statement).join("")
              : " ".repeat(httpChars),
        },
        direction,
      );
    }),
    scoreDigest: createHash("sha256")
      .update(JSON.stringify(results.map((row) => row.combinedScore)))
      .digest("hex"),
    rankedIdsDigest: createHash("sha256")
      .update(JSON.stringify(results.map(({ memory }) => memory.id)))
      .digest("hex"),
    memberDigest: values["audit-members"]
      ? createHash("sha256")
          .update(JSON.stringify(results.map(({ memory }) => memory.id).sort()))
          .digest("hex")
      : undefined,
    rssBytes: process.memoryUsage.rss(),
    ...(audit ? { audit } : {}),
    ...(timings ? { timings } : {}),
  };
}
function summarize(rows: readonly ReturnType<typeof score>[]) {
  const ranked = rows.map((row) => row.ranked);
  const metrics = aggregate(ranked, ks);
  const phases = new Set(rows.flatMap(({ timings }) => [...(timings?.keys() ?? [])]));
  const phaseMs = Object.fromEntries(
    [...phases].map((phase) => {
      const times = rows.flatMap(({ timings }) =>
        timings?.has(phase) ? [timings.get(phase)!] : [],
      );
      return [
        phase,
        {
          invocations: times.length,
          p50: percentileNearestRank(times, 0.5),
          p95: percentileNearestRank(times, 0.95),
        },
      ];
    }),
  );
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
    counts: rows.reduce<Record<string, number>>((out, row) => {
      for (const [key, value] of Object.entries(row.counts ?? {}))
        out[key] = (out[key] ?? 0) + value;
      return out;
    }, {}),
    returnedScoresDigest: createHash("sha256")
      .update(rows.map((row) => row.scoreDigest).join(""))
      .digest("hex"),
    orderedResultsDigest: createHash("sha256")
      .update(rows.map(({ rankedIdsDigest }) => rankedIdsDigest).join(""))
      .digest("hex"),
    ...(phases.size ? { phaseMs } : {}),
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
    corpusCeiling:
      rows.reduce((sum, row) => sum + row.coverageCeilingHits, 0) /
      Math.max(
        1,
        rows.reduce((sum, row) => sum + row.coverageGolds, 0),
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
function sampleEvenly<T>(rows: readonly T[], sample?: number): T[] {
  const count = Math.min(sample ?? rows.length, rows.length);
  assert(count > 0);
  return Array.from(
    { length: count },
    (_, i) => rows[Math.floor(((i + 0.5) * rows.length) / count)]!,
  );
}
async function runDataset(
  root: string,
  dataset: DatasetSpec,
  cache: CachedOmniEmbeddingClient,
  sample: number | undefined,
  plans: readonly LivePlan[],
) {
  exportDataset = dataset.name;
  const paths = join(root, "retrieval-stores");
  const manifest = JSON.parse(readFileSync(join(paths, dataset.name + ".ingest.json"), "utf8"));
  const isRefinedLocomo = dataset.name === "locomo" && dataset.dataPath.includes("locomo_refined");
  if (!isRefinedLocomo) {
    assert.equal(manifest.sha256, dataset.sha256);
    assert.equal(manifest.sampleNote, dataset.sampleNote);
  }
  const eligible = dataset.questions.filter((question) => question.golds.length);
  const excluded = excludeSample
    ? new Set(sampleEvenly(eligible, excludeSample).map((q) => q.id))
    : undefined;
  const questions = sampleEvenly(
    excluded ? eligible.filter((q) => !excluded.has(q.id)) : eligible,
    sample,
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
        const engines = createEngines(backend, plans);
        for (const i of indices) {
          await evaluate(
            backend,
            engines,
            plans,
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
    if (values["candidate-audit"] || values["geometry"]) this.pages.push(page);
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

// Optional English-only screening export. Attach an identity consumer to
// the unpruned readout. Relevance labels enter only after HTTP has returned.
let captured: RerankCandidate[] = [];
let exportDataset: string;
let studyCalls = 0;
let pendingStudy: ((q: EvalQuestion, direction: DatasetSpec["direction"]) => void) | undefined;

function studyLabels(
  statements: string[],
  question: EvalQuestion,
  direction: DatasetSpec["direction"],
) {
  const texts = statements.map(normalizeText);
  const evidence = question.golds
    .map(normalizeText)
    .filter(Boolean)
    .map((gold) =>
      texts.flatMap((text, i) =>
        text && (direction === "gold-in-candidate" ? text.includes(gold) : gold.includes(text))
          ? [i]
          : [],
      ),
    );
  return { questionId: question.id, evidence };
}
function captureRanking(plan: LivePlan): LivePlan {
  const graph = plan.rerankGraph;
  RERANK_COMPUTE_REGISTRY.register(
    "capture_response",
    (inputs, context) => {
      const { candidates } = context;
      if (values["response-bank"]) {
        // A request can run supplemental searches. Audit the initial pool once.
        if (values["readout-study"] && ++studyCalls > 1) return inputs.default;
        const matrix = extractConvergedFeatureMatrix(context);
        const anchor = scoreConvergedCandidates(matrix, 0);
        const full = scoreConvergedCandidates(matrix);
        const rows = candidates.map((_, i) => [
          ...matrix.data.subarray(i * matrix.numFeatures, (i + 1) * matrix.numFeatures),
          anchor[i]!,
          full[i]! - anchor[i]!,
          full[i]!,
        ]);
        const path = values["response-bank"];
        const write = (study?: object) =>
          appendFileSync(
            path,
            JSON.stringify({
              dataset: exportDataset,
              names: [...matrix.featureNames, "anchor", "mlpResidual", "full"],
              rows,
              study,
            }) + "\n",
          );
        if (values["readout-study"]) {
          assert(!pendingStudy);
          const substitute = (target: string, source: string) => {
            const data = matrix.data.slice();
            const a = matrix.featureNames.indexOf(target),
              b = matrix.featureNames.indexOf(source);
            assert(a >= 0 && b >= 0);
            for (let i = 0; i < data.length; i += matrix.numFeatures) data[i + a] = data[i + b]!;
            return Array.from(scoreConvergedCandidates({ ...matrix, data }));
          };
          const no3 = substitute("offset3", "offset4"),
            no4 = substitute("offset4", "offset3");
          pendingStudy = (q, direction) =>
            write({
              ...studyLabels(
                candidates.map((c) => c.statement),
                q,
                direction,
              ),
              no3,
              no4,
              studyCalls,
            });
        } else write();
        return inputs.default;
      }
      const byId = new Map(candidates.map((c) => [c.id, c]));
      captured = (inputs.default as ScoredRanking).scores.map(({ id, score }) => ({
        ...byId.get(id)!,
        combinedScore: score,
      }));
      return inputs.default;
    },
    { effect: "opaque" },
  );
  return {
    ...plan,
    rerankGraph: {
      ...graph,
      id: "capture-full",
      nodes: [...graph.nodes, { id: "capture", op: "capture_response" }],
      edges: [...graph.edges, { from: graph.output!, to: "capture" }],
      output: "capture",
    },
  };
}

function exportResponses(
  path: string,
  eligible: MemorySearchResult[],
  question: EvalQuestion,
  direction: DatasetSpec["direction"],
) {
  const byId = new Map(eligible.map((r) => [r.memory.id, r]));
  const g = scoreQuestion(
    {
      ...question,
      candidates: captured.map((d) => {
        const row = byId.get(d.id);
        return row ? matchParts(row) : [d.statement];
      }),
    },
    direction,
  ).rankedGoldRanks;
  const d = captured.map((r) => [
    r.id,
    r.combinedScore,
    r.bm25 ?? 0,
    r.vectorScore ?? 0,
    r.sessionId,
    r.turnOrdinal,
    r.statement,
  ]);
  appendFileSync(
    path,
    JSON.stringify({
      dataset: exportDataset,
      id: question.id,
      query: question.query,
      user: question.userId,
      g,
      d,
    }) + "\n",
  );
  captured = [];
}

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
    if (values["feedback-bank"])
      exportResponses(values["feedback-bank"], eligible, question, direction);
    const ranks = scoreQuestion(
      { ...question, candidates: eligible.map(parts ?? matchParts) },
      direction,
    );
    const response = new Map(
      pages.flatMap((page) => page.candidates.map((c) => [c.entity.value.id, c] as const)),
    );
    const matched = (key: "recordScore" | "bm25") => {
      const rows = eligible.filter((r) => (response.get(r.memory.id)?.[key] ?? 0) > 0);
      rows.sort((a, b) => response.get(b.memory.id)![key] - response.get(a.memory.id)![key]);
      return scoreQuestion({ ...question, candidates: rows.map(parts ?? matchParts) }, direction)
        .rankedGoldRanks;
    };
    return {
      ...(values["feedback-audit"]
        ? { denseRanks: matched("recordScore"), lexicalRanks: matched("bm25") }
        : {}),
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
    // Fixture activation needs the request-scoped writer. Production HTTP
    // uses a pooled, transaction-pinned reader after migration.
    if (values["pinned-read"] && namespace === LOCAL_MEMORY_NAMESPACE) {
      const migration = new AuditedBackend(copied, namespace, true);
      try {
        migration.activateSnapshot();
      } finally {
        await migration.close();
      }
    }
    const backend = new AuditedBackend(copied, namespace, !values["pinned-read"]);
    try {
      if (!values["pinned-read"] && namespace === LOCAL_MEMORY_NAMESPACE)
        backend.activateSnapshot();
      await run(backend);
    } finally {
      await httpHarnesses.get(backend)?.close();
      await backend.close();
    }
  } finally {
    removeTempDirectory(directory);
  }
}
class FixtureEngine extends MemoryEngine {
  fixtureOptions?: MemoryQueryOptions;
  lastResults: MemorySearchResult[] = [];

  override async search(...[text, options, semantic]: Parameters<MemoryEngine["search"]>) {
    const result = await super.search(text, { ...options, ...this.fixtureOptions }, semantic);
    this.lastResults = result.results;
    return result;
  }
}

function createEngines(
  backend: SqliteMemoryBackend,
  plans: readonly LivePlan[],
  clock: () => string = () => EVAL_NOW,
) {
  return plans.map((plan) => new FixtureEngine(backend, clock, plan));
}

async function createHttpHarness(backend: AuditedBackend) {
  let service: HttpMemoryService;
  const config: LocalMemoryHttpConfig = {
    host: "127.0.0.1",
    port: 0,
    databasePath: "",
    defaultTopK: httpK,
    maxRequestBytes: 65536,
    searchMaxCharacters: studyBudget,
    presentationOrder: "relevance",
  };
  const server = createLocalMemoryHttpServer(config, {
    withBackend: async (_namespace, use) => use(backend, service),
  });
  const endpoint = "http://127.0.0.1:" + (await listenFetchLoopback(server)) + "/search";
  return {
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
    async search(
      engine: FixtureEngine,
      plan: LivePlan,
      question: EvalQuestion,
      indexId: string,
      vector: number[],
      options?: MemoryQueryOptions,
    ) {
      engine.fixtureOptions = options;
      config.searchLengthExponent = plan.lengthExponent ?? 0;
      config.searchBudgetAdmission = plan.budgetAdmission;
      config.focusSearchPreview = !values["prefix-preview"] && plan.id !== "http-prefix";
      service = new HttpMemoryService(
        engine,
        {
          indexId,
          model: indexId,
          profile: "fixture",
          embed: noRemote,
          embedQueries: async () => [vector],
          embedDocuments: noRemote,
        },
        { allowBackfill: false },
      );
      const started = performance.now();
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          user_id: question.userId,
          query: question.query,
          top_k: httpK,
          ...(options?.now ? { now: options.now } : {}),
        }),
      });
      assert.equal(response.status, 200, response.ok ? undefined : await response.text());
      const payload = (await response.json()) as {
        rendered: string;
        data: { kind: string; id: string; preview: string }[];
      };
      const elapsed = performance.now() - started;
      const previews = new Map(
        payload.data.filter((r) => r.kind === "search_candidate").map((r) => [r.id, r.preview]),
      );
      const bodyChars = [...previews.values()].reduce((n, t) => n + t.length, 0);
      assert(
        (plan.budgetAdmission === "body" ? bodyChars : payload.rendered.length) <= studyBudget!,
      );
      const byId = new Map(engine.lastResults.map((row) => [row.memory.id, row]));
      const results = payload.data
        .filter(({ kind }) => kind === "search_candidate")
        .map(({ id }) => {
          const candidate = byId.get(id);
          assert(candidate, id);
          return candidate;
        });
      return { results, elapsed, chars: payload.rendered.length, previews, bodyChars };
    },
  };
}
const httpHarnesses = new WeakMap<AuditedBackend, Awaited<ReturnType<typeof createHttpHarness>>>();

const channelGeometry: {
  readonly questionId: string;
  readonly candidates: number;
  readonly names: readonly string[];
  readonly correlation: readonly number[][];
  readonly termGeometry?: Readonly<Record<string, number[][]>>;
  readonly indexedBlocks?: Readonly<Record<string, { width: number; correlation: number[][] }>>;
}[] = [];

function normalizedCorrelation(columns: readonly Float64Array[]): number[][] {
  const z = columns.map(standardizeResponse);
  return z.map((x) =>
    z.map((y) => x.reduce((sum, value, i) => sum + value * y[i]!, 0) / Math.max(1, x.length)),
  );
}

function matchGeometry(
  context: Parameters<typeof matchStudyOperators.match_frequency>[1],
): Readonly<Record<string, number[][]>> {
  const frame = matchStudyOperators.match_frequency({}, context, {});
  const specs = {
    raw: {},
    saturationThenTurn: { address: "turn", transform: "saturated" },
    turnThenSaturation: { address: "turn", transform: "saturated", propagateFirst: true },
  };
  return Object.fromEntries(
    Object.entries(specs).map(([name, params]) => {
      const { lexical } = matchStudyOperators.match_response(
        { default: frame },
        context,
        params,
      ) as {
        readonly lexical: readonly MatchColumn[];
      };
      return [name, normalizedCorrelation(lexical.map(({ values }) => values))];
    }),
  );
}

function indexedGeometry(context: Parameters<typeof matchStudyOperators.match_frequency>[1]) {
  const terms = new Set(context.candidates.flatMap(({ matchedTerms }) => matchedTerms ?? []));
  const raw = Array.from(terms, (term) =>
    Float64Array.from(context.candidates, ({ matchedTerms }) =>
      Number(matchedTerms?.includes(term)),
    ),
  );
  const specs = {
    turn: { address: "turn" },
    relation: { address: "relation" },
    jointAddress: { address: "turn-relation" },
    jensen: { address: "turn", jensen: true },
  };
  const blocks = Object.entries(specs).map(([key, params]) => {
    const { lexical } = matchStudyOperators.match_response({}, context, {
      ...params,
      matcher: "indexed",
    }) as { readonly lexical: readonly MatchColumn[] };
    return [key, lexical.map(({ values }) => values)] as const;
  });
  return Object.fromEntries(
    [
      ["raw", raw] as const,
      ...blocks,
      ["joint", [...raw, ...blocks.flatMap(([, columns]) => columns)]] as const,
    ].map(([key, columns]) => [
      key,
      { width: columns.length, correlation: normalizedCorrelation(columns) },
    ]),
  );
}

function collectGeometry(
  page: MemoryHybridPage,
  question: EvalQuestion,
  options: MemoryQueryOptions = {},
) {
  const rows = page.candidates.flatMap(
    ({
      entity: { value: memory },
      sourceSessionId,
      turnOrdinal,
      bm25,
      recordScore,
      matchedTerms,
    }) =>
      searchableMemory(memory, options, options.now ?? EVAL_NOW) &&
      inEventWindow(memory, options) &&
      memory.tier <= (options.maxTier ?? 3)
        ? [
            toRerankCandidateFromRecord(memory, 0, {
              sessionId: memory.sourceSessionId ?? memory.sessionId ?? sourceSessionId,
              turnOrdinal,
              bm25,
              vectorScore: recordScore,
              matchedTerms,
            }),
          ]
        : [],
  );
  const base = [
    Float64Array.from(rows, ({ bm25 }) => bm25 ?? 0),
    Float64Array.from(rows, ({ vectorScore }) => vectorScore ?? 0),
  ];
  const columns = [...base, ...offsetResponseColumns(rows, base[0], base[1])];
  const full = channelPropertyOperator(
    { default: columns },
    { candidates: rows, queryText: question.query },
    { mask: 3 },
  ) as Float64Array[];
  const names = [
    "bm25",
    "dense",
    ...columns.slice(2).map((_, i) => "offset." + i),
    ...(full.length > columns.length + 1 ? ["eventYear"] : []),
    "relatedDense",
  ];
  channelGeometry.push({
    questionId: question.id,
    candidates: rows.length,
    names,
    correlation: normalizedCorrelation(full),
    ...(values["match-study"]
      ? { termGeometry: matchGeometry({ candidates: rows, queryText: question.query }) }
      : {}),
    ...(page.independentMatch
      ? { indexedBlocks: indexedGeometry({ candidates: rows, queryText: question.query }) }
      : {}),
  });
}

interface HttpEvaluation {
  backend: AuditedBackend;
  engine: FixtureEngine;
  plan: LivePlan;
  question: EvalQuestion;
  indexId: string;
  vector: number[];
  direction: DatasetSpec["direction"];
  options?: MemoryQueryOptions;
  parts?: MatchParts;
}

async function evaluateHttp({
  backend,
  engine,
  plan,
  question,
  indexId,
  vector,
  direction,
  options,
  parts,
}: HttpEvaluation) {
  let harness = httpHarnesses.get(backend);
  if (!harness) {
    harness = await createHttpHarness(backend);
    httpHarnesses.set(backend, harness);
  }
  const timings = values.profile ? new Map<string, number>() : undefined;
  const counts: Record<string, number> = {};
  const fixtureOptions: MemoryQueryOptions = {
    ...options,
    ...(timings
      ? {
          evaluationTrace: Object.assign(
            (phase: string, ms: number) => {
              counts["calls." + phase] = (counts["calls." + phase] ?? 0) + 1;
              timings.set(phase, (timings.get(phase) ?? 0) + ms);
            },
            {
              count: (key: string, value: number) => {
                counts[key] = (counts[key] ?? 0) + value;
              },
            },
          ),
        }
      : {}),
  };
  const { results, elapsed, chars, previews, bodyChars } = await harness.search(
    engine,
    plan,
    question,
    indexId,
    vector,
    fixtureOptions,
  );
  if (values["readout-study"]) {
    assert(pendingStudy, "missing response capture");
    pendingStudy(question, direction);
    pendingStudy = undefined;
    studyCalls = 0;
  }
  if (values["second-evidence"] && trials.filter((t) => t.dataset === exportDataset).length < 16) {
    const trial = await secondEvidenceTrial(
      exportDataset,
      question,
      direction,
      vector,
      { previews, elapsed, chars, bodyChars },
      async (id) => {
        const view = await backend.openRead();
        try {
          const v = backend.vectorIndex.vectorsForIds(view, [id], indexId, vector.length).get(id);
          assert(v);
          return v;
        } finally {
          await backend.closeRead(view);
        }
      },
      (q) => harness.search(engine, plan, question, indexId, q, options),
    );
    if (trial) trials.push(trial);
  }
  counts.previewCharacters = bodyChars;
  const audit =
    values["candidate-audit"] && (!values["feedback-audit"] || plan.id === "http-baseline")
      ? await candidateAudit(backend, backend.pages, question, direction, parts, options)
      : undefined;
  return score(
    question,
    direction,
    results,
    elapsed,
    values["preview-audit"] ? (r) => [previews.get(r.memory.id)!] : parts,
    audit,
    timings,
    chars,
    timings ? counts : undefined,
    values["feedback-audit"]
      ? scoreQuestion(
          { ...question, candidates: engine.lastResults.map(parts ?? matchParts) },
          direction,
        ).rankedGoldRanks
      : undefined,
  );
}

function needsQueryVector(plan: LivePlan) {
  return !plan.searchGraph.nodes.some(
    ({ id, params }) =>
      id === "read" && (params?.channels === "bm25" || params?.channels === "match"),
  );
}

async function evaluate(
  backend: AuditedBackend,
  engines: readonly FixtureEngine[],
  plans: readonly LivePlan[],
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
    const timings = values.profile ? new Map<string, number>() : undefined;
    if (values["http-study"]) {
      const observed = await evaluateHttp({
        backend,
        engine: engines[arm]!,
        plan: plans[arm]!,
        question,
        indexId,
        vector,
        direction,
        options,
        parts,
      });
      rows[arm]!.push(observed);
      continue;
    }
    const started = performance.now();
    const page = await engines[arm]!.search(
      question.query,
      {
        ...options,
        limit: 100,
        ...(timings
          ? {
              evaluationTrace: (phase: string, ms: number) =>
                timings.set(phase, (timings.get(phase) ?? 0) + ms),
            }
          : {}),
      },
      !needsQueryVector(plans[arm]!) ? undefined : { mode: "hybrid", indexId, vector },
    );
    const elapsed = performance.now() - started;
    const snapshot = backend.pages[0];
    if (values.geometry && ["b", "index-turn"].includes(plans[arm]!.id) && snapshot)
      collectGeometry(snapshot, question, options);
    const audit = values["candidate-audit"]
      ? await candidateAudit(backend, backend.pages, question, direction, parts, options)
      : undefined;
    rows[arm]!.push(score(question, direction, page.results, elapsed, parts, audit, timings));
    ids[arm] = page.results.map(({ memory }) => memory.id);
  }
  if (!values["http-study"]) checkRankParity(plans, ids, question.id);
  else checkHttpParity(plans, rows, question.id);
}

function checkHttpParity(
  plans: readonly LivePlan[],
  rows: ReturnType<typeof score>[][],
  questionId: string,
) {
  const reference = rows[plans.findIndex((plan) => plan.id === "http-baseline")]?.at(-1);
  for (const id of ["http-bounded", "http-memo", "http-columns"]) {
    const bounded = rows[plans.findIndex((plan) => plan.id === id)]?.at(-1);
    if (!reference || !bounded) continue;
    assert.equal(bounded.rankedIdsDigest, reference.rankedIdsDigest, questionId);
    assert.equal(bounded.scoreDigest, reference.scoreDigest, questionId);
    assert.equal(bounded.returnedChars, reference.returnedChars, questionId);
  }
}

function checkRankParity(plans: readonly LivePlan[], ids: readonly string[][], questionId: string) {
  const baseline = plans.findIndex(({ id }) => id === "production");
  for (const id of ["eligible-scan", "deferred-nodes", "vocabulary", "packed-lexical"]) {
    const optimized = plans.findIndex((plan) => plan.id === id);
    if (baseline >= 0 && optimized >= 0)
      assert.deepEqual(ids[optimized], ids[baseline], id + " drift on " + questionId);
  }
  if (!values.operators && ids.length > 1)
    assert.deepEqual(ids[1], ids[0], "Shortlist graph drift on " + questionId);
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
async function runChinese(
  release: string,
  stores: string,
  vectorPath: string,
  sample: number | undefined,
  plans: readonly LivePlan[],
) {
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
    const questions = exams.filter(({ persona }) => persona === name);
    const queries = values.operators ? sampleEvenly(questions, sample) : questions.slice(0, sample);
    await withStore(join(stores, name + ".sqlite"), "bench22-" + name, async (backend) => {
      const indexId = "Qwen/Qwen3-Embedding-0.6B@e84bb38b824d";
      assert(backend.vectorIndex.has(indexId, 1024));
      // Snapshot validity and the event cutoff are independent. A fixed EN clock
      // can hide already-visible turns even when eventTimeTo is correct.
      let snapshotNow: string = EVAL_NOW;
      const engines = createEngines(backend, plans, () => snapshotNow);
      for (const [i, query] of queries.entries()) {
        if (!values["fixed-snapshot-clock"]) snapshotNow = new Date(query.now).toISOString();
        const cutoff = times.get(query.cutoff_turn);
        assert(cutoff && vectors[query.id]);
        await evaluate(
          backend,
          engines,
          plans,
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
    "exclude-sample": { type: "string" },
    dataset: { type: "string" },
    "shortlist-widths": { type: "string" },
    plan: { type: "string" },
    profile: { type: "boolean" },
    operators: { type: "boolean" },
    "bounded-v3": { type: "boolean" },
    "legacy-search": { type: "boolean" },
    strategy: { type: "string" },
    "screen-sample": { type: "string" },
    "promote-limit": { type: "string" },
    strengths: { type: "string" },
    generations: { type: "string" },
    "candidate-audit": { type: "boolean" },
    "channel-topologies": { type: "boolean" },
    "channel-b-study": { type: "boolean" },
    "match-study": { type: "boolean" },
    "http-k": { type: "string" },
    "http-study": { type: "boolean" },
    "standalone-match": { type: "boolean" },
    "standalone-id": { type: "string" },
    "b-search-id": { type: "string" },
    "queries-out": { type: "string" },
    "prefix-preview": { type: "boolean" },
    "preview-audit": { type: "boolean" },
    "feedback-audit": { type: "boolean" },
    "pinned-read": { type: "boolean" },
    "fixed-snapshot-clock": { type: "boolean" },
    "second-evidence": { type: "string" },
    "feedback-bank": { type: "string" },
    "response-bank": { type: "string" },
    "readout-study": { type: "boolean" },
    "readout-models": { type: "string" },
    "audit-members": { type: "boolean" },
    geometry: { type: "boolean" },
    budget: { type: "string" },
    "chinese-release": { type: "string" },
    "chinese-stores": { type: "string" },
    "chinese-vectors": { type: "string" },
  },
});
assert(values.out);
const httpK = Number(values["http-k"] ?? 100);
assert(Number.isInteger(httpK) && httpK >= 20 && httpK <= 100);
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

const baseline = CONSERVATIVE_SMOOTH_KSENSITIVE_RERANK_GRAPH;
const useRecipe = (id: string, search: string, rerankGraph = baseline) => ({
  id,
  searchGraph: NMG_NAMED_RECIPES[search]!,
  rerankGraph,
});
const strengths = [...new Set(values.strengths?.split(",").map(Number) ?? [0.15, 0.25])];
assert(strengths.every((x) => Number.isFinite(x) && x >= 0));
const topologyKeys = ["a", "b", "c", "d"] as const;

function topologyExecution(topology: ChannelTopology, budget?: number, exponent = 0.5) {
  return createUnifiedSearchGraph("snapshot", undefined, {
    deferredNodes: true,
    ...(budget ? { characterBudget: budget, lengthExponent: exponent } : {}),
    ...(budget && topology === "d"
      ? { setObjective: "expected-coverage", budgetPenalty: 0.5, budgetBackfill: true }
      : {}),
  });
}

const studyBudget = values.budget === undefined ? undefined : Number(values.budget);
assert(studyBudget === undefined || budgets.some((item) => item === studyBudget));

type BGraphOptions = NonNullable<Parameters<typeof createChannelTopologyGraph>[2]>;
const studyVariants: Record<string, BGraphOptions> = {
  "b-bidir": { anchoredRay: { prior: "anchor", gain: 0.1 } },
  "b-f0-ray": { anchoredRay: { prior: "f0", gain: 0.1 } },
  "b-properties": { propertyMask: 3 },
  "b-time": { propertyMask: 1 },
  "b-relations": { propertyMask: 2 },
  "b-basis": { columnLimit: 6 },
  "b-no-rank": { useRankNorm: false },
  "b-profile-mix": { profileMix: true },
};

function studyBPlan(
  id: string,
  options: BGraphOptions,
  budget = studyBudget,
  density = 0.5,
  set = false,
): LivePlan {
  return {
    id,
    searchGraph: topologyExecution(set ? "d" : "b", budget, density),
    rerankGraph: createChannelTopologyGraph(id, "b", options),
  };
}

function replaySearchedBPlan(id: string): LivePlan {
  const parts = id.split("/");
  assert(parts.length === 9 && parts[0] === "b-search", "Expected a canonical B search ID");
  const [properties, width, strength, rank] = parts.slice(1, 5).map(Number);
  const [gain, density, set] = parts.slice(6).map(Number);
  assert([properties, width, strength, rank, gain, density, set].every(Number.isFinite));
  const plan = searchedBPlan({
    properties: properties!,
    width: width!,
    strength: strength!,
    rank: rank!,
    prior: parts[5] === "f0" ? 1 : 0,
    gain: gain!,
    density: density!,
    set: set!,
  });
  assert.equal(plan.id, id, "Use a canonical ID printed by the B study");
  return plan;
}

const studyPlans: LivePlan[] = [
  ...(values["b-search-id"] ? [replaySearchedBPlan(values["b-search-id"])] : []),
  {
    id: "packed",
    searchGraph: topologyExecution("b", studyBudget),
    rerankGraph: NMG_NAMED_RECIPES["smooth-packed-lexical-v1"]!,
  },
  ...(["bm25", "embedding", "channel-fusion"] as const).map((mode) => ({
    id: mode,
    searchGraph: createUnifiedSearchGraph("snapshot", undefined, {
      channels: mode === "channel-fusion" ? undefined : mode,
      rawScores: true,
      characterBudget: studyBudget,
      lengthExponent: 0.5,
    }),
    rerankGraph: baseline,
  })),
  ...(["a", "b"] as const).map((topology) => ({
    id: topology,
    searchGraph: topologyExecution(topology, studyBudget),
    rerankGraph: NMG_NAMED_RECIPES[`channel-topology-${topology}-v1`]!,
  })),
  ...Object.entries(studyVariants).map(([id, options]) => studyBPlan(id, options)),
  ...(studyBudget ? [studyBPlan("b-expected", {}, studyBudget, 0.5, true)] : []),
];
const matchVariants: Record<string, MatchStudyOptions> = {
  "exact-bm25-control": { exactControl: true },
  "literal-tidf": { matcher: "literal" },
  "literal-offset-tidf": { matcher: "literal", address: "turn" },
  "raw-tidf": {},
  "raw-offset-tidf": { address: "turn" },
  "norm-offset-tidf": { transform: "normalized", address: "turn" },
  "sat-offset-tidf": { transform: "saturated", address: "turn" },
  "offset-sat-tidf": { transform: "saturated", address: "turn", propagateFirst: true },
  "sat-tidf": { transform: "saturated" },
  "sat-term-idf": { transform: "saturated", idf: "term" },
  "sat-no-idf": { transform: "saturated", idf: "none" },
  "multi-offset-tidf": {
    transform: "saturated",
    address: "turn-relation",
    multi: true,
    unique: true,
  },
};
function matchPlan(id: string, options: MatchStudyOptions): LivePlan {
  return {
    id,
    searchGraph: topologyExecution("b", studyBudget),
    rerankGraph: createMatchStudyGraph(id, options),
  };
}
function standalonePlan(id: string, options: MatchStudyOptions): LivePlan {
  const dense = options.dense === true || options.multi === true;
  return {
    id,
    searchGraph: createUnifiedSearchGraph("snapshot", undefined, {
      deferredNodes: true,
      channels: dense ? "match-dense" : "match",
      termPostings: options.matcher === "indexed",
      ...(studyBudget ? { characterBudget: studyBudget, lengthExponent: 0.5 } : {}),
    }),
    rerankGraph: createMatchStudyGraph(id, { ...options, standalone: true }),
  };
}

const standaloneVariants: Record<string, MatchStudyOptions> = {
  "index-match": { matcher: "indexed", unique: true },
  "index-count": { matcher: "indexed", unique: true, idf: "none" },
  "index-turn": { matcher: "indexed", unique: true, address: "turn" },
  "index-jensen": { matcher: "indexed", unique: true, address: "turn", jensen: true },
  "index-dense": { matcher: "indexed", unique: true, dense: true },
  "index-dense-turn": { matcher: "indexed", unique: true, dense: true, address: "turn" },
  "index-properties": { matcher: "indexed", unique: true, multi: true, address: "turn-relation" },
  "literal-only": { matcher: "literal", unique: true },
  "binary-only": { matcher: "binary", unique: true },
  "frequency-only": { matcher: "frequency", unique: true },
  "frequency-saturation": { matcher: "frequency", unique: true, transform: "saturated" },
  "frequency-jensen": { matcher: "frequency", unique: true, address: "turn", jensen: true },
  "frequency-dense": { matcher: "frequency", unique: true, dense: true },
};
const matchTransforms = ["raw", "normalized", "saturated"] as const;
const matchAddresses = ["none", "turn", "relation", "turn-relation"] as const;
const matchIdfs = ["none", "term", "tensor"] as const;
const standaloneMatchers = ["indexed", "literal", "binary", "frequency"] as const;

function replayStandalonePlan(id: string): LivePlan {
  const [prefix, matcher, address, idf, transform, before, jensen, source] = id.split("/");
  assert.equal(prefix, "standalone", "Expected a canonical standalone search ID");
  const plan = searchedStandalonePlan({
    matcher: standaloneMatchers.findIndex((value) => value === matcher),
    address: matchAddresses.findIndex((value) => value === address),
    idf: matchIdfs.findIndex((value) => value === idf),
    transform: matchTransforms.findIndex((value) => value === transform),
    order: jensen === "1" ? 2 : Number(before),
    source: Number(source),
  });
  assert.equal(plan.id, id, "Use a canonical ID printed by the standalone search");
  return plan;
}

const standalonePlans = [
  ...(values["standalone-id"] ? [replayStandalonePlan(values["standalone-id"])] : []),
  ...studyPlans.filter(({ id }) =>
    ["packed", "b", "b-no-rank", "bm25", "embedding", "channel-fusion"].includes(id),
  ),
  ...Object.entries(standaloneVariants).map(([id, options]) => standalonePlan(id, options)),
];

const matchPlans = [
  ...studyPlans.filter(({ id }) => ["packed", "b", "b-no-rank"].includes(id)),
  ...Object.entries(matchVariants).map(([id, options]) => matchPlan(id, options)),
];

const topologyPlans: LivePlan[] = [
  {
    id: "topology-c-pool",
    searchGraph: topologyExecution("c"),
    rerankGraph: createChannelTopologyGraph("channel-topology-c-pool", "c", {
      refineDirection: false,
    }),
  },
  useRecipe(
    "packed-deferred",
    "unified-snapshot-deferred-v1",
    NMG_NAMED_RECIPES["smooth-packed-lexical-v1"]!,
  ),
  useRecipe(
    "channel-residual",
    "unified-snapshot-deferred-v1",
    NMG_NAMED_RECIPES["channel-residual-readout-v1"]!,
  ),
  useRecipe(
    "topology-c-mix",
    "unified-snapshot-deferred-v1",
    NMG_NAMED_RECIPES["channel-topology-c-mix-v1"]!,
  ),
  ...[undefined, ...budgets].flatMap((budget) =>
    topologyKeys.map((topology) => ({
      id: "topology-" + topology + (budget ? "-" + budget : ""),
      searchGraph: topologyExecution(topology, budget),
      rerankGraph: NMG_NAMED_RECIPES[`channel-topology-${topology}-v1`]!,
    })),
  ),
  ...budgets.map((budget) => ({
    id: "packed-" + budget,
    searchGraph: topologyExecution("a", budget),
    rerankGraph: NMG_NAMED_RECIPES["smooth-packed-lexical-v1"]!,
  })),
];

const operatorPlans = [
  ...[undefined, ...budgets].map((budget) =>
    useRecipe(
      budget ? `converged-${budget}` : "converged",
      budget ? `unified-converged-${budget}-v1` : "unified-search-converged-v1",
      NMG_NAMED_RECIPES["converged-retrieval-v1"]!,
    ),
  ),
  {
    id: "b",
    searchGraph: topologyExecution("b"),
    rerankGraph: NMG_NAMED_RECIPES["channel-topology-b-v1"]!,
  },
  {
    id: "b-literal",
    searchGraph: topologyExecution("b"),
    rerankGraph: createMatchStudyGraph("b-literal", { matcher: "literal" }),
  },
  useRecipe("bm25", "unified-bm25-v1"),
  useRecipe("embedding", "unified-embedding-v1"),
  useRecipe("channel-fusion", "unified-channel-fusion-v1"),
  useRecipe(
    "packed-deferred",
    "unified-snapshot-deferred-v1",
    NMG_NAMED_RECIPES["smooth-packed-lexical-v1"]!,
  ),
  useRecipe(
    "channel-anchor",
    "unified-snapshot-deferred-v1",
    createChannelResponseGraph("channel-anchor", [], 0),
  ),
  ...(["offset", "rank-norm", "tensor-idf"] as const).map((name) =>
    useRecipe(
      `channel-${name}`,
      "unified-snapshot-deferred-v1",
      createChannelResponseGraph(`channel-${name}`, [name], 0.15),
    ),
  ),
  useRecipe(
    "channel-residual",
    "unified-snapshot-deferred-v1",
    NMG_NAMED_RECIPES["channel-residual-readout-v1"]!,
  ),
  ...budgets.map((budget) => ({
    id: `channel-length-${budget}`,
    searchGraph: createUnifiedSearchGraph("snapshot", undefined, {
      deferredNodes: true,
      characterBudget: budget,
      lengthExponent: 0.75,
    }),
    rerankGraph: NMG_NAMED_RECIPES["channel-residual-readout-v1"]!,
  })),
  useRecipe("lexical-math", "unified-lexical-math-v1"),
  useRecipe("production", "unified-search-snapshot-v1"),
  useRecipe(
    "packed-lexical",
    "unified-search-snapshot-v1",
    NMG_NAMED_RECIPES["smooth-packed-lexical-v1"]!,
  ),
  {
    id: "eligible-scan",
    searchGraph: createUnifiedSearchGraph("snapshot", undefined, { vectorRead: "eligible-scan" }),
    rerankGraph: baseline,
  },
  useRecipe("deferred-nodes", "unified-snapshot-deferred-v1"),
  useRecipe("vocabulary", "unified-snapshot-vocabulary-v1"),
  useRecipe("mean-curve", "unified-search-snapshot-v1", STATIC_MEAN_CURVE_RERANK_GRAPH),
  useRecipe(
    "grouped-tidf",
    "unified-search-snapshot-v1",
    NMG_NAMED_RECIPES["grouped-tidf-readout-v1"]!,
  ),
  ...["profile-mix", "grouped-rank", "source-offset"].map((name) =>
    useRecipe(name, "unified-search-snapshot-v1", NMG_NAMED_RECIPES[name + "-readout-v1"]!),
  ),
  ...strengths.flatMap((strength) =>
    ([undefined, "mean-curve"] as const).map((selection) => {
      const id = `combined-${selection ?? "position"}-${strength}`;
      return useRecipe(
        id,
        "unified-search-snapshot-v1",
        createResidualRetrievalGraph(
          id,
          ["profile-mix", "grouped-rank", "source-offset"],
          strength,
          selection,
        ),
      );
    }),
  ),
  ...budgets.map((budget) =>
    useRecipe(
      `length-${budget}`,
      `unified-length-${budget}-v1`,
      NMG_NAMED_RECIPES["compact-residual-readout-v1"]!,
    ),
  ),
  ...budgets.map((budget) =>
    useRecipe(
      `expected-coverage-${budget}`,
      `unified-expected-coverage-${budget}-v1`,
      NMG_NAMED_RECIPES["compact-residual-readout-v1"]!,
    ),
  ),
];
const httpPlans: LivePlan[] = [
  ["http-anchor", "converged-anchor-v1", 0, "body"],
  ["http-anchor-triple", "joint-anchor-v1", 0, "body"],
  ["http-body-columns", "converged-columns-v1", 0, "body"],
  ["http-memo", "converged-bounded-v1", 0, "rendered", "unified-row-memo-v1"],
  ["http-prefix", "converged-retrieval-v1", 0],
  ["http-body-cached", "converged-retrieval-v1", 0, "body", "unified-cached-exact-v1"],
  ["http-body-cached-bounded", "evidence-bounded-v1", 0, "body", "unified-cached-exact-v1"],
  ["http-body", "converged-retrieval-v1", 0, "body"],
  ["http-body-full", "feedback-control", 0, "body"],
  ["http-default-v2", "converged-bidir-cross-v2", 0, "body"],
  ["http-marginal", "converged-bidir-cross-v1", 0, "body"],
  ["http-body-bounded", "evidence-bounded-v1", 0, "body"],
  ["http-body-feedback", "evidence-feedback-v1", 0, "body"],
  ["http-body-raw", "evidence-raw-v1", 0, "body"],
  ["http-feedback", "evidence-feedback-v1", 0],
  ["http-feedback-light", "evidence-light-v1", 0],
  ["http-feedback-raw", "evidence-raw-v1", 0],
  ["http-columns", "converged-columns-v1", 0],
  ["http-bounded", "converged-bounded-v1", 0],
  ["http-floor", "converged-floor-v1", 0],
  ["http-baseline", "converged-retrieval-v1", 0],
  ["http-density", "converged-retrieval-v1", 0.75],
  ["http-engine-density", "converged-retrieval-v1", 0.75, "statement"],
  ["http-density-half", "converged-retrieval-v1", 0.5],
  ["http-rrf", "converged-rrf-v1", 0],
  ["http-rrf-density", "converged-rrf-v1", 0.75],
  ["http-topology-b", "channel-topology-b-v1", 0],
  ["http-topology-b-density", "channel-topology-b-v1", 0.75],
  ["http-bidir", "channel-topology-b-bidir-v1", 0],
  ["http-bidir-density", "channel-topology-b-bidir-v1", 0.75],
  ["http-ppr", "converged-ppr-v1", 0],
  ["http-polynomial", "converged-polynomial-v1", 0],
  ["http-rrf-residual", "rrf-residual-v1", 0],
  ["http-ppr-after", "ppr-after-v1", 0],
  ["http-ppr-session", "ppr-session-v1", 0],
  ["http-ppr-day", "ppr-day-v1", 0],
  ["http-ppr-reference", "ppr-reference-v1", 0],
  ["http-ppr-multi", "ppr-multi-v1", 0],
  ["http-ppr-offset", "ppr-offset-v1", 0],
  ["http-ppr-anchor", "ppr-anchor-v1", 0],
  ["http-match-ppr", "match-ppr-v1", 0],
  ["http-match-heat", "match-heat-v1", 0],
  ["http-offset-heat", "offset-heat-v1", 0],
  ["http-entropy", "entropy-v1", 0],
  ["http-final-heat", "final-heat-v1", 0],
  ["http-structure-router", "structure-router-v1", 0],
  ["http-late-turn", "late-turn-v1", 0],
  ["http-late-relation", "late-relation-v1", 0],
  ["http-late-project", "late-project-v1", 0],
  ["http-adaptive", "adaptive-fusion-v1", 0],
  ["http-adaptive-offset", "adaptive-offset-v1", 0],
  ["http-adaptive-polynomial", "adaptive-polynomial-v1", 0],
  ["http-mmr", "converged-bounded-v1", 0.75, "statement", "unified-search-mmr-v1"],
  ["http-needs-coverage", "late-needs-v1", 0.75, "statement", "unified-search-coverage-v1"],
  ["http-needs-mmr", "late-needs-v1", 0.75, "statement", "unified-search-mmr-v1"],
  ["http-needs", "late-needs-v1", 0],
  ["http-coverage", "converged-retrieval-v1", 0.75, "statement", "unified-search-coverage-v1"],
  [
    "http-polynomial-coverage",
    "converged-polynomial-v1",
    0.75,
    "statement",
    "unified-search-coverage-v1",
  ],
].map(([id, ranker, exponent, admission, searchGraph]) => ({
  id: String(id),
  searchGraph: NMG_NAMED_RECIPES[String(searchGraph ?? "unified-search-converged-v1")]!,
  rerankGraph:
    ranker === "feedback-control"
      ? createConvergedRerankGraph({ id: "feedback-control", feedback: true })
      : NMG_NAMED_RECIPES[String(ranker)]!,
  lengthExponent: Number(exponent),
  budgetAdmission:
    admission === "body" ? "body" : admission === "statement" ? "statement" : "rendered",
}));
assert(
  !values["http-study"] || (values.operators && studyBudget !== undefined && !values.generations),
  "HTTP study requires --operators and a single supported --budget",
);

for (const joint of ["turn", "session", "day", "mixed"] as const) {
  for (const mode of ["pair", "triple", "bridge"] as const) {
    const triple = mode === "triple",
      bridge = mode === "bridge";
    const id = (bridge ? "http-bridge-" : triple ? "http-triple-" : "http-joint-") + joint;
    httpPlans.push({
      id,
      searchGraph: NMG_NAMED_RECIPES["unified-search-converged-v1"]!,
      rerankGraph: createConvergedRerankGraph({
        id,
        joint: { relation: joint, mode },
        execution: "bounded",
      }),
      budgetAdmission: "body",
      lengthExponent: 0,
    });
  }
}
for (const useJoint of [false, true]) {
  const id = useJoint ? "http-base-triple" : "http-base";
  httpPlans.push({
    id,
    searchGraph: NMG_NAMED_RECIPES["unified-search-converged-v1"]!,
    rerankGraph: createConvergedRerankGraph({
      id,
      linear: "base",
      joint: useJoint ? { relation: "session", mode: "triple" } : undefined,
    }),
    budgetAdmission: "body",
    lengthExponent: 0,
  });
}
for (const weight of [0.15, 0.25, 0.35, 0.5] as const) {
  const id = `http-readout-triple-session-w${Math.round(weight * 100)}`;
  httpPlans.push({
    id,
    searchGraph: NMG_NAMED_RECIPES["unified-search-converged-v1"]!,
    rerankGraph: createConvergedRerankGraph({
      id,
      joint: { relation: "session", mode: "triple", placement: "readout", weight },
      execution: "bounded",
    }),
    budgetAdmission: "body",
    lengthExponent: 0,
  });
}
for (const [id, options] of [
  [
    "http-hg-gap",
    {
      joint: { relation: "session", mode: "gap_idf", placement: "readout", weight: 0.4 },
      execution: "bounded",
    },
  ],
  [
    "http-hg-bridge",
    {
      joint: { relation: "session", mode: "bipartite_bridge", placement: "readout", weight: 0.4 },
      execution: "bounded",
    },
  ],
  [
    "http-hg-gap-bridge",
    {
      joint: { relation: "session", mode: "gap_bridge", placement: "readout", weight: 0.5 },
      execution: "bounded",
    },
  ],
  ["http-hg-set", { setHypergraph: true, execution: "bounded" }],
  [
    "http-hg-set-clean",
    {
      setHypergraph: { qWeight: 0.2, bWeight: 0.15, sessPenalty: 0, lockTop: 1 },
      execution: "bounded",
    },
  ],
  [
    "http-hg-set-mild",
    {
      setHypergraph: { qWeight: 0.15, bWeight: 0.12, sessPenalty: 0, lockTop: 2 },
      execution: "bounded",
    },
  ],
  [
    "http-hg-set-bridge-only",
    {
      setHypergraph: { qWeight: 0, bWeight: 0.15, sessPenalty: 0, lockTop: 1 },
      execution: "bounded",
    },
  ],
  [
    "http-hg-bridge-set",
    {
      joint: { relation: "session", mode: "bipartite_bridge", placement: "readout", weight: 0.4 },
      setHypergraph: true,
      execution: "bounded",
    },
  ],
  [
    "http-sparse-k-l10-k6",
    { smoothHypergraph: { lambda: 1.0, onsetK: 6, tau: 2.5 }, execution: "bounded" },
  ],
  [
    "http-sparse-k-l15-k6",
    { smoothHypergraph: { lambda: 1.5, onsetK: 6, tau: 2.5 }, execution: "bounded" },
  ],
  [
    "http-sparse-k-l20-k8",
    { smoothHypergraph: { lambda: 2.0, onsetK: 8, tau: 3.0 }, execution: "bounded" },
  ],
  [
    "http-sparse-k-l15-k4",
    { smoothHypergraph: { lambda: 1.5, onsetK: 4, tau: 2.0 }, execution: "bounded" },
  ],
  [
    "http-sem-ortho-l15",
    {
      smoothHypergraph: { lambda: 1.5, onsetK: 4, tau: 2.0, mode: "semantic" },
      execution: "bounded",
    },
  ],
  [
    "http-sem-ortho-l25",
    {
      smoothHypergraph: { lambda: 2.5, onsetK: 4, tau: 2.0, mode: "semantic" },
      execution: "bounded",
    },
  ],
  [
    "http-sem-entity-l15",
    {
      smoothHypergraph: { lambda: 1.5, onsetK: 4, tau: 2.0, mode: "semantic_entity" },
      execution: "bounded",
    },
  ],
  [
    "http-sem-entity-l25",
    {
      smoothHypergraph: { lambda: 2.5, onsetK: 4, tau: 2.0, mode: "semantic_entity" },
      execution: "bounded",
    },
  ],
  [
    "http-kda-2step-l15",
    {
      smoothHypergraph: { lambda: 1.5, onsetK: 4, tau: 2.0, mode: "kda_2step" },
      execution: "bounded",
    },
  ],
  [
    "http-kda-ortho-l15",
    {
      smoothHypergraph: { lambda: 1.5, onsetK: 4, tau: 2.0, mode: "kda_ortho_2step" },
      execution: "bounded",
    },
  ],
  [
    "http-kda-ortho-l20",
    {
      smoothHypergraph: { lambda: 2.0, onsetK: 4, tau: 2.0, mode: "kda_ortho_2step" },
      execution: "bounded",
    },
  ],
  [
    "http-kda-tree-l12",
    {
      smoothHypergraph: { lambda: 1.2, onsetK: 5, tau: 2.0, mode: "kda_tree" },
      execution: "bounded",
    },
  ],
  [
    "http-kda-tree-l15",
    {
      smoothHypergraph: { lambda: 1.5, onsetK: 5, tau: 2.0, mode: "kda_tree" },
      execution: "bounded",
    },
  ],
  [
    "http-bidir-tail-l15",
    {
      smoothHypergraph: { lambda: 1.5, onsetK: 4, tau: 2.0, mode: "bidir_tail" },
      execution: "bounded",
    },
  ],
  [
    "http-bidir-tail-gated-l15",
    {
      smoothHypergraph: { lambda: 1.5, onsetK: 4, tau: 2.0, mode: "bidir_tail_gated" },
      execution: "bounded",
    },
  ],
  [
    "http-bidir-constrained-l15",
    {
      smoothHypergraph: { lambda: 1.5, onsetK: 4, tau: 2.0, mode: "bidir_tail_constrained" },
      execution: "bounded",
    },
  ],
  [
    "http-bidir-cross-l15",
    {
      smoothHypergraph: { lambda: 1.5, onsetK: 4, tau: 2.0, mode: "bidir_cross" },
      execution: "bounded",
    },
  ],
  [
    "http-bidir-cross-l12-k5",
    {
      smoothHypergraph: { lambda: 1.2, onsetK: 5, tau: 2.0, mode: "bidir_cross" },
      execution: "bounded",
    },
  ],
  [
    "http-bidir-cross-l15-k6",
    {
      smoothHypergraph: { lambda: 1.5, onsetK: 6, tau: 2.0, mode: "bidir_cross" },
      execution: "bounded",
    },
  ],
  [
    "http-marginal-u2",
    {
      smoothHypergraph: {
        lambda: 1.5,
        onsetK: 6,
        tau: 2,
        mode: "bidir_cross",
        selection: { sessionDecay: 0.04, unmetTailSlots: 2 },
      },
      execution: "bounded",
    },
  ],
  [
    "http-decay",
    {
      smoothHypergraph: {
        lambda: 1.5,
        onsetK: 6,
        tau: 2,
        mode: "bidir_cross",
        selection: { sessionDecay: 0.04 },
      },
      execution: "bounded",
    },
  ],
  [
    "http-decay-unmet",
    {
      smoothHypergraph: {
        lambda: 1.5,
        onsetK: 6,
        tau: 2,
        mode: "bidir_cross",
        selection: { sessionDecay: 0.04, unmetTailSlots: 1 },
      },
      execution: "bounded",
    },
  ],
  [
    "http-bidir-cross-l18-k6",
    {
      smoothHypergraph: { lambda: 1.8, onsetK: 6, tau: 2.0, mode: "bidir_cross" },
      execution: "bounded",
    },
  ],
  [
    "http-bidir-cross-margin-l15",
    {
      smoothHypergraph: { lambda: 1.5, onsetK: 5, tau: 2.0, mode: "bidir_cross_margin" },
      execution: "bounded",
    },
  ],
] as const) {
  httpPlans.push({
    id,
    searchGraph: NMG_NAMED_RECIPES["unified-search-converged-v1"]!,
    rerankGraph: createConvergedRerankGraph({ id, ...options }),
    budgetAdmission: "body",
    lengthExponent: 0,
  });
}
if (values["readout-models"]) {
  assert(values["http-study"] && !values["chinese-release"] && values.plan);
  for (const rerankGraph of competitionGraphs(values["readout-models"], () => exportDataset)) {
    httpPlans.push({
      id: rerankGraph.id,
      rerankGraph,
      searchGraph: NMG_NAMED_RECIPES["unified-search-converged-v1"]!,
      budgetAdmission: "body",
      lengthExponent: 0,
    });
  }
}
const selectedIds = values.plan?.split(",");
assert(
  !(
    values["channel-topologies"] ||
    values["channel-b-study"] ||
    values["match-study"] ||
    values["standalone-match"]
  ) || values.operators,
  "Channel studies require --operators",
);
const plans = (
  values["http-study"]
    ? httpPlans
    : values["standalone-match"]
      ? standalonePlans
      : values["match-study"]
        ? matchPlans
        : values["channel-b-study"]
          ? studyPlans
          : values["channel-topologies"]
            ? topologyPlans
            : values.operators
              ? operatorPlans
              : candidatePlans
).filter(({ id }) => !selectedIds || selectedIds.includes(id));
const trials: NonNullable<Awaited<ReturnType<typeof secondEvidenceTrial>>>[] = [];
if (values["second-evidence"]) {
  assert.equal(values.plan, "http-body");
  assert.equal(studyBudget, 4096);
  assert.equal(httpK, 20);
  assert(
    values["http-study"] &&
      values["preview-audit"] &&
      !values["chinese-release"] &&
      !values["candidate-audit"] &&
      !values["profile"],
  );
}
assert(plans.length, "Unknown plan " + values.plan);
if (values["readout-study"]) assert(values["response-bank"]);
if (values["response-bank"]) {
  assert(
    values["http-study"] &&
      !values["chinese-release"] &&
      !values["feedback-bank"] &&
      plans.length === 1 &&
      plans[0]!.id === "http-baseline",
    "Use --response-bank with --http-study --plan http-baseline on the English suites",
  );
  writeFileSync(values["response-bank"], "", { flag: "wx" });
  plans[0] = captureRanking(plans[0]!);
}
if (values["feedback-bank"]) {
  assert(
    values["candidate-audit"] &&
      values["http-study"] &&
      !values["chinese-release"] &&
      plans.length === 1 &&
      plans[0]!.id === "http-baseline",
    "Use --candidate-audit --http-study --plan http-baseline on the English suites",
  );
  writeFileSync(values["feedback-bank"], "", { flag: "wx" });
  plans[0] = captureRanking(plans[0]!);
}
const sample = values.sample === undefined ? undefined : Number(values.sample);
const excludeSample = Number(values["exclude-sample"] ?? 0);
assert(
  Number.isSafeInteger(excludeSample) &&
    excludeSample >= 0 &&
    (!excludeSample || !values["chinese-release"]),
);
assert(sample === undefined || (Number.isInteger(sample) && sample > 0));
assert(
  !values.geometry || (sample && plans.some(({ id }) => id === "b" || id === "index-turn")),
  "Geometry requires a bounded sample of B or indexed turn matches",
);
assert(!values.dataset || DATASET_NAMES.some((name) => name === values.dataset));
const root = values.root ? resolve(values.root) : undefined;
const release = values["chinese-release"];
assert(
  !release || !values["preview-audit"],
  "Chinese evidence uses turn IDs. Literal preview text cannot be compared with turn labels.",
);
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
async function evaluatePlans(
  activePlans: readonly LivePlan[],
  log: boolean,
  sampleOverride?: number,
) {
  const activeSample = sampleOverride ?? sample;
  const datasets: DatasetRun[] = [];
  if (release) {
    assert(values["chinese-stores"] && values["chinese-vectors"]);
    datasets.push(
      ...(await runChinese(
        release,
        values["chinese-stores"],
        values["chinese-vectors"],
        activeSample,
        activePlans,
      )),
    );
  }
  for (const name of DATASET_NAMES.filter(
    (name) => !release && (!values.dataset || name === values.dataset),
  )) {
    const dataset = loadDataset(name, {}, join(root!, "official/OmniMemEval/data"));
    const rows = await runDataset(root!, dataset, cache!, activeSample, activePlans);
    datasets.push({ name, sha256: dataset.sha256, rows });
    if (log) process.stdout.write(`${name} ${rows[0]!.length}\n`);
  }
  const arms = activePlans.map(({ id, searchGraph, rerankGraph, lengthExponent }, index) => {
    const corpora = Object.fromEntries(
      datasets.map(({ name, rows }) => [name, summarize(rows[index]!)]),
    );
    const micro = summarize(datasets.flatMap(({ rows }) => rows[index]!));
    const macro = summarizeMacro(Object.values(corpora));
    return {
      id,
      searchGraph: searchGraph.id,
      rerankGraph: rerankGraph.id,
      ...(lengthExponent !== undefined ? { lengthExponent } : {}),
      macroR20: macro.recallAt[20],
      macro,
      micro,
      corpora,
    };
  });
  return { datasets: datasets.map(({ name, sha256 }) => ({ name, sha256 })), arms, runs: datasets };
}

function writeQueryResults(runs: readonly DatasetRun[], path: string): void {
  writeJsonAtomic(resolve(path), {
    budget: studyBudget ?? null,
    arms: plans.map(({ id }) => id),
    corpora: Object.fromEntries(
      runs.map(({ name, rows }) => [
        name,
        rows.map((arm) =>
          arm.map((row) => [
            row.questionId,
            row.ranked.category,
            row.ranked.rankedGoldRanks,
            row.budgeted.map(({ rankedGoldRanks }) => rankedGoldRanks),
            row.ranked.durationMs,
            row.returnedChars,
            row.timings ? Object.fromEntries(row.timings) : null,
            ...(values["feedback-audit"]
              ? [row.engineRanks, row.audit?.denseRanks, row.audit?.lexicalRanks]
              : []),
            ...(values["audit-members"] ? [row.memberDigest, row.scoreDigest] : []),
            row.rankedIdsDigest,
          ]),
        ),
      ]),
    ),
    fields: [
      "questionId",
      "category",
      "goldRanks",
      "budgetGoldRanks",
      "latencyMs",
      "returnedChars",
      "phaseMs",
      ...(values["feedback-audit"] ? ["engineRanks", "denseRanks", "lexicalRanks"] : []),
      ...(values["audit-members"] ? ["memberDigest", "scoreDigest"] : []),
      "rankedIdsDigest",
    ],
  });
}

type MeasuredArm = Awaited<ReturnType<typeof evaluatePlans>>["arms"][number];

const objectives = [
  { name: "macroR20", value: (arm: MeasuredArm) => arm.macroR20 },
  { name: "budget16k", value: (arm: MeasuredArm) => arm.micro.budgets[16000]!.recall },
  { name: "negativeP95", value: (arm: MeasuredArm) => -arm.micro.latencyMs.p95 },
];

function graphForParameters(parameters: Readonly<Record<string, number>>): LivePlan {
  const residuals: readonly RetrievalResidual[] = [
    "profile-mix",
    "grouped-rank",
    "source-offset",
    "tensor-idf",
  ];
  const selected = residuals.filter((_, i) => (parameters.mask! & (1 << i)) !== 0);
  const lexical = parameters.lexical === 1;
  const extent = !lexical && parameters.shortlist === 1 ? "shortlist" : "snapshot";
  const selection = parameters.static === 1 ? "mean-curve" : undefined;
  const id = Object.values(parameters).join("/");
  const budget = parameters.pack === 1 ? { characterBudget: 16000, lengthExponent: 0.75 } : {};
  return {
    id,
    searchGraph: createUnifiedSearchGraph(
      extent,
      undefined,
      lexical ? { ...budget, channels: "bm25" } : budget,
    ),
    rerankGraph: createResidualRetrievalGraph(
      "search-" + id,
      selected,
      parameters.strength!,
      selection,
    ),
  };
}

function channelGraphForParameters(parameters: Readonly<Record<string, number>>): LivePlan {
  const topology = topologyKeys[parameters.topology!]!;
  const pooled = topology === "c" || topology === "d";
  const strength = pooled ? 0 : parameters.strength!;
  const rank = !pooled && parameters.rank === 1;
  const mix = pooled && parameters.mix === 1;
  const bidir = pooled && parameters.bidir === 1;
  const id = ["channel-search", topology, parameters.density, strength, +rank, +mix, +bidir].join(
    "/",
  );
  return {
    id,
    searchGraph: topologyExecution(topology, 16000, parameters.density!),
    rerankGraph: createChannelTopologyGraph(id, topology, {
      strength,
      profileMix: mix,
      useRankNorm: rank,
      refineDirection: bidir,
    }),
  };
}

function searchedBPlan(parameters: Readonly<Record<string, number>>): LivePlan {
  const gain = parameters.gain!;
  const prior = gain ? (parameters.prior === 1 ? "f0" : "anchor") : undefined;
  const propertyMask = parameters.properties!;
  const available = 10 + Number(Boolean(propertyMask & 1)) + Number(Boolean(propertyMask & 2));
  const columnLimit = parameters.width! >= available ? 0 : parameters.width!;
  const strength = parameters.strength!;
  const rank = parameters.rank === 1;
  const density = parameters.density!;
  const set = parameters.set === 1;
  const id = [
    "b-search",
    propertyMask,
    columnLimit,
    strength,
    +rank,
    prior ?? "-",
    gain,
    density,
    +set,
  ].join("/");
  return studyBPlan(
    id,
    {
      propertyMask,
      columnLimit,
      strength,
      useRankNorm: rank,
      ...(prior ? { anchoredRay: { prior, gain } } : {}),
    },
    studyBudget ?? 16000,
    density,
    set,
  );
}

const studyParameters = [
  { name: "properties", min: 0, max: 3, integer: true },
  { name: "width", min: 6, max: 12, integer: true },
  { name: "strength", min: 0.05, max: 0.3 },
  { name: "rank", min: 0, max: 1, integer: true },
  { name: "prior", min: 0, max: 1, integer: true },
  { name: "gain", min: 0, max: 0.2 },
  { name: "density", min: 0.25, max: 0.75 },
  { name: "set", min: 0, max: 1, integer: true },
];

const channelSearchParameters = [
  { name: "topology", min: 0, max: 3, integer: true },
  { name: "strength", min: 0.05, max: 0.35 },
  { name: "density", min: 0.25, max: 0.75 },
  { name: "mix", min: 0, max: 1, integer: true },
  { name: "rank", min: 0, max: 1, integer: true },
  { name: "bidir", min: 0, max: 1, integer: true },
];

function searchedMatchPlan(p: Readonly<Record<string, number>>): LivePlan {
  const strength = p.strength!;
  if (strength === 0) return matchPlan("match-search/base", { strength });
  const transform = matchTransforms[p.transform!]!;
  const idf = matchIdfs[p.idf!]!;
  const address = matchAddresses[p.address!]!;
  const propagateFirst = transform === "saturated" && address !== "none" && p.before === 1;
  const multi = p.multi === 1;
  const unique = p.unique === 1;
  const matcher = p.literal === 1 ? "literal" : "frequency";
  const id = [
    "match-search",
    transform,
    idf,
    address,
    +propagateFirst,
    +multi,
    +unique,
    strength,
  ].join("/");
  return matchPlan(id + (matcher === "literal" ? "/literal" : ""), {
    transform,
    idf,
    address,
    propagateFirst,
    multi,
    unique,
    strength,
    matcher,
  });
}

// Indexed binary saturation without addressing normalizes back to the source
// column. Jensen with identity addressing is identically zero.
function searchedStandalonePlan(p: Readonly<Record<string, number>>): LivePlan {
  const matcher = standaloneMatchers[p.matcher!]!;
  const address = matchAddresses[p.address!]!;
  const indexed = matcher === "indexed";
  const transform = indexed ? "raw" : matchTransforms[p.transform!]!;
  assert(
    matcher &&
      address &&
      transform &&
      Number.isInteger(p.source) &&
      p.source! >= 0 &&
      p.source! <= 2,
    "Invalid standalone graph parameters",
  );
  const jensen = address !== "none" && p.order === 2;
  const propagateFirst =
    !jensen && transform === "saturated" && address !== "none" && p.order === 1;
  const actualTransform = jensen ? "raw" : transform;
  const source = p.source!;
  const idf = matchIdfs[p.idf!]!;
  assert(idf, "Invalid standalone IDF");
  const id = [
    "standalone",
    matcher,
    address,
    idf,
    actualTransform,
    +propagateFirst,
    +jensen,
    source,
  ].join("/");
  return standalonePlan(id, {
    matcher,
    address,
    idf,
    transform: actualTransform,
    propagateFirst,
    jensen,
    dense: source === 1,
    multi: source === 2,
    unique: true,
  });
}

const standaloneParameters = [
  { name: "matcher", min: 0, max: 3, integer: true },
  { name: "address", min: 0, max: 3, integer: true },
  { name: "idf", min: 0, max: 2, integer: true },
  { name: "transform", min: 0, max: 2, integer: true },
  { name: "order", min: 0, max: 2, integer: true },
  { name: "source", min: 0, max: 2, integer: true },
];

const matchParameters = [
  { name: "transform", min: 0, max: 2, integer: true },
  { name: "idf", min: 0, max: 2, integer: true },
  { name: "address", min: 0, max: 3, integer: true },
  { name: "before", min: 0, max: 1, integer: true },
  { name: "multi", min: 0, max: 1, integer: true },
  { name: "unique", min: 0, max: 1, integer: true },
  { name: "literal", min: 0, max: 1, integer: true },
  { name: "strength", min: 0, max: 0.25 },
];

const searchParameters = [
  { name: "mask", min: 0, max: 15, integer: true },
  { name: "strength", min: 0.05, max: 0.35 },
  { name: "static", min: 0, max: 1, integer: true },
  { name: "lexical", min: 0, max: 1, integer: true },
  { name: "shortlist", min: 0, max: 1, integer: true },
  { name: "pack", min: 0, max: 1, integer: true },
];

const boundedV3Parameters = [
  { name: "lambda", min: 0.5, max: 2.5 },
  { name: "onsetK", min: 3, max: 10, integer: true },
  { name: "tau", min: 1.0, max: 4.0 },
  { name: "sessionDecay", min: 0.0, max: 0.12 },
  { name: "unmetTailSlots", min: 0, max: 2, integer: true },
  { name: "neighborTailSlots", min: 0, max: 2, integer: true },
];

const boundedV3Objectives = [
  { name: "macroR20", value: (arm: MeasuredArm) => arm.macro.recallAt[20]! },
  { name: "macroR50", value: (arm: MeasuredArm) => arm.macro.recallAt[50]! },
  { name: "macroR100", value: (arm: MeasuredArm) => arm.macro.recallAt[100]! },
  { name: "negativeP95", value: (arm: MeasuredArm) => -arm.micro.latencyMs.p95 },
];

const boundedV3InitialCandidates = [
  {
    lambda: 1.5,
    onsetK: 6,
    tau: 2.0,
    sessionDecay: 0.04,
    unmetTailSlots: 1,
    neighborTailSlots: 1,
  },
  {
    lambda: 0.8,
    onsetK: 4,
    tau: 1.5,
    sessionDecay: 0.02,
    unmetTailSlots: 0,
    neighborTailSlots: 0,
  },
  {
    lambda: 2.2,
    onsetK: 8,
    tau: 3.0,
    sessionDecay: 0.08,
    unmetTailSlots: 2,
    neighborTailSlots: 1,
  },
];

function boundedV3Plan(p: Readonly<Record<string, number>>): LivePlan {
  const lambda = Number(p.lambda!.toFixed(3));
  const onsetK = p.onsetK!;
  const tau = Number(p.tau!.toFixed(3));
  const sessionDecay = Number(p.sessionDecay!.toFixed(4));
  const unmetTailSlots = p.unmetTailSlots!;
  const neighborTailSlots = p.neighborTailSlots!;
  const id = [
    "v3-bounded",
    `l${lambda}`,
    `k${onsetK}`,
    `t${tau}`,
    `d${sessionDecay}`,
    `u${unmetTailSlots}`,
    `n${neighborTailSlots}`,
  ].join("/");
  return {
    id,
    searchGraph: NMG_NAMED_RECIPES["unified-search-converged-v1"]!,
    rerankGraph: createConvergedRerankGraph({
      id,
      execution: "bounded",
      smoothHypergraph: {
        lambda,
        onsetK,
        tau,
        mode: "bidir_cross",
        speakerPrior: true,
        sessionScatter: true,
        residualModel: "mlp_v3",
        selection: { sessionDecay, unmetTailSlots, neighborTailSlots },
      },
    }),
  };
}

function resolveParetoSearchMode() {
  if (values["standalone-match"]) {
    return {
      parameters: standaloneParameters,
      objectives,
      initialCandidates: [0, 1, 2].map((source) => ({
        matcher: 0,
        address: 0,
        idf: 2,
        transform: 0,
        order: 0,
        source,
      })),
      buildPlan: searchedStandalonePlan,
    };
  }
  if (values["match-study"]) {
    return {
      parameters: matchParameters,
      objectives,
      initialCandidates: [0, 2].map((transform) => ({
        transform,
        idf: 2,
        address: 1,
        before: 0,
        multi: 0,
        unique: 0,
        literal: Number(transform === 0),
        strength: 0.15,
      })),
      buildPlan: searchedMatchPlan,
    };
  }
  if (values["channel-b-study"]) {
    return {
      parameters: studyParameters,
      objectives,
      initialCandidates: [0, 3].map((properties) => ({
        properties,
        width: 12,
        strength: 0.15,
        rank: 1,
        prior: 0,
        gain: properties ? 0.1 : 0,
        density: 0.5,
        set: 0,
      })),
      buildPlan: searchedBPlan,
    };
  }
  if (values["channel-topologies"]) {
    return {
      parameters: channelSearchParameters,
      objectives,
      initialCandidates: topologyKeys.map((_, topology) => ({
        topology,
        strength: 0.15,
        density: 0.5,
        mix: 0,
        rank: 1,
        bidir: 1,
      })),
      buildPlan: channelGraphForParameters,
    };
  }
  if (values["legacy-search"] && !values["bounded-v3"]) {
    return {
      parameters: searchParameters,
      objectives,
      initialCandidates: [
        { mask: 0, strength: 0.15, static: 0, lexical: 0, shortlist: 0, pack: 0 },
        { mask: 7, strength: 0.25, static: 1, lexical: 0, shortlist: 0, pack: 0 },
        { mask: 7, strength: 0.25, static: 1, lexical: 0, shortlist: 0, pack: 1 },
      ],
      buildPlan: graphForParameters,
    };
  }
  return {
    parameters: boundedV3Parameters,
    objectives: boundedV3Objectives,
    initialCandidates: boundedV3InitialCandidates,
    buildPlan: boundedV3Plan,
  };
}

function resolveStrategy(): ParetoSearchStrategy {
  const raw = values.strategy;
  if (!raw) return "auto";
  assert(
    raw === "auto" || raw === "nsga2" || raw === "motpe",
    `--strategy must be "auto", "nsga2", or "motpe" (got ${raw})`,
  );
  return raw;
}

function parseOptionalPositiveInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  assert(Number.isInteger(parsed) && parsed > 0, `${flag} must be a positive integer`);
  return parsed;
}

function makeSerializedEvaluator(
  buildPlan: (params: Readonly<Record<string, number>>) => LivePlan,
  sampleOverride: number | undefined,
  tag: string,
  collected: MeasuredArm[],
) {
  let queue: Promise<unknown> = Promise.resolve();
  const cacheMap = new Map<string, Promise<MeasuredArm>>();
  return (params: Readonly<Record<string, number>>) => {
    const plan = buildPlan(params);
    const previous = cacheMap.get(plan.id);
    if (previous) return previous;
    const incoming = queue.then(async () => {
      const { arms } = await evaluatePlans([plan], false, sampleOverride);
      const arm = arms[0]!;
      collected.push(arm);
      process.stdout.write(`[${tag}] evaluated ${plan.id}\n`);
      return arm;
    });
    queue = incoming;
    cacheMap.set(plan.id, incoming);
    return incoming;
  };
}

async function searchGraphs(generations: number) {
  const screenSample = parseOptionalPositiveInt(values["screen-sample"], "--screen-sample");
  const promoteLimit = parseOptionalPositiveInt(values["promote-limit"], "--promote-limit") ?? 6;
  assert(
    (sample || screenSample) && values.operators,
    "Pass --sample (or --screen-sample) and --operators for a bounded live search",
  );
  const mode = resolveParetoSearchMode();
  const strategy = resolveStrategy();
  if (screenSample !== undefined) {
    const screened: MeasuredArm[] = [];
    const promoted: MeasuredArm[] = [];
    const found = await runTwoStageParetoSearch({
      parameters: mode.parameters,
      screenObjectives: mode.objectives,
      fullObjectives: mode.objectives,
      strategy,
      screenPopulationSize: 6,
      screenGenerations: generations,
      maxFullEvaluations: promoteLimit,
      initialCandidates: mode.initialCandidates,
      evaluateScreen: makeSerializedEvaluator(mode.buildPlan, screenSample, "screen", screened),
      evaluateFull: makeSerializedEvaluator(mode.buildPlan, sample, "full", promoted),
    });
    return {
      strategy: found.screen.strategy,
      screenSample,
      promoteLimit,
      history: found.screen.history,
      evaluations: found.evaluations.screen + found.evaluations.full,
      screenEvaluations: found.evaluations.screen,
      fullEvaluations: found.evaluations.full,
      measured: promoted,
      screened,
      objectives: mode.objectives,
    };
  }
  const measured: MeasuredArm[] = [];
  const found = await runParetoSearch({
    parameters: mode.parameters,
    objectives: mode.objectives,
    strategy,
    populationSize: 6,
    generations,
    initialCandidates: mode.initialCandidates,
    evaluate: makeSerializedEvaluator(mode.buildPlan, sample, strategy, measured),
  });
  return {
    strategy: found.strategy,
    history: found.history,
    evaluations: found.evaluations,
    measured,
    objectives: mode.objectives,
  };
}

try {
  const generations = Number(values.generations ?? 0);
  assert(
    !(values["channel-b-study"] || values["match-study"] || values["standalone-match"]) ||
      !release ||
      !generations,
    "Fit B-study parameters on English data and replay frozen plans on Chinese data",
  );
  const { datasets, arms, runs } = await evaluatePlans(plans, true);
  if (values["second-evidence"]) {
    assert(trials.length > 0, "No qualifying single-hit questions");
    writeJsonAtomic(resolve(values["second-evidence"]), {
      at: new Date().toISOString(),
      root,
      sample,
      datasets,
      scope:
        "first 16 single-hit multi-gold cases per suite, K20 body4096. 0=query 1=top 2=oracle. Median of 3 rotated HTTP replays including local seed fetch, excluding first pass and encoding. totalMs sums the paired first and second passes. Exclude known gold and record from other hits.",
      summary: summarizeTrials(trials),
      trials,
    });
  }
  if (values["queries-out"]) writeQueryResults(runs, values["queries-out"]);
  const frontier = findParetoOptimalGraphs(
    arms,
    objectives.map(({ value }) => value),
  ).map(({ id }) => id);
  const search = generations > 0 ? await searchGraphs(generations) : undefined;
  writeJsonAtomic(resolve(values.out), {
    at: new Date().toISOString(),
    language: release ? "zh" : "en",
    sample,
    ...(excludeSample ? { excludeSample } : {}),
    httpK,
    maxProcessRssBytes: process.resourceUsage().maxRSS * 1024,
    node: process.version,
    shortlistOrderedIdParity: !values.operators && plans.length > 1 ? true : null,
    budget: studyBudget,
    mode: values["http-study"]
      ? "http-study"
      : values["standalone-match"]
        ? "standalone-match"
        : values["match-study"]
          ? "match-study"
          : values["channel-b-study"]
            ? "channel-b-study"
            : values["channel-topologies"]
              ? "channel-topology-frontier"
              : values.operators
                ? "operator-frontier"
                : "extent-frontier",
    termPool: "snapshot exhausts the terms; shortlist preserves the historical cap",
    candidateAudit: values["candidate-audit"] ?? false,
    pinnedRead: values["pinned-read"] ?? false,
    snapshotClock: release && !values["fixed-snapshot-clock"] ? "query.now" : EVAL_NOW,
    prefixPreview: values["prefix-preview"] ?? false,
    previewAudit: values["preview-audit"] ?? false,
    scope: values["http-study"]
      ? "Real loopback HTTP /search, response parsing and rendered character accounting, with supplied cached embeddings. Budget metrics report this run's configured budget."
      : "Complete MemoryEngine search with cached query embeddings supplied before timing.",
    datasets,
    ...(search
      ? {
          search: {
            strategy: search.strategy,
            ...(search.screenSample !== undefined
              ? {
                  screenSample: search.screenSample,
                  promoteLimit: search.promoteLimit,
                  screenEvaluations: search.screenEvaluations,
                  fullEvaluations: search.fullEvaluations,
                  screened: search.screened,
                }
              : {}),
            history: search.history,
            evaluations: search.evaluations,
            measured: search.measured,
            frontier: findParetoOptimalGraphs(
              search.screenSample !== undefined ? search.measured : [...arms, ...search.measured],
              search.objectives.map(({ value }) => value),
            ).map(({ id }) => id),
          },
        }
      : {}),
    arms,
    ...(values.geometry ? { channelGeometry } : {}),
    frontier,
  });
} finally {
  cache?.close();
}
