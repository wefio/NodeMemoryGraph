/**
 * Matryoshka (MRL) dimension-sliced two-stage scanning and exact Cauchy-Schwarz
 * tail pruning helpers for `SegmentedVectorSoa`.
 *
 * Stage 1 scans contiguous `[0, prefixDims)` slices. Stage 2 evaluates ONLY the
 * remaining `[prefixDims, dimensions)` tail dot product so prefix work is never
 * repeated.
 */

export interface TwoStageTopKOptions {
  readonly prefixDims?: number;
  readonly shortlistSize?: number;
}

export interface ExactTopKOptions {
  readonly prefixDims?: number;
}

export interface TopKResult {
  readonly candIdx: Int32Array;
  readonly scores: Float64Array;
  readonly count: number;
  readonly stage2Evaluated: number;
}

const CAUCHY_SCHWARZ_EPS = 1e-6;

export function resolvePrefixDims(dimensions: number, requested?: number): number {
  if (requested !== undefined) {
    if (!Number.isSafeInteger(requested) || requested < 16 || requested >= dimensions) {
      throw new RangeError(
        `prefixDims must be an integer in [16, ${dimensions - 1}], got ${requested}`,
      );
    }
    return requested;
  }
  if (dimensions >= 1024) return 256;
  if (dimensions >= 512) return 128;
  if (dimensions >= 256) return 64;
  return 0;
}

export function dotTailStrided(
  flat: Float32Array,
  rowOffset: number,
  query: Float32Array,
  prefixDims: number,
  dimensions: number,
): number {
  let a = 0;
  let b = 0;
  let c = 0;
  let d = 0;
  let k = prefixDims;
  for (; k + 3 < dimensions; k += 4) {
    a += flat[rowOffset + k]! * query[k]!;
    b += flat[rowOffset + k + 1]! * query[k + 1]!;
    c += flat[rowOffset + k + 2]! * query[k + 2]!;
    d += flat[rowOffset + k + 3]! * query[k + 3]!;
  }
  for (; k < dimensions; k++) a += flat[rowOffset + k]! * query[k]!;
  return a + b + (c + d);
}

export function computeTailNorm(
  flat: Float32Array,
  rowOffset: number,
  prefixDims: number,
  dimensions: number,
): number {
  let sum = 0;
  for (let k = prefixDims; k < dimensions; k++) {
    const v = flat[rowOffset + k]!;
    sum += v * v;
  }
  return Math.sqrt(sum);
}

export function computeQueryTailNorm(query: Float32Array, prefixDims: number): number {
  let sum = 0;
  for (let k = prefixDims; k < query.length; k++) {
    const v = query[k]!;
    sum += v * v;
  }
  return Math.sqrt(sum);
}

function isBetter(scoreA: number, idxA: number, scoreB: number, idxB: number): boolean {
  return scoreA > scoreB || (scoreA === scoreB && idxA < idxB);
}

function isWorse(scoreA: number, idxA: number, scoreB: number, idxB: number): boolean {
  return scoreA < scoreB || (scoreA === scoreB && idxA > idxB);
}

/** Bounded min-heap keeping the top `k` `(score, key)` pairs deterministically. */
export class TopKMinHeap {
  readonly scores: Float64Array;
  readonly keys: Int32Array;
  readonly capacity: number;
  size = 0;

  constructor(capacity: number) {
    this.capacity = Math.max(0, capacity);
    this.scores = new Float64Array(this.capacity);
    this.keys = new Int32Array(this.capacity);
  }

  push(score: number, key: number): void {
    if (this.capacity === 0) return;
    if (this.size < this.capacity) {
      const pos = this.size++;
      this.scores[pos] = score;
      this.keys[pos] = key;
      this.#siftUp(pos);
      return;
    }
    if (!isBetter(score, key, this.scores[0]!, this.keys[0]!)) return;
    this.scores[0] = score;
    this.keys[0] = key;
    this.#siftDown(0);
  }

