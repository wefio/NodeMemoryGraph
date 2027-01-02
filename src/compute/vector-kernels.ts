import { createRequire } from "node:module";

type ScoreBuffer = Float32Array | Float64Array;

/** The native ABI of the pinned 7.8.7 platform packages. Strides are in bytes. */
interface NumKong {
  dot(left: Float32Array, right: Float32Array): number;
  dotsPackedSize(rows: number, dimensions: number, dtype: "f32" | "u1"): number;
  dotsPack(
    values: Float32Array | Uint8Array,
    rows: number,
    dimensions: number,
    stride: number,
    dtype: "f32" | "u1",
  ): { buffer: ArrayBuffer };
  dotsPacked(
    query: Float32Array | Uint8Array,
    packed: ArrayBufferLike,
    out: Float64Array | Uint32Array,
    queryRows: number,
    rows: number,
    dimensions: number,
    queryStride: number,
    outputStride: number,
    dtype: "f32" | "u1",
  ): void;
}

export const SIMD_MIN_DIMENSIONS = 128;
const SIMD_MIN_ROWS = 32;
const DENSE_SUBSET_SHARE = 0.4;
const MAX_NATIVE_BYTES = 0xffff_ffff;
const NUMKONG_ABI_VERSION = "7.8.7";
let addon: NumKong | null | undefined;

function nativeAddon(): NumKong | null {
  if (addon !== undefined) return addon;
  addon = null;
  try {
    const require = createRequire(import.meta.url);
    const packageName = `@numkong/${process.platform}-${process.arch}`;
    const { version } = require(`${packageName}/package.json`) as { version?: string };
    if (version !== NUMKONG_ABI_VERSION) return null;
    const module = require(packageName) as Partial<NumKong>;
    if (
      typeof module.dot === "function" &&
      typeof module.dotsPackedSize === "function" &&
      typeof module.dotsPack === "function" &&
      typeof module.dotsPacked === "function"
    ) {
      addon = module as NumKong;
    }
  } catch {
    // The platform package is optional, including when the runtime cannot load addons.
  }
  return addon;
}

export function squaredL2Norm(values: ArrayLike<number>): number {
  if (values instanceof Float32Array) return dotAt(values, values, 0);
  let sum = 0;
  for (let column = 0; column < values.length; column++) {
    const value = values[column] ?? 0;
    sum += value * value;
  }
  return sum;
}

export function normalizeF32InPlace(vector: Float32Array): number {
  const norm = Math.sqrt(squaredL2Norm(vector));
  if (!Number.isFinite(norm)) vector.fill(0);
  else if (norm > 0) {
    const inverse = 1 / norm;
    for (let i = 0; i < vector.length; i++) vector[i] *= inverse;
  }
  return norm;
}

export function normalizeF32(vector: ArrayLike<number>): Float32Array {
  const norm = Math.sqrt(squaredL2Norm(vector));
  if (!Number.isFinite(norm) || norm === 0) return new Float32Array(vector.length);
  const inverse = 1 / norm;
  const out = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i++) out[i] = (vector[i] ?? 0) * inverse;
  return out;
}

function dotAt(query: Float32Array, values: Float32Array, start: number): number {
  const length = query.length;
  let i = 0;
  let a = 0;
  let b = 0;
  let c = 0;
  let d = 0;
  for (; i + 3 < length; i += 4) {
    a += query[i]! * values[start + i]!;
    b += query[i + 1]! * values[start + i + 1]!;
    c += query[i + 2]! * values[start + i + 2]!;
    d += query[i + 3]! * values[start + i + 3]!;
  }
  for (; i < length; i++) a += query[i]! * values[start + i]!;
  return a + b + (c + d);
}

export function dotF32(left: Float32Array, right: Float32Array): number {
  if (left.length !== right.length) throw new RangeError("Dot product dimensions differ");
  const native = left.length >= SIMD_MIN_DIMENSIONS ? nativeAddon() : null;
  if (native) {
    try {
      return native.dot(left, right);
    } catch {
      addon = null;
    }
  }
  return dotAt(left, right, 0);
}

