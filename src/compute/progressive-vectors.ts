import {
  binaryPackingSizeU1,
  fromSharedBinaryRowsU1,
  normalizeF32,
  packBinaryRowsU1,
  type PackedBinaryRowsU1,
} from "./vector-kernels.ts";

export const PROGRESSIVE_VECTOR_FORMAT_VERSION = 1;
export const PROGRESSIVE_FWHT_SEED = 0x9e3779b9;
export const PROGRESSIVE_HOT_HEADER_BYTES = 8;
const QUERY_QUANT_BITS = 4;
const QUERY_QUANT_LEVELS = (1 << QUERY_QUANT_BITS) - 1;
const MIN_PADDED_DIMS = 16;
const MIN_SIMD_BINARY_ROWS = 32;

export type ProgressiveBitWidth = 4 | 8;

export interface ProgressiveHotCode {
  readonly dimensions: number;
  readonly paddedDims: number;
  readonly signBits: Uint8Array;
  readonly scale: number;
  readonly l1Norm: number;
}

export interface ProgressiveColdPatch {
  readonly totalBits: ProgressiveBitWidth;
  readonly paddedDims: number;
  readonly planes: Uint8Array;
}

export interface ProgressiveMoments {
  readonly count: number;
  readonly mean: number;
  readonly m2: number;
}

export interface ProgressiveTopKResult {
  readonly slots: Int32Array;
  readonly scores: Float32Array;
  readonly moments: ProgressiveMoments;
}

export interface ProgressiveQueryPlanes {
  readonly planes: Uint8Array;
  readonly lo: number;
  readonly step: number;
  readonly planePopcounts: Uint16Array;
}

const POPCNT_LUT = (() => {
  const lut = new Uint8Array(256);
  for (let i = 1; i < 256; i++) lut[i] = lut[i >>> 1]! + (i & 1);
  return lut;
})();

const RADEMACHER_CACHE = new Map<number, Float32Array>();

function rademacherSigns(paddedDims: number): Float32Array {
  let cached = RADEMACHER_CACHE.get(paddedDims);
  if (cached) return cached;
  let state = PROGRESSIVE_FWHT_SEED >>> 0;
  cached = new Float32Array(paddedDims);
  for (let i = 0; i < paddedDims; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    cached[i] = (state & 1) === 0 ? 1 : -1;
  }
  RADEMACHER_CACHE.set(paddedDims, cached);
  return cached;
}

export function paddedFwhtDimensions(dimensions: number): number {
  if (!Number.isSafeInteger(dimensions) || dimensions < 1) {
    throw new RangeError(`Invalid progressive vector dimensions: ${dimensions}`);
  }
  let padded = MIN_PADDED_DIMS;
  while (padded < dimensions) padded <<= 1;
  return padded;
}

function fwhtInPlace(values: Float32Array, invSqrtP: number): void {
  const n = values.length;
  for (let half = 1; half < n; half <<= 1) {
    const step = half << 1;
    for (let i = 0; i < n; i += step) {
      for (let j = i; j < i + half; j++) {
        const u = values[j]!;
        const v = values[j + half]!;
        values[j] = u + v;
        values[j + half] = u - v;
      }
    }
  }
  for (let i = 0; i < n; i++) values[i]! *= invSqrtP;
}

function forwardRotateUnit(unitVector: Float32Array, paddedDims: number): Float32Array {
  const rotated = new Float32Array(paddedDims);
  const signs = rademacherSigns(paddedDims);
  for (let i = 0; i < unitVector.length; i++) rotated[i] = unitVector[i]! * signs[i]!;
  fwhtInPlace(rotated, 1 / Math.sqrt(paddedDims));
  return rotated;
}

