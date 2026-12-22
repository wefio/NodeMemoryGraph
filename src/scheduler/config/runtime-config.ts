import { feedbackGraph } from "../../engine/operators/evidence-feedback.ts";
import {
  materializeBoundGraph,
  type ConfigLayer,
  type SubgraphOverrideSpec,
} from "./capability-config.ts";
import type { ComputeGraphSpec } from "../../compute/compute-graph.ts";
import { createLateInteractionGraph } from "../../engine/operators/match-response.ts";
import { createChannelTopologyGraph } from "../../engine/operators/channel-topology.ts";
import { createChannelResponseGraph } from "../../engine/operators/channel-response-graph.ts";
import type { MemoryEngineGraphOptions } from "../../engine/engine.ts";
import {
  CONSERVATIVE_SMOOTH_KSENSITIVE_RERANK_GRAPH,
  DEFAULT_PIECEWISE_RERANK_GRAPH,
  DEFAULT_SMOOTH_KSENSITIVE_RERANK_GRAPH,
  HEAD_BM25F_R3_SUBGRAPH,
  HEAD_QTF_R3_SUBGRAPH,
  MID_DEDUP_RECENCY_SUBGRAPH,
  TAIL_SESSION_TEMPORAL_SUBGRAPH,
  createPiecewiseRerankGraph,
} from "../../engine/operators/piecewise-rerank.ts";
import {
  createResidualRetrievalGraph,
  PACKED_SMOOTH_KSENSITIVE_RERANK_GRAPH,
  STATIC_MEAN_CURVE_RERANK_GRAPH,
} from "../../engine/operators/smooth-ksensitive-rerank.ts";
import {
  CONVERGED_BIDIR_CROSS_RERANK_GRAPH,
  CONVERGED_BIDIR_CROSS_V2_GRAPH,
  CONVERGED_BIDIR_CROSS_V3_GRAPH,
  CONVERGED_RERANK_GRAPH,
  createConvergedRerankGraph,
} from "../../engine/operators/converged-rerank.ts";
import {
  adaptiveReadoutGraph,
  pprResponseGraph,
  createRetrievalAlternativeGraph,
} from "../../engine/operators/retrieval-alternatives.ts";
import { CONVERGED_DEFAULT_LENGTH_EXPONENT } from "../../engine/operators/converged-scorer.ts";
import {
  createUnifiedSearchGraph,
  DEFAULT_ENGINE_SEARCH_GRAPH,
  UNIFIED_CONVERGED_SEARCH_GRAPH,
} from "../../engine/search-compute-graph.ts";
import {
  ASSOCIATIVE_CMR_SEARCH_GRAPH,
  ASSOCIATIVE_GNN_SEARCH_GRAPH,
  ASSOCIATIVE_OUTLET_SLOTTED_SEARCH_GRAPH,
  ASSOCIATIVE_SPREADING_SEARCH_GRAPH,
  ASSOCIATIVE_TAVERN_RESIDUAL_SEARCH_GRAPH,
  ASSOCIATIVE_WORLD_INFO_SEARCH_GRAPH,
} from "../../engine/operators/associative-activation.ts";
import { ASSOCIATIVE_EXTERNAL_ATTENTION_SEARCH_GRAPH } from "../../engine/operators/associative-attention.ts";
import {
  DEFAULT_GET_CONTEXT_GRAPH,
  DEFAULT_NEIGHBORHOOD_GRAPH,
  DEFAULT_PROJECT_GRAPH,
  DEFAULT_USER_PROFILE_GRAPH,
} from "../../engine/view-compute-graphs.ts";
import {
  DEFAULT_LIFECYCLE_PLAN_GRAPH,
  DEFAULT_REMEMBER_PLAN_GRAPH,
} from "../../engine/write-compute-graphs.ts";
import { DEFAULT_HTTP_PROFILE_GRAPH } from "../../host/http/http-profile-view.ts";
import { DEFAULT_HTTP_SEARCH_GRAPH } from "../../host/http/http-search-graph.ts";
import { DEFAULT_HTTP_WRITE_PREPROCESS_GRAPH } from "../../host/http/http-write-preprocess.ts";
export {
  loadSharedL1Config,
  resolveParameterConfig,
  type EffectiveAutoRecallPolicy,
  type EffectiveOptimizationPolicy,
  type EffectiveParameterConfig,
  type EffectiveRuntimePolicy,
  type ResolveParameterConfigOptions,
} from "./parameter-config.ts";

