import type { ComputeGraphSpec, ComputeOperator } from "../../compute/compute-graph.ts";
import { dotF32, squaredL2Norm } from "../../compute/vector-kernels.ts";
import type { RerankContext, ScoredRanking } from "./rerank-types.ts";
import { standardizeResponse } from "./response-readout.ts";

type Rows = ReadonlyMap<string, Float32Array>;
type Response = { ranking: ScoredRanking; values?: Float64Array };

function accumulate(direction: Float64Array, row: Float32Array, weight: number) {
  if (!weight) return;
  for (let j = 0; j < direction.length; j++) direction[j] = direction[j]! + weight * row[j]!;
}

// Subtract the eligible population's centroid to remove common embedding
// directions. Normalize by scaling the accumulator, without mutating rows.
export function feedbackResponse(ranking: ScoredRanking, vectors: Rows, centered = true): Response {
  const values = feedbackValues(ranking.scores, vectors, centered);
  return values ? { ranking, values } : { ranking };
}

export function feedbackValues(
  scores: readonly { id: string }[],
  vectors: Rows,
  centered: boolean,
  seeds?: ReadonlySet<number>,
) {
  if (scores.length < 8 || vectors.size < scores.length) return;
  const dimensions = vectors.get(scores[0]!.id)?.length;
  if (!dimensions) return;
  const direction = new Float64Array(dimensions);
  const rows: Float32Array[] = [];
  const scale = new Float64Array(scores.length);
  for (let i = 0; i < scores.length; i++) {
    const row = vectors.get(scores[i]!.id);
    if (row?.length !== dimensions) return;
    const norm = Math.sqrt(squaredL2Norm(row));
    if (!Number.isFinite(norm) || norm === 0) return;
    rows.push(row);
    scale[i] = 1 / norm;
    const selected = seeds ? seeds.has(i) : i < 3;
    const w = ((selected ? 1 / 3 : 0) - (centered ? 1 / scores.length : 0)) / norm;
    accumulate(direction, row, w);
  }
  const q = Float32Array.from(direction);
  const values = Float64Array.from(rows, (row, i) => dotF32(row, q) * scale[i]!);
  if (!values.every(Number.isFinite)) return;
  return standardizeResponse(values);
}

const match: ComputeOperator<RerankContext> = (inputs, ctx, params) => {
  const ranking = inputs.default as ScoredRanking;
  if (!ctx.feedbackVectors) return { ranking };
  const response = feedbackResponse(ranking, ctx.feedbackVectors, params.centered !== false);
  ctx.trace?.count?.("feedbackRows", response.values?.length ?? 0);
  return response;
};

const readout: ComputeOperator<RerankContext> = (inputs, _ctx, params) => {
  const { ranking, values } = inputs.default as Response;
  if (!values) return ranking;
  const weight = params.weight === 0.25 ? 0.25 : 0.5;
  const scores = ranking.scores.map(({ id, score }, i) => ({
    id,
    score: score + weight * Math.max(-3, Math.min(3, values[i]!)),
  }));
  scores.sort((a, b) => b.score - a.score);
  return { scores };
};

export const feedbackOperators = { feedback_direction: match, feedback_readout: readout };

export function feedbackGraph(
  base: ComputeGraphSpec,
  id: string,
  weight: 0.25 | 0.5 = 0.5,
  centered = true,
): ComputeGraphSpec {
  return {
    id,
    nodes: [
      ...base.nodes,
      { id: "direction", op: "feedback_direction", params: { centered } },
      { id: "feedback", op: "feedback_readout", params: { weight } },
    ],
    edges: [
      ...base.edges,
      { from: base.output!, to: "direction" },
      { from: "direction", to: "feedback" },
    ],
    output: "feedback",
  };
}