  get minScore(): number {
    return this.size > 0 ? this.scores[0]! : -Infinity;
  }

  toSortedResult(stage2Evaluated: number, candIdxOf?: Int32Array): TopKResult {
    const count = this.size;
    const order = new Int32Array(count);
    for (let i = 0; i < count; i++) order[i] = i;
    order.sort((a, b) => {
      const ka = candIdxOf ? candIdxOf[this.keys[a]!]! : this.keys[a]!;
      const kb = candIdxOf ? candIdxOf[this.keys[b]!]! : this.keys[b]!;
      return this.scores[b]! - this.scores[a]! || ka - kb;
    });
    const candIdx = new Int32Array(count);
    const scores = new Float64Array(count);
    for (let i = 0; i < count; i++) {
      const p = order[i]!;
      candIdx[i] = candIdxOf ? candIdxOf[this.keys[p]!]! : this.keys[p]!;
      scores[i] = this.scores[p]!;
    }
    return { candIdx, scores, count, stage2Evaluated };
  }

  #siftUp(pos: number): void {
    while (pos > 0) {
      const parent = (pos - 1) >> 1;
      if (!isWorse(this.scores[pos]!, this.keys[pos]!, this.scores[parent]!, this.keys[parent]!)) {
        break;
      }
      this.#swap(pos, parent);
      pos = parent;
    }
  }

  #siftDown(pos: number): void {
    while (true) {
      const left = pos * 2 + 1;
      if (left >= this.size) break;
      const right = left + 1;
      let worst = left;
      if (
        right < this.size &&
        isWorse(this.scores[right]!, this.keys[right]!, this.scores[left]!, this.keys[left]!)
      ) {
        worst = right;
      }
      if (!isWorse(this.scores[worst]!, this.keys[worst]!, this.scores[pos]!, this.keys[pos]!)) {
        break;
      }
      this.#swap(pos, worst);
      pos = worst;
    }
  }

  #swap(a: number, b: number): void {
    const ts = this.scores[a]!;
    this.scores[a] = this.scores[b]!;
    this.scores[b] = ts;
    const tk = this.keys[a]!;
    this.keys[a] = this.keys[b]!;
    this.keys[b] = tk;
  }
}

export function selectTopKIndices(
  scores: Float64Array,
  count: number,
  k: number,
  candIdxOf?: Int32Array,
): Int32Array {
  const heap = new TopKMinHeap(Math.min(count, Math.max(0, k)));
  for (let i = 0; i < count; i++) {
    heap.push(scores[i]!, candIdxOf ? candIdxOf[i]! : i);
  }
  const out = new Int32Array(heap.size);
  for (let i = 0; i < heap.size; i++) out[i] = heap.keys[i]!;
  return out;
}

export function selectTopKExactPairs(
  upperBounds: Float64Array,
  prefixScores: Float64Array,
  candIdxOf: Int32Array,
  count: number,
  k: number,
  evalTail: (pos: number) => number,
): TopKResult {
  const limit = Math.min(count, Math.max(0, k));
  if (limit === 0) {
    return {
      candIdx: new Int32Array(0),
      scores: new Float64Array(0),
      count: 0,
      stage2Evaluated: 0,
    };
  }
  const order = new Int32Array(count);
  for (let i = 0; i < count; i++) order[i] = i;
  order.sort((a, b) => upperBounds[b]! - upperBounds[a]! || candIdxOf[a]! - candIdxOf[b]!);

  const heap = new TopKMinHeap(limit);
  let evaluated = 0;
  for (let i = 0; i < count; i++) {
    const pos = order[i]!;
    if (heap.size === limit && upperBounds[pos]! + CAUCHY_SCHWARZ_EPS < heap.minScore) {
      break;
    }
    const exact = prefixScores[pos]! + evalTail(pos);
    evaluated++;
    heap.push(exact, pos);
  }
  return heap.toSortedResult(evaluated, candIdxOf);
}