import {
  resolveParameterBundle,
  type EffectiveParameterConfig,
  type ResolveParameterConfigOptions,
} from "./parameter-config.ts";

export interface EffectiveNmgConfig extends EffectiveParameterConfig {
  resolveGraph(contractId: string, override?: SubgraphOverrideSpec): ComputeGraphSpec;
  inspect(): {
    readonly effective: Record<string, unknown>;
    readonly resultIdentityHash: string;
    readonly provenance: Record<string, import("./capability-config.ts").ConfigProvenanceEntry>;
    readonly boundContracts: Record<
      string,
      { graphId: string; layer: ConfigLayer; source: string }
    >;
  };
}

export const NMG_L0_CONTRACT_GRAPHS: Readonly<Record<string, ComputeGraphSpec>> = {
  "memory.search": UNIFIED_CONVERGED_SEARCH_GRAPH,
  "memory.candidate_rerank": CONVERGED_BIDIR_CROSS_V3_GRAPH,
  "memory.get_context": DEFAULT_GET_CONTEXT_GRAPH,
  "memory.neighborhood": DEFAULT_NEIGHBORHOOD_GRAPH,
  "memory.graph_projection": DEFAULT_PROJECT_GRAPH,
  "memory.user_profile": DEFAULT_USER_PROFILE_GRAPH,
  "memory.write_plan": DEFAULT_REMEMBER_PLAN_GRAPH,
  "memory.lifecycle_plan": DEFAULT_LIFECYCLE_PLAN_GRAPH,
  "memory.http_clause_fusion": DEFAULT_HTTP_SEARCH_GRAPH,
  "memory.write_preprocess": DEFAULT_HTTP_WRITE_PREPROCESS_GRAPH,
  "memory.http_profile": DEFAULT_HTTP_PROFILE_GRAPH,
};

