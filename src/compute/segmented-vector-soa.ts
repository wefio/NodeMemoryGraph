import { PackedVectorMatrix, SIMD_MIN_DIMENSIONS, squaredL2Norm } from "./vector-kernels.ts";

export const DEFAULT_SEGMENT_CAPACITY = 512;
export const DEFAULT_SOA_MAX_BYTES = 256 * 1024 * 1024;
const DENSE_GATHER_SHARE = 0.4;

export interface SegmentedVectorSoaOptions {
  readonly dimensions: number;
  readonly segmentCapacity?: number;
  readonly maxBytes?: number;
}

export interface VectorEdgeQuery {
  readonly u: Float32Array;
  readonly muDot: number;
}

export interface CrossSessionEdgeQuery extends VectorEdgeQuery {
  readonly sessionId: string | null;
}

interface VectorLocation {
  readonly segIdx: number;
  readonly slot: number;
}

interface VectorSegment {
  readonly capacity: number;
  count: number;
  aliveCount: number;
  readonly ids: string[];
  readonly alive: Uint8Array;
  readonly eventTimes: Float64Array;
  minEventTime: number;
  maxEventTime: number;
  hasUnknownTime: boolean;
  readonly flat: Float32Array;
  readonly sumVec: Float64Array;
  packed?: PackedVectorMatrix;
}

function dotStrided(
  flat: Float32Array,
  offset: number,
  query: Float32Array,
  dimensions: number,
): number {
  let a = 0;
  let b = 0;
  let c = 0;
  let d = 0;
  let k = 0;
  for (; k + 3 < dimensions; k += 4) {
    a += flat[offset + k]! * query[k]!;
    b += flat[offset + k + 1]! * query[k + 1]!;
    c += flat[offset + k + 2]! * query[k + 2]!;
    d += flat[offset + k + 3]! * query[k + 3]!;
  }
  for (; k < dimensions; k++) a += flat[offset + k]! * query[k]!;
  return a + b + (c + d);
}

function createSegment(
  capacity: number,
  dimensions: number,
): {
  readonly segment: VectorSegment;
  readonly baseBytes: number;
} {
  const flat = new Float32Array(capacity * dimensions);
  const alive = new Uint8Array(capacity);
  const eventTimes = new Float64Array(capacity).fill(Number.NaN);
  const sumVec = new Float64Array(dimensions);
  const baseBytes = flat.byteLength + alive.byteLength + eventTimes.byteLength + sumVec.byteLength;
  return {
    segment: {
      capacity,
      count: 0,
      aliveCount: 0,
      ids: [],
      alive,
      eventTimes,
      minEventTime: Infinity,
      maxEventTime: -Infinity,
      hasUnknownTime: false,
      flat,
      sumVec,
    },
    baseBytes,
  };
}

function updateSegmentZoneMap(seg: VectorSegment, slot: number, eventTimeMs?: number): void {
  const t = eventTimeMs !== undefined && Number.isFinite(eventTimeMs) ? eventTimeMs : Number.NaN;
  seg.eventTimes[slot] = t;
  if (!Number.isFinite(t)) {
    seg.hasUnknownTime = true;
    return;
  }
  if (t < seg.minEventTime) seg.minEventTime = t;
  if (t > seg.maxEventTime) seg.maxEventTime = t;
}

function segmentMayOverlapWindow(seg: VectorSegment, startMs?: number, endMs?: number): boolean {
  if (seg.aliveCount === 0) return false;
  if (seg.hasUnknownTime) return true;
  if (startMs !== undefined && seg.maxEventTime < startMs) return false;
  if (endMs !== undefined && seg.minEventTime > endMs) return false;
  return true;
}

function timeMatchesWindow(t: number, startMs?: number, endMs?: number): boolean {
  if (!Number.isFinite(t)) return true;
  if (startMs !== undefined && t < startMs) return false;
  if (endMs !== undefined && t > endMs) return false;
  return true;
}

function fillMissingCrossMean(out: Float64Array, hasCross: Uint8Array): void {
  let sum = 0;
  let count = 0;
  for (let k = 0; k < out.length; k++) {
    if (hasCross[k]) {
      sum += out[k]!;
      count++;
    }
  }
  const fill = count > 0 ? sum / count : 0;
  for (let k = 0; k < out.length; k++) {
    if (!hasCross[k]) out[k] = fill;
  }
}

