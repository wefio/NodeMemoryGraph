import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import {
  ASSOCIATIVE_CMR_SEARCH_GRAPH,
  ASSOCIATIVE_GNN_SEARCH_GRAPH,
  ASSOCIATIVE_SPREADING_SEARCH_GRAPH,
  ASSOCIATIVE_WORLD_INFO_SEARCH_GRAPH,
  type AssociativeScorerLike,
  type AssociativeSubgraph,
} from "../../src/core/memory/associative-activation.ts";
import { MemoryEngine } from "../../src/core/memory/engine.ts";
import { createSnapshotPort } from "../../src/core/memory/hydration.ts";
import { openMemoryBackend } from "../../src/core/memory/open.ts";
import {
  DEFAULT_ENGINE_SEARCH_GRAPH,
  ENGINE_SEARCH_REGISTRY,
} from "../../src/core/memory/search-compute-graph.ts";
import type { ComputeGraphSpec } from "../../src/compute/compute-graph.ts";
import { assessMemoryWrite, MemoryWriteRejected } from "../../src/core/write-policy.ts";
import type { AssociativeTrainingSample } from "../../src/lab/associative-gnn.ts";
import { removeTempDirectory } from "../../tests/helpers/temp-directory.ts";
import { mean, percentileNearestRank } from "../../scripts/lib/stats.ts";
import { buildBgeQueryVector, indexBackendWithBge, type LocalBgeHandle } from "./bge-embedder.ts";

interface LongMemTurn {
  readonly role: string;
  readonly content: string;
  readonly has_answer?: boolean;
}

export interface LongMemCase {
  readonly question_id: string;
  readonly question_type: string;
  readonly question: string;
  readonly answer_session_ids: readonly string[];
  readonly haystack_dates: readonly string[];
  readonly haystack_session_ids: readonly string[];
  readonly haystack_sessions: readonly (readonly LongMemTurn[])[];
}

export interface RealCorpusArmSummary {
  readonly armId: string;
  readonly cases: number;
  readonly answerSessionRecallAt8: number;
  readonly multiEvidenceCoverage: number;
  readonly p50Ms: number;
}

interface InsertedTurn {
  id: string;
  text: string;
  sessionId: string;
}

function buildCaseSessions(
  item: LongMemCase,
  maxSessions = 14,
): Array<{ sessionId: string; date: string; turns: readonly LongMemTurn[]; isAnswer: boolean }> {
  const answerSet = new Set(item.answer_session_ids);
  const selected: Array<{
    sessionId: string;
    date: string;
    turns: readonly LongMemTurn[];
    isAnswer: boolean;
  }> = [];
  for (let i = 0; i < item.haystack_session_ids.length; i += 1) {
    const sessionId = item.haystack_session_ids[i]!;
    if (answerSet.has(sessionId) || selected.length < maxSessions) {
      selected.push({
        sessionId,
        date: item.haystack_dates[i] ?? "2026-01-01",
        turns: item.haystack_sessions[i] ?? [],
        isAnswer: answerSet.has(sessionId),
      });
    }
  }
  return selected.slice(0, maxSessions);
}

function userTurnSnippet(turn: LongMemTurn): string {
  return turn.role === "user" ? turn.content.trim().slice(0, 220) : "";
}

/** Training requires an eligible positive inside the same bounded input used for scoring. */
export function hasLongMemTrainingEvidence(item: LongMemCase): boolean {
  return buildCaseSessions(item).some((session) =>
    session.turns.some((turn) => {
      const statement = userTurnSnippet(turn);
      return (
        !!statement &&
        (session.isAnswer || !!turn.has_answer) &&
        assessMemoryWrite({ statement }).allowed
      );
    }),
  );
}

function normalizeIsoDate(raw: string): string {
  const m = /(\d{4})[/-](\d{1,2})[/-](\d{1,2})/.exec(raw);
  if (!m) return "2026-01-01T12:00:00.000Z";
  return `${m[1]}-${m[2]!.padStart(2, "0")}-${m[3]!.padStart(2, "0")}T12:00:00.000Z`;
}

function topSharedToken(a: string, b: string): string | null {
  const stop = new Set([
    "which",
    "where",
    "there",
    "their",
    "about",
    "would",
    "could",
    "should",
    "these",
    "those",
    "think",
    "going",
  ]);
  const wordsA = new Set((a.toLowerCase().match(/[a-z]{5,}/g) ?? []).filter((w) => !stop.has(w)));
  for (const word of b.toLowerCase().match(/[a-z]{5,}/g) ?? []) {
    if (wordsA.has(word)) return word;
  }
  return null;
}