function packMagnitudePlanes(
  rotated: Float32Array,
  paddedDims: number,
  scale: number,
  planesCount: number,
): Uint8Array {
  const rowBytes = paddedDims >> 3;
  const planes = new Uint8Array(planesCount * rowBytes);
  const levels = 1 << planesCount;
  const invScale = scale > 0 ? levels / scale : 0;
  for (let j = 0; j < paddedDims; j++) {
    const val = rotated[j]!;
    const abs = val >= 0 ? val : -val;
    let mag = Math.floor(abs * invScale);
    if (mag >= levels) mag = levels - 1;
    const byteIdx = j >> 3;
    const bitMask = 1 << (j & 7);
    for (let p = 0; p < planesCount; p++) {
      if ((mag & (1 << p)) !== 0) planes[p * rowBytes + byteIdx]! |= bitMask;
    }
  }
  return planes;
}

export function encodeProgressiveVector(
  vector: Float32Array,
  totalBits: ProgressiveBitWidth = 8,
): { hot: ProgressiveHotCode; cold: ProgressiveColdPatch } {
  const dimensions = vector.length;
  const paddedDims = paddedFwhtDimensions(dimensions);
  const unit = normalizeF32(vector);
  const rotated = forwardRotateUnit(unit, paddedDims);

  const rowBytes = paddedDims >> 3;
  const signBits = new Uint8Array(rowBytes);
  let scale = 0;
  let l1Norm = 0;
  for (let j = 0; j < paddedDims; j++) {
    const val = rotated[j]!;
    const abs = val >= 0 ? val : -val;
    if (abs > scale) scale = abs;
    l1Norm += abs;
    if (val >= 0) signBits[j >> 3]! |= 1 << (j & 7);
  }

  const planes = packMagnitudePlanes(rotated, paddedDims, scale, totalBits - 1);
  return {
    hot: {
      dimensions,
      paddedDims,
      signBits,
      scale: Math.fround(scale),
      l1Norm: Math.fround(l1Norm),
    },
    cold: { totalBits, paddedDims, planes },
  };
}

const UNPACK_MAG_SCRATCH = new Map<number, Uint8Array>();
const UNPACK_ROT_SCRATCH = new Map<number, Float32Array>();

function getUnpackScratch(paddedDims: number): { mags: Uint8Array; y: Float32Array } {
  let mags = UNPACK_MAG_SCRATCH.get(paddedDims);
  let y = UNPACK_ROT_SCRATCH.get(paddedDims);
  if (!mags) {
    mags = new Uint8Array(paddedDims);
    UNPACK_MAG_SCRATCH.set(paddedDims, mags);
  }
  if (!y) {
    y = new Float32Array(paddedDims);
    UNPACK_ROT_SCRATCH.set(paddedDims, y);
  }
  return { mags, y };
}

function unpackPlaneBits(
  planes: Uint8Array,
  planesCount: number,
  rowBytes: number,
  mags: Uint8Array,
): void {
  mags.fill(0);
  for (let p = 0; p < planesCount; p++) {
    const bitVal = 1 << p;
    const planeOff = p * rowBytes;
    for (let b = 0; b < rowBytes; b++) {
      const byte = planes[planeOff + b]!;
      if (byte === 0) continue;
      const base = b << 3;
      for (let bit = 0; bit < 8; bit++) {
        if ((byte & (1 << bit)) !== 0) mags[base + bit]! |= bitVal;
      }
    }
  }
}

function applySignedMagnitudes(
  signBits: Uint8Array,
  mags: Uint8Array,
  rowBytes: number,
  step: number,
  y: Float32Array,
): void {
  for (let b = 0; b < rowBytes; b++) {
    const sByte = signBits[b]!;
    const base = b << 3;
    for (let bit = 0; bit < 8; bit++) {
      const sign = (sByte & (1 << bit)) !== 0 ? 1 : -1;
      y[base + bit] = sign * (mags[base + bit]! + 0.5) * step;
    }
  }
}