function writeNormalizedSlot(
  seg: VectorSegment,
  slot: number,
  rawVector: Float32Array,
  invNorm: number,
  dimensions: number,
): void {
  const offset = slot * dimensions;
  for (let d = 0; d < dimensions; d++) {
    const val = rawVector[d]! * invNorm;
    seg.flat[offset + d] = val;
    seg.sumVec[d] = seg.sumVec[d]! + val;
  }
}

function subtractSlotFromSum(seg: VectorSegment, slot: number, dimensions: number): void {
  const offset = slot * dimensions;
  for (let d = 0; d < dimensions; d++) {
    seg.sumVec[d] = seg.sumVec[d]! - seg.flat[offset + d]!;
  }
}

/**
 * Append-segmented SoA vector projection paired with SQLite authority.
 * Maintains unit-normalized contiguous segments, incremental segment sums, and per-segment packed SIMD matrices.
 */
export class SegmentedVectorSoa {
  readonly dimensions: number;
  readonly segmentCapacity: number;
  readonly maxBytes: number;
  readonly #segments: VectorSegment[] = [];
  readonly #idToLoc = new Map<string, VectorLocation>();
  #aliveCount = 0;
  #byteLength = 0;

  constructor(options: SegmentedVectorSoaOptions) {
    if (!Number.isSafeInteger(options.dimensions) || options.dimensions < 1) {
      throw new RangeError("SegmentedVectorSoa dimensions must be a positive integer");
    }
    const segCap = options.segmentCapacity ?? DEFAULT_SEGMENT_CAPACITY;
    if (!Number.isSafeInteger(segCap) || segCap < 1) {
      throw new RangeError("SegmentedVectorSoa segmentCapacity must be a positive integer");
    }
    this.dimensions = options.dimensions;
    this.segmentCapacity = segCap;
    this.maxBytes = options.maxBytes ?? DEFAULT_SOA_MAX_BYTES;
  }

  get aliveCount(): number {
    return this.#aliveCount;
  }

  get segmentCount(): number {
    return this.#segments.length;
  }

  get byteLength(): number {
    return this.#byteLength;
  }

  has(id: string): boolean {
    return this.#idToLoc.has(id);
  }