/** Owns the input rows for sparse scoring. Callers pass their normalized matrix by ownership. */
export class PackedVectorMatrix {
  /** Admission reservation, including possible per-row scratch and native storage. */
  readonly byteLength: number;
  readonly reservedPackingBytes: number;
  // null reserves a supported pack until dense scoring first needs it or after idle release.
  // undefined keeps the scalar fallback for unsupported or failed kernels.
  #packed?: { native: NumKong; buffer: ArrayBufferLike } | null;
  #scratch?: Float64Array;
  readonly #values: Float32Array;
  readonly #dimensions: number;
  readonly #shared: boolean;
  readonly rows: number;

  private constructor(
    values: Float32Array,
    rows: number,
    dimensions: number,
    maxBytes: number,
    shared = false,
    prebuiltPacked?: { native: NumKong; buffer: ArrayBufferLike },
  ) {
    this.#values = values;
    this.rows = rows;
    this.#dimensions = dimensions;
    this.#shared = shared;
    const baseBytes = values.byteLength + rows * 8;
    if (prebuiltPacked) {
      this.#packed = prebuiltPacked;
      this.reservedPackingBytes = prebuiltPacked.buffer.byteLength;
      this.byteLength = baseBytes + this.reservedPackingBytes;
      return;
    }
    const bytes = rows >= SIMD_MIN_ROWS ? packingSize(rows, dimensions) : 0;
    this.reservedPackingBytes = baseBytes + bytes <= maxBytes ? bytes : 0;
    if (this.reservedPackingBytes) this.#packed = null;
    this.byteLength = baseBytes + this.reservedPackingBytes;
  }

  static fromNormalizedRows(
    values: Float32Array,
    rows: number,
    dimensions: number,
    maxBytes = Infinity,
    shared = false,
  ): PackedVectorMatrix {
    if (
      !Number.isSafeInteger(rows) ||
      rows < 0 ||
      !Number.isSafeInteger(dimensions) ||
      dimensions < 1 ||
      values.length !== rows * dimensions
    )
      throw new RangeError("Invalid vector matrix shape");
    return new PackedVectorMatrix(values, rows, dimensions, maxBytes, shared);
  }

  static fromSharedBuffer(
    values: Float32Array,
    rows: number,
    dimensions: number,
    packedBuffer?: ArrayBufferLike,
  ): PackedVectorMatrix {
    const native = packedBuffer ? nativeAddon() : null;
    const prebuilt = packedBuffer && native ? { native, buffer: packedBuffer } : undefined;
    const matrix = new PackedVectorMatrix(values, rows, dimensions, Infinity, true, prebuilt);
    if (!prebuilt) matrix.#packed = undefined;
    return matrix;
  }

  get packedBuffer(): ArrayBufferLike | undefined {
    return this.#packed?.buffer;
  }

  preparePacking(): void {
    this.#ensurePacking();
  }

  get packingBytes(): number {
    return this.#packed?.buffer.byteLength ?? 0;
  }

  get unallocatedBytes(): number {
    return (
      this.byteLength -
      this.#values.byteLength -
      this.packingBytes -
      (this.#scratch?.byteLength ?? 0)
    );
  }

  releasePacking(): void {
    this.#scratch = undefined;
    if (this.#packed) this.#packed = null;
  }

  #ensurePacking(): boolean {
    if (this.#packed === null) {
      this.#packed = packRows(
        this.#values,
        this.rows,
        this.#dimensions,
        this.reservedPackingBytes,
        this.#shared,
      );
    }
    return !!this.#packed;
  }