function unpackRotatedMagnitude(hot: ProgressiveHotCode, cold: ProgressiveColdPatch): Float32Array {
  const { paddedDims, signBits, scale } = hot;
  const planesCount = cold.totalBits - 1;
  const rowBytes = paddedDims >> 3;
  const step = scale / (1 << planesCount);
  const { mags, y } = getUnpackScratch(paddedDims);
  unpackPlaneBits(cold.planes, planesCount, rowBytes, mags);
  applySignedMagnitudes(signBits, mags, rowBytes, step, y);
  return y;
}

export function reconstructProgressiveVector(
  hot: ProgressiveHotCode,
  cold: ProgressiveColdPatch,
): Float32Array {
  const { dimensions, paddedDims } = hot;
  if (cold.paddedDims !== paddedDims) {
    throw new RangeError("Progressive hot/cold paddedDims mismatch");
  }
  const y = unpackRotatedMagnitude(hot, cold);
  let yNormSq = 0;
  for (let j = 0; j < paddedDims; j++) yNormSq += y[j]! * y[j]!;
  if (yNormSq > 0) {
    const inv = 1 / Math.sqrt(yNormSq);
    for (let j = 0; j < paddedDims; j++) y[j]! *= inv;
  }
  fwhtInPlace(y, 1 / Math.sqrt(paddedDims));
  const signs = rademacherSigns(paddedDims);
  const out = new Float32Array(dimensions);
  let normSq = 0;
  for (let i = 0; i < dimensions; i++) {
    const val = y[i]! * signs[i]!;
    out[i] = val;
    normSq += val * val;
  }
  const inv = normSq > 0 ? 1 / Math.sqrt(normSq) : 0;
  for (let i = 0; i < dimensions; i++) out[i]! *= inv;
  return out;
}

