import {
  computeQueryTailNorm,
  computeTailNorm,
  dotTailStrided,
  resolvePrefixDims,
  selectTopKExactPairs,
  TopKMinHeap,
  type ExactTopKOptions,
  type TopKResult,
  type TwoStageTopKOptions,
} from "./mrl-two-stage.ts";
import {
  packQueryBank,
  PackedVectorMatrix,
  SIMD_MIN_DIMENSIONS,
  squaredL2Norm,
} from "./vector-kernels.ts";

export const DEFAULT_SEGMENT_CAPACITY = 512;
export const DEFAULT_SOA_MAX_BYTES = 256 * 1024 * 1024;
const DENSE_GATHER_SHARE = 0.4;
const PACKING_IDLE_MS = 30_000;

export interface SegmentedVectorSoaOptions {
  readonly dimensions: number;
  readonly segmentCapacity?: number;
  readonly maxBytes?: number;
  readonly shared?: boolean;
}

export interface SharedVectorSegmentSnapshot {
  readonly baseBytes: number;
  readonly capacity: number;
  readonly count: number;
  readonly aliveCount: number;
  readonly alive: Uint8Array;
  readonly eventTimes: Float64Array;
  readonly minEventTime: number;
  readonly maxEventTime: number;
  readonly hasUnknownTime: boolean;
  readonly flat: Float32Array;
  readonly sumVec: Float64Array;
  readonly packedBuffer?: ArrayBufferLike;
  readonly prefixDims?: number;
  readonly prefixFlat?: Float32Array;
  readonly prefixTailNorms?: Float32Array;
  readonly prefixPackedBuffer?: ArrayBufferLike;
}

export interface SharedVectorSoaSnapshot {
  readonly dimensions: number;
  readonly segmentCapacity: number;
  readonly maxBytes: number;
  readonly segments: Array<SharedVectorSegmentSnapshot | undefined>;
  readonly entries: Array<[string, number, number]>;
  readonly tailSegIdx: number;
  readonly liveSegmentCount: number;
  readonly totalSlots: number;
  readonly aliveCount: number;
  readonly mutationVersion: number;
  readonly reservedBytes: number;
}

function allocBuffer(byteLength: number, shared: boolean): ArrayBufferLike {
  return shared && typeof SharedArrayBuffer !== "undefined"
    ? new SharedArrayBuffer(byteLength)
    : new ArrayBuffer(byteLength);
}

function exportSharedSegment(seg: VectorSegment, dimensions: number): SharedVectorSegmentSnapshot {
  seg.packed?.preparePacking();
  seg.prefixPacked?.preparePacking();
  const activeView = seg.flat.subarray(0, seg.count * dimensions);
  const packedBuffer = seg.packed?.packedBuffer;
  const prefixPackedBuffer = seg.prefixPacked?.packedBuffer;
  return {
    baseBytes: seg.baseBytes,
    capacity: seg.capacity,
    count: seg.count,
    aliveCount: seg.aliveCount,
    alive: seg.alive,
    eventTimes: seg.eventTimes,
    minEventTime: seg.minEventTime,
    maxEventTime: seg.maxEventTime,
    hasUnknownTime: seg.hasUnknownTime,
    flat: activeView.buffer === seg.flat.buffer ? seg.flat : activeView,
    sumVec: seg.sumVec,
    ...(packedBuffer ? { packedBuffer } : {}),
    ...(seg.prefixDims !== undefined ? { prefixDims: seg.prefixDims } : {}),
    ...(seg.prefixFlat ? { prefixFlat: seg.prefixFlat } : {}),
    ...(seg.prefixTailNorms ? { prefixTailNorms: seg.prefixTailNorms } : {}),
    ...(prefixPackedBuffer ? { prefixPackedBuffer } : {}),
  };
}

function hydrateSharedSegment(seg: SharedVectorSegmentSnapshot, dimensions: number): VectorSegment {
  const packed = seg.packedBuffer
    ? PackedVectorMatrix.fromSharedBuffer(
        seg.flat.subarray(0, seg.count * dimensions),
        seg.count,
        dimensions,
        seg.packedBuffer,
      )
    : undefined;
  const prefixPacked =
    seg.prefixPackedBuffer && seg.prefixFlat && seg.prefixDims !== undefined
      ? PackedVectorMatrix.fromSharedBuffer(
          seg.prefixFlat,
          seg.count,
          seg.prefixDims,
          seg.prefixPackedBuffer,
        )
      : undefined;
  return {
    baseBytes: seg.baseBytes,
    capacity: seg.capacity,
    count: seg.count,
    aliveCount: seg.aliveCount,
    alive: seg.alive,
    eventTimes: seg.eventTimes,
    minEventTime: seg.minEventTime,
    maxEventTime: seg.maxEventTime,
    hasUnknownTime: seg.hasUnknownTime,
    flat: seg.flat,
    sumVec: seg.sumVec,
    ...(packed ? { packed } : {}),
    ...(seg.prefixDims !== undefined ? { prefixDims: seg.prefixDims } : {}),
    ...(seg.prefixFlat ? { prefixFlat: seg.prefixFlat } : {}),
    ...(seg.prefixTailNorms ? { prefixTailNorms: seg.prefixTailNorms } : {}),
    ...(prefixPacked ? { prefixPacked } : {}),
  };
}

