import type { ComputeGraphSpec, ComputeOperator } from "../../compute/compute-graph.ts";
import type { RerankContext } from "./rerank-types.ts";

type Params = Readonly<Record<string, unknown>>;
type CandidateAxis = { readonly length: number };
export type Addressing = readonly (readonly number[])[];

/** Q extracts matches from eligible data. K evaluates those matches at
 * legal addresses. V retains the candidate axis and can have any other axes.
 * Only the consumer chooses a direction, ranking or selected-set objective.
 */
export interface Qkv<M, V, A extends CandidateAxis = Addressing> {
  match(context: RerankContext, params: Params): M;
  address(context: RerankContext, params: Params): A;
  evaluate(context: RerankContext, match: M, address: A, params: Params): V;
}

/** Adapt typed Q and K to existing ComputeGraph ports. Keep the address
 * independent so kernels can share it or consume earlier response values. */
export function qkvOperators<M, V, A extends CandidateAxis = Addressing>(spec: Qkv<M, V, A>) {
  const match: ComputeOperator<RerankContext> = (_, context, params) => spec.match(context, params);
  const address: ComputeOperator<RerankContext> = (_, context, params) =>
    spec.address(context, params);
  return { match, address, kernel: evaluationKernel(spec.evaluate) };
}

/** Another kernel may evaluate an earlier candidate-aligned V directly. */
export function evaluationKernel<M, V, A extends CandidateAxis = Addressing>(
  evaluate: Qkv<M, V, A>["evaluate"],
): ComputeOperator<RerankContext> {
  return (inputs, context, params) => {
    const rows = inputs.address as A;
    if (!rows || rows.length !== context.candidates.length)
      throw new RangeError("QKV candidate axis mismatch");
    return evaluate(context, inputs.match as M, rows, params);
  };
}

export function qkvGraph(
  id: string,
  ops: { match: string; address: string; kernel: string; readout: string },
  options: { address?: Params; kernel?: Params; readout?: Params; output?: string } = {},
): ComputeGraphSpec {
  const output = options.output ?? "order";
  return {
    id,
    nodes: [
      { id: "match", op: ops.match },
      { id: "address", op: ops.address, ...(options.address ? { params: options.address } : {}) },
      { id: "responses", op: ops.kernel, ...(options.kernel ? { params: options.kernel } : {}) },
      { id: output, op: ops.readout, ...(options.readout ? { params: options.readout } : {}) },
    ],
    edges: [
      { from: "match", to: "responses", port: "match" },
      { from: "address", to: "responses", port: "address" },
      { from: "responses", to: output },
    ],
    output,
  };
}