export function encodeHotBlob(hot: ProgressiveHotCode): Uint8Array {
  const rowBytes = hot.paddedDims >> 3;
  if (hot.signBits.byteLength !== rowBytes) {
    throw new RangeError("Invalid signBits length for progressive hot blob");
  }
  const out = new Uint8Array(PROGRESSIVE_HOT_HEADER_BYTES + rowBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setFloat32(0, hot.scale, true);
  view.setFloat32(4, hot.l1Norm, true);
  out.set(hot.signBits, PROGRESSIVE_HOT_HEADER_BYTES);
  return out;
}

export function decodeHotBlob(
  blob: Uint8Array,
  dimensions: number,
  paddedDims: number,
): ProgressiveHotCode {
  const rowBytes = paddedDims >> 3;
  const expected = PROGRESSIVE_HOT_HEADER_BYTES + rowBytes;
  if (blob.byteLength !== expected) {
    throw new RangeError(`Expected ${expected}-byte hot blob, got ${blob.byteLength}`);
  }
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const scale = view.getFloat32(0, true);
  const l1Norm = view.getFloat32(4, true);
  const signBits = blob.subarray(PROGRESSIVE_HOT_HEADER_BYTES, expected);
  return { dimensions, paddedDims, signBits, scale, l1Norm };
}

export function quantizeQueryToBitPlanes(
  query: Float32Array,
  paddedDims: number,
): ProgressiveQueryPlanes {
  const unit = normalizeF32(query);
  const rotated = forwardRotateUnit(unit, paddedDims);
  let lo = rotated[0] ?? 0;
  let hi = lo;
  for (let j = 1; j < paddedDims; j++) {
    const val = rotated[j]!;
    if (val < lo) lo = val;
    if (val > hi) hi = val;
  }
  const step = hi > lo ? (hi - lo) / QUERY_QUANT_LEVELS : 0;
  const invStep = step > 0 ? 1 / step : 0;
  const rowBytes = paddedDims >> 3;
  const planes = new Uint8Array(QUERY_QUANT_BITS * rowBytes);
  const planePopcounts = new Uint16Array(QUERY_QUANT_BITS);
  for (let j = 0; j < paddedDims; j++) {
    let q = step > 0 ? Math.round((rotated[j]! - lo) * invStep) : 0;
    if (q < 0) q = 0;
    else if (q > QUERY_QUANT_LEVELS) q = QUERY_QUANT_LEVELS;
    const byteIdx = j >> 3;
    const bitMask = 1 << (j & 7);
    for (let p = 0; p < QUERY_QUANT_BITS; p++) {
      if ((q & (1 << p)) !== 0) {
        planes[p * rowBytes + byteIdx]! |= bitMask;
        planePopcounts[p]! += 1;
      }
    }
  }
  return { planes, lo, step, planePopcounts };
}

function rowPopcount(signBits: Uint8Array, rowOffset: number, rowBytes: number): number {
  let count = 0;
  for (let b = 0; b < rowBytes; b++) count += POPCNT_LUT[signBits[rowOffset + b]!]!;
  return count;
}

function scalarAndPopcount(
  signBits: Uint8Array,
  rowOffset: number,
  queryPlanes: Uint8Array,
  planeOffset: number,
  rowBytes: number,
): number {
  let count = 0;
  for (let b = 0; b < rowBytes; b++) {
    count += POPCNT_LUT[signBits[rowOffset + b]! & queryPlanes[planeOffset + b]!]!;
  }
  return count;
}

function combinePlaneScores(
  rows: number,
  paddedDims: number,
  docPopcounts: Uint16Array,
  l1Norms: Float32Array,
  qPlanes: ProgressiveQueryPlanes,
  andAt: (plane: number, row: number) => number,
  out: Float32Array | Float64Array,
  allowedMask?: Uint8Array,
): ProgressiveMoments {
  const { lo, step, planePopcounts } = qPlanes;
  let count = 0;
  let mean = 0;
  let m2 = 0;
  for (let r = 0; r < rows; r++) {
    if (allowedMask && allowedMask[r] !== 1) {
      out[r] = -Infinity;
      continue;
    }
    const l1 = l1Norms[r]!;
    let dotEst = 0;
    if (l1 > 1e-6) {
      let weighted = lo * (2 * docPopcounts[r]! - paddedDims);
      if (step > 0) {
        let qSum = 0;
        for (let p = 0; p < QUERY_QUANT_BITS; p++) {
          qSum += (1 << p) * (2 * andAt(p, r) - planePopcounts[p]!);
        }
        weighted += step * qSum;
      }
      dotEst = weighted / l1;
    }
    out[r] = dotEst;
    if (dotEst > 0) {
      count += 1;
      const delta = dotEst - mean;
      mean += delta / count;
      m2 += delta * (dotEst - mean);
    }
  }
  return { count, mean, m2 };
}

function isWorseTopK(scoreA: number, slotA: number, scoreB: number, slotB: number): boolean {
  return scoreA < scoreB || (scoreA === scoreB && slotA > slotB);
}

function siftUpTopK(hScores: Float64Array, hSlots: Int32Array, index: number): void {
  let i = index;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (!isWorseTopK(hScores[i]!, hSlots[i]!, hScores[parent]!, hSlots[parent]!)) break;
    const ts = hScores[parent]!;
    hScores[parent] = hScores[i]!;
    hScores[i] = ts;
    const tl = hSlots[parent]!;
    hSlots[parent] = hSlots[i]!;
    hSlots[i] = tl;
    i = parent;
  }
}

function siftDownTopK(hScores: Float64Array, hSlots: Int32Array, size: number): void {
  let i = 0;
  while (true) {
    const left = (i << 1) + 1;
    const right = left + 1;
    let worst = i;
    if (
      left < size &&
      isWorseTopK(hScores[left]!, hSlots[left]!, hScores[worst]!, hSlots[worst]!)
    ) {
      worst = left;
    }
    if (
      right < size &&
      isWorseTopK(hScores[right]!, hSlots[right]!, hScores[worst]!, hSlots[worst]!)
    ) {
      worst = right;
    }
    if (worst === i) break;
    const ts = hScores[i]!;
    hScores[i] = hScores[worst]!;
    hScores[worst] = ts;
    const tl = hSlots[i]!;
    hSlots[i] = hSlots[worst]!;
    hSlots[worst] = tl;
    i = worst;
  }
}