async function seedSessionTurns(
  engine: MemoryEngine,
  questionId: string,
  sess: ReturnType<typeof buildCaseSessions>[number],
  answerMemoryIds: Set<string>,
  inserted: InsertedTurn[],
): Promise<void> {
  const eventTime = normalizeIsoDate(sess.date);
  let prevMemId: string | null = null;
  for (const turn of sess.turns) {
    const snippet = userTurnSnippet(turn);
    if (!snippet) continue;
    const written = await engine
      .remember({
        statement: snippet,
        eventTime,
        scope: { qid: questionId },
        supersedeScan: false,
      })
      .catch((error: unknown) => {
        if (!(error instanceof MemoryWriteRejected)) throw error;
        return undefined;
      });
    if (!written) continue;
    if (turn.has_answer || sess.isAnswer) answerMemoryIds.add(written.memory.id);
    if (prevMemId && prevMemId !== written.memory.id) {
      await engine.linkMemories({
        sourceMemoryId: prevMemId,
        targetMemoryId: written.memory.id,
        type: "supports",
        weight: 0.72,
        direction: "both",
      });
    }
    prevMemId = written.memory.id;
    if (!inserted.some((entry) => entry.id === written.memory.id)) {
      inserted.push({ id: written.memory.id, text: snippet, sessionId: sess.sessionId });
    }
  }
}

async function linkCrossSessionCoTokens(
  engine: MemoryEngine,
  inserted: readonly InsertedTurn[],
): Promise<void> {
  for (let i = 0; i < inserted.length; i += 1) {
    let links = 0;
    for (let j = i + 1; j < inserted.length && links < 2; j += 1) {
      if (
        inserted[i]!.id === inserted[j]!.id ||
        inserted[i]!.sessionId === inserted[j]!.sessionId
      ) {
        continue;
      }
      if (!topSharedToken(inserted[i]!.text, inserted[j]!.text)) continue;
      await engine.linkMemories({
        sourceMemoryId: inserted[i]!.id,
        targetMemoryId: inserted[j]!.id,
        type: "related_to",
        weight: 0.65,
        direction: "both",
      });
      links += 1;
    }
  }
}

async function seedLongMemCase(
  engine: MemoryEngine,
  item: LongMemCase,
): Promise<{ answerMemoryIds: Set<string> }> {
  const sessions = buildCaseSessions(item);
  const answerMemoryIds = new Set<string>();
  const inserted: InsertedTurn[] = [];
  for (const sess of sessions) {
    await seedSessionTurns(engine, item.question_id, sess, answerMemoryIds, inserted);
  }
  await linkCrossSessionCoTokens(engine, inserted);
  return { answerMemoryIds };
}

export function loadLongMemMultiSessionSlice(
  datasetPath = "evals/longmemeval/data/longmemeval_s_cleaned.json",
  maxCases = 12,
  offset = 0,
): LongMemCase[] {
  if (!existsSync(datasetPath) || maxCases <= 0) return [];
  const raw = JSON.parse(readFileSync(datasetPath, "utf8")) as LongMemCase[];
  return raw
    .filter((c) => c.question_type === "multi-session" || c.question_type === "knowledge-update")
    .slice(offset, offset + maxCases);
}

/** Build conversational GAT training samples on a disjoint training split (with optional dense BGE embeddings). */
export async function buildLongMemTrainSamples(
  cases: readonly LongMemCase[],
  embedder?: LocalBgeHandle,
): Promise<AssociativeTrainingSample[]> {
  const samples: AssociativeTrainingSample[] = [];
  const extractor = ENGINE_SEARCH_REGISTRY.get("extract_associative_subgraph");
  for (const item of cases) {
    const dir = mkdtempSync(join(tmpdir(), "nmg-lme-train-"));
    const backend = await openMemoryBackend({
      kind: "sqlite",
      path: join(dir, "mem.sqlite"),
      namespace: "lme",
    });
    try {
      const engine = new MemoryEngine(backend, () => "2026-11-27T10:00:00.000Z");
      const { answerMemoryIds } = await seedLongMemCase(engine, item);
      if (answerMemoryIds.size === 0) continue;
      const semantic = embedder
        ? (await indexBackendWithBge(backend, embedder),
          await buildBgeQueryVector(embedder, item.question))
        : undefined;
      const primary = await engine.search(
        item.question,
        {
          scope: { qid: item.question_id },
          limit: 8,
          searchGraph: DEFAULT_ENGINE_SEARCH_GRAPH,
        },
        semantic,
      );
      const view = await backend.openRead();
      try {
        const port = createSnapshotPort(backend, view, "2026-11-27T10:00:00.000Z");
        const subgraph = (await extractor(
          {
            candidates: { results: primary.results, exactMiss: false },
            analysis: {
              text: item.question,
              limit: 8,
              options: { scope: { qid: item.question_id }, limit: 8 },
              callerNow: "2026-11-27T10:00:00.000Z",
              ...(semantic ? { semantic } : {}),
              baseQuery: { kind: "memory", scope: { qid: item.question_id }, limit: 160 },
            },
          },
          port,
          { maxSubgraphNodes: 160 },
        )) as AssociativeSubgraph;
        const utilityByMemoryId = new Map<string, number>();
        for (const node of subgraph.nodes) {
          utilityByMemoryId.set(node.memory.id, answerMemoryIds.has(node.memory.id) ? 1 : 0);
        }
        samples.push({ subgraph, utilityByMemoryId });
      } finally {
        await backend.closeRead(view);
      }
    } finally {
      await backend.close();
      removeTempDirectory(dir);
    }
  }
  return samples;
}

