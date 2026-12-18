import type { SegmentedVectorSoa, SoaIdLookup, VectorEdgeQuery } from "./segmented-vector-soa.ts";
import { normalizeF32 } from "./vector-kernels.ts";

interface Anchors {
  soa: SegmentedVectorSoa;
  lookup: SoaIdLookup;
  queries: readonly VectorEdgeQuery[];
  out: Float64Array;
  resolve: (width: number) => void;
  reject: (error: unknown) => void;
}

function sameRows(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((id, i) => id === right[i]);
}

// The ranker may permute rows independently. Match physical slots within each
// segment, without hashing candidate strings or assuming identical eligibility.
function permutation(first: Anchors, other: Anchors) {
  const { soa, lookup } = first;
  const next = other.lookup;
  if (
    !lookup.allPresent ||
    !next.allPresent ||
    soa !== other.soa ||
    lookup.count !== next.count ||
    lookup.buckets.length !== next.buckets.length
  )
    return;
  const positions = new Int32Array(lookup.count);
  const slots = new Int32Array(soa.segmentCapacity);
  for (let i = 0; i < lookup.buckets.length; i++) {
    const a = lookup.buckets[i]!,
      b = next.buckets[i]!;
    if (a.segIdx !== b.segIdx || a.count !== b.count) return;
    slots.fill(-1);
    for (let j = 0; j < a.count; j++) slots[a.slots[j]!] = a.candIdx[j]!;
    for (let j = 0; j < b.count; j++) {
      const slot = b.slots[j]!;
      if (slots[slot]! < 0) return;
      positions[b.candIdx[j]!] = slots[slot]!;
      slots[slot] = -1;
    }
  }
  return positions;
}

/** Owned by one admitted snapshot. Never cache query responses across batches. */
export class SharedScan {
  private primary?: { soa: SegmentedVectorSoa; ids: readonly string[]; outputs: Float64Array[] };
  private waiting: Anchors[] = [];
  private readonly vectors: readonly (readonly number[])[];
  constructor(vectors: readonly (readonly number[])[]) {
    this.vectors = vectors;
  }

  vector(soa: SegmentedVectorSoa, ids: readonly string[], vector: readonly number[]) {
    const index = this.vectors.indexOf(vector);
    if (index < 0) return undefined;
    if (!this.primary) {
      const outputs = this.vectors.map(() => new Float64Array(ids.length));
      soa.scoreShared(
        soa.resolveIds(ids),
        this.vectors.map((v, i) => ({
          queries: [{ u: normalizeF32(v), muDot: 0 }],
          out: outputs[i]!,
        })),
      );
      this.primary = { soa, ids, outputs };
    }
    if (this.primary.soa !== soa || !sameRows(ids, this.primary.ids)) return undefined;
    return { scores: this.primary.outputs[index]!, width: this.vectors.length };
  }

  anchors(job: Omit<Anchors, "resolve" | "reject">): Promise<number> {
    return new Promise((resolve, reject) => {
      // An empty or failed lane may never reach this operator. Never wait for it.
      if (!this.waiting.length) setImmediate(() => this.flush());
      this.waiting.push({ ...job, resolve, reject });
      if (this.waiting.length === this.vectors.length) this.flush();
    });
  }

  private flush() {
    const jobs = this.waiting;
    this.waiting = [];
    if (!jobs.length) return;
    try {
      const first = jobs[0]!;
      const { soa, lookup } = first;
      const aligned = [first];
      const order: Int32Array[] = [];
      for (const job of jobs.slice(1)) {
        const positions = permutation(first, job);
        if (positions) {
          aligned.push(job);
          order.push(positions);
        } else {
          job.soa.scoreEdgesMaxResolved(job.queries, job.lookup, job.out);
          job.resolve(1);
        }
      }
      if (aligned.length === 3) {
        const last = aligned.pop()!;
        last.soa.scoreEdgesMaxResolved(last.queries, last.lookup, last.out);
        last.resolve(1);
      }
      if (aligned.length === 1) {
        soa.scoreEdgesMaxResolved(first.queries, lookup, first.out);
        first.resolve(1);
        return;
      }
      soa.scoreShared(lookup, aligned);
      const scratch = new Float64Array(lookup.count);
      first.resolve(aligned.length);
      for (let i = 1; i < aligned.length; i++) {
        const job = aligned[i]!,
          positions = order[i - 1]!;
        scratch.set(job.out);
        for (let j = 0; j < lookup.count; j++) job.out[j] = scratch[positions[j]!]!;
        job.resolve(aligned.length);
      }
    } catch (error) {
      for (const job of jobs) job.reject(error);
    }
  }
}
