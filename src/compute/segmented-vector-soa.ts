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

export interface SoaSegmentBucket {
  readonly segIdx: number;
  readonly candIdx: Int32Array;
  readonly slots: Int32Array;
  readonly count: number;
}

export interface SoaIdLookup {
  readonly count: number;
  readonly resolvedCount: number;
  readonly allPresent: boolean;
  readonly segIdxOf: Int32Array;
  readonly slotOf: Int32Array;
  readonly buckets: readonly SoaSegmentBucket[];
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

function dotStridedPair(
  flatA: Float32Array,
  offA: number,
  flatB: Float32Array,
  offB: number,
  dimensions: number,
): number {
  let a = 0;
  let b = 0;
  let c = 0;
  let d = 0;
  let k = 0;
  for (; k + 3 < dimensions; k += 4) {
    a += flatA[offA + k]! * flatB[offB + k]!;
    b += flatA[offA + k + 1]! * flatB[offB + k + 1]!;
    c += flatA[offA + k + 2]! * flatB[offB + k + 2]!;
    d += flatA[offA + k + 3]! * flatB[offB + k + 3]!;
  }
  for (; k < dimensions; k++) a += flatA[offA + k]! * flatB[offB + k]!;
  return a + b + (c + d);
}

function validateEdgeDimensions(edges: readonly VectorEdgeQuery[], dimensions: number): void {
  for (const edge of edges) {
    if (edge.u.length !== dimensions) {
      throw new RangeError("SegmentedVectorSoa edge query vector dimension differs");
    }
  }
}

function scratchSlice(
  scratch: Float64Array | undefined,
  rows: number,
): { readonly backing: Float64Array; readonly view: Float64Array } {
  const backing = !scratch || scratch.length < rows ? new Float64Array(rows) : scratch;
  return { backing, view: backing.length === rows ? backing : backing.subarray(0, rows) };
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
    seg.sumVec[d] = seg.sumVec[d]! + seg.flat[offset + d]!;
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

  resolveIds(ids: readonly string[]): SoaIdLookup {
    const count = ids.length;
    const segCount = this.#segments.length;
    const segIdxOf = new Int32Array(count).fill(-1);
    const slotOf = new Int32Array(count).fill(-1);
    const segCounts = new Int32Array(segCount);
    let resolvedCount = 0;
    for (let k = 0; k < count; k++) {
      const loc = this.#idToLoc.get(ids[k]!);
      if (!loc) continue;
      segIdxOf[k] = loc.segIdx;
      slotOf[k] = loc.slot;
      segCounts[loc.segIdx] = segCounts[loc.segIdx]! + 1;
      resolvedCount++;
    }
    const buckets = this.#buildBuckets(segIdxOf, slotOf, segCounts);
    return { count, resolvedCount, allPresent: resolvedCount === count, segIdxOf, slotOf, buckets };
  }

  cosineBetween(idA: string, idB: string): number {
    const locA = this.#idToLoc.get(idA);
    const locB = this.#idToLoc.get(idB);
    if (!locA || !locB) return 0;
    const segA = this.#segments[locA.segIdx]!;
    const segB = this.#segments[locB.segIdx]!;
    return dotStridedPair(
      segA.flat,
      locA.slot * this.dimensions,
      segB.flat,
      locB.slot * this.dimensions,
      this.dimensions,
    );
  }

  cosineBetweenResolved(lookup: SoaIdLookup, idxA: number, idxB: number): number {
    const segIdxA = lookup.segIdxOf[idxA]!;
    const segIdxB = lookup.segIdxOf[idxB]!;
    if (segIdxA < 0 || segIdxB < 0) return 0;
    const segA = this.#segments[segIdxA]!;
    const segB = this.#segments[segIdxB]!;
    return dotStridedPair(
      segA.flat,
      lookup.slotOf[idxA]! * this.dimensions,
      segB.flat,
      lookup.slotOf[idxB]! * this.dimensions,
      this.dimensions,
    );
  }

  computeMean(ids?: readonly string[]): Float64Array {
    if (!ids) {
      const mean = new Float64Array(this.dimensions);
      if (this.#aliveCount === 0) return mean;
      for (const seg of this.#segments) {
        if (seg.aliveCount === 0) continue;
        for (let d = 0; d < this.dimensions; d++) mean[d] = mean[d]! + seg.sumVec[d]!;
      }
      for (let d = 0; d < this.dimensions; d++) mean[d] = mean[d]! / this.#aliveCount;
      return mean;
    }
    return this.computeMeanResolved(this.resolveIds(ids));
  }

  computeMeanResolved(lookup: SoaIdLookup): Float64Array {
    const dims = this.dimensions;
    const mean = new Float64Array(dims);
    if (lookup.resolvedCount === 0) return mean;
    for (const bucket of lookup.buckets) {
      const seg = this.#segments[bucket.segIdx]!;
      if (bucket.count === seg.aliveCount) {
        for (let d = 0; d < dims; d++) mean[d] = mean[d]! + seg.sumVec[d]!;
      } else if (bucket.count * 2 > seg.aliveCount) {
        this.#accumulateBucketMeanComplement(seg, bucket.slots, bucket.count, mean);
      } else {
        this.#accumulateBucketMean(seg.flat, bucket.slots, bucket.count, mean);
      }
    }
    const inv = 1 / lookup.resolvedCount;
    for (let d = 0; d < dims; d++) mean[d] = mean[d]! * inv;
    return mean;
  }

  scoreIds(queryUnit: Float32Array, ids: readonly string[], out: Float64Array): void {
    if (queryUnit.length !== this.dimensions || out.length !== ids.length) {
      throw new RangeError("SegmentedVectorSoa query or output shape differs");
    }
    out.fill(0);
    if (ids.length === 0 || this.#aliveCount === 0) return;
    this.scoreIdsResolved(queryUnit, this.resolveIds(ids), out);
  }

  scoreIdsResolved(queryUnit: Float32Array, lookup: SoaIdLookup, out: Float64Array): void {
    if (queryUnit.length !== this.dimensions || out.length !== lookup.count) {
      throw new RangeError("SegmentedVectorSoa query or output shape differs");
    }
    out.fill(0);
    if (lookup.resolvedCount === 0 || this.#aliveCount === 0) return;
    let scratch: Float64Array | undefined;
    for (const bucket of lookup.buckets) {
      const seg = this.#segments[bucket.segIdx]!;
      if (seg.packed && bucket.count >= seg.count * DENSE_GATHER_SHARE) {
        const next = scratchSlice(scratch, seg.packed.rows);
        scratch = next.backing;
        seg.packed.scoreAll(queryUnit, next.view);
        for (let j = 0; j < bucket.count; j++)
          out[bucket.candIdx[j]!] = next.view[bucket.slots[j]!]!;
      } else {
        for (let j = 0; j < bucket.count; j++) {
          out[bucket.candIdx[j]!] = dotStrided(
            seg.flat,
            bucket.slots[j]! * this.dimensions,
            queryUnit,
            this.dimensions,
          );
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
    this.scoreEdgesMaxResolved(edges, this.resolveIds(ids), out);
  }

  scoreEdgesMaxResolved(
    edges: readonly VectorEdgeQuery[],
    lookup: SoaIdLookup,
    out: Float64Array,
  ): void {
    if (out.length !== lookup.count) {
      throw new RangeError("SegmentedVectorSoa edge output shape differs");
    }
    out.fill(0);
    if (lookup.resolvedCount === 0 || edges.length === 0 || this.#aliveCount === 0) return;
    validateEdgeDimensions(edges, this.dimensions);
    let scratch: Float64Array | undefined;
    for (const bucket of lookup.buckets) {
      const seg = this.#segments[bucket.segIdx]!;
      if (seg.packed && bucket.count >= seg.count * DENSE_GATHER_SHARE) {
        const next = scratchSlice(scratch, seg.packed.rows);
        scratch = next.backing;
        this.#scoreSegmentEdgesPacked(seg.packed, edges, bucket, next.view, out);
      } else {
        this.#scoreSegmentEdgesScalar(seg.flat, edges, bucket, out);
      }
    }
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
    this.scoreCrossSessionEdgesMaxResolved(edges, this.resolveIds(ids), sessionIds, out, hasCross);
  }

  scoreCrossSessionEdgesMaxResolved(
    edges: readonly CrossSessionEdgeQuery[],
    lookup: SoaIdLookup,
    sessionIds: readonly (string | null)[],
    out: Float64Array,
    hasCross: Uint8Array,
  ): void {
    if (
      out.length !== lookup.count ||
      hasCross.length !== lookup.count ||
      sessionIds.length !== lookup.count
    ) {
      throw new RangeError("SegmentedVectorSoa cross-session output shape differs");
    }
    out.fill(0);
    hasCross.fill(0);
    if (lookup.resolvedCount === 0 || edges.length === 0 || this.#aliveCount === 0) return;
    validateEdgeDimensions(edges, this.dimensions);
    let scratch: Float64Array | undefined;
    for (const bucket of lookup.buckets) {
      const seg = this.#segments[bucket.segIdx]!;
      if (seg.packed && bucket.count >= seg.count * DENSE_GATHER_SHARE) {
        const next = scratchSlice(scratch, seg.packed.rows);
        scratch = next.backing;
        this.#scoreSegmentCrossPacked(
          seg.packed,
          edges,
          bucket,
          sessionIds,
          next.view,
          out,
          hasCross,
        );
      } else {
        this.#scoreSegmentCrossScalar(seg.flat, edges, bucket, sessionIds, out, hasCross);
      }
    }
    fillMissingCrossMean(out, hasCross);
  }

  #buildBuckets(
    segIdxOf: Int32Array,
    slotOf: Int32Array,
    segCounts: Int32Array,
  ): SoaSegmentBucket[] {
    const segCount = segCounts.length;
    const bySeg = new Array<SoaSegmentBucket | undefined>(segCount);
    const cursors = new Int32Array(segCount);
    const buckets: SoaSegmentBucket[] = [];
    for (let s = 0; s < segCount; s++) {
      const n = segCounts[s]!;
      if (n === 0) continue;
      const bucket: SoaSegmentBucket = {
        segIdx: s,
        candIdx: new Int32Array(n),
        slots: new Int32Array(n),
        count: n,
      };
      bySeg[s] = bucket;
      buckets.push(bucket);
    }
    for (let k = 0; k < segIdxOf.length; k++) {
      const s = segIdxOf[k]!;
      if (s < 0) continue;
      const pos = cursors[s]!;
      cursors[s] = pos + 1;
      const bucket = bySeg[s]!;
      bucket.candIdx[pos] = k;
      bucket.slots[pos] = slotOf[k]!;
    }
    return buckets;
  }

  #accumulateBucketMean(
    flat: Float32Array,
    slots: Int32Array,
    count: number,
    mean: Float64Array,
  ): void {
    const dims = this.dimensions;
    for (let j = 0; j < count; j++) {
      const offset = slots[j]! * dims;
      for (let d = 0; d < dims; d++) mean[d] = mean[d]! + flat[offset + d]!;
    }
  }

  #accumulateBucketMeanComplement(
    seg: VectorSegment,
    slots: Int32Array,
    count: number,
    mean: Float64Array,
  ): void {
    const dims = this.dimensions;
    for (let d = 0; d < dims; d++) mean[d] = mean[d]! + seg.sumVec[d]!;
    const included = new Uint8Array(seg.count);
    for (let j = 0; j < count; j++) included[slots[j]!] = 1;
    for (let slot = 0; slot < seg.count; slot++) {
      if (seg.alive[slot] !== 1 || included[slot] === 1) continue;
      const offset = slot * dims;
      for (let d = 0; d < dims; d++) mean[d] = mean[d]! - seg.flat[offset + d]!;
    }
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

  #scoreSegmentEdgesPacked(
    packed: PackedVectorMatrix,
    edges: readonly VectorEdgeQuery[],
    bucket: SoaSegmentBucket,
    buf: Float64Array,
    out: Float64Array,
  ): void {
    const { candIdx, slots, count } = bucket;
    for (let j = 0; j < count; j++) out[candIdx[j]!] = -Infinity;
    for (const { u, muDot } of edges) {
      packed.scoreAll(u, buf);
      for (let j = 0; j < count; j++) {
        const k = candIdx[j]!;
        const sim = buf[slots[j]!]! - muDot;
        if (sim > out[k]!) out[k] = sim;
      }
    }
  }

  #scoreSegmentEdgesScalar(
    flat: Float32Array,
    edges: readonly VectorEdgeQuery[],
    bucket: SoaSegmentBucket,
    out: Float64Array,
  ): void {
    const { candIdx, slots, count } = bucket;
    for (let j = 0; j < count; j++) {
      const offset = slots[j]! * this.dimensions;
      let best = -Infinity;
      for (const { u, muDot } of edges) {
        const sim = dotStrided(flat, offset, u, this.dimensions) - muDot;
        if (sim > best) best = sim;
      }
      out[candIdx[j]!] = best;
    }
  }

  #scoreSegmentCrossPacked(
    packed: PackedVectorMatrix,
    edges: readonly CrossSessionEdgeQuery[],
    bucket: SoaSegmentBucket,
    sessionIds: readonly (string | null)[],
    buf: Float64Array,
    out: Float64Array,
    hasCross: Uint8Array,
  ): void {
    const { candIdx, slots, count } = bucket;
    for (let j = 0; j < count; j++) out[candIdx[j]!] = -Infinity;
    for (const { u, muDot, sessionId } of edges) {
      packed.scoreAll(u, buf);
      for (let j = 0; j < count; j++) {
        const k = candIdx[j]!;
        const candSess = sessionIds[k] ?? null;
        if (sessionId && candSess && sessionId === candSess) continue;
        const sim = buf[slots[j]!]! - muDot;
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
    bucket: SoaSegmentBucket,
    sessionIds: readonly (string | null)[],
    out: Float64Array,
    hasCross: Uint8Array,
  ): void {
    const { candIdx, slots, count } = bucket;
    for (let j = 0; j < count; j++) {
      const k = candIdx[j]!;
      const offset = slots[j]! * this.dimensions;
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