export async function evaluateRealCorpusSlice(options: {
  readonly trainedModel: AssociativeScorerLike;
  readonly jointDenseModel?: AssociativeScorerLike;
  readonly cases: readonly LongMemCase[];
  readonly embedder?: LocalBgeHandle;
}): Promise<RealCorpusArmSummary[]> {
  if (options.cases.length === 0) return [];
  const arms: Array<{ id: string; graph: ComputeGraphSpec; model?: AssociativeScorerLike }> = [
    {
      id: options.embedder ? "M0:default-hybrid-bge" : "M0:default-search",
      graph: DEFAULT_ENGINE_SEARCH_GRAPH,
    },
    { id: "M1:world-info-recursive", graph: ASSOCIATIVE_WORLD_INFO_SEARCH_GRAPH },
    { id: "M2:weighted-spreading", graph: ASSOCIATIVE_SPREADING_SEARCH_GRAPH },
    { id: "M3a:stateful-cmr", graph: ASSOCIATIVE_CMR_SEARCH_GRAPH },
    {
      id: "M4b:gnn-struct-trained",
      graph: ASSOCIATIVE_GNN_SEARCH_GRAPH,
      model: options.trainedModel,
    },
    ...(options.jointDenseModel
      ? [
          {
            id: "M4f:gnn-joint-dense-trained",
            graph: ASSOCIATIVE_GNN_SEARCH_GRAPH,
            model: options.jointDenseModel,
          },
        ]
      : []),
  ];
  const stats = new Map<string, { recalls: number[]; fullCov: number[]; times: number[] }>(
    arms.map((a) => [a.id, { recalls: [], fullCov: [], times: [] }]),
  );

  for (const item of options.cases) {
    const dir = mkdtempSync(join(tmpdir(), "nmg-lme-eval-"));
    const backend = await openMemoryBackend({
      kind: "sqlite",
      path: join(dir, "mem.sqlite"),
      namespace: "lme",
    });
    try {
      const engine = new MemoryEngine(backend, () => "2026-11-27T10:00:00.000Z");
      const { answerMemoryIds } = await seedLongMemCase(engine, item);
      if (answerMemoryIds.size === 0) continue;
      const semantic = options.embedder
        ? (await indexBackendWithBge(backend, options.embedder),
          await buildBgeQueryVector(options.embedder, item.question))
        : undefined;
      for (const arm of arms) {
        const t0 = performance.now();
        const res = await engine.search(
          item.question,
          {
            scope: { qid: item.question_id },
            limit: 8,
            searchGraph: arm.graph,
            ...(arm.model ? { associativeModel: arm.model } : {}),
          },
          semantic,
        );
        const dt = performance.now() - t0;
        const found = new Set(res.results.map((r) => r.memory.id));
        const hits = [...answerMemoryIds].filter((id) => found.has(id)).length;
        const bucket = stats.get(arm.id)!;
        bucket.recalls.push(hits > 0 ? 1 : 0);
        bucket.fullCov.push(hits / answerMemoryIds.size);
        bucket.times.push(dt);
      }
    } finally {
      await backend.close();
      removeTempDirectory(dir);
    }
  }

  return arms.map((arm) => {
    const b = stats.get(arm.id)!;
    return {
      armId: arm.id,
      cases: b.recalls.length,
      answerSessionRecallAt8: Number(mean(b.recalls).toFixed(4)),
      multiEvidenceCoverage: Number(mean(b.fullCov).toFixed(4)),
      p50Ms: Number(percentileNearestRank(b.times, 0.5).toFixed(3)),
    };
  });
}