function extractTopK(
  scores: Float32Array | Float64Array,
  slots: Int32Array,
  k: number,
  allowedMask?: Uint8Array,
): { slots: Int32Array; scores: Float32Array } {
  const cap = Math.max(0, Math.min(k, scores.length));
  if (cap === 0) return { slots: new Int32Array(0), scores: new Float32Array(0) };
  const hScores = new Float64Array(cap);
  const hSlots = new Int32Array(cap);
  let len = 0;
  for (let i = 0; i < scores.length; i++) {
    if (allowedMask && allowedMask[i] !== 1) continue;
    const score = scores[i]!;
    const slot = slots[i]!;
    if (len < cap) {
      hScores[len] = score;
      hSlots[len] = slot;
      siftUpTopK(hScores, hSlots, len);
      len += 1;
    } else if (isWorseTopK(hScores[0]!, hSlots[0]!, score, slot)) {
      hScores[0] = score;
      hSlots[0] = slot;
      siftDownTopK(hScores, hSlots, len);
    }
  }
  const outSlots = new Int32Array(len);
  const outScores = new Float32Array(len);
  for (let i = len - 1; i >= 0; i--) {
    outSlots[i] = hSlots[0]!;
    outScores[i] = hScores[0]!;
    if (i > 0) {
      hScores[0] = hScores[i]!;
      hSlots[0] = hSlots[i]!;
      siftDownTopK(hScores, hSlots, i);
    }
  }
  return { slots: outSlots, scores: outScores };
}

export interface SharedProgressiveMatrixSnapshot {
  readonly dimensions: number;
  readonly paddedDims: number;
  readonly rows: number;
  readonly signBits: Uint8Array;
  readonly scales: Float32Array;
  readonly l1Norms: Float32Array;
  readonly slots: Int32Array;
  readonly docPopcounts: Uint16Array;
  readonly packedBuffer?: ArrayBufferLike;
  readonly reservedPackingBytes: number;
}

function allocBuffer(byteLength: number, shared: boolean): ArrayBufferLike {
  return shared && typeof SharedArrayBuffer !== "undefined"
    ? new SharedArrayBuffer(byteLength)
    : new ArrayBuffer(byteLength);
}

export class ProgressiveBinaryMatrix {
  readonly rows: number;
  readonly dimensions: number;
  readonly paddedDims: number;
  readonly slots: Int32Array;
  readonly byteLength: number;
  readonly reservedPackingBytes: number;
  readonly #rowBytes: number;
  readonly #signBits: Uint8Array;
  readonly #scales: Float32Array;
  readonly #l1Norms: Float32Array;
  readonly #docPopcounts: Uint16Array;
  readonly #shared: boolean;
  #packed?: PackedBinaryRowsU1 | null;
  #andScratch?: Uint32Array;
  #scoreScratch?: Float32Array;

  private constructor(
    dimensions: number,
    paddedDims: number,
    signBits: Uint8Array,
    scales: Float32Array,
    l1Norms: Float32Array,
    slots: Int32Array,
    maxBytes: number,
    shared = false,
    prebuilt?: {
      docPopcounts: Uint16Array;
      packed?: PackedBinaryRowsU1;
      reservedPackingBytes: number;
    },
  ) {
    this.rows = scales.length;
    this.dimensions = dimensions;
    this.paddedDims = paddedDims;
    this.#rowBytes = paddedDims >> 3;
    this.#signBits = signBits;
    this.#scales = scales;
    this.#l1Norms = l1Norms;
    this.slots = slots;
    this.#shared = shared;
    if (prebuilt) {
      this.#docPopcounts = prebuilt.docPopcounts;
      this.#packed = prebuilt.packed;
      this.reservedPackingBytes = prebuilt.reservedPackingBytes;
    } else {
      this.#docPopcounts = new Uint16Array(allocBuffer(this.rows * 2, shared));
      for (let r = 0; r < this.rows; r++) {
        this.#docPopcounts[r] = rowPopcount(signBits, r * this.#rowBytes, this.#rowBytes);
      }
      const baseBytes =
        signBits.byteLength +
        scales.byteLength +
        l1Norms.byteLength +
        slots.byteLength +
        this.#docPopcounts.byteLength;
      const packBytes =
        this.rows >= MIN_SIMD_BINARY_ROWS ? binaryPackingSizeU1(this.rows, paddedDims) : 0;
      this.reservedPackingBytes = baseBytes + packBytes <= maxBytes ? packBytes : 0;
      if (this.reservedPackingBytes) this.#packed = null;
    }
    this.byteLength =
      signBits.byteLength +
      scales.byteLength +
      l1Norms.byteLength +
      slots.byteLength +
      this.#docPopcounts.byteLength +
      this.reservedPackingBytes;
  }