  upsert(id: string, rawVector: Float32Array, eventTimeMs?: number): boolean {
    if (rawVector.length !== this.dimensions) return false;
    const norm = Math.sqrt(squaredL2Norm(rawVector));
    if (!Number.isFinite(norm) || norm <= 0) return false;
    if (this.#idToLoc.has(id)) this.delete(id);

    const segIdx = this.#ensureWritableTailSegment();
    if (segIdx < 0) return false;
    const seg = this.#segments[segIdx]!;
    this.#clearSegmentPacked(seg);

    const slot = seg.count;
    seg.count = slot + 1;
    seg.aliveCount += 1;
    seg.ids.push(id);
    seg.alive[slot] = 1;
    updateSegmentZoneMap(seg, slot, eventTimeMs);
    writeNormalizedSlot(seg, slot, rawVector, 1 / norm, this.dimensions);
    this.#idToLoc.set(id, { segIdx, slot });
    this.#aliveCount += 1;
    return true;
  }

  /** Chunk Zone Map pruning: skips entire segments whose [minEventTime, maxEventTime] misses [startMs, endMs]. */
  filterIdsByTimeWindow(ids: readonly string[], startMs?: number, endMs?: number): string[] {
    if (startMs === undefined && endMs === undefined) return [...ids];
    const out: string[] = [];
    const segPossible = this.#segments.map((seg) => segmentMayOverlapWindow(seg, startMs, endMs));
    for (const id of ids) {
      const loc = this.#idToLoc.get(id);
      if (!loc || !segPossible[loc.segIdx]) continue;
      const t = this.#segments[loc.segIdx]!.eventTimes[loc.slot]!;
      if (timeMatchesWindow(t, startMs, endMs)) out.push(id);
    }
    return out;
  }

  delete(id: string): boolean {
    const loc = this.#idToLoc.get(id);
    if (!loc) return false;
    const seg = this.#segments[loc.segIdx]!;
    seg.alive[loc.slot] = 0;
    seg.aliveCount -= 1;
    this.#aliveCount -= 1;
    subtractSlotFromSum(seg, loc.slot, this.dimensions);
    this.#idToLoc.delete(id);
    return true;
  }

  seal(): void {
    for (const seg of this.#segments) this.#sealSegment(seg);
  }

  getNormalizedRow(id: string): Float32Array | undefined {
    const loc = this.#idToLoc.get(id);
    if (!loc) return undefined;
    const seg = this.#segments[loc.segIdx]!;
    const offset = loc.slot * this.dimensions;
    return seg.flat.subarray(offset, offset + this.dimensions);
  }

  cosineBetween(idA: string, idB: string): number {
    const rowA = this.getNormalizedRow(idA);
    const rowB = this.getNormalizedRow(idB);
    if (!rowA || !rowB) return 0;
    return dotStrided(rowA, 0, rowB, this.dimensions);
  }

  computeMean(ids?: readonly string[]): Float64Array {
    const mean = new Float64Array(this.dimensions);
    if (!ids) {
      if (this.#aliveCount === 0) return mean;
      for (const seg of this.#segments) {
        if (seg.aliveCount === 0) continue;
        for (let d = 0; d < this.dimensions; d++) mean[d] = mean[d]! + seg.sumVec[d]!;
      }
      for (let d = 0; d < this.dimensions; d++) mean[d] = mean[d]! / this.#aliveCount;
      return mean;
    }
    return this.#computeSubsetMean(ids, mean);
  }

  scoreIds(queryUnit: Float32Array, ids: readonly string[], out: Float64Array): void {
    if (queryUnit.length !== this.dimensions || out.length !== ids.length) {
      throw new RangeError("SegmentedVectorSoa query or output shape differs");
    }
    out.fill(0);
    if (ids.length === 0 || this.#aliveCount === 0) return;
    if (ids.length < this.#aliveCount * DENSE_GATHER_SHARE) {
      this.#scoreIdsDirect(queryUnit, ids, out);
      return;
    }
    const buckets = this.#bucketIdsBySegment(ids);
    let scratch: Float64Array | undefined;
    for (let s = 0; s < buckets.length; s++) {
      const pairs = buckets[s]!;
      if (pairs.length === 0) continue;
      const seg = this.#segments[s]!;
      if (seg.packed) {
        if (!scratch || scratch.length < seg.packed.rows)
          scratch = new Float64Array(seg.packed.rows);
        const buf =
          scratch.length === seg.packed.rows ? scratch : scratch.subarray(0, seg.packed.rows);
        seg.packed.scoreAll(queryUnit, buf);
        for (const [k, slot] of pairs) out[k] = buf[slot]!;
      } else {
        for (const [k, slot] of pairs) {
          out[k] = dotStrided(seg.flat, slot * this.dimensions, queryUnit, this.dimensions);
        }
      }
    }
  }

  scoreEdgesMax(
    edges: readonly VectorEdgeQuery[],
    ids: readonly string[],
    out: Float64Array,
  ): void {
    if (out.length !== ids.length) {
      throw new RangeError("SegmentedVectorSoa edge output shape differs");
    }
    out.fill(0);
    if (ids.length === 0 || edges.length === 0 || this.#aliveCount === 0) return;
    for (const edge of edges) {
      if (edge.u.length !== this.dimensions) {
        throw new RangeError("SegmentedVectorSoa edge query vector dimension differs");
      }
    }
    if (ids.length < this.#aliveCount * DENSE_GATHER_SHARE) {
      this.#scoreEdgesDirect(edges, ids, out);
      return;
    }
    this.#scoreEdgesBucketed(edges, ids, out);
  }

  scoreCrossSessionEdgesMax(
    edges: readonly CrossSessionEdgeQuery[],
    ids: readonly string[],
    sessionIds: readonly (string | null)[],
    out: Float64Array,
    hasCross: Uint8Array,
  ): void {
    if (
      out.length !== ids.length ||
      hasCross.length !== ids.length ||
      sessionIds.length !== ids.length
    ) {
      throw new RangeError("SegmentedVectorSoa cross-session output shape differs");
    }
    out.fill(0);
    hasCross.fill(0);
    if (ids.length === 0 || edges.length === 0 || this.#aliveCount === 0) return;
    for (const edge of edges) {
      if (edge.u.length !== this.dimensions) {
        throw new RangeError("SegmentedVectorSoa edge query vector dimension differs");
      }
    }
    if (ids.length < this.#aliveCount * DENSE_GATHER_SHARE) {
      this.#scoreCrossDirect(edges, ids, sessionIds, out, hasCross);
    } else {
      this.#scoreCrossBucketed(edges, ids, sessionIds, out, hasCross);
    }
    fillMissingCrossMean(out, hasCross);
  }

  #computeSubsetMean(ids: readonly string[], mean: Float64Array): Float64Array {
    let count = 0;
    for (const id of ids) {
      const loc = this.#idToLoc.get(id);
      if (!loc) continue;
      const seg = this.#segments[loc.segIdx]!;
      const offset = loc.slot * this.dimensions;
      for (let d = 0; d < this.dimensions; d++) mean[d] = mean[d]! + seg.flat[offset + d]!;
      count++;
    }
    if (count > 0) {
      for (let d = 0; d < this.dimensions; d++) mean[d] = mean[d]! / count;
    }
    return mean;
  }

  #ensureWritableTailSegment(): number {
    const lastIdx = this.#segments.length - 1;
    if (lastIdx >= 0) {
      const tail = this.#segments[lastIdx]!;
      if (tail.count < tail.capacity) return lastIdx;
      this.#sealSegment(tail);
    }
    const { segment, baseBytes } = createSegment(this.segmentCapacity, this.dimensions);
    if (this.#byteLength + baseBytes > this.maxBytes) return -1;
    this.#segments.push(segment);
    this.#byteLength += baseBytes;
    return this.#segments.length - 1;
  }

  #sealSegment(seg: VectorSegment): void {
    if (seg.packed || seg.count < 32 || this.dimensions < SIMD_MIN_DIMENSIONS) return;
    const activeView = seg.flat.subarray(0, seg.count * this.dimensions);
    const packed = PackedVectorMatrix.fromNormalizedRows(activeView, seg.count, this.dimensions);
    const extraBytes = packed.byteLength - activeView.byteLength;
    if (extraBytes > 0 && this.#byteLength + extraBytes > this.maxBytes) return;
    seg.packed = packed;
    if (extraBytes > 0) this.#byteLength += extraBytes;
  }

  #clearSegmentPacked(seg: VectorSegment): void {
    if (!seg.packed) return;
    const activeBytes = seg.count * this.dimensions * 4;
    const extraBytes = Math.max(0, seg.packed.byteLength - activeBytes);
    this.#byteLength = Math.max(0, this.#byteLength - extraBytes);
    seg.packed = undefined;
  }

  #bucketIdsBySegment(ids: readonly string[]): Array<Array<readonly [number, number]>> {
    const buckets = Array.from(
      { length: this.#segments.length },
      () => [] as Array<readonly [number, number]>,
    );
    for (let k = 0; k < ids.length; k++) {
      const loc = this.#idToLoc.get(ids[k]!);
      if (loc) buckets[loc.segIdx]!.push([k, loc.slot]);
    }
    return buckets;
  }

  #scoreIdsDirect(queryUnit: Float32Array, ids: readonly string[], out: Float64Array): void {
    for (let k = 0; k < ids.length; k++) {
      const loc = this.#idToLoc.get(ids[k]!);
      if (!loc) continue;
      const seg = this.#segments[loc.segIdx]!;
      out[k] = dotStrided(seg.flat, loc.slot * this.dimensions, queryUnit, this.dimensions);
    }
  }

  #scoreEdgesDirect(
    edges: readonly VectorEdgeQuery[],
    ids: readonly string[],
    out: Float64Array,
  ): void {
    for (let k = 0; k < ids.length; k++) {
      const loc = this.#idToLoc.get(ids[k]!);
      if (!loc) continue;
      const seg = this.#segments[loc.segIdx]!;
      const offset = loc.slot * this.dimensions;
      let best = -Infinity;
      for (const { u, muDot } of edges) {
        const sim = dotStrided(seg.flat, offset, u, this.dimensions) - muDot;
        if (sim > best) best = sim;
      }
      out[k] = best;
    }
  }

  #scoreEdgesBucketed(
    edges: readonly VectorEdgeQuery[],
    ids: readonly string[],
    out: Float64Array,
  ): void {
    const buckets = this.#bucketIdsBySegment(ids);
    let scratch: Float64Array | undefined;
    for (let s = 0; s < buckets.length; s++) {
      const pairs = buckets[s]!;
      if (pairs.length === 0) continue;
      const seg = this.#segments[s]!;
      if (seg.packed) {
        if (!scratch || scratch.length < seg.packed.rows)
          scratch = new Float64Array(seg.packed.rows);
        const buf =
          scratch.length === seg.packed.rows ? scratch : scratch.subarray(0, seg.packed.rows);
        this.#scoreSegmentEdgesPacked(seg.packed, edges, pairs, buf, out);
      } else {
        this.#scoreSegmentEdgesScalar(seg.flat, edges, pairs, out);
      }
    }
  }

  #scoreSegmentEdgesPacked(
    packed: PackedVectorMatrix,
    edges: readonly VectorEdgeQuery[],
    pairs: readonly (readonly [number, number])[],
    buf: Float64Array,
    out: Float64Array,
  ): void {
    for (const [k] of pairs) out[k] = -Infinity;
    for (const { u, muDot } of edges) {
      packed.scoreAll(u, buf);
      for (const [k, slot] of pairs) {
        const sim = buf[slot]! - muDot;
        if (sim > out[k]!) out[k] = sim;
      }
    }
  }

