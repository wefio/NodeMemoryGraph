import type { ComputeGraphSpec, ComputeOperator } from "../../compute/compute-graph.ts";
import { normalize } from "../memory-normalization.ts";
import { bm25Idf, bm25TfFraction } from "./bm25-pool.ts";
import { createChannelTopologyGraph } from "./channel-topology.ts";
import {
  collectTermFrequencyFrame,
  readTermFrequencyFrame,
  type TermFrequencyFrame,
} from "./incremental-bm25.ts";
import { contiguousRuns } from "./offset-response.ts";
import {
  compareScored,
  getRerankCandidateIndex,
  numParam,
  type RerankContext,
  type ScoredRanking,
} from "./rerank-types.ts";
import { fitTensorIdfColumn, responseScale, standardizeResponse } from "./response-readout.ts";
import { searchTerms } from "./search-ranking.ts";

export interface MatchColumn {
  readonly values: Float64Array;
  readonly observed?: Uint8Array;
  readonly frequency?: number;
}

type Addressing = readonly (readonly number[])[];
export type MatchTransform = "raw" | "normalized" | "saturated";
export type MatchIdf = "tensor" | "term" | "none";
export type MatchAddress = "none" | "turn" | "relation" | "turn-relation";

export interface MatchStudyOptions {
  readonly transform?: MatchTransform;
  readonly idf?: MatchIdf;
  readonly address?: MatchAddress;
  readonly propagateFirst?: boolean;
  readonly unique?: boolean;
  readonly multi?: boolean;
  readonly exactControl?: boolean;
  readonly strength?: number;
  readonly matcher?: "frequency" | "literal";
}

export function propagateMatchColumn(column: MatchColumn, addresses: Addressing): MatchColumn {
  const values = new Float64Array(addresses.length);
  const observed = column.observed ? new Uint8Array(addresses.length) : undefined;
  for (const [i, neighbors] of addresses.entries()) {
    let sum = 0;
    let count = 0;
    for (const j of neighbors) {
      if (column.observed && !column.observed[j]) continue;
      sum += column.values[j]!;
      count++;
    }
    values[i] = count ? sum / count : 0;
    if (observed) observed[i] = Number(count > 0);
  }
  return { ...column, values, observed };
}

function turnAddress(candidates: RerankContext["candidates"]): Addressing {
  const rows = candidates.map((_, i) => [i]);
  for (const run of contiguousRuns(candidates)) {
    for (const [i, { index }] of run.entries()) {
      rows[index] = run.slice(Math.max(0, i - 1), i + 2).map((turn) => turn.index);
    }
  }
  return rows;
}

function relationAddress(candidates: RerankContext["candidates"]): Addressing {
  const byId = new Map(candidates.map(({ id }, i) => [id, i]));
  return candidates.map(({ relatedMemoryIds, supersedesId }, i) => {
    const row = new Set([i]);
    const ids = new Set(relatedMemoryIds);
    if (supersedesId) ids.add(supersedesId);
    for (const id of ids) {
      const found = byId.get(id);
      if (found !== undefined) row.add(found);
    }
    return [...row];
  });
}

function termColumns(frame: TermFrequencyFrame): MatchColumn[] {
  const width = frame.qTerms.length;
  return frame.qTerms.map((_, j) => ({
    values: Float64Array.from(frame.dlArr, (_, i) => frame.tfGrid[i * width + j]!),
    frequency: frame.dfArr[j]!,
  }));
}

function transformTerms(
  columns: readonly MatchColumn[],
  frame: TermFrequencyFrame,
  transform: MatchTransform,
): readonly MatchColumn[] {
  if (transform === "raw") return columns;
  const lengths = Float64Array.from(frame.dlArr, (length) => 0.25 + 0.75 * (length / frame.avg));
  return columns.map((column) => ({
    ...column,
    values: column.values.map((tf, i) =>
      transform === "saturated" ? bm25TfFraction(tf, 1.5 * lengths[i]!) : tf / lengths[i]!,
    ),
  }));
}

