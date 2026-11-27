import assert from "node:assert/strict";
import { type Features } from "./adjacency-data.ts";

export interface BinaryExample {
  readonly features: Features;
  readonly positive: boolean;
}

export interface BinaryModel {
  readonly means: readonly number[];
  readonly scales: readonly number[];
  readonly weights: readonly number[];
}

export function sigmoid(value: number): number {
  return 1 / (1 + Math.exp(-value));
}

function dot(weights: readonly number[], features: readonly number[]): number {
  let sum = weights[0]!;
  for (const [index, value] of features.entries()) sum += weights[index + 1]! * value;
  return sum;
}

function standardize({ means, scales }: Pick<BinaryModel, "means" | "scales">, features: Features) {
  return features.map((value, index) => (value - means[index]!) / scales[index]!);
}

export function scoreBinary(model: BinaryModel, features: Features): number {
  return dot(model.weights, standardize(model, features));
}

function makeScale(rows: readonly BinaryExample[], width: number) {
  const means = new Array<number>(width).fill(0);
  const squares = new Array<number>(width).fill(0);
  for (const { features } of rows) {
    assert.equal(features.length, width);
    for (const [index, value] of features.entries()) {
      means[index]! += value;
      squares[index]! += value * value;
    }
  }
  const normalized = means.map((value) => value / rows.length);
  const scales = squares.map((value, index) =>
    Math.max(0.025, Math.sqrt(Math.max(0, value / rows.length - normalized[index]! ** 2))),
  );
  return { means: normalized, scales };
}

export function fitBinary(rows: readonly BinaryExample[]): BinaryModel {
  const width = rows[0]?.features.length ?? 0;
  const positives = rows.filter(({ positive }) => positive).length;
  assert.ok(
    width > 0 && positives > 0 && positives < rows.length,
    "Need labeled examples from both classes",
  );
  const scale = makeScale(rows, width);
  const examples = rows.map(({ features, positive }) => ({
    features: standardize(scale, features),
    label: Number(positive),
    weight: 0.5 / (positive ? positives : rows.length - positives),
  }));
  const weights = new Array<number>(width + 1).fill(0);
  for (let epoch = 0; epoch < 75; epoch += 1) {
    const gradient = weights.map((weight, index) => (index === 0 ? 0 : 0.025 * weight));
    for (const { features, label, weight } of examples) {
      const error = (sigmoid(dot(weights, features)) - label) * weight;
      gradient[0]! += error;
      for (const [index, value] of features.entries()) gradient[index + 1]! += error * value;
    }
    for (const [index, value] of gradient.entries()) weights[index]! -= 0.35 * value;
  }
  assert.ok(weights.every(Number.isFinite));
  return { ...scale, weights };
}