  static fromHotCodes(
    codes: readonly ProgressiveHotCode[],
    slots?: Int32Array,
    maxBytes = Infinity,
    shared = false,
  ): ProgressiveBinaryMatrix {
    if (codes.length === 0) {
      return new ProgressiveBinaryMatrix(
        0,
        MIN_PADDED_DIMS,
        new Uint8Array(allocBuffer(0, shared)),
        new Float32Array(allocBuffer(0, shared)),
        new Float32Array(allocBuffer(0, shared)),
        new Int32Array(allocBuffer(0, shared)),
        maxBytes,
        shared,
      );
    }
    const { dimensions, paddedDims } = codes[0]!;
    const rowBytes = paddedDims >> 3;
    const signBits = new Uint8Array(allocBuffer(codes.length * rowBytes, shared));
    const scales = new Float32Array(allocBuffer(codes.length * 4, shared));
    const l1Norms = new Float32Array(allocBuffer(codes.length * 4, shared));
    const rowSlots = new Int32Array(allocBuffer(codes.length * 4, shared));
    for (let r = 0; r < codes.length; r++) {
      const code = codes[r]!;
      if (code.dimensions !== dimensions || code.paddedDims !== paddedDims) {
        throw new RangeError("Inconsistent progressive hot code dimensions");
      }
      signBits.set(code.signBits, r * rowBytes);
      scales[r] = code.scale;
      l1Norms[r] = code.l1Norm;
      rowSlots[r] = slots ? slots[r]! : r;
    }
    return new ProgressiveBinaryMatrix(
      dimensions,
      paddedDims,
      signBits,
      scales,
      l1Norms,
      rowSlots,
      maxBytes,
      shared,
    );
  }

  static fromHotBlobs(
    blobs: readonly Uint8Array[],
    dimensions: number,
    paddedDims: number,
    slots?: Int32Array,
    maxBytes = Infinity,
    shared = false,
  ): ProgressiveBinaryMatrix {
    const codes = blobs.map((blob) => decodeHotBlob(blob, dimensions, paddedDims));
    return ProgressiveBinaryMatrix.fromHotCodes(codes, slots, maxBytes, shared);
  }

  static fromSharedSnapshot(snapshot: SharedProgressiveMatrixSnapshot): ProgressiveBinaryMatrix {
    const packed = snapshot.packedBuffer
      ? fromSharedBinaryRowsU1(snapshot.packedBuffer, snapshot.rows, snapshot.paddedDims)
      : undefined;
    return new ProgressiveBinaryMatrix(
      snapshot.dimensions,
      snapshot.paddedDims,
      snapshot.signBits,
      snapshot.scales,
      snapshot.l1Norms,
      snapshot.slots,
      Infinity,
      true,
      {
        docPopcounts: snapshot.docPopcounts,
        packed,
        reservedPackingBytes: packed ? snapshot.reservedPackingBytes : 0,
      },
    );
  }

