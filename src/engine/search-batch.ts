import { isDeepStrictEqual } from "node:util";
import { SIMD_MIN_DIMENSIONS } from "../compute/vector-kernels.ts";
import type { MemoryEngineGraphOptions } from "./engine.ts";
import type { EvaluationTrace } from "../compute/evaluation-timing.ts";
import { getRuntimeScheduler, withSharedScan } from "../compute/runtime/scheduler.ts";
import { SharedScan } from "../compute/shared-scan.ts";
import type { MemoryVectorQuery } from "../backends/backend.ts";
import type { MemoryQueryOptions, MemorySnapshotPort } from "./hydration.ts";
import type { MemoryContext } from "./types.ts";

type Search = (port: MemorySnapshotPort) => Promise<MemoryContext>;
type Lane = {
  query: MemoryVectorQuery;
  filters: MemoryQueryOptions;
  signal?: AbortSignal;
  detach: () => void;
  trace?: EvaluationTrace;
  start: number;
  search: Search;
  resolve: (value: MemoryContext) => void;
  reject: (error: unknown) => void;
};
function settle(lanes: Lane[], results: PromiseSettledResult<MemoryContext>[]) {
  results.forEach((result, i) =>
    result.status === "fulfilled"
      ? lanes[i]!.resolve(result.value)
      : lanes[i]!.reject(result.reason),
  );
}

type Snapshot = (
  run: (port: MemorySnapshotPort) => Promise<PromiseSettledResult<MemoryContext>[]>,
  admit: () => void,
) => Promise<PromiseSettledResult<MemoryContext>[]>;
const maxWidth = 4;
// Candidate objects, response columns and ranking maps for each extra lane.
const scratchPerRow = 2048;

export function supportsSharedSearch(
  query: MemoryVectorQuery | undefined,
  options: MemoryQueryOptions,
  graphs: MemoryEngineGraphOptions,
): query is MemoryVectorQuery {
  return (
    query?.mode === "hybrid" &&
    query.vector.length >= SIMD_MIN_DIMENSIONS &&
    query.vector.length % 4 === 0 &&
    !query.precomputedLexical &&
    !options.searchGraph &&
    options.rerankGraph === undefined &&
    !options.evidenceShortlist &&
    !graphs.searchGraph &&
    !graphs.searchRegistry &&
    !graphs.searchMemo &&
    graphs.rerankGraph === undefined &&
    !graphs.configResolver
  );
}

async function runGroup(group: Lane[], port: MemorySnapshotPort, admitted: number, opened: number) {
  const run = () =>
    Promise.allSettled(
      group.map(async (item) => {
        item.trace?.("snapshot.queueMs", admitted - item.start);
        item.trace?.("snapshot.openMs", opened);
        item.trace?.count?.("scanWidth", group.length);
        return item.search(port);
      }),
    );
  return group.length === 1
    ? run()
    : withSharedScan(new SharedScan(group.map((item) => item.query.vector)), run);
}

/** Only the last queued root read may grow. Admission seals it before openRead. */
export class SearchBatchQueue {
  private tail?: {
    scheduler: ReturnType<typeof getRuntimeScheduler>;
    policy: object;
    lanes: Lane[];
  };

  seal() {
    this.tail = undefined;
  }

  enqueue(
    query: MemoryVectorQuery,
    options: MemoryQueryOptions,
    search: Search,
    rows: () => number,
    snapshot: Snapshot,
  ) {
    const scheduler = getRuntimeScheduler();
    const policy = scheduler.rootReadPolicy();
    if (!policy) return undefined;
    const { signal, evaluationTrace: trace, ...filters } = options;
    delete filters.limit;
    const estimate = rows() * scratchPerRow;
    // A cold projection is measured by the first lane before any fan-out.
    const limit = estimate ? scheduler.residentMemory.scanCapacity(maxWidth, estimate) : maxWidth;
    if (limit === 1) {
      this.seal();
      return undefined;
    }
    return new Promise<MemoryContext>((resolve, reject) => {
      const abort = () => reject(signal!.reason);
      signal?.addEventListener("abort", abort, { once: true });
      const detach = () => signal?.removeEventListener("abort", abort);
      const lane = {
        query,
        filters,
        trace,
        search,
        signal,
        detach,
        start: performance.now(),
        resolve,
        reject,
      };
      const tail = this.tail;
      const first = tail?.lanes[0]?.query;
      if (
        tail &&
        tail.scheduler === scheduler &&
        tail.policy === policy &&
        first?.indexId === query.indexId &&
        first.vector.length === query.vector.length &&
        tail.lanes.length < limit &&
        isDeepStrictEqual(tail.lanes[0]!.filters, filters)
      ) {
        tail.lanes.push(lane);
        return;
      }
      const lanes = [lane];
      this.tail = { scheduler, policy, lanes };
      const seal = () => {
        if (this.tail?.lanes === lanes) this.tail = undefined;
      };
      let admitted = lane.start;
      snapshot(
        async (port) => {
          const opened = performance.now() - admitted;
          while (lanes.length) {
            const results = await scheduler.residentMemory.withScanWidth(
              lanes.length,
              rows() * scratchPerRow,
              (width) => runGroup(lanes.slice(0, width), port, admitted, opened),
            );
            if (results.length === lanes.length) return results;
            // A memory downgrade can split the frozen batch. Release completed
            // callers while the remaining leases keep the transaction alive.
            settle(lanes.splice(0, results.length), results);
          }
          return [];
        },
        () => {
          seal();
          admitted = performance.now();
          for (const item of lanes) item.detach();
          const active = lanes.filter((item) => !item.signal?.aborted);
          lanes.splice(0, lanes.length, ...active);
        },
      ).then(
        (results) => settle(lanes, results),
        (error) => {
          seal();
          for (const item of lanes) {
            item.detach();
            item.reject(error);
          }
        },
      );
    });
  }
}
