import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { ComputeGraphSpec } from "../../src/compute/compute-graph.ts";
import { CONVERGED_BIDIR_CROSS_RERANK_GRAPH } from "../../src/engine/operators/converged-rerank.ts";
import {
  CONVERGED_FEATURE_NAMES as names,
  type ConvergedColumns,
} from "../../src/engine/operators/converged-features.ts";
import { RERANK_COMPUTE_REGISTRY } from "../../src/engine/operators/piecewise-rerank.ts";

type Model = {
  mean: number[];
  std: number[];
  linear: number[];
  quad: number[];
  hidden: number[][];
  bias: number[];
  output: number[];
  intercept: number;
};
type Fold = {
  gate: { signal: number; threshold: number; low: string; high: string };
  model: Model;
};
const features = ["zBm25", "zVector", "zF0", "rrf2", "topoBTidf", "litIdf", "offset3", "logLen"];
const indices = features.map((k) => names.indexOf(k));

function compact(model: Model, kind: string, matrix: ConvergedColumns) {
  const row = new Float64Array(names.length),
    z = new Float64Array(features.length);
  return (index: number) => {
    matrix.write(index, row, 0, true);
    for (let i = 0; i < z.length; i++) {
      z[i] = Math.max(-4, Math.min(4, (row[indices[i]!]! - model.mean[i]!) / model.std[i]!));
    }
    if (kind === "tiny") {
      let value = model.intercept;
      for (let i = 0; i < model.hidden.length; i++) {
        let h = model.bias[i]!;
        for (let j = 0; j < z.length; j++) h += z[j]! * model.hidden[i]![j]!;
        value += model.output[i]! * Math.tanh(h);
      }
      return value;
    }
    const weights = kind === "linear" ? model.linear : model.quad;
    let value = weights[0]!,
      k = 1;
    for (const x of z) value += weights[k++]! * x;
    if (kind === "quad")
      for (let i = 0; i < z.length; i++)
        for (let j = i; j < z.length; j++) value += weights[k++]! * z[i]! * z[j]!;
    return value;
  };
}

function signal(matrix: ConvergedColumns, key: number) {
  const row = new Float64Array(names.length);
  if (key < 3) {
    matrix.write(0, row, 0, true);
    return row[[31, 29, 30][key]!]!;
  }
  let sum = 0;
  for (let i = 0; i < matrix.numCandidates; i++) {
    matrix.write(i, row, 0, true);
    sum += key === 3 ? row[3]! * row[4]! : (row[11]! - row[12]!) ** 2;
  }
  return sum / matrix.numCandidates;
}

function adapt(matrix: ConvergedColumns, kind: string, fold: Fold): ConvergedColumns {
  if (kind === "gate") {
    const g = fold.gate;
    kind = signal(matrix, g.signal) <= g.threshold ? g.low : g.high;
  }
  if (kind === "full") return matrix;
  if (kind === "anchor") return { ...matrix, smoothResidual: () => 0 };
  if (kind === "no3" || kind === "no4") {
    const target = names.indexOf(kind === "no3" ? "offset3" : "offset4");
    const source = names.indexOf(kind === "no3" ? "offset4" : "offset3");
    return {
      ...matrix,
      write(i, data, base, skip) {
        matrix.write(i, data, base, skip);
        data[base + target] = data[base + source]!;
      },
    };
  }
  assert(["linear", "quad", "tiny"].includes(kind));
  return { ...matrix, smoothResidual: compact(fold.model, kind, matrix) };
}

/** Fold identity selects held-out weights only. The gate sees response statistics. */
export function competitionGraphs(file: string, dataset: () => string): ComputeGraphSpec[] {
  const bank = JSON.parse(readFileSync(file, "utf8")) as {
    features: string[];
    signals: string[];
    folds: Record<string, Fold>;
  };
  assert.deepEqual(bank.features, features);
  assert.deepEqual(bank.signals, [
    "qNumTerms",
    "qGap20",
    "qHeadStd",
    "lexicalDenseAgreement",
    "offsetDisagreement",
  ]);
  const graph = CONVERGED_BIDIR_CROSS_RERANK_GRAPH;
  const edge = graph.edges.find((e) => e.to === graph.output)!;
  return ["full", "anchor", "no3", "no4", "linear", "quad", "tiny", "gate"].map((kind) => {
    const op = "study_" + kind;
    RERANK_COMPUTE_REGISTRY.register(
      op,
      (inputs) => {
        const fold = bank.folds[dataset()];
        assert(fold, "missing held-out fold");
        return adapt(inputs.default as ConvergedColumns, kind, fold);
      },
      { effect: "opaque" },
    );
    return {
      ...graph,
      id: "http-study-" + kind,
      nodes: [...graph.nodes, { id: op, op }],
      edges: [
        ...graph.edges.filter((e) => e !== edge),
        { from: edge.from, to: op },
        { ...edge, from: op },
      ],
    };
  });
}
