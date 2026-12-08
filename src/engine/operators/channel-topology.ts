import type { ComputeGraphSpec, ComputeOperator } from "../../compute/compute-graph.ts";
import {
  channelBidirOperator,
  channelPoolOperator,
  channelProfileMixOperator,
  channelQueryResidualOperator,
  projectChannelDirection,
} from "./channel-directions.ts";
import { offsetResponseColumns } from "./offset-response.ts";
import { compareScored, numParam, type RerankContext, type ScoredRanking } from "./rerank-types.ts";
import { responseScale, standardizeResponse } from "./response-readout.ts";

export type ChannelTopology = "a" | "b" | "c" | "d";

const augment: ComputeOperator<RerankContext> = (inputs, { candidates }) => {
  const columns = inputs.default as readonly [Float64Array, Float64Array];
  return [...columns, ...offsetResponseColumns(candidates, ...columns)];
};

function scored(candidates: RerankContext["candidates"], scores: Float64Array): ScoredRanking {
  return {
    scores: candidates.map(({ id }, i) => ({ id, score: scores[i]! })).sort(compareScored),
  };
}

const anchored: ComputeOperator<RerankContext> = (inputs, { candidates }, params) => {
  const anchor = Float64Array.from(candidates, ({ combinedScore }) => combinedScore);
  const amplitude = numParam(params, "strength", 0.15) * responseScale(anchor).std;
  const ranks = inputs.ranks as Float64Array | undefined;
  const idf = standardizeResponse(inputs.idf as Float64Array);
  const delta = ranks ? standardizeResponse(ranks.map((rank, i) => rank + idf[i]!)) : idf;
  return scored(
    candidates,
    anchor.map((value, i) => value + amplitude * delta[i]!),
  );
};

const projected: ComputeOperator<RerankContext> = (inputs, { candidates }) =>
  scored(
    candidates,
    projectChannelDirection(inputs.default as Parameters<typeof projectChannelDirection>[0]),
  );

export const channelTopologyOperators = {
  channel_expand_offsets: augment,
  channel_anchor_score: anchored,
  channel_pool_a: channelPoolOperator,
  channel_bidir: channelBidirOperator,
  channel_profile_mix: channelProfileMixOperator,
  channel_query_residual: channelQueryResidualOperator,
  channel_project: projected,
};

export function createChannelTopologyGraph(
  id: string,
  topology: ChannelTopology,
  {
    strength = 0.15,
    profileMix = false,
    useRankNorm = true,
    refineDirection = true,
  }: {
    readonly strength?: number;
    readonly profileMix?: boolean;
    readonly useRankNorm?: boolean;
    readonly refineDirection?: boolean;
  } = {},
): ComputeGraphSpec {
  const nodes: ComputeGraphSpec["nodes"][number][] = [{ id: "base", op: "channel_columns" }];
  const edges: ComputeGraphSpec["edges"][number][] = [];
  let source = "base";
  if (topology !== "a") {
    nodes.push({ id: "expanded", op: "channel_expand_offsets" });
    edges.push({ from: source, to: "expanded" });
    source = "expanded";
  }
  if (topology === "a" || topology === "b") {
    nodes.push(
      { id: "idf", op: "channel_tensor_idf" },
      { id: "order", op: "channel_anchor_score", params: { strength } },
    );
    edges.push({ from: source, to: "idf" }, { from: "idf", to: "order", port: "idf" });
    if (useRankNorm) {
      nodes.push({ id: "ranks", op: "channel_rank_norm" });
      edges.push({ from: source, to: "ranks" }, { from: "ranks", to: "order", port: "ranks" });
    }
  } else {
    nodes.push({ id: "pool", op: "channel_pool_a" });
    edges.push({ from: source, to: "pool" });
    source = "pool";
    if (refineDirection) {
      nodes.push({ id: "bidir", op: "channel_bidir" });
      edges.push({ from: source, to: "bidir" });
      source = "bidir";
    }
    if (profileMix) {
      nodes.push({ id: "mix", op: "channel_profile_mix" });
      edges.push({ from: source, to: "mix" });
      source = "mix";
    }
    if (topology === "d") {
      nodes.push({ id: "residual", op: "channel_query_residual" });
      edges.push({ from: source, to: "residual" });
      source = "residual";
    }
    nodes.push({ id: "order", op: "channel_project" });
    edges.push({ from: source, to: "order" });
  }
  return { id, nodes, edges, output: "order" };
}