  scoreAll(query: Float32Array, out: ScoreBuffer): void {
    this.#check(query, this.rows, out);
    if (this.#ensurePacking() && this.#scoreNative(query, out)) return;
    for (let i = 0; i < this.rows; i++) out[i] = this.#scoreRow(query, i);
  }

  scoreSubset(query: Float32Array, rowIndices: Int32Array, out: ScoreBuffer): void {
    this.#check(query, rowIndices.length, out);
    for (const row of rowIndices) {
      if (row < 0 || row >= this.rows) throw new RangeError("Vector matrix row out of bounds");
    }
    if (rowIndices.length > this.rows * DENSE_SUBSET_SHARE && this.#ensurePacking()) {
      const scores = (this.#scratch ??= new Float64Array(this.rows));
      this.scoreAll(query, scores);
      for (let i = 0; i < rowIndices.length; i++) out[i] = scores[rowIndices[i]!]!;
      return;
    }
    for (let i = 0; i < rowIndices.length; i++) out[i] = this.#scoreRow(query, rowIndices[i]!);
  }

  #check(query: Float32Array, count: number, out: ScoreBuffer): void {
    if (query.length !== this.#dimensions || out.length !== count)
      throw new RangeError("Vector matrix query or output shape differs");
  }

  #scoreRow(query: Float32Array, row: number): number {
    return dotAt(query, this.#values, row * this.#dimensions);
  }

  #scoreNative(query: Float32Array, out: ScoreBuffer): boolean {
    const { native, buffer } = this.#packed!;
    const scores =
      out instanceof Float64Array ? out : (this.#scratch ??= new Float64Array(this.rows));
    try {
      native.dotsPacked(
        query,
        buffer,
        scores,
        1,
        this.rows,
        this.#dimensions,
        query.byteLength,
        scores.byteLength,
        "f32",
      );
    } catch {
      this.#packed = undefined;
      return false;
    }
    if (scores !== out) out.set(scores);
    return true;
  }
}

function packingSize(rows: number, dimensions: number) {
  if (
    dimensions < SIMD_MIN_DIMENSIONS ||
    rows * dimensions * 4 > MAX_NATIVE_BYTES ||
    rows * 8 > MAX_NATIVE_BYTES
  )
    return 0;
  try {
    const bytes = nativeAddon()?.dotsPackedSize(rows, dimensions, "f32") ?? 0;
    return bytes > 0 && bytes <= MAX_NATIVE_BYTES ? bytes : 0;
  } catch {
    return 0;
  }
}

function maybeShareBuffer(buffer: ArrayBuffer, shared: boolean): ArrayBufferLike {
  if (!shared || typeof SharedArrayBuffer === "undefined") return buffer;
  const sab = new SharedArrayBuffer(buffer.byteLength);
  new Uint8Array(sab).set(new Uint8Array(buffer));
  return sab;
}

function packRows(
  values: Float32Array,
  rows: number,
  dimensions: number,
  maxBytes: number,
  shared = false,
) {
  const native = nativeAddon();
  if (!native) return;
  try {
    const bytes = packingSize(rows, dimensions);
    if (!bytes || bytes > maxBytes) return;
    const { buffer } = native.dotsPack(values, rows, dimensions, dimensions * 4, "f32");
    if (buffer instanceof ArrayBuffer && buffer.byteLength === bytes) {
      return { native, buffer: maybeShareBuffer(buffer, shared) };
    }
  } catch {
    // Unsupported kernels and failed packing leave the original rows usable.
  }
}

export function binaryPackingSizeU1(rows: number, paddedDims: number): number {
  if (
    paddedDims < SIMD_MIN_DIMENSIONS ||
    paddedDims % 8 !== 0 ||
    rows < 1 ||
    rows * (paddedDims / 8) > MAX_NATIVE_BYTES ||
    rows * 4 > MAX_NATIVE_BYTES
  )
    return 0;
  try {
    const bytes = nativeAddon()?.dotsPackedSize(rows, paddedDims, "u1") ?? 0;
    return bytes > 0 && bytes <= MAX_NATIVE_BYTES ? bytes : 0;
  } catch {
    return 0;
  }
}

export interface PackedBinaryRowsU1 {
  readonly buffer: ArrayBufferLike;
  score(queryPlanes: Uint8Array, queryRows: number, out: Uint32Array): boolean;
}

function wrapBinaryRowsU1(
  native: NumKong,
  buffer: ArrayBufferLike,
  rows: number,
  paddedDims: number,
): PackedBinaryRowsU1 {
  const rowBytes = paddedDims / 8;
  return {
    buffer,
    score(queryPlanes: Uint8Array, queryRows: number, out: Uint32Array): boolean {
      if (queryPlanes.byteLength < queryRows * rowBytes || out.length < queryRows * rows) {
        return false;
      }
      try {
        native.dotsPacked(
          queryPlanes,
          buffer,
          out,
          queryRows,
          rows,
          paddedDims,
          rowBytes,
          rows * 4,
          "u1",
        );
        return true;
      } catch {
        return false;
      }
    },
  };
}

export function fromSharedBinaryRowsU1(
  buffer: ArrayBufferLike,
  rows: number,
  paddedDims: number,
): PackedBinaryRowsU1 | undefined {
  const native = nativeAddon();
  if (!native) return undefined;
  const bytes = binaryPackingSizeU1(rows, paddedDims);
  if (!bytes || buffer.byteLength !== bytes) return undefined;
  return wrapBinaryRowsU1(native, buffer, rows, paddedDims);
}

export function packBinaryRowsU1(
  signBits: Uint8Array,
  rows: number,
  paddedDims: number,
  maxBytes: number,
  shared = false,
): PackedBinaryRowsU1 | undefined {
  const native = nativeAddon();
  if (!native) return undefined;
  const bytes = binaryPackingSizeU1(rows, paddedDims);
  if (!bytes || bytes > maxBytes) return undefined;
  const rowBytes = paddedDims / 8;
  if (signBits.byteLength < rows * rowBytes) return undefined;
  try {
    const { buffer } = native.dotsPack(signBits, rows, paddedDims, rowBytes, "u1");
    if (!(buffer instanceof ArrayBuffer) || buffer.byteLength !== bytes) return undefined;
    return wrapBinaryRowsU1(native, maybeShareBuffer(buffer, shared), rows, paddedDims);
  } catch {
    return undefined;
  }
}

/** X Q^T: pack the small query bank once, then stream contiguous X segments. */
export function packQueryBank(
  queries: readonly Float32Array[],
  dimensions: number,
  capacity: number,
) {
  const width = queries.length;
  // Keep query packing and the row-major score tile bounded. Smaller
  // banks do not amortize the cost of reversing the operands.
  if (
    !Number.isSafeInteger(dimensions) ||
    !Number.isSafeInteger(capacity) ||
    width < 4 ||
    width > 20 ||
    dimensions < 512 ||
    dimensions > 4096 ||
    capacity > 512 ||
    capacity < SIMD_MIN_ROWS ||
    !nativeAddon()
  )
    return;
  const values = new Float32Array(width * dimensions);
  for (let i = 0; i < width; i++) {
    if (queries[i]!.length !== dimensions) return;
    values.set(queries[i]!, i * dimensions);
  }
  const packed = packRows(values, width, dimensions, 2 * values.byteLength);
  if (!packed) return;
  const scores = new Float64Array(capacity * width);
  return (flat: Float32Array, rows: number) => {
    if (
      !Number.isSafeInteger(rows) ||
      rows < SIMD_MIN_ROWS ||
      rows > capacity ||
      flat.length < rows * dimensions
    )
      return;
    try {
      packed.native.dotsPacked(
        flat,
        packed.buffer,
        scores,
        rows,
        width,
        dimensions,
        dimensions * 4,
        width * 8,
        "f32",
      );
      return scores;
    } catch {
      return undefined;
    }
  };
}