export interface VectorEdgeQuery {
  readonly u: Float32Array;
  readonly muDot: number;
}

export interface CrossSessionEdgeQuery extends VectorEdgeQuery {
  readonly sessionId: string | null;
}

export interface ScanColumn {
  readonly queries: readonly VectorEdgeQuery[];
  readonly out: Float64Array;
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
  readonly baseBytes: number;
  readonly capacity: number;
  count: number;
  aliveCount: number;
  readonly alive: Uint8Array;
  readonly eventTimes: Float64Array;
  minEventTime: number;
  maxEventTime: number;
  hasUnknownTime: boolean;
  flat: Float32Array;
  readonly sumVec: Float64Array;
  packed?: PackedVectorMatrix;
  prefixDims?: number;
  prefixFlat?: Float32Array;
  prefixTailNorms?: Float32Array;
  prefixPacked?: PackedVectorMatrix;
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

// Two to four queries share each feature load. Match dotStrided's reduction tree.
function scoreVectorTile(
  flat: Float32Array,
  offset: number,
  dims: number,
  columns: readonly ScanColumn[],
  index: number,
  sums: Float64Array,
) {
  const u = columns[0]!.queries[0]!.u,
    v = columns[1]!.queries[0]!.u;
  const w = columns[2]?.queries[0]!.u,
    z = columns[3]?.queries[0]!.u;
  for (let lane = 0; lane < 4; lane++) {
    let a = 0,
      b = 0,
      c = 0,
      d = 0;
    for (let k = lane; k < dims; k += 4) {
      const x = flat[offset + k]!;
      a += x * u[k]!;
      b += x * v[k]!;
      if (w) c += x * w[k]!;
      if (z) d += x * z[k]!;
    }
    sums[lane] = a;
    sums[lane + 4] = b;
    sums[lane + 8] = c;
    sums[lane + 12] = d;
  }
  for (let i = 0; i < columns.length; i++) {
    const j = i * 4;
    columns[i]!.out[index] =
      sums[j]! + sums[j + 1]! + (sums[j + 2]! + sums[j + 3]!) - columns[i]!.queries[0]!.muDot;
  }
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

function queryBank(
  lookup: SoaIdLookup,
  columns: readonly ScanColumn[],
  dims: number,
  capacity: number,
) {
  if (lookup.resolvedCount < DEFAULT_SEGMENT_CAPACITY || columns.length < 2 || columns.length > 4)
    return;
  const bank = columns.flatMap((column) => column.queries.map((q) => q.u));
  const score = packQueryBank(bank, dims, capacity);
  if (!score) return;
  return (seg: VectorSegment, bucket: SoaSegmentBucket) => {
    const scores = score(seg.flat, seg.count);
    if (!scores) return false;
    scatterBank(scores, bucket, columns, bank.length);
    return true;
  };
}

function scatterBank(
  scores: Float64Array,
  bucket: SoaSegmentBucket,
  columns: readonly ScanColumn[],
  width: number,
) {
  for (let j = 0; j < bucket.count; j++) {
    let offset = bucket.slots[j]! * width;
    const index = bucket.candIdx[j]!;
    for (const { queries, out } of columns) {
      let best = -Infinity;
      for (const { muDot } of queries) {
        const score = scores[offset++]! - muDot;
        if (score > best) best = score;
      }
      out[index] = best;
    }
  }
}

function prepareScan(lookup: SoaIdLookup, columns: readonly ScanColumn[], dims: number) {
  for (const { queries, out } of columns) {
    if (
      out.length !== lookup.count ||
      !(queries.length === 1 || (queries.length === 5 && dims % 4 === 0))
    )
      throw new RangeError("Invalid shared score shape");
    validateEdgeDimensions(queries, dims);
    out.fill(0);
  }
  return (
    columns.length >= 2 &&
    columns.length <= 4 &&
    dims % 4 === 0 &&
    columns.every((c) => c.queries.length === 1)
  );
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
  baseBytes: number,
  shared = false,
): VectorSegment {
  return {
    baseBytes,
    capacity,
    count: 0,
    aliveCount: 0,
    alive: new Uint8Array(allocBuffer(capacity, shared)),
    eventTimes: new Float64Array(allocBuffer(capacity * 8, shared)).fill(Number.NaN),
    minEventTime: Infinity,
    maxEventTime: -Infinity,
    hasUnknownTime: false,
    flat: new Float32Array(allocBuffer(capacity * dimensions * 4, shared)),
    sumVec: new Float64Array(allocBuffer(dimensions * 8, shared)),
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

function clearSegmentPrefix(seg: VectorSegment): void {
  seg.prefixDims = undefined;
  seg.prefixFlat = undefined;
  seg.prefixTailNorms = undefined;
  seg.prefixPacked?.releasePacking();
  seg.prefixPacked = undefined;
}

function segmentPrefixBytes(seg: VectorSegment): number {
  return (
    (seg.prefixFlat?.byteLength ?? 0) +
    (seg.prefixTailNorms?.byteLength ?? 0) +
    (seg.prefixPacked?.packingBytes ?? 0)
  );
}

function buildSegmentPrefix(
  seg: VectorSegment,
  prefixDims: number,
  dims: number,
  shared = false,
): void {
  if (seg.prefixDims === prefixDims && seg.prefixFlat && seg.prefixTailNorms) return;
  clearSegmentPrefix(seg);
  const count = seg.count;
  const prefixFlat = new Float32Array(allocBuffer(count * prefixDims * 4, shared));
  const tailNorms = new Float32Array(allocBuffer(count * 4, shared));
  for (let slot = 0; slot < count; slot++) {
    const srcOff = slot * dims;
    prefixFlat.set(seg.flat.subarray(srcOff, srcOff + prefixDims), slot * prefixDims);
    tailNorms[slot] = computeTailNorm(seg.flat, srcOff, prefixDims, dims);
  }
  seg.prefixDims = prefixDims;
  seg.prefixFlat = prefixFlat;
  seg.prefixTailNorms = tailNorms;
  if (count >= 32 && prefixDims >= SIMD_MIN_DIMENSIONS) {
    const packed = PackedVectorMatrix.fromNormalizedRows(
      prefixFlat,
      count,
      prefixDims,
      Infinity,
      shared,
    );
    if (shared) packed.preparePacking();
    seg.prefixPacked = packed;
  }
}

function buildFlatSegment(
  ids: readonly string[],
  flat: Float32Array,
  mask: Uint8Array,
  dimensions: number,
  cap: number,
  pageBytes: number,
  exactMean?: Float64Array,
) {
  const idToLoc = new Map<string, VectorLocation>();
  const alive = new Uint8Array(cap);
  let aliveCount = 0;
  for (let i = 0; i < ids.length; i++) {
    if (!mask[i]) continue;
    const prev = idToLoc.get(ids[i]!);
    if (prev) alive[prev.slot] = 0;
    else aliveCount += 1;
    alive[i] = 1;
    idToLoc.set(ids[i]!, { segIdx: 0, slot: i });
  }
  const sumVec = new Float64Array(dimensions);
  if (exactMean && exactMean.length === dimensions) {
    for (let d = 0; d < dimensions; d++) sumVec[d] = exactMean[d]! * aliveCount;
  } else {
    for (let i = 0; i < ids.length; i++) {
      if (!alive[i]) continue;
      const off = i * dimensions;
      for (let d = 0; d < dimensions; d++) sumVec[d] = sumVec[d]! + flat[off + d]!;
    }
  }
  const seg: VectorSegment = {
    baseBytes: pageBytes,
    capacity: cap,
    count: ids.length,
    aliveCount,
    alive,
    eventTimes: new Float64Array(cap).fill(Number.NaN),
    minEventTime: Number.POSITIVE_INFINITY,
    maxEventTime: Number.NEGATIVE_INFINITY,
    hasUnknownTime: aliveCount > 0,
    flat,
    sumVec,
  };
  return { seg, idToLoc, aliveCount };
}

function emptyTopK(): TopKResult {
  return { candIdx: new Int32Array(0), scores: new Float64Array(0), count: 0, stage2Evaluated: 0 };
}

/**
 * Append-segmented SoA vector projection paired with SQLite authority.
 * Maintains unit-normalized contiguous segments, incremental segment sums, and per-segment packed SIMD matrices.
 */
export class SegmentedVectorSoa {
  readonly dimensions: number;
  readonly segmentCapacity: number;
  readonly maxBytes: number;
  readonly #shared: boolean;
  readonly #pageBytes: number;
  #segments: Array<VectorSegment | undefined> = [];
  #idToLoc = new Map<string, VectorLocation>();
  #freeSegIds: number[] = [];
  #tailSegIdx = -1;
  #liveSegmentCount = 0;
  #totalSlots = 0;
  #packedEvicted = false;
  #aliveCount = 0;
  #mutationVersion = 0;
  #reservedBytes = 0;
  #idleTimer?: ReturnType<typeof setTimeout>;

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
    this.#shared = options.shared === true;
    // Flat rows, alive flags, event times and Float64 sums. Check before allocating.
    this.#pageBytes = segCap * (this.dimensions * 4 + 1 + 8) + this.dimensions * 8;
    this.maxBytes = options.maxBytes ?? DEFAULT_SOA_MAX_BYTES;
  }

  static fromSharedSnapshot(snapshot: SharedVectorSoaSnapshot): SegmentedVectorSoa {
    const soa = new SegmentedVectorSoa({
      dimensions: snapshot.dimensions,
      segmentCapacity: snapshot.segmentCapacity,
      maxBytes: snapshot.maxBytes,
      shared: true,
    });
    soa.#segments = snapshot.segments.map((seg) =>
      seg ? hydrateSharedSegment(seg, snapshot.dimensions) : undefined,
    );
    for (const [id, segIdx, slot] of snapshot.entries) soa.#idToLoc.set(id, { segIdx, slot });
    soa.#tailSegIdx = snapshot.tailSegIdx;
    soa.#liveSegmentCount = snapshot.liveSegmentCount;
    soa.#totalSlots = snapshot.totalSlots;
    soa.#aliveCount = snapshot.aliveCount;
    soa.#mutationVersion = snapshot.mutationVersion;
    soa.#reservedBytes = snapshot.reservedBytes;
    return soa;
  }

  exportSharedSnapshot(): SharedVectorSoaSnapshot {
    const segments = this.#segments.map((seg) =>
      seg ? exportSharedSegment(seg, this.dimensions) : undefined,
    );
    const entries: Array<[string, number, number]> = [];
    for (const [id, loc] of this.#idToLoc) entries.push([id, loc.segIdx, loc.slot]);
    return {
      dimensions: this.dimensions,
      segmentCapacity: this.segmentCapacity,
      maxBytes: this.maxBytes,
      segments,
      entries,
      tailSegIdx: this.#tailSegIdx,
      liveSegmentCount: this.#liveSegmentCount,
      totalSlots: this.#totalSlots,
      aliveCount: this.#aliveCount,
      mutationVersion: this.#mutationVersion,
      reservedBytes: this.#reservedBytes,
    };
  }

  /** Wrap an already-normalized flat vector slab as a single segment in O(N) without copying. */
  static fromNormalizedFlat(
    ids: readonly string[],
    flat: Float32Array,
    mask: Uint8Array,
    dimensions: number,
    exactMean?: Float64Array,
  ): SegmentedVectorSoa {
    const cap = Math.max(1, ids.length);
    const pageBytes = cap * (dimensions * 4 + 1 + 8) + dimensions * 8;
    const soa = new SegmentedVectorSoa({
      dimensions,
      segmentCapacity: cap,
      maxBytes: Math.max(DEFAULT_SOA_MAX_BYTES, pageBytes * 2),
    });
    if (ids.length === 0) return soa;
    const { seg, idToLoc, aliveCount } = buildFlatSegment(
      ids,
      flat,
      mask,
      dimensions,
      cap,
      pageBytes,
      exactMean,
    );
    soa.#segments = [seg];
    soa.#idToLoc = idToLoc;
    soa.#tailSegIdx = 0;
    soa.#liveSegmentCount = 1;
    soa.#totalSlots = ids.length;
    soa.#aliveCount = aliveCount;
    soa.#mutationVersion = 1;
    soa.#reservedBytes = pageBytes;
    if (exactMean && exactMean.length === dimensions) {
      const baseMean = soa.computeMean.bind(soa);
      soa.computeMean = (subIds?: readonly string[]) => (subIds ? baseMean(subIds) : exactMean);
    }
    return soa;
  }

  get aliveCount(): number {
    return this.#aliveCount;
  }

  get mutationVersion(): number {
    return this.#mutationVersion;
  }

  get segmentCount(): number {
    return this.#liveSegmentCount;
  }

  get byteLength(): number {
    return this.residentBytes().total;
  }

  residentBytes() {
    // Admission reserves a whole page so growing a sealed tail cannot evict
    // another kernel. Report only the storage actually held.
    const tail = this.#segments[this.#tailSegIdx];
    let bytes = this.#reservedBytes;
    if (tail) bytes -= (tail.capacity * this.dimensions - tail.flat.length) * 4;
    let packing = 0;
    for (const seg of this.#segments) {
      bytes -= seg?.packed?.unallocatedBytes ?? 0;
      packing += seg?.packed?.packingBytes ?? 0;
      if (seg) bytes += segmentPrefixBytes(seg);
    }
    return { total: bytes, packing };
  }

  has(id: string): boolean {
    return this.#idToLoc.has(id);
  }

  vectorView(id: string): Float32Array | undefined {
    const loc = this.#idToLoc.get(id);
    if (!loc) return undefined;
    const seg = this.#segments[loc.segIdx];
    if (!seg || seg.alive[loc.slot] !== 1) return undefined;
    const start = loc.slot * this.dimensions;
    return seg.flat.subarray(start, start + this.dimensions);
  }

  upsert(id: string, rawVector: Float32Array, eventTimeMs?: number): boolean {
    if (rawVector.length !== this.dimensions) return false;
    const norm = Math.sqrt(squaredL2Norm(rawVector));
    if (!Number.isFinite(norm) || norm <= 0) return false;
    if (this.#idToLoc.has(id)) this.delete(id);

    let segIdx = this.#ensureWritableTailSegment();
    // Even one hole matters for an overwrite at the exact flat capacity.
    if (segIdx < 0 && this.#aliveCount < this.#totalSlots) {
      this.compact();
      segIdx = this.#ensureWritableTailSegment();
    }
    if (segIdx < 0) return false;
    this.#append(segIdx, id, rawVector, 1 / norm, eventTimeMs);
    return true;
  }

  #append(
    segIdx: number,
    id: string,
    rawVector: Float32Array,
    invNorm: number,
    eventTimeMs?: number,
  ): void {
    const seg = this.#segments[segIdx]!;
    this.#clearSegmentPacked(seg);
    clearSegmentPrefix(seg);

    const slot = seg.count;
    if (slot * this.dimensions === seg.flat.length) {
      const expanded = new Float32Array(
        allocBuffer(Math.min(seg.capacity, slot * 2) * this.dimensions * 4, this.#shared),
      );
      expanded.set(seg.flat);
      seg.flat = expanded;
    }
    seg.count = slot + 1;
    seg.aliveCount += 1;
    seg.alive[slot] = 1;
    updateSegmentZoneMap(seg, slot, eventTimeMs);
    writeNormalizedSlot(seg, slot, rawVector, invNorm, this.dimensions);
    this.#idToLoc.set(id, { segIdx, slot });
    this.#aliveCount += 1;
    this.#totalSlots++;
    this.#mutationVersion += 1;
  }

  /** Chunk Zone Map pruning: skips entire segments whose [minEventTime, maxEventTime] misses [startMs, endMs]. */
  filterIdsByTimeWindow(ids: readonly string[], startMs?: number, endMs?: number): string[] {
    if (startMs === undefined && endMs === undefined) return [...ids];
    const out: string[] = [];
    const segPossible = this.#segments.map(
      (seg) => seg && segmentMayOverlapWindow(seg, startMs, endMs),
    );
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
    this.#mutationVersion += 1;
    if (!seg.aliveCount) this.#releaseSegment(loc.segIdx, seg);
    return true;
  }

  #releaseSegment(idx: number, seg: VectorSegment): void {
    this.#clearSegmentPacked(seg);
    clearSegmentPrefix(seg);
    this.#reservedBytes -= seg.baseBytes;
    this.#totalSlots -= seg.count;
    this.#segments[idx] = undefined;
    this.#liveSegmentCount--;
    if (idx === this.#tailSegIdx) this.#tailSegIdx = -1;
    this.#freeSegIds.push(idx);
    if (!this.#liveSegmentCount) this.#packedEvicted = false;
  }

  /** Rebuild live rows off to the side. Previously resolved physical addresses expire on mutation. */
  compact(): void {
    if (this.#aliveCount === this.#totalSlots && !this.#freeSegIds.length) return;
    const next = new SegmentedVectorSoa(this);
    next.#packedEvicted = true;
    // Map insertion order is append order, even when physical page IDs were recycled.
    for (const [id, { segIdx, slot }] of this.#idToLoc) {
      const seg = this.#segments[segIdx]!;
      const start = slot * this.dimensions;
      const row = seg.flat.subarray(start, start + this.dimensions);
      // Unit rows already have Float32 precision. Never normalize them a second time.
      next.#append(next.#ensureWritableTailSegment(), id, row, 1, seg.eventTimes[slot]);
    }
    this.#segments = next.#segments;
    this.#idToLoc = next.#idToLoc;
    this.#freeSegIds = [];
    this.#tailSegIdx = next.#tailSegIdx;
    this.#liveSegmentCount = next.#liveSegmentCount;
    this.#totalSlots = next.#totalSlots;
    this.#reservedBytes = next.#reservedBytes;
    this.#packedEvicted = false;
    this.#mutationVersion += 1;
    this.seal();
  }

  seal(): void {
    // Only the tail can be partially filled. Preserve slot positions (including
    // holes) and leave a small amount of headroom for incremental appends.
    const tail = this.#segments[this.#tailSegIdx];
    if (tail && !tail.packed) {
      const length = Math.ceil(tail.count / 32) * 32 * this.dimensions;
      if (length < tail.flat.length) {
        if (this.#shared) {
          const trimmed = new Float32Array(allocBuffer(length * 4, true));
          trimmed.set(tail.flat.subarray(0, length));
          tail.flat = trimmed;
        } else {
          tail.flat = tail.flat.slice(0, length);
        }
      }
    }
    for (const seg of this.#segments) if (seg) this.#sealSegment(seg);
  }

  getNormalizedRow(id: string): Float32Array | undefined {
    const loc = this.#idToLoc.get(id);
    if (!loc) return undefined;
    const seg = this.#segments[loc.segIdx]!;
    const offset = loc.slot * this.dimensions;
    return seg.flat.subarray(offset, offset + this.dimensions);
  }

  forEachAliveVector(visit: (flat: Float32Array, offset: number) => void): void {
    const dims = this.dimensions;
    for (const seg of this.#segments) {
      if (!seg || !seg.aliveCount) continue;
      for (let slot = 0; slot < seg.count; slot++) {
        if (seg.alive[slot] === 1) visit(seg.flat, slot * dims);
      }
    }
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
        if (!seg) continue;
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
        if (!scratch) this.#touchPacking();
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

  /**
   * MRL two-stage Top-K: Stage 1 scans contiguous `[0, prefixDims)` slices,
   * Stage 2 evaluates only the remaining `[prefixDims, dimensions)` tail dot
   * product for the top `shortlistSize` candidates.
   */
  topKTwoStage(
    queryUnit: Float32Array,
    lookup: SoaIdLookup,
    k: number,
    options?: TwoStageTopKOptions,
  ): TopKResult {
    if (queryUnit.length !== this.dimensions) {
      throw new RangeError("SegmentedVectorSoa query or output shape differs");
    }
    const targetK = Math.min(lookup.resolvedCount, Math.max(0, k));
    if (targetK === 0 || this.#aliveCount === 0) return emptyTopK();
    const prefixDims = resolvePrefixDims(this.dimensions, options?.prefixDims);
    const shortlist = Math.min(
      lookup.resolvedCount,
      Math.max(targetK, options?.shortlistSize ?? Math.max(targetK * 4, 128)),
    );
    if (prefixDims === 0 || shortlist >= lookup.resolvedCount) {
      return this.#topKFull(queryUnit, lookup, targetK);
    }
    const { candIdxOf, prefixScores } = this.#scorePrefixBuckets(queryUnit, lookup, prefixDims);
    const stage1 = new TopKMinHeap(shortlist);
    for (let i = 0; i < candIdxOf.length; i++) stage1.push(prefixScores[i]!, i);
    const finalHeap = new TopKMinHeap(targetK);
    const dims = this.dimensions;
    for (let i = 0; i < stage1.size; i++) {
      const pos = stage1.keys[i]!;
      const cIdx = candIdxOf[pos]!;
      const seg = this.#segments[lookup.segIdxOf[cIdx]!]!;
      const tail = dotTailStrided(
        seg.flat,
        lookup.slotOf[cIdx]! * dims,
        queryUnit,
        prefixDims,
        dims,
      );
      finalHeap.push(prefixScores[pos]! + tail, pos);
    }
    return finalHeap.toSortedResult(stage1.size, candIdxOf);
  }

  /**
   * Exact MRL prefix + Cauchy-Schwarz tail-pruned Top-K. Guaranteed to match
   * full-dimension Top-K while skipping tail dot products whose upper bound
   * falls below the current k-th exact score.
   */
  topKExact(
    queryUnit: Float32Array,
    lookup: SoaIdLookup,
    k: number,
    options?: ExactTopKOptions,
  ): TopKResult {
    if (queryUnit.length !== this.dimensions) {
      throw new RangeError("SegmentedVectorSoa query or output shape differs");
    }
    const targetK = Math.min(lookup.resolvedCount, Math.max(0, k));
    if (targetK === 0 || this.#aliveCount === 0) return emptyTopK();
    const prefixDims = resolvePrefixDims(this.dimensions, options?.prefixDims);
    if (prefixDims === 0) return this.#topKFull(queryUnit, lookup, targetK);
    const { candIdxOf, prefixScores, tailNorms } = this.#scorePrefixBuckets(
      queryUnit,
      lookup,
      prefixDims,
    );
    const qTailNorm = computeQueryTailNorm(queryUnit, prefixDims);
    const upperBounds = new Float64Array(candIdxOf.length);
    for (let i = 0; i < candIdxOf.length; i++) {
      upperBounds[i] = prefixScores[i]! + tailNorms[i]! * qTailNorm;
    }
    const dims = this.dimensions;
    return selectTopKExactPairs(
      upperBounds,
      prefixScores,
      candIdxOf,
      candIdxOf.length,
      targetK,
      (pos) => {
        const cIdx = candIdxOf[pos]!;
        const seg = this.#segments[lookup.segIdxOf[cIdx]!]!;
        return dotTailStrided(seg.flat, lookup.slotOf[cIdx]! * dims, queryUnit, prefixDims, dims);
      },
    );
  }

  #topKFull(queryUnit: Float32Array, lookup: SoaIdLookup, targetK: number): TopKResult {
    const scores = new Float64Array(lookup.count);
    this.scoreIdsResolved(queryUnit, lookup, scores);
    const heap = new TopKMinHeap(targetK);
    for (let i = 0; i < lookup.count; i++) {
      if (lookup.segIdxOf[i]! < 0) continue;
      heap.push(scores[i]!, i);
    }
    return heap.toSortedResult(lookup.resolvedCount);
  }

  #scorePrefixBuckets(queryUnit: Float32Array, lookup: SoaIdLookup, prefixDims: number) {
    const total = lookup.resolvedCount;
    const candIdxOf = new Int32Array(total);
    const prefixScores = new Float64Array(total);
    const tailNorms = new Float64Array(total);
    const qPrefix = queryUnit.subarray(0, prefixDims);
    let write = 0;
    let scratch: Float64Array | undefined;
    for (const bucket of lookup.buckets) {
      const seg = this.#segments[bucket.segIdx]!;
      buildSegmentPrefix(seg, prefixDims, this.dimensions, this.#shared);
      const pFlat = seg.prefixFlat!;
      const pNorms = seg.prefixTailNorms!;
      if (seg.prefixPacked && bucket.count >= seg.count * DENSE_GATHER_SHARE) {
        const next = scratchSlice(scratch, seg.prefixPacked.rows);
        scratch = next.backing;
        seg.prefixPacked.scoreAll(qPrefix, next.view);
        for (let j = 0; j < bucket.count; j++) {
          const slot = bucket.slots[j]!;
          candIdxOf[write] = bucket.candIdx[j]!;
          prefixScores[write] = next.view[slot]!;
          tailNorms[write] = pNorms[slot]!;
          write++;
        }
      } else {
        for (let j = 0; j < bucket.count; j++) {
          const slot = bucket.slots[j]!;
          candIdxOf[write] = bucket.candIdx[j]!;
          prefixScores[write] = dotStrided(pFlat, slot * prefixDims, qPrefix, prefixDims);
          tailNorms[write] = pNorms[slot]!;
          write++;
        }
      }
    }
    return { candIdxOf, prefixScores, tailNorms };
  }

  /** One physical row traversal. A column is either a query or its five anchors. */
  scoreShared(lookup: SoaIdLookup, columns: readonly ScanColumn[]): void {
    const dims = this.dimensions;
    const vectorTile = prepareScan(lookup, columns, dims);
    const scoreBank = queryBank(lookup, columns, dims, this.segmentCapacity);
    const sums = new Float64Array(20);
    let scratch: Float64Array | undefined;
    for (const bucket of lookup.buckets) {
      const seg = this.#segments[bucket.segIdx]!;
      const dense = bucket.count >= seg.count * DENSE_GATHER_SHARE;
      if (dense && scoreBank?.(seg, bucket)) continue;
      if (seg.packed && dense) {
        if (!scratch) this.#touchPacking();
        const next = scratchSlice(scratch, seg.packed.rows);
        scratch = next.backing;
        for (const { queries, out } of columns)
          this.#scoreSegmentEdgesPacked(seg.packed, queries, bucket, next.view, out);
        continue;
      }
      for (let j = 0; j < bucket.count; j++) {
        const offset = bucket.slots[j]! * dims;
        const index = bucket.candIdx[j]!;
        if (vectorTile) {
          scoreVectorTile(seg.flat, offset, dims, columns, index, sums);
          continue;
        }
        for (let k = 0; k < columns.length; k++) {
          const { queries, out } = columns[k]!;
          out[index] =
            queries.length === 1
              ? dotStrided(seg.flat, offset, queries[0]!.u, dims) - queries[0]!.muDot
              : this.#fiveAnchorMax(seg.flat, offset, queries, sums);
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
        if (!scratch) this.#touchPacking();
        const next = scratchSlice(scratch, seg.packed.rows);
        scratch = next.backing;
        this.#scoreSegmentEdgesPacked(seg.packed, edges, bucket, next.view, out);
      } else if (edges.length === 5 && this.dimensions % 4 === 0) {
        const sums = new Float64Array(20);
        for (let j = 0; j < bucket.count; j++) {
          out[bucket.candIdx[j]!] = this.#fiveAnchorMax(
            seg.flat,
            bucket.slots[j]! * this.dimensions,
            edges,
            sums,
          );
        }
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
        if (!scratch) this.#touchPacking();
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
    const tail = this.#segments[this.#tailSegIdx];
    if (tail && tail.count < tail.capacity) return this.#tailSegIdx;
    if (this.#reservedBytes + this.#pageBytes > this.maxBytes) this.#dropPacking();
    if (this.#reservedBytes + this.#pageBytes > this.maxBytes) return -1;
    const segment = createSegment(
      this.segmentCapacity,
      this.dimensions,
      this.#pageBytes,
      this.#shared,
    );
    const idx = this.#freeSegIds.pop() ?? this.#segments.length;
    this.#segments[idx] = segment;
    this.#tailSegIdx = idx;
    this.#liveSegmentCount++;
    this.#reservedBytes += segment.baseBytes;
    if (tail) this.#sealSegment(tail);
    return idx;
  }

  // A partial cache competes with the authoritative flat rows. Stop reserving
  // copies until compaction or a complete drain changes the projection shape.
  #dropPacking(): void {
    if (this.#packedEvicted) return;
    this.#packedEvicted = true;
    clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
    for (const seg of this.#segments) if (seg?.packed) this.#clearSegmentPacked(seg);
  }

  // A timer must not own a discarded projection or keep the process alive.
  static #expirePacking(ref: WeakRef<SegmentedVectorSoa>): void {
    const soa = ref.deref();
    if (!soa) return;
    soa.releasePacking();
  }

  releasePacking(): void {
    clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
    for (const seg of this.#segments) {
      if (!seg) continue;
      seg.packed?.releasePacking();
      clearSegmentPrefix(seg);
    }
  }

  #touchPacking(): void {
    clearTimeout(this.#idleTimer);
    this.#idleTimer = setTimeout(
      SegmentedVectorSoa.#expirePacking,
      PACKING_IDLE_MS,
      new WeakRef(this),
    );
    this.#idleTimer.unref?.();
  }

  #sealSegment(seg: VectorSegment): void {
    if (
      this.#packedEvicted ||
      seg.packed ||
      seg.count < 32 ||
      this.dimensions < SIMD_MIN_DIMENSIONS
    )
      return;
    const available = this.maxBytes - this.#reservedBytes;
    if (available <= 0) return this.#dropPacking();
    const activeView = seg.flat.subarray(0, seg.count * this.dimensions);
    // Reserve against the whole projection before any dense scan allocates a copy.
    const packed = PackedVectorMatrix.fromNormalizedRows(
      activeView,
      seg.count,
      this.dimensions,
      activeView.byteLength + available,
      this.#shared,
    );
    if (this.#shared) packed.preparePacking();
    const extraBytes = packed.byteLength - activeView.byteLength;
    if (!packed.reservedPackingBytes) return this.#dropPacking();
    seg.packed = packed;
    this.#reservedBytes += extraBytes;
  }

  #clearSegmentPacked(seg: VectorSegment): void {
    if (!seg.packed) return;
    const activeBytes = seg.count * this.dimensions * 4;
    const extraBytes = Math.max(0, seg.packed.byteLength - activeBytes);
    this.#reservedBytes -= extraBytes;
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

  // Fuse nd,ed->ne for the five hypergraph anchors. Keep dotStrided's four
  // reduction lanes and fold each row into its max before advancing.
  #fiveAnchorMax(
    flat: Float32Array,
    offset: number,
    edges: readonly VectorEdgeQuery[],
    sums: Float64Array,
  ): number {
    const dims = this.dimensions;
    const u0 = edges[0]!.u,
      u1 = edges[1]!.u,
      u2 = edges[2]!.u,
      u3 = edges[3]!.u,
      u4 = edges[4]!.u;
    for (let lane = 0; lane < 4; lane++) {
      let a = 0,
        b = 0,
        c = 0,
        d = 0,
        e = 0;
      for (let k = lane; k < dims; k += 4) {
        const x = flat[offset + k]!;
        a += x * u0[k]!;
        b += x * u1[k]!;
        c += x * u2[k]!;
        d += x * u3[k]!;
        e += x * u4[k]!;
      }
      sums[lane] = a;
      sums[4 + lane] = b;
      sums[8 + lane] = c;
      sums[12 + lane] = d;
      sums[16 + lane] = e;
    }
    let best = -Infinity;
    for (let edge = 0; edge < 5; edge++) {
      const i = edge * 4;
      const sim = sums[i]! + sums[i + 1]! + (sums[i + 2]! + sums[i + 3]!) - edges[edge]!.muDot;
      if (sim > best) best = sim;
    }
    return best;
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