  #scoreSegmentEdgesScalar(
    flat: Float32Array,
    edges: readonly VectorEdgeQuery[],
    pairs: readonly (readonly [number, number])[],
    out: Float64Array,
  ): void {
    for (const [k, slot] of pairs) {
      const offset = slot * this.dimensions;
      let best = -Infinity;
      for (const { u, muDot } of edges) {
        const sim = dotStrided(flat, offset, u, this.dimensions) - muDot;
        if (sim > best) best = sim;
      }
      out[k] = best;
    }
  }

  #scoreCrossDirect(
    edges: readonly CrossSessionEdgeQuery[],
    ids: readonly string[],
    sessionIds: readonly (string | null)[],
    out: Float64Array,
    hasCross: Uint8Array,
  ): void {
    for (let k = 0; k < ids.length; k++) {
      const loc = this.#idToLoc.get(ids[k]!);
      if (!loc) continue;
      const seg = this.#segments[loc.segIdx]!;
      const offset = loc.slot * this.dimensions;
      const candSess = sessionIds[k] ?? null;
      let best = -Infinity;
      for (const { u, muDot, sessionId } of edges) {
        if (sessionId && candSess && sessionId === candSess) continue;
        const sim = dotStrided(seg.flat, offset, u, this.dimensions) - muDot;
        if (sim > best) best = sim;
      }
      if (Number.isFinite(best)) {
        out[k] = best;
        hasCross[k] = 1;
      }
    }
  }

  #scoreCrossBucketed(
    edges: readonly CrossSessionEdgeQuery[],
    ids: readonly string[],
    sessionIds: readonly (string | null)[],
    out: Float64Array,
    hasCross: Uint8Array,
  ): void {
    const buckets = this.#bucketIdsBySegment(ids);
    let scratch: Float64Array | undefined;
    for (let s = 0; s < buckets.length; s++) {
      const pairs = buckets[s]!;
      if (pairs.length === 0) continue;
      const seg = this.#segments[s]!;
      if (seg.packed) {
        if (!scratch || scratch.length < seg.packed.rows)
          scratch = new Float64Array(seg.packed.rows);
        const buf =
          scratch.length === seg.packed.rows ? scratch : scratch.subarray(0, seg.packed.rows);
        this.#scoreSegmentCrossPacked(seg.packed, edges, pairs, sessionIds, buf, out, hasCross);
      } else {
        this.#scoreSegmentCrossScalar(seg.flat, edges, pairs, sessionIds, out, hasCross);
      }
    }
  }

  #scoreSegmentCrossPacked(
    packed: PackedVectorMatrix,
    edges: readonly CrossSessionEdgeQuery[],
    pairs: readonly (readonly [number, number])[],
    sessionIds: readonly (string | null)[],
    buf: Float64Array,
    out: Float64Array,
    hasCross: Uint8Array,
  ): void {
    for (const [k] of pairs) out[k] = -Infinity;
    for (const { u, muDot, sessionId } of edges) {
      packed.scoreAll(u, buf);
      for (const [k, slot] of pairs) {
        const candSess = sessionIds[k] ?? null;
        if (sessionId && candSess && sessionId === candSess) continue;
        const sim = buf[slot]! - muDot;
        if (sim > out[k]!) {
          out[k] = sim;
          hasCross[k] = 1;
        }
      }
    }
  }

  #scoreSegmentCrossScalar(
    flat: Float32Array,
    edges: readonly CrossSessionEdgeQuery[],
    pairs: readonly (readonly [number, number])[],
    sessionIds: readonly (string | null)[],
    out: Float64Array,
    hasCross: Uint8Array,
  ): void {
    for (const [k, slot] of pairs) {
      const offset = slot * this.dimensions;
      const candSess = sessionIds[k] ?? null;
      let best = -Infinity;
      for (const { u, muDot, sessionId } of edges) {
        if (sessionId && candSess && sessionId === candSess) continue;
        const sim = dotStrided(flat, offset, u, this.dimensions) - muDot;
        if (sim > best) best = sim;
      }
      if (Number.isFinite(best)) {
        out[k] = best;
        hasCross[k] = 1;
      }
    }
  }
}
