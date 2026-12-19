import type { ComputeGraphSpec, ComputeOperator } from "../../compute/compute-graph.ts";
import {
  standardizedPriorCorrection,
  channelBidirOperator,
  channelPoolOperator,
  channelProfileMixOperator,
  channelQueryResidualOperator,
  projectChannelDirection,
} from "./channel-directions.ts";
import { channelBasisOperator, channelPropertyOperator } from "./channel-properties.ts";
import { offsetResponseColumns } from "./offset-response.ts";
import { compareScored, numParam, type RerankContext, type ScoredRanking } from "./rerank-types.ts";
import {
  responseScale,
  standardizeResponse,
  standardizeResponseInPlace,
  standardizeWithScale,
} from "./response-readout.ts";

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

function anchorValues(candidates: RerankContext["candidates"]): Float64Array {
  return Float64Array.from(candidates, ({ combinedScore }) => combinedScore);
}

const combined: ComputeOperator<RerankContext> = (inputs, { candidates }, params) => {
  const anchor = anchorValues(candidates);
  const amplitude = numParam(params, "strength", 0.15) * responseScale(anchor).std;
  const ranks = inputs.ranks as Float64Array | undefined;
  const idf = standardizeResponse(inputs.idf as Float64Array);
  const delta = ranks ? standardizeResponse(ranks.map((rank, i) => rank + idf[i]!)) : idf;
  return anchor.map((value, i) => value + amplitude * delta[i]!);
};

const anchored: ComputeOperator<RerankContext> = (inputs, context, params) =>
  scored(context.candidates, combined(inputs, context, params) as Float64Array);

const anchoredBidir: ComputeOperator<RerankContext> = (inputs, { candidates }, params) => {
  const baseline = inputs.anchor as Float64Array;
  const prior = params.prior === "f0" ? anchorValues(candidates) : baseline;
  const direction = inputs.pool as Parameters<typeof standardizedPriorCorrection>[0];
  const { z, std } = standardizeWithScale(prior);
  const correction = standardizeResponseInPlace(standardizedPriorCorrection(direction, z));
  const gain =
    numParam(params, "gain", 0) * (prior === baseline ? std : responseScale(baseline).std);
  return scored(
    candidates,
    baseline.map((value, i) => value + gain * correction[i]!),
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
  channel_anchor_values: combined,
  channel_anchored_bidir: anchoredBidir,
  channel_properties: channelPropertyOperator,
  channel_basis_columns: channelBasisOperator,
  channel_pool_a: channelPoolOperator,
  channel_bidir: channelBidirOperator,
  channel_profile_mix: channelProfileMixOperator,
  channel_query_residual: channelQueryResidualOperator,
  channel_project: projected,
  channel_direction_values: (inputs: Readonly<Record<string, unknown>>) =>
    projectChannelDirection(inputs.default as Parameters<typeof projectChannelDirection>[0]),
};

interface ChannelGraphOptions {
  readonly strength?: number;
  readonly profileMix?: boolean;
  readonly useRankNorm?: boolean;
  readonly refineDirection?: boolean;
  readonly propertyMask?: number;
  readonly columnLimit?: number;
  readonly anchoredRay?: { readonly prior: "f0" | "anchor"; readonly gain: number };
}

type Nodes = ComputeGraphSpec["nodes"][number][];
type Edges = ComputeGraphSpec["edges"][number][];

export function appendAnchorReadout(
  nodes: Nodes,
  edges: Edges,
  source: string,
  { strength = 0.15, useRankNorm = true, profileMix = false, anchoredRay }: ChannelGraphOptions,
): void {
  const ray = anchoredRay && anchoredRay.gain > 0 ? anchoredRay : undefined;
  const readout = ray ? "anchor" : "order";
  appendAnchorIdf(nodes, edges, source, profileMix, Boolean(ray));
  nodes.push({
    id: readout,
    op: ray ? "channel_anchor_values" : "channel_anchor_score",
    params: { strength },
  });
  edges.push({ from: "idf", to: readout, port: "idf" });
  if (useRankNorm) {
    nodes.push({ id: "ranks", op: "channel_rank_norm" });
    edges.push({ from: source, to: "ranks" }, { from: "ranks", to: readout, port: "ranks" });
  }
  if (ray) {
    nodes.push({ id: "order", op: "channel_anchored_bidir", params: ray });
    edges.push(
      { from: "pool", to: "order", port: "pool" },
      { from: readout, to: "order", port: "anchor" },
    );
  }
}

function appendAnchorIdf(
  nodes: Nodes,
  edges: Edges,
  source: string,
  balance: boolean,
  ray: boolean,
): void {
  if (!balance && !ray) {
    nodes.push({ id: "idf", op: "channel_tensor_idf" });
    edges.push({ from: source, to: "idf" });
    return;
  }
  nodes.push({ id: "pool", op: "channel_pool_a" }, { id: "idf", op: "channel_direction_values" });
  edges.push({ from: source, to: "pool" });
  if (!balance) {
    edges.push({ from: "pool", to: "idf" });
    return;
  }
  nodes.push({ id: "idf-mix", op: "channel_profile_mix" });
  edges.push({ from: "pool", to: "idf-mix" }, { from: "idf-mix", to: "idf" });
}

function appendProjectionReadout(
  nodes: Nodes,
  edges: Edges,
  source: string,
  topology: "c" | "d",
  { refineDirection = true, profileMix = false }: ChannelGraphOptions,
): void {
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

export function createChannelTopologyGraph(
  id: string,
  topology: ChannelTopology,
  options: ChannelGraphOptions = {},
): ComputeGraphSpec {
  const { propertyMask = 0, columnLimit = 0 } = options;
  const nodes: ComputeGraphSpec["nodes"][number][] = [{ id: "base", op: "channel_columns" }];
  const edges: ComputeGraphSpec["edges"][number][] = [];
  let source = "base";
  if (topology !== "a") {
    nodes.push({ id: "expanded", op: "channel_expand_offsets" });
    edges.push({ from: source, to: "expanded" });
    source = "expanded";
  }
  if (propertyMask) {
    nodes.push({ id: "properties", op: "channel_properties", params: { mask: propertyMask } });
    edges.push({ from: source, to: "properties" });
    source = "properties";
  }
  if (columnLimit >= 2) {
    nodes.push({ id: "basis", op: "channel_basis_columns", params: { limit: columnLimit } });
    edges.push({ from: source, to: "basis" });
    source = "basis";
  }
  if (topology === "a" || topology === "b") appendAnchorReadout(nodes, edges, source, options);
  else appendProjectionReadout(nodes, edges, source, topology, options);
  return { id, nodes, edges, output: "order" };
}
