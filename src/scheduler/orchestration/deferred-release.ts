import type { UnifiedRuntimeScheduler } from "../../compute/runtime/scheduler.ts";

export type DeferredMaintenanceTask = () => Promise<void> | void;

export interface DeferredReleaseOptions {
  readonly onError?: (key: string, error: unknown) => void;
}

export interface DeferredFlushOptions {
  readonly scheduler?: UnifiedRuntimeScheduler;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * Bounded post-turn maintenance queue (inspired by DeepInfer DeferredRelease + ZOS in-flight guard).
 * Coalesces pending work by key, prevents concurrent execution of the same key, and isolates errors
 * so non-critical housekeeping never blocks the recall return path.
 */
export class DeferredReleaseQueue {
  readonly #pending = new Map<string, DeferredMaintenanceTask>();
  readonly #inFlight = new Map<string, Promise<void>>();
  readonly #onError?: (key: string, error: unknown) => void;

  constructor(options: DeferredReleaseOptions = {}) {
    this.#onError = options.onError;
  }

  get pendingCount(): number {
    return this.#pending.size;
  }

  get inFlightCount(): number {
    return this.#inFlight.size;
  }

  enqueue(key: string, task: DeferredMaintenanceTask): void {
    this.#pending.set(key, task);
  }

  flush(options?: DeferredFlushOptions): number {
    let dispatched = 0;
    for (const [key, task] of [...this.#pending.entries()]) {
      if (this.#inFlight.has(key)) continue;
      this.#pending.delete(key);
      this.#launch(key, task, options?.scheduler);
      dispatched += 1;
    }
    return dispatched;
  }

  flushSync(): void {
    for (const [key, task] of [...this.#pending.entries()]) {
      if (this.#inFlight.has(key)) continue;
      this.#pending.delete(key);
      this.#runSyncEntry(key, task);
    }
  }

  async drain(): Promise<void> {
    while (this.#pending.size > 0 || this.#inFlight.size > 0) {
      if (this.#pending.size > 0) {
        this.flush();
      }
      if (this.#inFlight.size > 0) {
        await Promise.allSettled([...this.#inFlight.values()]);
      }
    }
  }

  #launch(key: string, task: DeferredMaintenanceTask, scheduler?: UnifiedRuntimeScheduler): void {
    const execute = async () => {
      try {
        await task();
      } catch (error) {
        this.#onError?.(key, error);
      }
    };
    const promise = scheduler
      ? scheduler
          .runTask(() => execute(), { priority: "background", label: "deferred-release" })
          .catch((error) => {
            this.#onError?.(key, error);
          })
      : new Promise<void>((resolve) => {
          queueMicrotask(() => {
            void execute().finally(resolve);
          });
        });
    const tracked = promise.finally(() => {
      this.#inFlight.delete(key);
    });
    this.#inFlight.set(key, tracked);
  }

  #runSyncEntry(key: string, task: DeferredMaintenanceTask): void {
    try {
      const outcome = task();
      if (isPromiseLike(outcome)) {
        const tracked = Promise.resolve(outcome)
          .then(
            () => undefined,
            (error) => {
              this.#onError?.(key, error);
            },
          )
          .finally(() => {
            this.#inFlight.delete(key);
          });
        this.#inFlight.set(key, tracked);
      }
    } catch (error) {
      this.#onError?.(key, error);
    }
  }
}