export const NMG_NAMED_RECIPES: Readonly<Record<string, ComputeGraphSpec>> = {
  // Converged production default & budgeted recipes
  "unified-search-converged-v1": UNIFIED_CONVERGED_SEARCH_GRAPH,
  "unified-converged-4096-v1": createUnifiedSearchGraph("snapshot", undefined, {
    deferredNodes: true,
    characterBudget: 4096,
    lengthExponent: CONVERGED_DEFAULT_LENGTH_EXPONENT,
  }),
  "unified-row-memo-v1": createUnifiedSearchGraph("snapshot", undefined, {
    deferredNodes: true,
    cacheVocabulary: true,
  }),
  "unified-cached-exact-v1": createUnifiedSearchGraph("snapshot", undefined, {
    deferredNodes: true,
    vectorRead: "cached-exact",
  }),
  "unified-converged-16000-v1": createUnifiedSearchGraph("snapshot", undefined, {
    deferredNodes: true,
    characterBudget: 16000,
    lengthExponent: CONVERGED_DEFAULT_LENGTH_EXPONENT,
  }),
  "converged-bidir-cross-v3": CONVERGED_BIDIR_CROSS_V3_GRAPH,
  "converged-bidir-cross-v2": CONVERGED_BIDIR_CROSS_V2_GRAPH,
  "converged-bidir-cross-v1": CONVERGED_BIDIR_CROSS_RERANK_GRAPH,
  "converged-retrieval-v1": CONVERGED_RERANK_GRAPH,
  "converged-anchor-v1": createConvergedRerankGraph({
    id: "converged-anchor-v1",
    linear: "anchor",
  }),
  "joint-anchor-v1": createConvergedRerankGraph({
    id: "joint-anchor-v1",
    linear: "anchor",
    joint: { relation: "session", mode: "triple" },
  }),
  "joint-readout-v1": createConvergedRerankGraph({
    id: "joint-readout-v1",
    execution: "bounded",
    joint: { relation: "session", mode: "triple", placement: "readout", weight: 0.35 },
  }),
  "evidence-bounded-v1": createConvergedRerankGraph({
    id: "evidence-bounded-v1",
    feedback: true,
    execution: "bounded",
  }),
  "evidence-feedback-v1": feedbackGraph(CONVERGED_RERANK_GRAPH, "evidence-feedback-v1"),
  "evidence-light-v1": feedbackGraph(CONVERGED_RERANK_GRAPH, "evidence-light-v1", 0.25),
  "evidence-raw-v1": feedbackGraph(CONVERGED_RERANK_GRAPH, "evidence-raw-v1", 0.5, false),
  "converged-columns-v1": createConvergedRerankGraph({
    id: "converged-columns-v1",
    execution: "bounded",
    columnar: true,
  }),
  "converged-bounded-v1": createConvergedRerankGraph({
    id: "converged-bounded-v1",
    execution: "bounded",
  }),
  "converged-floor-v1": createConvergedRerankGraph({
    id: "converged-floor-v1",
    execution: "floor",
  }),
  "converged-rrf-v1": createConvergedRerankGraph({ id: "converged-rrf-v1", fusion: "rrf" }),
  "rrf-residual-v1": createConvergedRerankGraph({ id: "rrf-residual-v1", fusion: "residual" }),
  "ppr-after-v1": pprResponseGraph("ppr-after-v1", ["turn"], "after"),
  "ppr-session-v1": pprResponseGraph("ppr-session-v1", ["session"]),
  "ppr-day-v1": pprResponseGraph("ppr-day-v1", ["day"]),
  "ppr-reference-v1": pprResponseGraph("ppr-reference-v1", ["reference"]),
  "ppr-multi-v1": pprResponseGraph("ppr-multi-v1", ["turn", "day", "session", "reference"]),
  "ppr-offset-v1": pprResponseGraph("ppr-offset-v1", ["turn"], "adaptive", true),
  "ppr-anchor-v1": pprResponseGraph(
    "ppr-anchor-v1",
    ["turn", "day", "session", "reference"],
    "anchor",
    true,
  ),
  "match-ppr-v1": adaptiveReadoutGraph("match-ppr-v1", false, "ppr"),
  "match-heat-v1": adaptiveReadoutGraph("match-heat-v1", false, "heat"),
  "offset-heat-v1": adaptiveReadoutGraph("offset-heat-v1", true, "heat"),
  "entropy-v1": adaptiveReadoutGraph("entropy-v1", false, undefined, true),
  "final-heat-v1": createRetrievalAlternativeGraph("final-heat-v1", "converged", "heat"),
  "structure-router-v1": {
    id: "structure-router-v1",
    nodes: [{ id: "route", op: "retrieval_route", params: { execution: "bounded" } }],
    edges: [],
    output: "route",
  },
  "late-needs-v1": createLateInteractionGraph("late-needs-v1", { needs: true }),
  "late-turn-v1": createLateInteractionGraph("late-turn-v1"),
  "late-relation-v1": createLateInteractionGraph("late-relation-v1", { relation: true }),
  "late-project-v1": createLateInteractionGraph("late-project-v1", { projectFirst: true }),
  "adaptive-fusion-v1": createRetrievalAlternativeGraph("adaptive-fusion-v1", "adaptive"),
  "adaptive-offset-v1": createRetrievalAlternativeGraph("adaptive-offset-v1", "adaptive-offset"),
  "converged-ppr-v1": createRetrievalAlternativeGraph("converged-ppr-v1", "converged", "ppr"),
  "converged-polynomial-v1": createRetrievalAlternativeGraph(
    "converged-polynomial-v1",
    "converged",
    "polynomial",
  ),
  "adaptive-polynomial-v1": createRetrievalAlternativeGraph(
    "adaptive-polynomial-v1",
    "adaptive",
    "polynomial",
  ),
  "unified-search-mmr-v1": createUnifiedSearchGraph("snapshot", undefined, {
    deferredNodes: true,
    setObjective: "mmr",
  }),
  "unified-search-coverage-v1": createUnifiedSearchGraph("snapshot", undefined, {
    deferredNodes: true,
    setObjective: "expected-coverage",
    budgetBackfill: true,
  }),
  // Rollback recipes preserved for staged rollout safety
  "unified-search-snapshot-v1": createUnifiedSearchGraph("snapshot"),
  "unified-search-shortlist-v1": createUnifiedSearchGraph("shortlist"),
  "legacy-engine-search-v1": DEFAULT_ENGINE_SEARCH_GRAPH,
  // Optional / archived research recipes retained for reproducible ablations
  "unified-bm25-v1": createUnifiedSearchGraph("snapshot", undefined, {
    channels: "bm25",
    rawScores: true,
  }),
  "unified-embedding-v1": createUnifiedSearchGraph("snapshot", undefined, {
    channels: "embedding",
    rawScores: true,
  }),
  "unified-channel-fusion-v1": createUnifiedSearchGraph("snapshot", undefined, { rawScores: true }),
  "unified-snapshot-vocabulary-v1": createUnifiedSearchGraph("snapshot", undefined, {
    cacheVocabulary: true,
  }),
  "unified-snapshot-deferred-v1": createUnifiedSearchGraph("snapshot", undefined, {
    deferredNodes: true,
  }),
  "unified-snapshot-vector-scan-v1": createUnifiedSearchGraph("snapshot", undefined, {
    vectorRead: "eligible-scan",
  }),
  "unified-lexical-math-v1": createUnifiedSearchGraph("snapshot", undefined, { channels: "bm25" }),
  "unified-length-4096-v1": createUnifiedSearchGraph("snapshot", undefined, {
    characterBudget: 4096,
    lengthExponent: 0.75,
  }),
  "unified-length-16000-v1": createUnifiedSearchGraph("snapshot", undefined, {
    characterBudget: 16000,
    lengthExponent: 0.75,
  }),
  "channel-topology-a-v1": createChannelTopologyGraph("channel-topology-a-v1", "a"),
  "channel-topology-b-v1": createChannelTopologyGraph("channel-topology-b-v1", "b"),
  "channel-topology-b-tidf-v1": createChannelTopologyGraph("channel-topology-b-tidf-v1", "b", {
    useRankNorm: false,
  }),
  "channel-topology-b-bidir-v1": createChannelTopologyGraph("channel-topology-b-bidir-v1", "b", {
    anchoredRay: { prior: "anchor", gain: 0.1 },
  }),
  "channel-topology-c-v1": createChannelTopologyGraph("channel-topology-c-v1", "c"),
  "channel-topology-d-v1": createChannelTopologyGraph("channel-topology-d-v1", "d"),
  "channel-topology-c-mix-v1": createChannelTopologyGraph("channel-topology-c-mix-v1", "c", {
    profileMix: true,
  }),
  "channel-length-16000-v1": createUnifiedSearchGraph("snapshot", undefined, {
    deferredNodes: true,
    characterBudget: 16000,
    lengthExponent: 0.5,
  }),
  "channel-expected-length-16000-v1": createUnifiedSearchGraph("snapshot", undefined, {
    deferredNodes: true,
    characterBudget: 16000,
    setObjective: "expected-coverage",
    lengthExponent: 0.5,
    budgetPenalty: 0.5,
    budgetBackfill: true,
  }),
  "channel-residual-readout-v1": createChannelResponseGraph(
    "channel-residual-readout-v1",
    ["offset", "rank-norm", "tensor-idf"],
    0.15,
  ),
  "grouped-tidf-readout-v1": createResidualRetrievalGraph(
    "grouped-tidf-readout-v1",
    ["tensor-idf"],
    0.15,
  ),
  "unified-expected-coverage-4096-v1": createUnifiedSearchGraph("snapshot", undefined, {
    characterBudget: 4096,
    setObjective: "expected-coverage",
    budgetPenalty: 0.5,
    budgetBackfill: true,
  }),
  "unified-expected-coverage-16000-v1": createUnifiedSearchGraph("snapshot", undefined, {
    characterBudget: 16000,
    setObjective: "expected-coverage",
    budgetPenalty: 0.5,
    budgetBackfill: true,
  }),
  "profile-mix-readout-v1": createResidualRetrievalGraph(
    "profile-mix-readout-v1",
    ["profile-mix"],
    0.15,
  ),
  "grouped-rank-readout-v1": createResidualRetrievalGraph(
    "grouped-rank-readout-v1",
    ["grouped-rank"],
    0.15,
  ),
  "source-offset-readout-v1": createResidualRetrievalGraph(
    "source-offset-readout-v1",
    ["source-offset"],
    0.15,
  ),
  "compact-residual-readout-v1": createResidualRetrievalGraph(
    "compact-residual-readout-v1",
    ["profile-mix", "grouped-rank", "source-offset"],
    0.25,
    "mean-curve",
  ),
  "piecewise-qtf-default": DEFAULT_PIECEWISE_RERANK_GRAPH,
  "piecewise-bm25f": createPiecewiseRerankGraph({ id: "piecewise-bm25f", bm25fWeight: 0.1 }),
  "smooth-ksensitive-v1": DEFAULT_SMOOTH_KSENSITIVE_RERANK_GRAPH,
  "smooth-ksensitive-conservative": CONSERVATIVE_SMOOTH_KSENSITIVE_RERANK_GRAPH,
  "smooth-packed-lexical-v1": PACKED_SMOOTH_KSENSITIVE_RERANK_GRAPH,
  "smooth-static-mean-curve-v1": STATIC_MEAN_CURVE_RERANK_GRAPH,
  "head-qtf-r3": HEAD_QTF_R3_SUBGRAPH,
  "head-bm25f-r3": HEAD_BM25F_R3_SUBGRAPH,
  "mid-dedup-recency": MID_DEDUP_RECENCY_SUBGRAPH,
  "tail-session-temporal": TAIL_SESSION_TEMPORAL_SUBGRAPH,
  "associative-world-info-v1": ASSOCIATIVE_WORLD_INFO_SEARCH_GRAPH,
  "associative-spreading-v1": ASSOCIATIVE_SPREADING_SEARCH_GRAPH,
  "associative-cmr-stateful-v1": ASSOCIATIVE_CMR_SEARCH_GRAPH,
  "associative-gnn-gat-v1": ASSOCIATIVE_GNN_SEARCH_GRAPH,
  "associative-tavern-residual-v1": ASSOCIATIVE_TAVERN_RESIDUAL_SEARCH_GRAPH,
  "associative-outlet-slotted-v1": ASSOCIATIVE_OUTLET_SLOTTED_SEARCH_GRAPH,
  "associative-external-attention-v1": ASSOCIATIVE_EXTERNAL_ATTENTION_SEARCH_GRAPH,
};

