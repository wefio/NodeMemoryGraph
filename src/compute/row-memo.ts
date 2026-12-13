import { ComputeMemoCache } from "./compute-graph.ts";
import type { EvaluationTrace } from "./evaluation-timing.ts";

/** One engine, one pure kernel. The exact input string must encode every
 * dependency. Never memoize pool statistics or a context-dependent closure here. */
export class RowMemo<T> {
  private readonly memo: ComputeMemoCache;
  private readonly evaluate: (input: string) => T;
  private readonly name: string;
  constructor(options: {
    name: string;
    evaluate: (input: string) => T;
    maxBytes: number;
    maxEntries: number;
    outputBytes: (value: T) => number;
  }) {
    const { name, evaluate, maxBytes, maxEntries, outputBytes } = options;
    this.name = name;
    this.evaluate = evaluate;
    this.memo = new ComputeMemoCache({
      maxEntries,
      budget: { maxBytes, sizeOf: (key, value) => 96 + 2 * key.length + outputBytes(value as T) },
    });
  }

  map<R>(rows: readonly R[], input: (row: R) => string, trace?: EvaluationTrace): T[] {
    const memo = this.memo;
    const before = trace ? performance.now() : 0;
    const previous = memo.estimatedBytes;
    const evictions = memo.evictions;
    let hits = 0,
      compute = 0,
      write = 0,
      rejected = 0;
    const output = rows.map((row) => {
      const key = input(row);
      const hit = memo.get(key);
      if (hit.found) {
        hits++;
        return hit.value as T;
      }
      const start = trace ? performance.now() : 0;
      const value = this.evaluate(key);
      const end = trace ? performance.now() : 0;
      if (!memo.set(key, value)) rejected++;
      if (trace) {
        compute += end - start;
        write += performance.now() - end;
      }
      return value;
    });
    if (trace) {
      const elapsed = performance.now() - before;
      trace(this.name + ".lookupAndMap", elapsed - compute - write);
      trace(this.name + ".compute", compute);
      trace(this.name + ".write", write);
      trace.count?.(this.name + ".hits", hits);
      trace.count?.(this.name + ".misses", rows.length - hits);
      trace.count?.(this.name + ".evictions", memo.evictions - evictions);
      trace.count?.(this.name + ".rejected", rejected);
      trace.count?.(this.name + ".byteDelta", memo.estimatedBytes - previous);
    }
    return output;
  }
}
