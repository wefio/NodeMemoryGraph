/** Cache bytes only. Native packing is a separate tier, never part of vectors. */
export interface ResidentBytes {
  readonly packing: number;
  readonly candidates: number;
  readonly vectors: number;
}

export interface ResidentCache {
  residentBytes(): ResidentBytes;
  releaseResident(tier: keyof ResidentBytes): void;
}

type Entry = { ref: WeakRef<ResidentCache>; pins: number };

function sum(bytes: ResidentBytes): number {
  return bytes.packing + bytes.candidates + bytes.vectors;
}

/** Soft retention limit. Readers never wait for memory held by another reader. */
export class ResidentMemoryBudget {
  readonly limit: number;
  readonly #entries = new Set<Entry>();
  readonly #index = new WeakMap<ResidentCache, Entry>();

  constructor(limit = 256 * 1024 ** 2) {
    if (!Number.isSafeInteger(limit) || limit < 0)
      throw new RangeError("Invalid resident byte budget");
    this.limit = limit;
  }

  // Pool leases and nested snapshot reads pin the same owner. Weak references
  // let a standalone engine disappear without an explicit scheduler teardown.
  async use<T>(cache: ResidentCache, run: () => Promise<T>): Promise<T> {
    let entry = this.#index.get(cache);
    if (!entry) {
      entry = { ref: new WeakRef(cache), pins: 0 };
      this.#index.set(cache, entry);
    }
    this.#entries.delete(entry);
    this.#entries.add(entry);
    entry.pins++;
    try {
      return await run();
    } finally {
      entry.pins--;
      // Inner snapshot reads finish before their HTTP lease. Wait for the
      // outer release so its packing can be reclaimed before other tiers.
      if (!entry.pins) this.trim();
    }
  }

  snapshot() {
    let packing = 0,
      candidates = 0,
      vectors = 0,
      pinned = 0;
    for (const entry of this.#entries) {
      const cache = entry.ref.deref();
      if (!cache) {
        this.#entries.delete(entry);
        continue;
      }
      const bytes = cache.residentBytes();
      packing += bytes.packing;
      candidates += bytes.candidates;
      vectors += bytes.vectors;
      if (entry.pins) pinned += sum(bytes);
      else if (!sum(bytes)) this.#entries.delete(entry);
    }
    return {
      packing,
      candidates,
      vectors,
      pinned,
      total: packing + candidates + vectors,
      limit: this.limit,
    };
  }

  trim(): void {
    let excess = this.snapshot().total - this.limit;
    if (excess <= 0) return;
    for (const tier of ["packing", "candidates", "vectors"] as const) {
      for (const entry of this.#entries) {
        if (entry.pins) continue;
        const cache = entry.ref.deref();
        if (!cache) continue;
        const bytes = cache.residentBytes()[tier];
        if (!bytes) continue;
        cache.releaseResident(tier);
        excess -= bytes;
        if (excess <= 0) return;
      }
    }
  }
}
