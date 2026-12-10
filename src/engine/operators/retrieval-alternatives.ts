import type { ComputeGraphSpec, ComputeOperator } from "../../compute/compute-graph.ts";
import { CONVERGED_RERANK_GRAPH } from "./converged-rerank.ts";
import type { turnAddress } from "./match-response.ts";
import { compareScored, type RerankContext, type ScoredRanking } from "./rerank-types.ts";
import { standardizeResponse } from "./response-readout.ts";

type Ranking = Float64Array;
type Address = ReturnType<typeof turnAddress>;
type Filter = "ppr" | "polynomial";

function rank(candidates: RerankContext["candidates"], values: Ranking): ScoredRanking {
  return { scores: candidates.map(({ id }, i) => ({ id, score: values[i]! })).sort(compareScored) };
}

/** Compute confidence from the gap between the leading response and the runner-up. */
function adaptiveWeights(column: Float64Array) {
  const z = standardizeResponse(column);
  let first = -Infinity;
  let second = -Infinity;
  for (const value of z) {
    if (value > first) {
      second = first;
      first = value;
    } else {
      second = Math.max(second, value);
    }
  }
  const active = z.some((value) => value !== 0);
  return { z, weight: active ? 1 + Math.max(0, first - second) : 0 };
}

const adaptiveReadout: ComputeOperator<RerankContext> = (inputs, { candidates }) => {
  const channels = (inputs.default as readonly Float64Array[]).map(adaptiveWeights);
  const total = channels.reduce((sum, channel) => sum + channel.weight, 0);
  if (!total)
    return rank(
      candidates,
      Float64Array.from(candidates, (row) => row.combinedScore),
    );
  const values = Float64Array.from(
    candidates,
    (_, i) => channels.reduce((sum, { z, weight }) => sum + weight * z[i]!, 0) / total,
  );
  const best = values.reduce((maximum, score) => Math.max(maximum, score), 0);
  const shift = best > 700 ? best : 0;
  return rank(
    candidates,
    values.map((score) => Math.exp(score - shift)),
  );
};

/** Apply the transpose of the row-stochastic walk to candidate mass. */
export function walkCandidateMass(values: Ranking, addresses: Address): Ranking {
  const next = new Float64Array(values.length);
  for (const [i, row] of addresses.entries()) {
    if (!row.length) {
      next[i] = next[i]! + values[i]!;
      continue;
    }
    const share = values[i]! / row.length;
    for (const j of row) next[j] = next[j]! + share;
  }
  return next;
}

function filterCandidateMass(seed: Ranking, addresses: Address, filter: Filter): Ranking {
  if (filter === "polynomial") {
    const one = walkCandidateMass(seed, addresses);
    const two = walkCandidateMass(one, addresses);
    return seed.map((value, i) => 0.6 * value + 0.3 * one[i]! + 0.1 * two[i]!);
  }
  let state = seed;
  for (let step = 0; step < 16; step++) {
    state = walkCandidateMass(state, addresses).map((value, i) => 0.25 * seed[i]! + 0.75 * value);
  }
  return state;
}

const graphFilter: ComputeOperator<RerankContext> = (inputs, { candidates }, params) => {
  const { scores } = inputs.default as ScoredRanking;
  if (scores.length < 2) return { scores };
  const byId = new Map(scores.map(({ id, score }) => [id, score]));
  const z = standardizeResponse(Float64Array.from(candidates, ({ id }) => byId.get(id)!));
  if (!z.some((score) => score !== 0)) return { scores };
  const best = z.reduce((maximum, score) => Math.max(maximum, score), -Infinity);
  const seed = z.map((score) => Math.exp(score - best));
  const sum = seed.reduce((total, value) => total + value, 0);
  return rank(
    candidates,
    filterCandidateMass(
      seed.map((value) => value / sum),
      inputs.address as Address,
      params.filter as Filter,
    ),
  );
};

export const retrievalAlternativeOperators = {
  retrieval_adaptive_readout: adaptiveReadout,
  retrieval_graph_filter: graphFilter,
};

export function createRetrievalAlternativeGraph(
  id: string,
  readout: "converged" | "adaptive" | "adaptive-offset",
  filter?: Filter,
): ComputeGraphSpec {
  const base =
    readout === "converged"
      ? CONVERGED_RERANK_GRAPH
      : adaptiveReadoutGraph(id, readout === "adaptive-offset");
  if (!filter) return { ...base, id };
  return {
    id,
    nodes: [
      ...base.nodes,
      ...(readout === "converged" ? [] : [{ id: "address", op: "converged_address" }]),
      { id: "filter", op: "retrieval_graph_filter", params: { filter } },
    ],
    edges: [
      ...base.edges,
      { from: base.output!, to: "filter" },
      { from: "address", to: "filter", port: "address" },
    ],
    output: "filter",
  };
}

function adaptiveReadoutGraph(id: string, offset: boolean): ComputeGraphSpec {
  return {
    id,
    nodes: [
      { id: "channels", op: "channel_columns" },
      ...(offset ? [{ id: "offset", op: "channel_expand_offsets" }] : []),
      { id: "adaptive", op: "retrieval_adaptive_readout" },
    ],
    edges: [
      ...(offset ? [{ from: "channels", to: "offset" }] : []),
      { from: offset ? "offset" : "channels", to: "adaptive" },
    ],
    output: "adaptive",
  };
}