export function bindMemoryEngineConfig(config: EffectiveNmgConfig): MemoryEngineGraphOptions {
  return {
    searchGraph: config.resolveGraph("memory.search"),
    rerankGraph: config.resolveGraph("memory.candidate_rerank"),
    getGraph: config.resolveGraph("memory.get_context"),
    neighborhoodGraph: config.resolveGraph("memory.neighborhood"),
    projectGraph: config.resolveGraph("memory.graph_projection"),
    userProfileGraph: config.resolveGraph("memory.user_profile"),
    rememberPlanGraph: config.resolveGraph("memory.write_plan"),
    lifecyclePlanGraph: config.resolveGraph("memory.lifecycle_plan"),
    configIdentity: config.resultIdentityHash,
    runtime: config.runtime,
    optimization: config.optimization,
  };
}

/** Resolve unified L0 -> L1 -> L2 configuration with provenance and bound ComputeGraphSpec access. */
export function resolveEffectiveNmgConfig(
  options: ResolveParameterConfigOptions = {},
): EffectiveNmgConfig {
  const { bundle, parameters } = resolveParameterBundle(options);
  for (const contractId of bundle.bindingProvenance.keys()) {
    if (!Object.hasOwn(NMG_L0_CONTRACT_GRAPHS, contractId)) {
      throw new Error(`No L0 graph catalog entry for contract '${contractId}'`);
    }
  }

  const policy = {
    allowAlgorithmicOverrides: bundle.allowAlgorithmicOverrides,
    allowedAlgorithmicVariants: bundle.allowedAlgorithmicVariants,
  };

  const resolveGraph = (contractId: string, override?: SubgraphOverrideSpec): ComputeGraphSpec => {
    const base = NMG_L0_CONTRACT_GRAPHS[contractId];
    if (!Object.hasOwn(NMG_L0_CONTRACT_GRAPHS, contractId))
      throw new Error(`No L0 graph catalog entry for contract '${contractId}'`);
    const effectiveOverride = override ?? bundle.bindings[contractId];
    return materializeBoundGraph(contractId, base, effectiveOverride, NMG_NAMED_RECIPES, policy);
  };

  const inspect = () => {
    const boundContracts: Record<string, { graphId: string; layer: ConfigLayer; source: string }> =
      {};
    for (const contractId of Object.keys(NMG_L0_CONTRACT_GRAPHS)) {
      const resolved = resolveGraph(contractId);
      const prov = bundle.bindingProvenance.get(contractId) ?? {
        layer: "L0" as const,
        source: "builtin",
      };
      boundContracts[contractId] = { graphId: resolved.id, ...prov };
    }
    return {
      effective: bundle.values,
      resultIdentityHash: bundle.resultIdentityHash,
      provenance: Object.fromEntries(bundle.provenance),
      boundContracts,
    };
  };

  return {
    ...parameters,
    resolveGraph,
    inspect,
  };
}
