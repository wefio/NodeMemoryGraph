/**
 * Strictly causal online query register-mismatch shift (arXiv:2612.20045).
 *
 * Cancels the systematic offset between conversational queries and indexed
 * memories: `q' = normalize(q + effAlpha * (mu_d - mu_q))`, where `mu_d` is
 * the document centroid (reusing `SegmentedVectorSoa.sumVec`) and `mu_q` is
 * the running mean of strictly prior queries with linear cold-start warmup.
 */

export const DEFAULT_REGISTER_SHIFT_ALPHA = 0.3;
export const DEFAULT_REGISTER_SHIFT_WARMUP = 10;
export const MIN_REGISTER_SHIFT_DOCS = 16;

const DEFAULT_MAX_KEYS = 16;

export interface RegisterShiftOptions {
  readonly alpha?: number;
  readonly warmup?: number;
}

function normalizeToCopy(vec: readonly number[]): Float64Array | undefined {
  let n2 = 0;
  for (let i = 0; i < vec.length; i++) n2 += vec[i]! * vec[i]!;
  if (!(n2 > 1e-12) || !Number.isFinite(n2)) return undefined;
  const inv = 1 / Math.sqrt(n2);
  const out = new Float64Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i]! * inv;
  return out;
}

function finalizeUnitNumberArray(buf: Float64Array): number[] | undefined {
  let n2 = 0;
  for (let i = 0; i < buf.length; i++) n2 += buf[i]! * buf[i]!;
  if (!(n2 > 1e-12) || !Number.isFinite(n2)) return undefined;
  const inv = 1 / Math.sqrt(n2);
  const out = new Array<number>(buf.length);
  for (let i = 0; i < buf.length; i++) out[i] = buf[i]! * inv;
  return out;
}

export function shiftQueryRegister(
  rawQuery: readonly number[],
  docMean: Float64Array,
  queryMean: Float64Array,
  alpha: number,
): number[] {
  if (!(alpha > 0) || rawQuery.length === 0) return [...rawQuery];
  if (docMean.length !== rawQuery.length || queryMean.length !== rawQuery.length) {
    return [...rawQuery];
  }
  const unit = normalizeToCopy(rawQuery);
  if (!unit) return [...rawQuery];
  for (let d = 0; d < unit.length; d++) {
    unit[d] = unit[d]! + alpha * (docMean[d]! - queryMean[d]!);
  }
  return finalizeUnitNumberArray(unit) ?? [...rawQuery];
}

interface RegisterBucket {
  readonly sum: Float64Array;
  count: number;
}

/** Bounded per-index causal tracker of historical query vectors. */
export class OnlineQueryRegisterTracker {
  private readonly buckets = new Map<string, RegisterBucket>();
  private readonly maxKeys: number;

  constructor(maxKeys = DEFAULT_MAX_KEYS) {
    this.maxKeys = Math.max(1, maxKeys);
  }

  shiftAndRecord(
    indexId: string,
    rawQuery: readonly number[],
    docMean: Float64Array | undefined,
    options?: RegisterShiftOptions,
  ): number[] {
    const dims = rawQuery.length;
    if (dims === 0) return [];
    const unit = normalizeToCopy(rawQuery);
    if (!unit) return [...rawQuery];

    const key = `${indexId}:${dims}`;
    const bucket = this.buckets.get(key);
    const alpha = options?.alpha ?? DEFAULT_REGISTER_SHIFT_ALPHA;
    const warmup = Math.max(1, options?.warmup ?? DEFAULT_REGISTER_SHIFT_WARMUP);

    let shifted: number[] | undefined;
    if (bucket && bucket.count > 0 && docMean && docMean.length === dims && alpha > 0) {
      const effAlpha = alpha * Math.min(1, bucket.count / warmup);
      const inv = 1 / bucket.count;
      const out = new Float64Array(dims);
      for (let d = 0; d < dims; d++) {
        out[d] = unit[d]! + effAlpha * (docMean[d]! - bucket.sum[d]! * inv);
      }
      shifted = finalizeUnitNumberArray(out);
    }

    this.record(key, bucket, unit);
    return shifted ?? [...rawQuery];
  }

  private record(key: string, existing: RegisterBucket | undefined, unit: Float64Array): void {
    if (existing) {
      for (let d = 0; d < unit.length; d++) existing.sum[d] = existing.sum[d]! + unit[d]!;
      existing.count += 1;
      // Refresh LRU insertion order.
      this.buckets.delete(key);
      this.buckets.set(key, existing);
      return;
    }
    if (this.buckets.size >= this.maxKeys) {
      const oldest = this.buckets.keys().next().value;
      if (oldest !== undefined) this.buckets.delete(oldest);
    }
    this.buckets.set(key, { sum: Float64Array.from(unit), count: 1 });
  }
}
