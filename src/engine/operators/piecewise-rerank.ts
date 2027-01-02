import { feedbackOperators } from "./evidence-feedback.ts";
import { isDeepStrictEqual } from "node:util";
import type { RetrievalVocabulary } from "./retrieval-vocabulary.ts";
import {
  measureEvaluation,
  traceGraphExecution,
  type EvaluationTrace,
} from "../../compute/evaluation-timing.ts";
import {
  ComputeRegistry,
  INPUT_NODE_ID,
  evaluateSyncComputeGraph,
  executeComputeGraph,
  type ComputeGraphSpec,
} from "../../compute/compute-graph.ts";
import { normalize } from "../memory-normalization.ts";
import {
  defineLocalWorkerOperator,
  withWorkerTransferables,
} from "../../compute/runtime/worker-pool.ts";
import { currentScan, getRuntimeScheduler } from "../../compute/runtime/scheduler.ts";
import {
  bm25fFieldScoreOperator,
  chronoSequencePivotOperator,
  conceptPivotOperator,
  lineagePivotOperator,
  temporalPivotOperator,
  turnPivotOperator,
} from "./bm25f-neighborhoods.ts";
import {
  channelColumnsOperator,
  channelRankNormOperator,
  channelReadoutOperator,
  channelTensorIdfOperator,
} from "./channel-response-graph.ts";
import { matchStudyOperators } from "./match-response.ts";
import { retrievalAlternativeOperators } from "./retrieval-alternatives.ts";
import { contiguousRuns } from "./offset-response.ts";
import { createChannelTopologyGraph, channelTopologyOperators } from "./channel-topology.ts";
import { incrementalBm25ScoreOperator } from "./incremental-bm25.ts";
import { queryCoverageScoreOperator } from "./query-coverage.ts";
import {
  CONVERGED_BIDIR_CROSS_RERANK_GRAPH,
  CONVERGED_BIDIR_CROSS_V2_GRAPH,
  CONVERGED_BIDIR_CROSS_V3_GRAPH,
  CONVERGED_RERANK_GRAPH,
  convergedRerankOperator,
  convergedResponsesOperator,
  convergedMatchOperator,
  convergedAddressOperator,
  reciprocalRankFusionOperator,
  createConvergedRerankGraph,
  type ConvergedRerankGraphOptions,
} from "./converged-rerank.ts";
import {
  applyCandidateFrameRanking,
  packCandidateFrame,
  packScoredRankingToFrame,
  unpackCandidateFrame,
  type CandidateFrame,
  type CandidateFrameRanking,
} from "./candidate-frame.ts";
import { snapshotWhiteningFrame } from "./dual-view-rerank.ts";
import {
  CONSERVATIVE_SMOOTH_KSENSITIVE_RERANK_GRAPH,
  createSmoothKSensitiveRankOperator,
  createGroupedRetrievalFeatures,
  groupedRankNormOperator,
  offsetResponseOperator,
  profileMixResidualOperator,
  residualReadoutOperator,
  tensorIdfOperator,
} from "./smooth-ksensitive-rerank.ts";
import {
  baseScored,
  compareScored,
  getRerankCandidateIndex,
  inputScored,
  numParam,
  candidatesById,
  candidatePositions,
  type RerankCandidate,
  type RerankContext,
  type ScoredCandidateId,
  type ScoredRanking,
} from "./rerank-types.ts";

export type { RerankCandidate, RerankContext, ScoredCandidateId } from "./rerank-types.ts";

const DATE_QUERY_RE =
  /\b(?:when|what date|what day|which day|what year|what month|how long)\b|哪一天|哪天|什么时候|啥时候|几号|哪年|哪个月|多久/i;
const DATE_CAND_RE =
  /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|monday|tuesday|wednesday|thursday|friday|saturday|sunday|yesterday|today|tomorrow|last\s+(?:week|month|year)|next\s+(?:week|month|year))\b|\b(?:19|20)\d{2}\b|\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}\s*月\s*\d{1,2}\s*[日号]|(?:上|下|这|本)周[一二三四五六日天]|昨天|今天|明天|元旦|春节/i;
const NUM_QUERY_RE = /\b(?:how many|how much)\b|多少|几个|几岁|几元|多少钱|几次/i;
const NUM_CAND_RE = /\d|[一二三四五六七八九十百千万亿两]+(?:个|次|天|年|月|元|块|岁|小时|分钟)/u;
const PAST_CONSTRAINT_RE =
  /\b(?:19|20)\d{2}\b|\blast\s+(?:year|month|week)\b|去年|前年|上个月|上周/i;

const DEDUP_STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "that",
  "this",
  "with",
  "you",
  "your",
  "are",
  "was",
  "were",
  "have",
  "had",
  "has",
  "not",
  "but",
  "what",
  "when",
  "where",
  "which",
  "who",
  "whom",
  "whose",
  "how",
  "why",
  "from",
  "about",
  "into",
  "their",
  "there",
  "they",
  "them",
  "been",
  "being",
  "will",
  "would",
  "could",
  "should",
  "can",
  "did",
  "does",
  "just",
  "than",
  "then",
  "also",
  "more",
  "some",
  "any",
  "all",
  "out",
  "over",
  "after",
  "before",
  "only",
  "our",
  "very",
  "such",
]);

function tokenizeForDedup(text: string): Set<string> {
  const tokens = normalize(text).match(/[\p{L}\p{N}_-]{2,}/gu) ?? [];
  return new Set(tokens.filter((token) => !DEDUP_STOP_WORDS.has(token) && !/^\d+$/.test(token)));
}