  exportSharedSnapshot(): SharedProgressiveMatrixSnapshot {
    this.#ensurePacking();
    return {
      dimensions: this.dimensions,
      paddedDims: this.paddedDims,
      rows: this.rows,
      signBits: this.#signBits,
      scales: this.#scales,
      l1Norms: this.#l1Norms,
      slots: this.slots,
      docPopcounts: this.#docPopcounts,
      ...(this.#packed ? { packedBuffer: this.#packed.buffer } : {}),
      reservedPackingBytes: this.reservedPackingBytes,
    };
  }

  get packingBytes(): number {
    return this.#packed?.buffer.byteLength ?? 0;
  }

  releasePacking(): void {
    this.#andScratch = undefined;
    this.#scoreScratch = undefined;
    if (this.#packed) this.#packed = null;
  }

  hotCodeAt(row: number): ProgressiveHotCode {
    if (row < 0 || row >= this.rows) throw new RangeError("Progressive row out of bounds");
    const off = row * this.#rowBytes;
    return {
      dimensions: this.dimensions,
      paddedDims: this.paddedDims,
      signBits: this.#signBits.subarray(off, off + this.#rowBytes),
      scale: this.#scales[row]!,
      l1Norm: this.#l1Norms[row]!,
    };
  }

  #ensurePacking(): boolean {
    if (this.#packed === null) {
      this.#packed = packBinaryRowsU1(
        this.#signBits,
        this.rows,
        this.paddedDims,
        this.reservedPackingBytes,
        this.#shared,
      );
    }
    return !!this.#packed;
  }

  scoreAll(
    query: Float32Array,
    out: Float32Array | Float64Array,
    options?: { forceScalar?: boolean; allowedMask?: Uint8Array },
  ): ProgressiveMoments {
    if (this.rows === 0) return { count: 0, mean: 0, m2: 0 };
    if (query.length !== this.dimensions || out.length !== this.rows) {
      throw new RangeError("Progressive query or output shape mismatch");
    }
    const allowedMask = options?.allowedMask;
    if (allowedMask && allowedMask.length !== this.rows) {
      throw new RangeError("Progressive allowedMask length mismatch");
    }
    const qPlanes = quantizeQueryToBitPlanes(query, this.paddedDims);
    const useNative = !options?.forceScalar && this.#ensurePacking();
    if (useNative) {
      const needed = QUERY_QUANT_BITS * this.rows;
      const andBuf =
        this.#andScratch && this.#andScratch.length >= needed
          ? this.#andScratch
          : (this.#andScratch = new Uint32Array(needed));
      if (this.#packed!.score(qPlanes.planes, QUERY_QUANT_BITS, andBuf)) {
        return combinePlaneScores(
          this.rows,
          this.paddedDims,
          this.#docPopcounts,
          this.#l1Norms,
          qPlanes,
          (plane, row) => andBuf[plane * this.rows + row]!,
          out,
          allowedMask,
        );
      }
      this.#packed = undefined;
    }
    return combinePlaneScores(
      this.rows,
      this.paddedDims,
      this.#docPopcounts,
      this.#l1Norms,
      qPlanes,
      (plane, row) =>
        scalarAndPopcount(
          this.#signBits,
          row * this.#rowBytes,
          qPlanes.planes,
          plane * this.#rowBytes,
          this.#rowBytes,
        ),
      out,
      allowedMask,
    );
  }

  topK(
    query: Float32Array,
    k: number,
    options?: { forceScalar?: boolean; allowedMask?: Uint8Array },
  ): ProgressiveTopKResult {
    const scores =
      this.#scoreScratch && this.#scoreScratch.length >= this.rows
        ? this.#scoreScratch
        : (this.#scoreScratch = new Float32Array(this.rows));
    const view = scores.subarray(0, this.rows);
    const moments = this.scoreAll(query, view, options);
    const picked = extractTopK(view, this.slots, k, options?.allowedMask);
    return { slots: picked.slots, scores: picked.scores, moments };
  }
}
