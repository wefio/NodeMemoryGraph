import {
  INPUT_NODE_ID,
  type ComputeGraphSpec,
  type ComputeOperator,
} from "../../compute/compute-graph.ts";
import { compareScored, numParam, type RerankContext } from "./rerank-types.ts";
import {
  reciprocalRankResponse,
  responseScale,
  standardizeResponse,
  tensorIdfResponse,
} from "./response-readout.ts";

export const channelColumnsOperator: ComputeOperator<RerankContext> = (_inputs, { candidates }) => [
  Float64Array.from(candidates, ({ bm25 }) => bm25 ?? 0),
  Float64Array.from(candidates, ({ vectorScore }) => vectorScore ?? 0),
];

export const channelRankNormOperator: ComputeOperator<RerankContext> = (inputs) =>
  reciprocalRankResponse(inputs.default as readonly Float64Array[]);

export const channelTensorIdfOperator: ComputeOperator<RerankContext> = (inputs) =>
  tensorIdfResponse(inputs.default as readonly Float64Array[]);

export const channelReadoutOperator: ComputeOperator<RerankContext> = (
  inputs,
  { candidates },
  params,
) => {
  const anchor = Float64Array.from(candidates, ({ combinedScore }) => combinedScore);
  const amplitude = numParam(params, "strength", 0) * responseScale(anchor).std;
  const residuals = Object.entries(inputs)
    .filter(([port]) => port !== "default")
    .map(([, values]) => standardizeResponse(values as Float64Array));
  const delta = standardizeResponse(
    anchor.map((_, i) => residuals.reduce((sum, response) => sum + response[i]!, 0)),
  );
  return candidates
    .map(({ id }, i) => ({ id, score: anchor[i]! + amplitude * delta[i]! }))
    .sort(compareScored)
    .map(({ id }) => id);
};

const residualOps = {
  offset: "source_offset_response",
  "rank-norm": "channel_rank_norm",
  "tensor-idf": "channel_tensor_idf",
} as const;

export type ChannelResidual = keyof typeof residualOps;

/** Full-axis response graph with F0 as its anchor and optional channel-only residuals. */
export function createChannelResponseGraph(
  id: string,
  residuals: readonly ChannelResidual[],
  strength: number,
): ComputeGraphSpec {
  if (!Number.isFinite(strength) || strength < 0) {
    throw new RangeError("Residual strength must be finite and nonnegative");
  }
  const selected = strength ? [...new Set(residuals)] : [];
  const needsColumns = selected.some((name) => name !== "offset");
  return {
    id,
    nodes: [
      ...(needsColumns ? [{ id: "channels", op: "channel_columns" }] : []),
      ...selected.map((id) => ({ id, op: residualOps[id] })),
      { id: "order", op: "channel_readout", params: { strength } },
    ],
    edges: selected.flatMap((name) => [
      { from: name === "offset" ? INPUT_NODE_ID : "channels", to: name },
      { from: name, to: "order", port: name },
    ]),
    output: "order",
  };
}