function jaccardSet(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (!left.size || !right.size) return 0;
  let intersection = 0;
  const [small, large] = left.size <= right.size ? [left, right] : [right, left];
  for (const token of small) {
    if (large.has(token)) intersection += 1;
  }
  const union = left.size + right.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function recencyBoostDelta(
  candidate: RerankCandidate | undefined,
  ms: number | null | undefined,
  maxMs: number,
  maxOrd: number,
  weight: number,
): number {
  if (!candidate) return 0;
  const timeBoost =
    ms === null || ms === undefined
      ? 0
      : weight / (1 + Math.max(0, (maxMs - ms) / 86_400_000) / 90);
  const ordTieBreak =
    maxOrd > 0 &&
    typeof candidate.turnOrdinal === "number" &&
    Number.isFinite(candidate.turnOrdinal) &&
    candidate.turnOrdinal >= 0
      ? 1e-4 * (candidate.turnOrdinal / (maxOrd + 1))
      : 0;
  return timeBoost + ordTieBreak;
}

function pickNextUnselectedIndex(
  pool: readonly ScoredCandidateId[],
  used: Uint8Array,
  penalized: Uint8Array,
  dupPenalty: number,
): number {
  let bestIdx = -1;
  let bestScore = -Infinity;
  for (let i = 0; i < pool.length; i += 1) {
    if (used[i]) continue;
    const adjusted = pool[i]!.score - (penalized[i] ? dupPenalty : 0);
    if (adjusted > bestScore) {
      bestScore = adjusted;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function markJaccardNeighbors(
  pool: readonly ScoredCandidateId[],
  tokenSets: ReadonlyArray<ReadonlySet<string>>,
  chosenTokens: ReadonlySet<string>,
  used: Uint8Array,
  penalized: Uint8Array,
  jaccardThresh: number,
): void {
  if (!chosenTokens.size) return;
  for (let i = 0; i < pool.length; i += 1) {
    if (used[i] || penalized[i]) continue;
    if (jaccardSet(tokenSets[i]!, chosenTokens) >= jaccardThresh) penalized[i] = 1;
  }
}

function defaultSessionKey(candidate: RerankCandidate): string {
  if (candidate.sessionId) return candidate.sessionId;
  const amlSession = candidate.markers?.find((m) => m.kind === "aml_session")?.attributes
    ?.session_id;
  if (typeof amlSession === "string" && amlSession) return amlSession;
  return candidate.nodeId || candidate.evidenceId || candidate.id;
}

function sessionRankMap(
  entries: readonly ScoredCandidateId[],
  byId: ReadonlyMap<string, RerankCandidate>,
  sessionKeyOf: (candidate: RerankCandidate) => string,
): Map<string, number> {
  const topRrfBySession = new Map<string, number[]>();
  for (let i = 0; i < entries.length; i += 1) {
    const candidate = byId.get(entries[i]!.id);
    if (!candidate) continue;
    const key = sessionKeyOf(candidate);
    const list = topRrfBySession.get(key) ?? [];
    if (list.length < 5) list.push(1 / (60 + i + 1));
    topRrfBySession.set(key, list);
  }
  const rankedSessions = [...topRrfBySession.entries()]
    .map(([key, scores]) => ({ key, score: scores.reduce((sum, item) => sum + item, 0) }))
    .sort((left, right) => right.score - left.score || left.key.localeCompare(right.key));
  return new Map(rankedSessions.map((item, rank) => [item.key, rank]));
}

function candidateId(entry: string | ScoredCandidateId): string {
  return typeof entry === "string" ? entry : entry.id;
}

interface BandSpec {
  readonly port: string;
  readonly endRank: number;
}

function resolveBands(params: Readonly<Record<string, unknown>>): readonly BandSpec[] {
  const raw = params.bands;
  if (Array.isArray(raw)) return raw as BandSpec[];
  return [
    { port: "head", endRank: 5 },
    { port: "mid", endRank: 20 },
    { port: "tail", endRank: 100 },
  ];
}

function traceOperator(
  name: string,
  op: import("../../compute/compute-graph.ts").ComputeOperator<RerankContext>,
): typeof op {
  return (input, context, params) =>
    measureEvaluation(context.trace, name, () => op(input, context, params));
}

const flatExpert = createChannelTopologyGraph("channel-topology-b-v1", "b");
const structuredExpert = createConvergedRerankGraph({
  id: "converged-bounded-v1",
  execution: "bounded",
});

/** Hard gate on observable address support only. Run just one subgraph. */
function routeByStructure(_inputs: Readonly<Record<string, unknown>>, context: RerankContext) {
  const { candidates, queryText, trace, vocabulary, terminalLimit } = context;
  const hasStructure =
    candidates.some((row) => row.relatedMemoryIds?.length || row.supersedesId) ||
    contiguousRuns(candidates).length > 0;
  trace?.count?.(hasStructure ? "structuredExpert" : "flatExpert", 1);
  return rankGraphResult(
    candidates,
    queryText,
    hasStructure ? structuredExpert : flatExpert,
    trace,
    vocabulary,
    terminalLimit,
  );
}

function buildRerankRegistry(): ComputeRegistry<RerankContext> {
  const registry = new ComputeRegistry<RerankContext>();
  const rerankMeta = (opVersion = "1.0.0") => ({
    version: opVersion,
    effect: "pure" as const,
    contract: "memory.candidate_rerank",
    cacheable: true,
    parallelSafe: true,
    resources: { execution: "sync" as const, backend: "js" as const },
  });

  registry.register(
    "identity_rank",
    (inputs, context) => inputScored(inputs, context.candidates),
    rerankMeta(),
  );

  registry.register(
    "r3_intent_boost",
    (inputs, context, params) => {
      const base = inputScored(inputs, context.candidates);
      const isDate = DATE_QUERY_RE.test(context.queryText);
      const isNum = NUM_QUERY_RE.test(context.queryText);
      if (!isDate && !isNum) return base;
      const weight = numParam(params, "weight", 0.12);
      const { byId } = getRerankCandidateIndex(context.candidates);
      return base
        .map((entry) => {
          const statement = byId.get(entry.id)?.statement ?? "";
          const dateBonus = isDate && DATE_CAND_RE.test(statement) ? weight : 0;
          const numBonus = isNum && NUM_CAND_RE.test(statement) ? weight : 0;
          return { id: entry.id, score: entry.score + dateBonus + numBonus };
        })
        .sort(compareScored);
    },
    rerankMeta(),
  );

  registry.register(
    "r5_recency_boost",
    (inputs, context, params) => {
      const base = inputScored(inputs, context.candidates);
      if (PAST_CONSTRAINT_RE.test(context.queryText)) return base;
      const idx = getRerankCandidateIndex(context.candidates);
      if (idx.maxTimestampMs <= 0 && idx.maxTurnOrdinal <= 0) return base;
      const weight = numParam(params, "weight", 0.12);
      return base
        .map((entry) => {
          const ms = idx.maxTimestampMs > 0 ? idx.timestampMs.get(entry.id) : null;
          const delta = recencyBoostDelta(
            idx.byId.get(entry.id),
            ms,
            idx.maxTimestampMs,
            idx.maxTurnOrdinal,
            weight,
          );
          return delta > 0 ? { id: entry.id, score: entry.score + delta } : entry;
        })
        .sort(compareScored);
    },
    rerankMeta(),
  );

  registry.register(
    "r1_incremental_dedup",
    (inputs, context, params) => {
      const base = inputScored(inputs, context.candidates);
      const poolSize = Math.max(1, Math.floor(numParam(params, "poolSize", 40)));
      const limit = Math.max(1, Math.floor(numParam(params, "limit", 25)));
      const jaccardThresh = numParam(params, "jaccardThresh", 0.6);
      const dupPenalty = numParam(params, "dupPenalty", 0.5);
      const { byId } = getRerankCandidateIndex(context.candidates);
      const pool = base.slice(0, poolSize);
      const tokenSets = pool.map((entry) => tokenizeForDedup(byId.get(entry.id)?.statement ?? ""));
      const used = new Uint8Array(pool.length);
      const penalized = new Uint8Array(pool.length);
      const selected: ScoredCandidateId[] = [];
      const target = Math.min(limit, pool.length);
      for (let step = 0; step < target; step += 1) {
        const idx = pickNextUnselectedIndex(pool, used, penalized, dupPenalty);
        if (idx < 0) break;
        used[idx] = 1;
        selected.push(pool[idx]!);
        markJaccardNeighbors(pool, tokenSets, tokenSets[idx]!, used, penalized, jaccardThresh);
      }
      return [...selected, ...pool.filter((_, i) => !used[i]), ...base.slice(pool.length)];
    },
    rerankMeta(),
  );

  registry.register(
    "w_session_pivot",
    (inputs, context, params) => {
      const base = inputScored(inputs, context.candidates);
      const weight = numParam(params, "weight", 0.2);
      const { byId } = getRerankCandidateIndex(context.candidates);
      const sessionKeyOf = context.sessionKeyOf ?? defaultSessionKey;
      const sRank = sessionRankMap(base, byId, sessionKeyOf);
      return base
        .map((entry) => {
          const candidate = byId.get(entry.id);
          const rank = candidate ? sRank.get(sessionKeyOf(candidate)) : undefined;
          const boost = rank === undefined ? 0 : weight / (1 + 0.25 * rank);
          return { id: entry.id, score: entry.score + boost };
        })
        .sort(compareScored);
    },
    rerankMeta(),
  );

  registry.register(
    "causal_band_stitch",
    (inputs, _context, params) => {
      const bands = resolveBands(params);
      const out: string[] = [];
      const seen = new Set<string>();
      for (const band of bands) {
        const entries =
          (inputs[band.port] as readonly (string | ScoredCandidateId)[] | undefined) ?? [];
        for (const entry of entries) {
          if (out.length >= band.endRank) break;
          const id = candidateId(entry);
          if (seen.has(id)) continue;
          seen.add(id);
          out.push(id);
        }
      }
      return out;
    },
    rerankMeta(),
  );

  registry.register("bm25f_field_score", bm25fFieldScoreOperator, rerankMeta());
  registry.register("incremental_bm25_score", incrementalBm25ScoreOperator, rerankMeta());
  registry.register("query_coverage_score", queryCoverageScoreOperator, rerankMeta());
  registry.register("w_temporal_pivot", temporalPivotOperator, rerankMeta());
  registry.register("w_concept_pivot", conceptPivotOperator, rerankMeta());
  registry.register("w_lineage_pivot", lineagePivotOperator, rerankMeta());
  registry.register("w_turn_pivot", turnPivotOperator, rerankMeta());
  registry.register("w_chrono_seq_pivot", chronoSequencePivotOperator, rerankMeta());
  registry.register(
    "smooth_ksensitive_rank",
    createSmoothKSensitiveRankOperator({
      intentOp: registry.get("r3_intent_boost")!,
      recencyOp: registry.get("r5_recency_boost")!,
      sessionOp: registry.get("w_session_pivot")!,
    }),
    rerankMeta(),
  );

  registry.register(
    "grouped_retrieval_features",
    createGroupedRetrievalFeatures({
      intentOp: registry.get("r3_intent_boost")!,
      recencyOp: registry.get("r5_recency_boost")!,
      sessionOp: registry.get("w_session_pivot")!,
    }),
    rerankMeta(),
  );
  registry.register(
    "profile_mix_residual",
    traceOperator("profile_mix_residual", profileMixResidualOperator),
    rerankMeta(),
  );
  registry.register(
    "grouped_rank_norm",
    traceOperator("grouped_rank_norm", groupedRankNormOperator),
    rerankMeta(),
  );
  registry.register(
    "grouped_tensor_idf",
    traceOperator("grouped_tensor_idf", tensorIdfOperator),
    rerankMeta(),
  );
  registry.register(
    "source_offset_response",
    traceOperator("source_offset_response", offsetResponseOperator),
    rerankMeta(),
  );
  registry.register(
    "residual_retrieval_readout",
    traceOperator("residual_retrieval_readout", residualReadoutOperator),
    rerankMeta(),
  );
  registry.register(
    "channel_columns",
    traceOperator("channel_columns", channelColumnsOperator),
    rerankMeta(),
  );
  registry.register(
    "channel_rank_norm",
    traceOperator("channel_rank_norm", channelRankNormOperator),
    rerankMeta(),
  );
  registry.register(
    "channel_tensor_idf",
    traceOperator("channel_tensor_idf", channelTensorIdfOperator),
    rerankMeta(),
  );
  registry.register(
    "channel_readout",
    traceOperator("channel_readout", channelReadoutOperator),
    rerankMeta(),
  );
  for (const [name, operator] of Object.entries({
    ...channelTopologyOperators,
    ...matchStudyOperators,
    ...feedbackOperators,
    ...retrievalAlternativeOperators,
    retrieval_route: routeByStructure,
    converged_responses: convergedResponsesOperator,
    converged_match: convergedMatchOperator,
    converged_address: convergedAddressOperator,
    retrieval_rrf: reciprocalRankFusionOperator,
  })) {
    registry.register(name, traceOperator(name, operator), rerankMeta());
  }
  registry.register(
    "converged_rerank",
    traceOperator("converged_rerank", convergedRerankOperator),
    rerankMeta(),
  );
  return registry;
}

export {
  CONVERGED_BIDIR_CROSS_RERANK_GRAPH,
  CONVERGED_RERANK_GRAPH,
  createConvergedRerankGraph,
  type ConvergedRerankGraphOptions,
};

export {
  CONSERVATIVE_SMOOTH_KSENSITIVE_OPTIONS,
  CONSERVATIVE_SMOOTH_KSENSITIVE_RERANK_GRAPH,
  DEFAULT_SMOOTH_KSENSITIVE_OPTIONS,
  DEFAULT_SMOOTH_KSENSITIVE_RERANK_GRAPH,
  createSmoothKSensitiveRerankGraph,
  type SmoothKSensitiveOptions,
} from "./smooth-ksensitive-rerank.ts";

export const RERANK_COMPUTE_REGISTRY = buildRerankRegistry();

export interface PiecewiseRerankGraphOptions {
  readonly id?: string;
  readonly qtfWeight?: number;
  readonly bm25fWeight?: number;
  readonly coverageWeight?: number;
  readonly proximityWeight?: number;
  readonly headWeight?: number;
  readonly recencyWeight?: number;
  readonly midTurnWeight?: number;
  readonly midChronoWeight?: number;
  readonly conceptWeight?: number;
  readonly dedupPoolSize?: number;
  readonly dedupLimit?: number;
  readonly jaccardThresh?: number;
  readonly dupPenalty?: number;
  readonly sessionWeight?: number;
  readonly temporalWeight?: number;
  readonly tailTurnWeight?: number;
  readonly lineageWeight?: number;
  readonly bands?: readonly BandSpec[];
}

export const HEAD_QTF_R3_SUBGRAPH: ComputeGraphSpec = {
  id: "head-qtf-010-r3-r5",
  nodes: [
    {
      id: "bm25",
      op: "incremental_bm25_score",
      params: { variant: "bm25_qtf", k1: 1.5, b: 0.75, k3: 8.0, weight: 0.1 },
    },
    { id: "r3", op: "r3_intent_boost", params: { weight: 0.12 } },
    { id: "r5", op: "r5_recency_boost", params: { weight: 0.02 } },
  ],
  edges: [
    { from: INPUT_NODE_ID, to: "bm25" },
    { from: "bm25", to: "r3" },
    { from: "r3", to: "r5" },
  ],
  output: "r5",
};

export const HEAD_BM25F_R3_SUBGRAPH: ComputeGraphSpec = {
  id: "head-bm25f-010-r3-r5",
  nodes: [
    { id: "bm25f", op: "bm25f_field_score", params: { weight: 0.1 } },
    { id: "r3", op: "r3_intent_boost", params: { weight: 0.12 } },
    { id: "r5", op: "r5_recency_boost", params: { weight: 0.02 } },
  ],
  edges: [
    { from: INPUT_NODE_ID, to: "bm25f" },
    { from: "bm25f", to: "r3" },
    { from: "r3", to: "r5" },
  ],
  output: "r5",
};

export const MID_DEDUP_RECENCY_SUBGRAPH: ComputeGraphSpec = {
  id: "mid-r5-wturn-wchrono-r1-40",
  nodes: [
    { id: "r5", op: "r5_recency_boost", params: { weight: 0.12 } },
    { id: "wturn", op: "w_turn_pivot", params: { weight: 0.55, anchorTopK: 5, maxRadius: 1 } },
    {
      id: "wchrono",
      op: "w_chrono_seq_pivot",
      params: { weight: 0.18, anchorTopK: 5, maxSteps: 2 },
    },
    {
      id: "r1",
      op: "r1_incremental_dedup",
      params: { poolSize: 40, jaccardThresh: 0.6, dupPenalty: 0.5, limit: 25 },
    },
  ],
  edges: [
    { from: INPUT_NODE_ID, to: "r5" },
    { from: "r5", to: "wturn" },
    { from: "wturn", to: "wchrono" },
    { from: "wchrono", to: "r1" },
  ],
  output: "r1",
};

export const TAIL_SESSION_TEMPORAL_SUBGRAPH: ComputeGraphSpec = {
  id: "tail-wsess-temp-turn",
  nodes: [
    { id: "ws", op: "w_session_pivot", params: { weight: 0.2 } },
    { id: "wt", op: "w_temporal_pivot", params: { weight: 0.1, anchorTopK: 5 } },
    { id: "wturn", op: "w_turn_pivot", params: { weight: 0.35, anchorTopK: 6, maxRadius: 1 } },
  ],
  edges: [
    { from: INPUT_NODE_ID, to: "ws" },
    { from: "ws", to: "wt" },
    { from: "wt", to: "wturn" },
  ],
  output: "wturn",
};

const HEAD_OPTION_KEYS = [
  "qtfWeight",
  "bm25fWeight",
  "coverageWeight",
  "proximityWeight",
  "headWeight",
] as const;

function hasCustomHeadOptions(options: PiecewiseRerankGraphOptions): boolean {
  return HEAD_OPTION_KEYS.some((key) => options[key] !== undefined);
}

function chainSerialNodes(
  id: string,
  nodes: readonly ComputeGraphSpec["nodes"][number][],
): ComputeGraphSpec {
  const edges: Array<{ from: string; to: string }> = [{ from: INPUT_NODE_ID, to: nodes[0]!.id }];
  for (let i = 1; i < nodes.length; i += 1) {
    edges.push({ from: nodes[i - 1]!.id, to: nodes[i]!.id });
  }
  return { id, nodes: [...nodes], edges, output: nodes[nodes.length - 1]!.id };
}

function resolveHeadSubgraph(options: PiecewiseRerankGraphOptions): ComputeGraphSpec {
  if (!hasCustomHeadOptions(options)) return HEAD_QTF_R3_SUBGRAPH;
  const primary =
    options.bm25fWeight !== undefined && options.qtfWeight === undefined
      ? { id: "bm25f", op: "bm25f_field_score", params: { weight: options.bm25fWeight } }
      : {
          id: "bm25",
          op: "incremental_bm25_score",
          params: {
            variant: "bm25_qtf",
            k1: 1.5,
            b: 0.75,
            k3: 8.0,
            weight: options.qtfWeight ?? 0.1,
          },
        };
  const nodes: ComputeGraphSpec["nodes"][number][] = [primary];
  if (options.coverageWeight !== undefined || options.proximityWeight !== undefined) {
    nodes.push({
      id: "qcov",
      op: "query_coverage_score",
      params: {
        coverageWeight: options.coverageWeight ?? 0.4,
        proximityWeight: options.proximityWeight ?? 0.1,
      },
    });
  }
  nodes.push(
    { id: "r3", op: "r3_intent_boost", params: { weight: options.headWeight ?? 0.12 } },
    { id: "r5", op: "r5_recency_boost", params: { weight: 0.02 } },
  );
  return chainSerialNodes(`${options.id ?? "piecewise"}-head`, nodes);
}

const MID_OPTION_KEYS = [
  "recencyWeight",
  "midTurnWeight",
  "midChronoWeight",
  "conceptWeight",
  "dedupPoolSize",
  "jaccardThresh",
  "dupPenalty",
  "dedupLimit",
] as const;

function hasCustomMidOptions(options: PiecewiseRerankGraphOptions): boolean {
  return MID_OPTION_KEYS.some((key) => options[key] !== undefined);
}

function resolveMidSubgraph(options: PiecewiseRerankGraphOptions): ComputeGraphSpec {
  if (!hasCustomMidOptions(options)) return MID_DEDUP_RECENCY_SUBGRAPH;
  const nodes: ComputeGraphSpec["nodes"][number][] = [
    { id: "r5", op: "r5_recency_boost", params: { weight: options.recencyWeight ?? 0.12 } },
    {
      id: "wturn",
      op: "w_turn_pivot",
      params: { weight: options.midTurnWeight ?? 0.55, anchorTopK: 5, maxRadius: 1 },
    },
    {
      id: "wchrono",
      op: "w_chrono_seq_pivot",
      params: { weight: options.midChronoWeight ?? 0.18, anchorTopK: 5, maxSteps: 2 },
    },
  ];
  if (options.conceptWeight !== undefined) {
    nodes.push({
      id: "wconcept",
      op: "w_concept_pivot",
      params: { weight: options.conceptWeight, anchorTopK: 5 },
    });
  }
  nodes.push({
    id: "r1",
    op: "r1_incremental_dedup",
    params: {
      poolSize: options.dedupPoolSize ?? 40,
      jaccardThresh: options.jaccardThresh ?? 0.6,
      dupPenalty: options.dupPenalty ?? 0.5,
      limit: options.dedupLimit ?? 25,
    },
  });
  return chainSerialNodes(`${options.id ?? "piecewise"}-mid`, nodes);
}

function resolveTailSubgraph(options: PiecewiseRerankGraphOptions): ComputeGraphSpec {
  if (
    options.sessionWeight === undefined &&
    options.temporalWeight === undefined &&
    options.tailTurnWeight === undefined &&
    options.lineageWeight === undefined
  ) {
    return TAIL_SESSION_TEMPORAL_SUBGRAPH;
  }
  const nodes: ComputeGraphSpec["nodes"][number][] = [
    { id: "ws", op: "w_session_pivot", params: { weight: options.sessionWeight ?? 0.2 } },
    {
      id: "wt",
      op: "w_temporal_pivot",
      params: { weight: options.temporalWeight ?? 0.1, anchorTopK: 5 },
    },
    {
      id: "wturn",
      op: "w_turn_pivot",
      params: { weight: options.tailTurnWeight ?? 0.35, anchorTopK: 6, maxRadius: 1 },
    },
  ];
  if (options.lineageWeight !== undefined) {
    nodes.push({
      id: "wlineage",
      op: "w_lineage_pivot",
      params: { weight: options.lineageWeight, anchorTopK: 5 },
    });
  }
  return chainSerialNodes(`${options.id ?? "piecewise"}-tail`, nodes);
}

/** Build a parameterized 3-band piecewise rerank ComputeGraphSpec. */
export function createPiecewiseRerankGraph(
  options: PiecewiseRerankGraphOptions = {},
): ComputeGraphSpec {
  return {
    id: options.id ?? "piecewise-qtf-r3-r1r5-wsess-temporal",
    nodes: [
      { id: "head_r3", op: "subgraph", subgraph: resolveHeadSubgraph(options) },
      { id: "mid_r1_r5", op: "subgraph", subgraph: resolveMidSubgraph(options) },
      { id: "tail_wsess", op: "subgraph", subgraph: resolveTailSubgraph(options) },
      {
        id: "stitch",
        op: "causal_band_stitch",
        params: {
          bands: options.bands ?? [
            { port: "head", endRank: 5 },
            { port: "mid", endRank: 20 },
            { port: "tail", endRank: 100 },
          ],
        },
      },
    ],
    edges: [
      { from: INPUT_NODE_ID, to: "head_r3" },
      { from: INPUT_NODE_ID, to: "mid_r1_r5" },
      { from: INPUT_NODE_ID, to: "tail_wsess" },
      { from: "head_r3", to: "stitch", port: "head" },
      { from: "mid_r1_r5", to: "stitch", port: "mid" },
      { from: "tail_wsess", to: "stitch", port: "tail" },
    ],
    output: "stitch",
  };
}

export const DEFAULT_PIECEWISE_RERANK_GRAPH: ComputeGraphSpec = createPiecewiseRerankGraph();

// Never pass an output demand through a rank fusion, a propagation step,
// a second bounded consumer or a custom graph with an ambiguous sink.
function terminalDemand(
  graph: ComputeGraphSpec,
  candidates: readonly RerankCandidate[],
  limit?: number,
) {
  if (limit === undefined || !Number.isSafeInteger(limit) || limit <= 0) return;
  const consumers = graph.nodes.filter(
    (node) =>
      node.op === "converged_rerank" || node.op === "late_readout" || node.op === "retrieval_route",
  );
  const sink = consumers[0];
  if (
    consumers.length !== 1 ||
    !sink?.params?.execution ||
    sink.id !== graph.output ||
    graph.edges.some((edge) => edge.from === sink.id)
  )
    return;
  return candidatePositions(candidates).size === candidates.length ? limit : undefined;
}

function rankGraphResult(
  candidates: readonly RerankCandidate[],
  queryText: string,
  graph: ComputeGraphSpec,
  trace?: EvaluationTrace,
  vocabulary?: RetrievalVocabulary,
  limit?: number,
  queryNeeds?: RerankContext["queryNeeds"],
  feedbackVectors?: RerankContext["feedbackVectors"],
  queryVector?: Float32Array,
  vectorSoa?: RerankContext["vectorSoa"],
  cjkPostings?: RerankContext["cjkPostings"],
  precomputedWhiteScores?: RerankContext["precomputedWhiteScores"],
  datafusionVectors?: RerankContext["datafusionVectors"],
  whiteningSoa?: RerankContext["whiteningSoa"],
  whiteningFrame?: RerankContext["whiteningFrame"],
): string[] | ScoredRanking {
  return evaluateSyncComputeGraph<
    readonly ScoredCandidateId[],
    string[] | ScoredRanking,
    RerankContext
  >(graph, RERANK_COMPUTE_REGISTRY, baseScored(candidates), {
    queryText,
    candidates,
    trace,
    vocabulary,
    queryNeeds,
    feedbackVectors,
    vectorSoa,
    whiteningSoa,
    whiteningFrame,
    cjkPostings,
    queryVector,
    precomputedWhiteScores,
    datafusionVectors,
    terminalLimit: terminalDemand(graph, candidates, limit),
  });
}

const RANK_IDS_OP = "piecewise_rank_ids";
const rankCost = { baseMs: 0.1, perItemUs: 6 };
const builtinRankingGeneration = RERANK_COMPUTE_REGISTRY.generation;
interface RankRequest {
  readonly candidates: readonly RerankCandidate[];
  readonly queryText: string;
}
const rankIdsOp = (inputs: Readonly<Record<string, unknown>>) => {
  const { candidates, queryText } = inputs.default as RankRequest;
  return rankGraphResult(
    candidates,
    queryText,
    CONSERVATIVE_SMOOTH_KSENSITIVE_RERANK_GRAPH,
  ) as string[];
};
defineLocalWorkerOperator(RANK_IDS_OP, rankIdsOp, import.meta.url);

for (const op of [
  "identity_rank",
  "r3_intent_boost",
  "r5_recency_boost",
  "r1_incremental_dedup",
  "w_session_pivot",
  "bm25f_field_score",
  "incremental_bm25_score",
  "query_coverage_score",
  "w_temporal_pivot",
  "w_concept_pivot",
  "w_lineage_pivot",
  "w_turn_pivot",
  "w_chrono_seq_pivot",
  "smooth_ksensitive_rank",
]) {
  defineLocalWorkerOperator(
    op,
    RERANK_COMPUTE_REGISTRY.get(op) as typeof rankIdsOp,
    import.meta.url,
  );
}

const rankingRegistry = new ComputeRegistry().register(RANK_IDS_OP, rankIdsOp, {
  effect: "pure",
  resources: { execution: "cpu" },
  costHint: rankCost,
});
const rankingGraph: ComputeGraphSpec = {
  id: "default-piecewise-ranking",
  nodes: [{ id: "rank", op: RANK_IDS_OP }],
  edges: [],
  output: "rank",
};

// A sealed pure subgraph is one placement decision. No engine, SQLite
// handle, vocabulary cache or trace callback crosses a worker boundary.
const CONVERGED_BATCH = "converged_rank_batch";
const CONVERGED_BIDIR_BATCH = "converged_bidir_rank_batch";
const batchCost = { baseMs: 0.1, perItemUs: 6 };
const bidirBatchCost = { baseMs: 0.3, perItemUs: 18 };
const batchRecipes = [
  createConvergedRerankGraph(),
  createConvergedRerankGraph({ id: "converged-bounded-v1", execution: "bounded" }),
  createConvergedRerankGraph({ id: "converged-columns-v1", execution: "bounded", columnar: true }),
  CONVERGED_BIDIR_CROSS_RERANK_GRAPH,
  CONVERGED_BIDIR_CROSS_V2_GRAPH,
  CONVERGED_BIDIR_CROSS_V3_GRAPH,
];
const FIRST_BIDIR_RECIPE = 3;
interface BatchRequest {
  readonly frame: CandidateFrame;
  readonly queryText: string;
  readonly recipe: number;
  readonly limit?: number;
  readonly profile: boolean;
}
interface BatchReply {
  readonly frameRanking: CandidateFrameRanking;
  readonly times: [string, number][];
  readonly counts: [string, number][];
}
// Only an inline fallback can reuse the engine's existing memo and warm SoA.
// A cloned request has a new identity and the worker normalizes its own input.
const localInlineFallback = new WeakMap<BatchRequest, () => BatchReply>();
function rankBatch(inputs: Readonly<Record<string, unknown>>): BatchReply {
  const req = inputs.default as BatchRequest;
  const inline = localInlineFallback.get(req);
  if (inline) return inline();
  const { frame, queryText, recipe, limit, profile } = req;
  const times: [string, number][] = [];
  const counts: [string, number][] = [];
  const trace = profile ? createBatchTrace(times, counts) : undefined;
  const unpacked = unpackCandidateFrame(frame);
  const ranking = rankGraphResult(
    unpacked.candidates,
    queryText,
    batchRecipes[recipe]!,
    trace,
    undefined,
    limit,
    undefined,
    unpacked.feedbackVectors,
    unpacked.queryVector,
    unpacked.vectorSoa,
    undefined,
    unpacked.precomputedWhiteScores,
    undefined,
    undefined,
    unpacked.whiteningFrame,
  ) as ScoredRanking;
  const { frameRanking, transferables } = packScoredRankingToFrame(unpacked.candidates, ranking);
  return withWorkerTransferables({ frameRanking, times, counts }, transferables);
}

function createBatchTrace(times: [string, number][], counts: [string, number][]) {
  return Object.assign(
    (name: string, value: number) => {
      times.push([name, value]);
    },
    {
      count: (name: string, value: number) => {
        counts.push([name, value]);
      },
    },
  );
}
defineLocalWorkerOperator(CONVERGED_BATCH, rankBatch, import.meta.url);
defineLocalWorkerOperator(CONVERGED_BIDIR_BATCH, rankBatch, import.meta.url);
rankingRegistry.register(CONVERGED_BATCH, rankBatch, {
  effect: "pure",
  resources: { execution: "cpu" },
  costHint: batchCost,
});
rankingRegistry.register(CONVERGED_BIDIR_BATCH, rankBatch, {
  effect: "pure",
  resources: { execution: "cpu" },
  costHint: bidirBatchCost,
});
const batchGraph: ComputeGraphSpec = {
  id: "converged-ranking-batch",
  nodes: [{ id: "rank", op: CONVERGED_BATCH }],
  edges: [],
  output: "rank",
};
const bidirBatchGraph: ComputeGraphSpec = {
  id: "converged-bidir-ranking-batch",
  nodes: [{ id: "rank", op: CONVERGED_BIDIR_BATCH }],
  edges: [],
  output: "rank",
};

function matchBatchRecipe(graph: ComputeGraphSpec): number {
  if (graph === CONSERVATIVE_SMOOTH_KSENSITIVE_RERANK_GRAPH) return -1;
  // Id alone cannot authorize substituting the worker's built-in graph.
  return batchRecipes.findIndex((r) => r.id === graph.id && isDeepStrictEqual(graph, r));
}

function batchOpForRecipe(recipe: number): {
  readonly op: string;
  readonly cost: { baseMs: number; perItemUs: number };
  readonly graph: ComputeGraphSpec;
} {
  return recipe >= FIRST_BIDIR_RECIPE
    ? { op: CONVERGED_BIDIR_BATCH, cost: bidirBatchCost, graph: bidirBatchGraph }
    : { op: CONVERGED_BATCH, cost: batchCost, graph: batchGraph };
}

interface BatchContextInputs {
  readonly queryVector?: Float32Array;
  readonly vectorSoa?: RerankContext["vectorSoa"];
  readonly whiteningSoa?: RerankContext["whiteningSoa"];
  readonly feedbackVectors?: RerankContext["feedbackVectors"];
  readonly precomputedWhiteScores?: RerankContext["precomputedWhiteScores"];
}

function resolveBatchWhiteningSnapshot(
  candidates: readonly RerankCandidate[],
  inputs: BatchContextInputs,
) {
  const basisSoa = inputs.whiteningSoa ?? inputs.vectorSoa;
  if (
    inputs.precomputedWhiteScores ||
    !inputs.queryVector?.length ||
    !basisSoa ||
    basisSoa.dimensions !== inputs.queryVector.length
  ) {
    return undefined;
  }
  return snapshotWhiteningFrame(basisSoa, candidates, inputs.queryVector.length);
}

function forwardBatchTrace(
  trace: EvaluationTrace | undefined,
  times: readonly [string, number][],
  counts: readonly [string, number][],
): void {
  if (!trace) return;
  for (const [name, value] of times) trace(name, value);
  for (const [name, value] of counts) trace.count?.(name, value);
}

function runInlineBatchFallback(
  candidates: readonly RerankCandidate[],
  queryText: string,
  recipe: number,
  limit: number | undefined,
  profile: boolean,
  vocabulary: RetrievalVocabulary | undefined,
  contextInputs: BatchContextInputs,
): BatchReply {
  const times: [string, number][] = [];
  const counts: [string, number][] = [];
  const trace = profile ? createBatchTrace(times, counts) : undefined;
  const ranking = rankGraphResult(
    candidates,
    queryText,
    batchRecipes[recipe]!,
    trace,
    vocabulary,
    limit,
    undefined,
    contextInputs.feedbackVectors,
    contextInputs.queryVector,
    contextInputs.vectorSoa,
    undefined,
    contextInputs.precomputedWhiteScores,
    undefined,
    contextInputs.whiteningSoa,
  ) as ScoredRanking;
  const { frameRanking } = packScoredRankingToFrame(candidates, ranking);
  return { frameRanking, times, counts };
}

async function rankConvergedBatch(
  candidates: readonly RerankCandidate[],
  queryText: string,
  recipe: number,
  limit: number | undefined,
  trace: EvaluationTrace | undefined,
  vocabulary: RetrievalVocabulary | undefined,
  contextInputs: BatchContextInputs,
) {
  const whiteningSnapshot = resolveBatchWhiteningSnapshot(candidates, contextInputs);
  const { frame, transferables } = packCandidateFrame(candidates, {
    queryVector: contextInputs.queryVector,
    vectorSoa: contextInputs.vectorSoa,
    feedbackVectors: contextInputs.feedbackVectors,
    precomputedWhiteScores: contextInputs.precomputedWhiteScores,
    whiteningSnapshot,
  });
  const request: BatchRequest = withWorkerTransferables(
    { frame, queryText, recipe, limit, profile: !!trace },
    transferables,
  );
  localInlineFallback.set(request, () =>
    runInlineBatchFallback(
      candidates,
      queryText,
      recipe,
      limit,
      !!trace,
      vocabulary,
      contextInputs,
    ),
  );
  const spec = batchOpForRecipe(recipe).graph;
  const profile = trace && traceGraphExecution(trace, "ranking.");
  const { frameRanking, times, counts } = await executeComputeGraph<BatchRequest, BatchReply>(
    spec,
    rankingRegistry,
    request,
    undefined,
    undefined,
    undefined,
    profile?.diagnostics,
    { itemEstimate: candidates.length },
  );
  profile?.report();
  forwardBatchTrace(trace, times, counts);
  return applyCandidateFrameRanking(candidates, frameRanking, limit);
}

function builtinRanking(queryNeeds: RerankContext["queryNeeds"], size: number) {
  return (
    !queryNeeds && size >= 2 && RERANK_COMPUTE_REGISTRY.generation === builtinRankingGeneration
  );
}

function selectConvergedBatchRecipe(
  graph: ComputeGraphSpec,
  size: number,
  sharedScan: unknown,
  datafusionVectors: unknown,
): number {
  if (datafusionVectors) return -1;
  const recipe = matchBatchRecipe(graph);
  if (recipe < 0) return -1;
  const target = batchOpForRecipe(recipe);
  const scheduler = getRuntimeScheduler();
  if (sharedScan && !scheduler.hasIdleWorker(target.op)) return -1;
  const approxPayloadBytes = size * 180 + 512;
  return scheduler.canOffloadBatch(target.op, target.cost, size, approxPayloadBytes) ? recipe : -1;
}

function shouldYieldForWorkerReply(
  builtin: boolean,
  sharedScan: unknown,
  datafusionVectors: unknown,
): boolean {
  if (!builtin || sharedScan || datafusionVectors) return false;
  const scheduler = getRuntimeScheduler();
  return (
    scheduler.isThroughputPipelineActive() &&
    scheduler.hasConcurrentForegroundWork() &&
    !scheduler.hasIdleWorker(CONVERGED_BIDIR_BATCH)
  );
}

async function tryConvergedBatch(
  candidates: readonly RerankCandidate[],
  queryText: string,
  graph: ComputeGraphSpec,
  sharedScan: unknown,
  datafusionVectors: unknown,
  limit: number | undefined,
  trace: EvaluationTrace | undefined,
  vocabulary: RetrievalVocabulary | undefined,
  contextInputs: BatchContextInputs,
): Promise<RerankCandidate[] | undefined> {
  if (shouldYieldForWorkerReply(true, sharedScan, datafusionVectors)) {
    // Let libuv drain already-completed worker message events before deciding placement.
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  // cjkPostings is only an optional inverted-index accelerator for full text scan.
  const recipe = selectConvergedBatchRecipe(
    graph,
    candidates.length,
    sharedScan,
    datafusionVectors,
  );
  if (recipe < 0) {
    if (!datafusionVectors && matchBatchRecipe(graph) >= 0) {
      trace?.count?.("ranking.workerNodes", 0);
    }
    return undefined;
  }
  return rankConvergedBatch(candidates, queryText, recipe, limit, trace, vocabulary, contextInputs);
}

/** Search can share CPU placement across concurrent requests with larger candidate batches. */
export async function rankCandidatesForSearch(
  candidates: readonly RerankCandidate[],
  queryText: string,
  graph: ComputeGraphSpec = CONSERVATIVE_SMOOTH_KSENSITIVE_RERANK_GRAPH,
  trace?: EvaluationTrace,
  vocabulary?: RetrievalVocabulary,
  limit?: number,
  queryNeeds?: RerankContext["queryNeeds"],
  feedbackVectors?: RerankContext["feedbackVectors"],
  queryVector?: Float32Array,
  vectorSoa?: RerankContext["vectorSoa"],
  cjkPostings?: RerankContext["cjkPostings"],
  precomputedWhiteScores?: RerankContext["precomputedWhiteScores"],
  datafusionVectors?: RerankContext["datafusionVectors"],
  whiteningSoa?: RerankContext["whiteningSoa"],
): Promise<RerankCandidate[]> {
  const builtin = builtinRanking(queryNeeds, candidates.length);
  const sharedScan = vectorSoa && builtin && currentScan();
  if (builtin) {
    const batched = await tryConvergedBatch(
      candidates,
      queryText,
      graph,
      sharedScan,
      datafusionVectors,
      limit,
      trace,
      vocabulary,
      { queryVector, vectorSoa, whiteningSoa, feedbackVectors, precomputedWhiteScores },
    );
    if (batched) return batched;
  }
  if (sharedScan) {
    const result = await executeComputeGraph<
      readonly ScoredCandidateId[],
      string[] | ScoredRanking,
      RerankContext
    >(graph, RERANK_COMPUTE_REGISTRY, baseScored(candidates), {
      candidates,
      queryText,
      trace,
      vocabulary,
      queryNeeds,
      feedbackVectors,
      queryVector,
      vectorSoa,
      whiteningSoa,
      cjkPostings,
      precomputedWhiteScores,
      datafusionVectors,
      sharedScan,
      terminalLimit: terminalDemand(graph, candidates, limit),
    });
    return orderedRanking(result, candidates, limit);
  }
  if (
    !builtin ||
    vocabulary ||
    graph !== CONSERVATIVE_SMOOTH_KSENSITIVE_RERANK_GRAPH ||
    !getRuntimeScheduler().exceedsOffloadFloor(RANK_IDS_OP, rankCost, candidates.length)
  ) {
    return rerankCandidatesWithGraph(
      candidates,
      queryText,
      graph,
      trace,
      vocabulary,
      limit,
      queryNeeds,
      feedbackVectors,
      queryVector,
      vectorSoa,
      cjkPostings,
      precomputedWhiteScores,
      datafusionVectors,
      whiteningSoa,
    );
  }
  const profile = trace && traceGraphExecution(trace, "ranking.");
  const ids = await executeComputeGraph<RankRequest, string[]>(
    rankingGraph,
    rankingRegistry,
    { candidates, queryText },
    undefined,
    undefined,
    undefined,
    profile?.diagnostics,
    { itemEstimate: candidates.length },
  );
  profile?.report();
  const ranked = applyRanks(candidates, ids);
  return limit === undefined ? ranked : ranked.slice(0, limit);
}

/** Apply explicit score readouts or preserve the score scale of legacy ID-only graphs. */
export function rerankCandidatesWithGraph<T extends RerankCandidate>(
  candidates: readonly T[],
  queryText: string,
  graph: ComputeGraphSpec = CONSERVATIVE_SMOOTH_KSENSITIVE_RERANK_GRAPH,
  trace?: EvaluationTrace,
  vocabulary?: RetrievalVocabulary,
  limit?: number,
  queryNeeds?: RerankContext["queryNeeds"],
  feedbackVectors?: RerankContext["feedbackVectors"],
  queryVector?: Float32Array,
  vectorSoa?: RerankContext["vectorSoa"],
  cjkPostings?: RerankContext["cjkPostings"],
  precomputedWhiteScores?: RerankContext["precomputedWhiteScores"],
  datafusionVectors?: RerankContext["datafusionVectors"],
  whiteningSoa?: RerankContext["whiteningSoa"],
): T[] {
  if (candidates.length < 2) return candidates.slice(0, limit);
  const result = rankGraphResult(
    candidates,
    queryText,
    graph,
    trace,
    vocabulary,
    limit,
    queryNeeds,
    feedbackVectors,
    queryVector,
    vectorSoa,
    cjkPostings,
    precomputedWhiteScores,
    datafusionVectors,
    whiteningSoa,
  );
  return orderedRanking(result, candidates, limit);
}
function orderedRanking<T extends RerankCandidate>(
  result: string[] | ScoredRanking,
  candidates: readonly T[],
  limit?: number,
) {
  const ordered = Array.isArray(result)
    ? applyRanks(candidates, result)
    : applyScoredRanking(candidates, result, limit);
  return limit === undefined || ordered.length === limit ? ordered : ordered.slice(0, limit);
}

function applyScoredRanking<T extends RerankCandidate>(
  candidates: readonly T[],
  { scores }: ScoredRanking,
  limit?: number,
): T[] {
  const positions = candidatePositions(candidates);
  const used = new Uint8Array(candidates.length);
  const ordered: T[] = [];
  for (const { id, score, tailPick } of scores) {
    const row = positions.get(id);
    if (row === undefined || used[row] || !Number.isFinite(score)) continue;
    ordered.push({ ...candidates[row]!, combinedScore: score, ...(tailPick ? { tailPick } : {}) });
    if (ordered.length === limit) return ordered;
    used[row] = 1;
  }
  for (const row of positions.values()) if (!used[row]) ordered.push(candidates[row]!);
  return ordered;
}

function applyRanks<T extends RerankCandidate>(
  candidates: readonly T[],
  rankedIds: readonly string[],
): T[] {
  const baseScores = candidates
    .map((candidate) => candidate.combinedScore)
    .sort((left, right) => right - left);
  const byId = candidatesById(candidates);
  const seen = new Set<string>();
  const ordered: T[] = [];
  for (const id of rankedIds) {
    const item = byId.get(id);
    if (!item || seen.has(id)) continue;
    seen.add(id);
    ordered.push(item);
  }
  for (const candidate of candidates) {
    if (!seen.has(candidate.id)) ordered.push(candidate);
  }
  return ordered.map((candidate, index) => ({
    ...candidate,
    combinedScore: baseScores[index] ?? candidate.combinedScore,
  }));
}