function fitObserved(column: MatchColumn) {
  if (!column.observed) return fitTensorIdfColumn(column.values);
  const mask = column.observed;
  const fit = fitTensorIdfColumn(column.values.filter((_, i) => mask[i] !== 0));
  if (!fit) return undefined;
  let j = 0;
  return { ...fit, normalized: column.values.map((_, i) => (mask[i] ? fit.normalized[j++]! : 0)) };
}

function sameColumn(a: MatchColumn, b: MatchColumn, mode: MatchIdf): boolean {
  if (
    Boolean(a.observed) !== Boolean(b.observed) ||
    (mode === "term" && a.frequency !== b.frequency)
  )
    return false;
  return a.values.every((value, i) => value === b.values[i] && a.observed?.[i] === b.observed?.[i]);
}

export function reduceMatchColumns(
  columns: readonly MatchColumn[],
  mode: MatchIdf,
  unique = false,
): Float64Array {
  const retained = unique
    ? columns.filter((col, i) => columns.findIndex((other) => sameColumn(col, other, mode)) === i)
    : columns;
  const output = new Float64Array(columns[0]?.values.length ?? 0);
  let norm = 0;
  for (const column of retained) {
    const fit = fitObserved(column);
    if (!fit) continue;
    const weight = matchWeight(mode, column, fit.weight);
    norm += weight * weight;
    for (let i = 0; i < output.length; i++) output[i] = output[i]! + weight * fit.normalized[i]!;
  }
  const scale = Math.sqrt(norm);
  return scale > 0 ? output.map((value) => value / scale) : output;
}

function matchWeight(mode: MatchIdf, column: MatchColumn, tensorWeight: number): number {
  if (mode === "none") return 1;
  if (mode === "term" && column.frequency !== undefined)
    return bm25Idf(column.values.length, column.frequency);
  return tensorWeight;
}

/** A live adapter exposes an explicit year match and the already-aggregated dense response. */
function otherSources({ candidates, queryText }: RerankContext): MatchColumn[] {
  const years = new Set(queryText.match(/(?<![0-9])(?:19|20)[0-9]{2}(?![0-9])/gu) ?? []);
  const semantic: MatchColumn = {
    values: Float64Array.from(candidates, ({ vectorScore }) => vectorScore ?? 0),
    observed: Uint8Array.from(candidates, ({ vectorScore }) => Number(vectorScore !== undefined)),
  };
  if (!years.size) return [semantic];
  return [
    semantic,
    {
      values: Float64Array.from(candidates, ({ eventTime }) =>
        Number(years.has(eventTime?.slice(0, 4) ?? "")),
      ),
      observed: Uint8Array.from(candidates, ({ eventTime }) => Number(Boolean(eventTime))),
    },
  ];
}

interface MatchResponses {
  readonly lexical: readonly MatchColumn[];
  readonly other: readonly MatchColumn[];
}

function literalFrame({ candidates, queryText }: RerankContext): TermFrequencyFrame | undefined {
  const terms = searchTerms(queryText);
  if (!candidates.length || !terms.length) return undefined;
  const rows = candidates.map(({ statement }) => normalize(statement));
  const width = terms.length;
  const tfGrid = new Int32Array(rows.length * width);
  const dlArr = Int32Array.from(rows, ({ length }) => length);
  const dfArr = new Int32Array(width);
  for (const [i, text] of rows.entries()) {
    for (const [j, term] of terms.entries()) {
      const hit = Number(text.includes(term));
      tfGrid[i * width + j] = hit;
      dfArr[j] = dfArr[j]! + hit;
    }
  }
  return {
    qTerms: terms.map((term) => [term, 1]),
    tfGrid,
    dlArr,
    dfArr,
    avg: Math.max(1e-9, dlArr.reduce((sum, length) => sum + length, 0) / rows.length),
  };
}

const frequencyOperator: ComputeOperator<RerankContext> = (_inputs, context, params) => {
  if (params.matcher === "literal") return literalFrame(context);
  getRerankCandidateIndex(context.candidates, undefined, true);
  return collectTermFrequencyFrame(context.candidates, context.queryText);
};

