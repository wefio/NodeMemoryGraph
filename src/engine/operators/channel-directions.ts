import type { ComputeOperator } from "../../compute/compute-graph.ts";
import { matchQueryNeeds } from "./query-coverage.ts";
import { fitTensorIdfColumn, standardizeResponse } from "./response-readout.ts";
import type { RerankContext } from "./rerank-types.ts";

type Columns = readonly Float64Array[];

interface PooledFrame {
  readonly columns: Columns;
  readonly idf: Float64Array;
  readonly direction: Float64Array;
}

interface ChannelDirection {
  readonly frame: PooledFrame;
  readonly weights: Float64Array;
}

export function projectColumns(columns: Columns, weights: Float64Array): Float64Array {
  const response = new Float64Array(columns[0]?.length ?? 0);
  for (const [j, column] of columns.entries()) {
    for (let i = 0; i < response.length; i++) response[i] = response[i]! + weights[j]! * column[i]!;
  }
  return response;
}

function dot(a: Float64Array, b: Float64Array): number {
  return a.reduce((sum, value, i) => sum + value * b[i]!, 0);
}

function unit(direction: Float64Array): Float64Array {
  const norm = Math.sqrt(dot(direction, direction));
  return norm > 1e-12 ? direction.map((value) => value / norm) : new Float64Array(direction.length);
}

function orthogonalUnit(direction: Float64Array, against: Float64Array): Float64Array {
  const projection = dot(direction, against);
  return unit(direction.map((value, i) => value - projection * against[i]!));
}

function poolWeights(scores: Float64Array, sign: number): Float64Array {
  const logits = standardizeResponse(scores).map((value) => 2 * sign * value);
  const max = logits.reduce((best, value) => Math.max(best, value), -Infinity);
  const weights = logits.map((value) => Math.exp(value - max));
  const mass = weights.reduce((sum, value) => sum + value, 0);
  return weights.map((value) => value / mass);
}

function moments(columns: Columns, weights: Float64Array): Float64Array {
  return Float64Array.from(columns, (col) => dot(col, weights));
}

export const channelPoolOperator: ComputeOperator<RerankContext> = (inputs): ChannelDirection => {
  const source = inputs.default as Columns;
  const fits = source.map(fitTensorIdfColumn);
  const idf = Float64Array.from(fits, (fit) => fit?.weight ?? 0);
  const direction = unit(idf);
  const frame = {
    columns: source.map((col, i) => fits[i]?.normalized ?? new Float64Array(col.length)),
    idf,
    direction,
  };
  return { frame, weights: direction };
};

function reverseTarget(
  columns: Columns,
  top: Float64Array,
  low: Float64Array,
  center: Float64Array,
): Float64Array {
  const rows = Array.from({ length: top.length }, (_, i) =>
    unit(Float64Array.from(columns, (col, j) => col[i]! - center[j]!)),
  );
  const topCentroid = new Float64Array(columns.length);
  const lowCentroid = new Float64Array(columns.length);
  for (const [i, row] of rows.entries()) {
    for (let j = 0; j < row.length; j++) {
      topCentroid[j] = topCentroid[j]! + top[i]! * row[j]!;
      lowCentroid[j] = lowCentroid[j]! + low[i]! * row[j]!;
    }
  }
  return Float64Array.from(rows, (row, i) => {
    const own = dot(row, row);
    const looTop = (dot(row, topCentroid) - top[i]! * own) / Math.max(1e-9, 1 - top[i]!);
    const looLow = (dot(row, lowCentroid) - low[i]! * own) / Math.max(1e-9, 1 - low[i]!);
    return looTop - looLow;
  });
}

/** One #222 forward contrast and the reverse leave-one-out contrast, in the live channel space. */
export const channelBidirOperator: ComputeOperator<RerankContext> = (inputs): ChannelDirection => {
  const { frame } = inputs.default as ChannelDirection;
  const { columns, direction, idf } = frame;
  const base = projectColumns(columns, direction);
  const top = poolWeights(base, 1);
  const low = poolWeights(base, -1);
  const center = moments(columns, top);
  const lower = moments(columns, low);
  const forward = orthogonalUnit(
    center.map((value, j) => (value - lower[j]!) * idf[j]! ** 2),
    direction,
  );
  const reverse = reverseTarget(columns, top, low, center);
  const back = orthogonalUnit(moments(columns, standardizeResponse(reverse)), direction);
  return { frame, weights: direction.map((value, j) => value + 0.25 * (forward[j]! + back[j]!)) };
};

/** The mean of scaled profiles on the two input families collapses to one weight vector. */
export const channelProfileMixOperator: ComputeOperator<RerankContext> = (
  inputs,
): ChannelDirection => {
  const { frame, weights } = inputs.default as ChannelDirection;
  const raw = weights.slice(0, 2);
  const offset = weights.slice(2);
  const rawNorm = Math.sqrt(dot(raw, raw));
  const offsetNorm = Math.sqrt(dot(offset, offset));
  if (rawNorm < 1e-12 || offsetNorm < 1e-12) return { frame, weights };
  const norm = Math.sqrt(dot(weights, weights));
  return {
    frame,
    weights: weights.map(
      (value, j) => (value * norm) / (Math.SQRT2 * (j < 2 ? rawNorm : offsetNorm)),
    ),
  };
};

function lexicalDemand(
  terms: readonly number[][],
  count: number,
  pool: Float64Array,
): Float64Array {
  const seen = new Float64Array(count);
  const pooled = new Float64Array(count);
  for (const [i, hits] of terms.entries()) {
    for (const term of hits) {
      seen[term] = seen[term]! + 1;
      pooled[term] = pooled[term]! + pool[i]!;
    }
  }
  const weight = pooled.map((coverage, j) => {
    const prior = seen[j]! / terms.length;
    return prior > 0 && prior < 1 ? (1 - coverage) / Math.sqrt(prior * (1 - prior)) : 0;
  });
  return Float64Array.from(terms, (hits) => hits.reduce((sum, j) => sum + weight[j]!, 0));
}

/** Project unmet query term demand into the observed response coordinates. */
export const channelQueryResidualOperator: ComputeOperator<RerankContext> = (
  inputs,
  { queryText, candidates },
): ChannelDirection => {
  const { frame, weights } = inputs.default as ChannelDirection;
  const pool = poolWeights(projectColumns(frame.columns, weights), 1);
  const { needs, count } = matchQueryNeeds(
    candidates.map(({ statement }) => statement),
    queryText,
  );
  const demand = standardizeResponse(lexicalDemand(needs, count, pool));
  const correction = orthogonalUnit(moments(frame.columns, demand), unit(weights));
  return { frame, weights: weights.map((value, i) => value + 0.25 * correction[i]!) };
};

export function projectChannelDirection({ frame, weights }: ChannelDirection): Float64Array {
  return projectColumns(frame.columns, weights);
}
