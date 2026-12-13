import type { ComputeGraphSpec, ComputeOperator } from "../../compute/compute-graph.ts";
import { appendAnchorReadout } from "./channel-topology.ts";
import { CONVERGED_RERANK_GRAPH } from "./converged-rerank.ts";
import { evaluationKernel, type Addressing } from "./qkv.ts";
import { relationAddress, turnRows, type TurnRuns } from "./match-response.ts";
import {
  compareScored,
  getRerankCandidateIndex,
  type RerankContext,
  type ScoredRanking,
} from "./rerank-types.ts";
import { fitTensorIdfColumn, standardizeResponse } from "./response-readout.ts";

type Ranking = Float64Array;
type Address = Addressing;
type Filter = "ppr" | "polynomial" | "heat";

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

// Normalized information deficit of nonnegative candidate mass.
function entropyWeights(column: Float64Array) {
  const fitted = fitTensorIdfColumn(column);
  if (!fitted) return { z: column, weight: 0 };
  const mass = fitted.normalized.reduce((sum, x) => sum + x, 0);
  let entropy = 0;
  for (const x of fitted.normalized) {
    const p = x / mass;
    if (p > 0) entropy -= p * Math.log(p);
  }
  return {
    z: standardizeResponse(column),
    weight: Math.max(0, 1 - entropy / Math.log(column.length)),
  };
}