function addressPasses(context: RerankContext, address: MatchAddress): Addressing[] {
  const passes: Addressing[] = [];
  if (address === "turn" || address === "turn-relation")
    passes.push(turnAddress(context.candidates));
  if (address === "relation" || address === "turn-relation")
    passes.push(relationAddress(context.candidates));
  return passes;
}

const responseOperator: ComputeOperator<RerankContext> = (
  inputs,
  context,
  parameters,
): MatchResponses => {
  const frame = inputs.default as TermFrequencyFrame | undefined;
  const params = parameters as MatchStudyOptions;
  const passes = addressPasses(context, params.address ?? "none");
  const apply = (columns: readonly MatchColumn[]) =>
    passes.reduce(
      (values, pass) => values.map((column) => propagateMatchColumn(column, pass)),
      columns,
    );
  const original = frame ? termColumns(frame) : [];
  const maps = (columns: readonly MatchColumn[]) =>
    frame ? transformTerms(columns, frame, params.transform ?? "raw") : [];
  const lexical =
    params.propagateFirst && params.transform === "saturated" && frame
      ? apply(transformTerms(original, frame, "normalized")).map((column) => ({
          ...column,
          values: column.values.map((term) => bm25TfFraction(term, 1.5)),
        }))
      : apply(maps(original));
  return { lexical, other: params.multi ? apply(otherSources(context)) : [] };
};

function score(candidates: RerankContext["candidates"], values: Float64Array): ScoredRanking {
  return { scores: candidates.map(({ id }, i) => ({ id, score: values[i]! })).sort(compareScored) };
}

const exactOperator: ComputeOperator<RerankContext> = (inputs, { candidates }) => {
  const frame = inputs.default as TermFrequencyFrame | undefined;
  return score(
    candidates,
    frame ? readTermFrequencyFrame(frame).scores : new Float64Array(candidates.length),
  );
};

const reduceOperator: ComputeOperator<RerankContext> = (inputs, { candidates }, params) => {
  const { lexical, other } = inputs.match as MatchResponses;
  const mode = params.idf as MatchIdf;
  const terms = standardizeResponse(reduceMatchColumns(lexical, mode, params.unique === true));
  const extra = standardizeResponse(reduceMatchColumns(other, mode, params.unique === true));
  const anchor = inputs.anchor as Float64Array;
  const amplitude = numParam(params, "strength", 0.15) * responseScale(anchor).std;
  const delta = standardizeResponse(
    Float64Array.from(anchor, (_, i) => (terms[i] ?? 0) + (extra[i] ?? 0)),
  );
  return score(
    candidates,
    anchor.map((value, i) => value + amplitude * delta[i]!),
  );
};

export const matchStudyOperators = {
  match_frequency: frequencyOperator,
  match_response: responseOperator,
  match_exact_bm25: exactOperator,
  match_reduce: reduceOperator,
};

export function createMatchStudyGraph(id: string, options: MatchStudyOptions): ComputeGraphSpec {
  const match = {
    id: "frequency",
    op: "match_frequency",
    params: options.exactControl ? {} : { matcher: options.matcher },
  };
  if (options.exactControl) {
    return {
      id,
      nodes: [match, { id: "rank", op: "match_exact_bm25" }],
      edges: [{ from: "frequency", to: "rank" }],
      output: "rank",
    };
  }
  const base = createChannelTopologyGraph(id, "b", { useRankNorm: false });
  if (options.strength === 0) return base;
  return {
    id,
    nodes: [
      ...base.nodes.map((node) =>
        node.id === base.output ? { ...node, op: "channel_anchor_values" } : node,
      ),
      match,
      { id: "match", op: "match_response", params: { ...options } },
      { id: "rank", op: "match_reduce", params: { idf: "tensor", ...options } },
    ],
    edges: [
      ...base.edges,
      { from: "frequency", to: "match" },
      { from: "match", to: "rank", port: "match" },
      { from: base.output!, to: "rank", port: "anchor" },
    ],
    output: "rank",
  };
}
