import { dotF32, SIMD_MIN_DIMENSIONS, squaredL2Norm } from "./vector-kernels.ts";

export interface VectorEmbedder {
  readonly dimensions: number;
  readonly model: string;
  embed(text: string): readonly number[];
}

/**
 * Deterministic lexical feature hasher, not a semantic embedding model.
 *
 * Features are tokens and 2/3-grams hashed with FNV-1a into a fixed number of
 * dimensions, so two texts are close only when they share literal features.
 * Related text with no shared features — a paraphrase, a translation, a
 * synonym — scores at collision-noise level: it can sit just under unrelated
 * same-language filler, and its rank then depends on what that filler happens
 * to collide with. The provider-backed embedders are the ones with learned
 * similarity.
 *
 * Consequence for tests: no deterministic case may require a match to outrank
 * unrelated same-language text on the basis of meaning rather than shared
 * features. Such a case would be green or red for collision reasons, not for
 * the behaviour it claims to guard.
 */
export class HashingVectorEmbedder implements VectorEmbedder {
  readonly dimensions: number;
  readonly model = "nmg-hashing-v1";

  constructor(dimensions = 256) {
    if (!Number.isInteger(dimensions) || dimensions < 16) {
      throw new Error("vector dimensions must be an integer >= 16");
    }
    this.dimensions = dimensions;
  }

  embed(text: string): readonly number[] {
    const vector = new Array<number>(this.dimensions).fill(0);
    for (const feature of features(text)) {
      const hash = fnv1a(feature);
      const index = hash % this.dimensions;
      vector[index] += (hash & 1) === 0 ? 1 : -1;
    }
    const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
    return norm === 0 ? vector : vector.map((value) => value / norm);
  }
}

export function cosineSimilarity(left: ArrayLike<number>, right: ArrayLike<number>): number {
  if (left.length !== right.length) return 0;
  if (
    left instanceof Float32Array &&
    right instanceof Float32Array &&
    left.length >= SIMD_MIN_DIMENSIONS
  )
    return normalizedDot(dotF32(left, right), squaredL2Norm(left), squaredL2Norm(right));
  let score = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    const leftValue = left[index] ?? 0;
    const rightValue = right[index] ?? 0;
    score += leftValue * rightValue;
    leftNorm += leftValue * leftValue;
    rightNorm += rightValue * rightValue;
  }
  return normalizedDot(score, leftNorm, rightNorm);
}

/** Reuse the query's squared norm when scoring many candidates. */
export function cosineScorer(query: ArrayLike<number>): (candidate: ArrayLike<number>) => number {
  const score = cosineScorerWithNorm(query);
  return (candidate) => score(candidate);
}

/** Reuse the squared norm of a retained Float32 row. Keep the scalar
 * accumulation order for short vectors and legacy numeric arrays. */
export function cosineScorerWithNorm(query: ArrayLike<number>) {
  const dimensions = query.length;
  const queryNorm = squaredL2Norm(query);
  return (candidate: ArrayLike<number>, squaredNorm?: number) => {
    if (candidate.length !== dimensions) return 0;
    if (
      query instanceof Float32Array &&
      candidate instanceof Float32Array &&
      dimensions >= SIMD_MIN_DIMENSIONS
    )
      return normalizedDot(
        dotF32(query, candidate),
        queryNorm,
        squaredNorm ?? squaredL2Norm(candidate),
      );
    let dot = 0;
    let norm = 0;
    for (let index = 0; index < dimensions; index += 1) {
      const value = candidate[index] ?? 0;
      dot += (query[index] ?? 0) * value;
      norm += value * value;
    }
    return normalizedDot(dot, queryNorm, norm);
  };
}

export function normalizedDot(dot: number, leftNorm: number, rightNorm: number): number {
  const denominator = Math.sqrt(leftNorm * rightNorm);
  return denominator === 0 ? 0 : Math.max(-1, Math.min(1, dot / denominator));
}

function features(value: string): string[] {
  const normalized = value.trim().toLocaleLowerCase();
  const tokens = normalized.match(/[\p{L}\p{N}_+.#-]+/gu) ?? [];
  const result = [...tokens];
  for (const token of tokens) {
    const compact = token.replace(/\s+/g, "");
    const width = /\p{Script=Han}/u.test(compact) ? 2 : 3;
    for (let index = 0; index <= compact.length - width; index += 1) {
      result.push(compact.slice(index, index + width));
    }
  }
  return result;
}

function fnv1a(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}