const adaptiveReadout: ComputeOperator<RerankContext> = (inputs, { candidates }, params) => {
  const channels = (inputs.default as readonly Float64Array[]).map(
    params?.entropy ? entropyWeights : adaptiveWeights,
  );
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

export function filterCandidateMass(seed: Ranking, addresses: Address, filter: Filter): Ranking {
  if (filter === "heat") {
    // t=1, degree 6, renormalize the retained Poisson weights.
    let power = seed;
    const sum = seed.slice();
    let coefficient = 1;
    let total = 1;
    for (let i = 1; i <= 6; i++) {
      power = walkCandidateMass(power, addresses);
      coefficient /= i;
      total += coefficient;
      for (let j = 0; j < sum.length; j++) sum[j] = sum[j]! + coefficient * power[j]!;
    }
    return sum.map((x) => x / total);
  }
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

function addressRows(address: Address | TurnRuns): Address {
  return "runs" in address ? turnRows(address) : address;
}

const graphFilter: ComputeOperator<RerankContext> = (inputs, { candidates }, params) => {
  const { scores } = inputs.default as ScoredRanking;
  if (scores.length < 2) return { scores };
  const byId = new Map(scores.map(({ id, score }) => [id, score]));
  const aligned = Float64Array.from(candidates, ({ id }) => byId.get(id)!);
  if (params.direct)
    return rank(
      candidates,
      filterCandidateMass(aligned, addressRows(inputs.address as Address | TurnRuns), "ppr"),
    );
  const z = standardizeResponse(aligned);
  if (!z.some((score) => score !== 0)) return { scores };
  const best = z.reduce((maximum, score) => Math.max(maximum, score), -Infinity);
  const seed = z.map((score) => Math.exp(score - best));
  const sum = seed.reduce((total, value) => total + value, 0);
  return rank(
    candidates,
    filterCandidateMass(
      seed.map((value) => value / sum),
      addressRows(inputs.address as Address | TurnRuns),
      params.filter as Filter,
    ),
  );
};

type Relation = "turn" | "session" | "day" | "reference";

/** Partition addresses share a single list per group. Missing values stay
 * isolated, in particular for document corpora without event timestamps. */
export function partitionAddress(context: RerankContext, relation: "session" | "day"): Address {
  const { candidates } = context;
  const days =
    relation === "day"
      ? getRerankCandidateIndex(candidates, context.vocabulary, context.packedLexical).eventDays()
      : undefined;
  const groups = new Map<string, number[]>();
  return candidates.map((row, i) => {
    const key = days ? days.get(row.id) : row.sessionId;
    if (!key) return [i];
    let group = groups.get(key);
    if (!group) {
      group = [];
      groups.set(key, group);
    }
    group.push(i);
    return group;
  });
}

/** For a uniform partition P²=P, so every PPR iterate after the first
 * equals restart*X + (1-restart)*PX. Compute each group mean once. */
export function partitionPpr(column: Ranking, groups: Address) {
  const out = column.slice();
  for (const [i, group] of groups.entries()) {
    if (group.length < 2 || i !== group[0]) continue;
    let sum = 0;
    for (const j of group) sum += column[j]!;
    const mean = sum / group.length;
    for (const j of group) out[j] = 0.25 * column[j]! + 0.75 * mean;
  }
  return out;
}

const relationOperator: ComputeOperator<RerankContext> = (_, context, params) =>
  params.relation === "reference"
    ? relationAddress(context.candidates)
    : partitionAddress(context, params.relation === "day" ? "day" : "session");

const joinResponses: ComputeOperator<RerankContext> = (inputs, _, params) => {
  const columns = [...(inputs.default as readonly Ranking[])];
  for (const relation of params.relations as Relation[])
    columns.push(...(inputs[relation] as Ranking[]));
  return columns;
};

// Keep the original response available to the readout. Identity addresses
// provide no new evidence and must not duplicate a channel's vote.
const expandDiffusion = evaluationKernel(
  (context, columns: readonly Ranking[], input: Address | TurnRuns, params) => {
    const address = addressRows(input);
    if (columns.some((column) => column.length !== address.length))
      throw new RangeError("Diffusion requires aligned response columns");
    const partition = params.relation === "session" || params.relation === "day";
    const active = address.some((row, i) =>
      partition ? row.length > 1 : row.some((j) => j !== i),
    );
    const base = params.onlyGenerated ? [] : columns;
    if (!active) return base;
    context.trace?.count?.("generated." + String(params.relation ?? "turn"), columns.length);
    const responses = columns.map((column) =>
      partition && params.filter === "ppr"
        ? partitionPpr(column, address)
        : filterCandidateMass(column, address, params.filter as Filter),
    );
    return [...base, ...responses];
  },
);

export const retrievalAlternativeOperators = {
  retrieval_relation: relationOperator,
  retrieval_join_responses: joinResponses,
  retrieval_expand_diffusion: expandDiffusion,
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

/** Independent kernels share X. Joining once prevents duplicating X or
 * silently turning parallel propagation into P2(P1(X)). */
export function pprResponseGraph(
  id: string,
  relations: readonly Relation[],
  readout: "adaptive" | "anchor" | "after" = "adaptive",
  offset = false,
): ComputeGraphSpec {
  const base = adaptiveReadoutGraph(id, offset);
  if (readout === "after") {
    if (relations.length !== 1 || relations[0] !== "turn")
      throw new RangeError("Scalar control uses turn addresses");
    return {
      id,
      nodes: [
        ...base.nodes,
        { id: "address", op: "converged_address" },
        { id: "after", op: "retrieval_graph_filter", params: { direct: true } },
      ],
      edges: [
        ...base.edges,
        { from: "adaptive", to: "after" },
        { from: "address", to: "after", port: "address" },
      ],
      output: "after",
    };
  }
  const source = offset ? "offset" : "channels";
  const unique = [...new Set(relations)];
  const nodes = base.nodes.filter((node) => node.id !== "adaptive");
  const edges = base.edges.filter((edge) => edge.to !== "adaptive");
  nodes.push({ id: "space", op: "retrieval_join_responses", params: { relations: unique } });
  edges.push({ from: source, to: "space" });
  for (const relation of unique) {
    const address = "address-" + relation;
    nodes.push(
      {
        id: address,
        op: relation === "turn" ? "converged_address" : "retrieval_relation",
        params: { relation },
      },
      {
        id: relation,
        op: "retrieval_expand_diffusion",
        params: { filter: "ppr", relation, onlyGenerated: true },
      },
    );
    edges.push(
      { from: source, to: relation, port: "match" },
      { from: address, to: relation, port: "address" },
      { from: relation, to: "space", port: relation },
    );
  }
  if (readout === "adaptive") {
    nodes.push({ id: "order", op: "retrieval_adaptive_readout" });
    edges.push({ from: "space", to: "order" });
  } else {
    appendAnchorReadout(nodes, edges, "space", {});
  }
  return { id, nodes, edges, output: "order" };
}

export function adaptiveReadoutGraph(
  id: string,
  offset: boolean,
  diffusion?: Filter,
  entropy = false,
): ComputeGraphSpec {
  const source = offset ? "offset" : "channels";
  return {
    id,
    nodes: [
      { id: "channels", op: "channel_columns" },
      ...(offset ? [{ id: "offset", op: "channel_expand_offsets" }] : []),
      ...(diffusion
        ? [
            { id: "address", op: "converged_address" },
            { id: "diffusion", op: "retrieval_expand_diffusion", params: { filter: diffusion } },
          ]
        : []),
      { id: "adaptive", op: "retrieval_adaptive_readout", params: { entropy } },
    ],
    edges: [
      ...(offset ? [{ from: "channels", to: "offset" }] : []),
      ...(diffusion
        ? [
            { from: source, to: "diffusion", port: "match" },
            { from: "address", to: "diffusion", port: "address" },
          ]
        : []),
      { from: diffusion ? "diffusion" : source, to: "adaptive" },
    ],
    output: "adaptive",
  };
}
