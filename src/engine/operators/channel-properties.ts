import type { ComputeOperator } from "../../compute/compute-graph.ts";
import { numParam, type RerankContext } from "./rerank-types.ts";
import { responseScale, standardizeResponse } from "./response-readout.ts";

type Columns = readonly Float64Array[];

function yearMatches(query: string, candidates: RerankContext["candidates"]): Columns {
  const years = new Set(query.match(/(?<![0-9])(?:19|20)[0-9]{2}(?![0-9])/gu) ?? []);
  if (years.size === 0) return [];
  return [
    Float64Array.from(candidates, ({ eventTime }) =>
      Number(years.has(eventTime?.slice(0, 4) ?? "")),
    ),
  ];
}

function relatedDense(candidates: RerankContext["candidates"], dense: Float64Array): Float64Array {
  const byId = new Map(candidates.map(({ id }, i) => [id, i]));
  return Float64Array.from(candidates, ({ relatedMemoryIds, supersedesId }, i) => {
    const neighbors = new Set(relatedMemoryIds);
    if (supersedesId) neighbors.add(supersedesId);
    let sum = 0;
    let matched = 0;
    for (const id of neighbors) {
      const j = byId.get(id);
      if (j === undefined || j === i) continue;
      sum += dense[j]!;
      matched++;
    }
    return matched ? sum / matched : 0;
  });
}

/** Materialize metadata and explicit relation columns only when the graph requests them. */
export const channelPropertyOperator: ComputeOperator<RerankContext> = (
  inputs,
  { candidates, queryText },
  params,
) => {
  const columns = inputs.default as Columns;
  const kinds = numParam(params, "mask", 0);
  return [
    ...columns,
    ...(kinds & 1 ? yearMatches(queryText, candidates) : []),
    ...(kinds & 2 ? [relatedDense(candidates, columns[1]!)] : []),
  ];
};

function subtractProjection(values: Float64Array, basis: Float64Array): void {
  const weight = values.reduce((sum, value, i) => sum + value * basis[i]!, 0);
  for (let i = 0; i < values.length; i++) values[i] = values[i]! - weight * basis[i]!;
}

function largestInnovation(residuals: Columns, selected: ReadonlySet<number>) {
  let index = -1;
  let norm = 0;
  for (const [i, residual] of residuals.entries()) {
    if (selected.has(i)) continue;
    const length = responseScale(residual).std;
    if (length > norm + 1e-9) {
      index = i;
      norm = length;
    }
  }
  return { index, norm };
}

/** Rank-revealing column selection retains the raw BM25 and Dense coordinates and their semantics. */
export function selectChannelColumns(columns: Columns, limit: number): Float64Array[] {
  if (columns.length <= limit) return [...columns];
  const active = new Set<number>();
  const residuals = columns.map(standardizeResponse);
  const rootN = Math.sqrt(residuals[0]?.length ?? 0);
  for (let step = 0; step < limit; step++) {
    const pivot =
      step < 2
        ? { index: step, norm: responseScale(residuals[step]!).std }
        : largestInnovation(residuals, active);
    if (pivot.index < 0) break;
    active.add(pivot.index);
    if (pivot.norm <= 1e-9) continue;
    const basis = residuals[pivot.index]!.map((value) => value / (rootN * pivot.norm));
    residuals.forEach((column) => subtractProjection(column, basis));
  }
  return columns.filter((_, i) => active.has(i));
}

export const channelBasisOperator: ComputeOperator<RerankContext> = (inputs, _context, params) =>
  selectChannelColumns(inputs.default as Columns, numParam(params, "limit", 10));
