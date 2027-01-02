import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { MemoryVectorQuery } from "../../backends/backend.ts";
import type { SharedVectorReadState } from "../../backends/sqlite/sqlite-vectors.ts";
import type { MemoryQueryOptions } from "../../engine/hydration.ts";
import type { MemoryContext } from "../../engine/types.ts";
import type { ReadWorkerInit } from "./http-read-worker.ts";

export interface HttpReadWorkerPoolOptions {
  readonly databasePath: string;
  readonly workerCount: number;
  readonly disableCandidateProjection?: boolean;
  readonly maxCachedNamespaces?: number;
}

export interface HttpReadWorkerSearchInput {
  readonly namespace: string;
  readonly text: string;
  readonly options: MemoryQueryOptions;
  readonly semantic?: MemoryVectorQuery;
  readonly sharedState?: SharedVectorReadState;
  readonly signal?: AbortSignal;
}

export interface HttpReadWorkerPoolStats {
  readonly workers: number;
  readonly active: number;
  readonly queued: number;
  readonly completed: number;
  readonly sharedSyncs: number;
}

interface WorkerSlot {
  readonly worker: Worker;
  readonly ready: Promise<void>;
  readonly syncedKeys: Map<string, string>;
  busy: boolean;
  pending?: {
    readonly id: number;
    readonly resolve: (value: MemoryContext) => void;
    readonly reject: (error: Error) => void;
  };
}

interface QueuedSearch {
  readonly input: HttpReadWorkerSearchInput;
  readonly resolve: (value: MemoryContext) => void;
  readonly reject: (error: Error) => void;
  readonly cleanupAbort: () => void;
}

interface WorkerReply {
  readonly ready?: true;
  readonly closed?: true;
  readonly id?: number;
  readonly ok?: boolean;
  readonly value?: MemoryContext;
  readonly error?: string;
}

function makeReadWorker(workerData: ReadWorkerInit): Worker {
  const dir = dirname(fileURLToPath(import.meta.url));
  const js = join(dir, "http-read-worker.js");
  const ts = join(dir, "http-read-worker.ts");
  const source = import.meta.filename?.endsWith(".ts") || !existsSync(js);
  return new Worker(
    source ? ts : js,
    source
      ? { execArgv: ["--experimental-strip-types"], workerData }
      : { execArgv: [], workerData },
  );
}

function abortError(): Error {
  const error = new Error("Read worker search aborted");
  error.name = "AbortError";
  return error;
}

/** Homogeneous dynamic read-worker pool sharing immutable SharedArrayBuffer vector snapshots. */
export class HttpReadWorkerPool {
  private readonly slots: WorkerSlot[] = [];
  private readonly queue: QueuedSearch[] = [];
  private nextId = 1;
  private activeCount = 0;
  private completedCount = 0;
  private sharedSyncCount = 0;
  private closed = false;

  constructor(options: HttpReadWorkerPoolOptions) {
    const count = Math.max(1, Math.min(8, Math.floor(options.workerCount)));
    const init: ReadWorkerInit = {
      databasePath: options.databasePath,
      disableCandidateProjection: options.disableCandidateProjection ?? true,
      maxCachedNamespaces: options.maxCachedNamespaces ?? 64,
    };
    for (let i = 0; i < count; i++) this.slots.push(this.createSlot(init));
  }

  stats(): HttpReadWorkerPoolStats {
    return {
      workers: this.slots.length,
      active: this.activeCount,
      queued: this.queue.length,
      completed: this.completedCount,
      sharedSyncs: this.sharedSyncCount,
    };
  }

  search(input: HttpReadWorkerSearchInput): Promise<MemoryContext> {
    if (this.closed) return Promise.reject(new Error("HttpReadWorkerPool is closed"));
    if (input.signal?.aborted) return Promise.reject(abortError());
    const idle = this.slots.find((slot) => !slot.busy);
    if (idle) return this.runOnSlot(idle, input);
    return new Promise<MemoryContext>((resolve, reject) => {
      const onAbort = () => {
        const index = this.queue.findIndex((item) => item.cleanupAbort === cleanupAbort);
        if (index >= 0) this.queue.splice(index, 1);
        cleanupAbort();
        reject(abortError());
      };
      const cleanupAbort = () => {
        input.signal?.removeEventListener("abort", onAbort);
      };
      if (input.signal) input.signal.addEventListener("abort", onAbort, { once: true });
      this.queue.push({ input, resolve, reject, cleanupAbort });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    while (this.queue.length > 0) {
      const item = this.queue.shift()!;
      item.cleanupAbort();
      item.reject(new Error("HttpReadWorkerPool closed"));
    }
    await Promise.all(this.slots.map((slot) => this.closeSlot(slot)));
  }

  private createSlot(init: ReadWorkerInit): WorkerSlot {
    const worker = makeReadWorker(init);
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const slot: WorkerSlot = { worker, ready, syncedKeys: new Map(), busy: false };
    worker.on("message", (msg: WorkerReply) => {
      if (msg.ready) {
        resolveReady();
        return;
      }
      if (msg.closed) return;
      this.finishPending(slot, msg);
    });
    worker.on("error", (error) => {
      const err = error instanceof Error ? error : new Error(String(error));
      rejectReady(err);
      this.failSlot(slot, err);
    });
    worker.on("exit", (code) => {
      if (!this.closed && code !== 0) {
        const err = new Error(`Read worker exited with code ${code}`);
        rejectReady(err);
        this.failSlot(slot, err);
      } else {
        rejectReady(new Error("Read worker exited before ready"));
      }
    });
    worker.unref?.();
    return slot;
  }

  private finishPending(slot: WorkerSlot, msg: WorkerReply): void {
    const pending = slot.pending;
    if (!pending || msg.id !== pending.id) return;
    slot.pending = undefined;
    slot.busy = false;
    slot.worker.unref?.();
    this.activeCount -= 1;
    this.completedCount += 1;
    if (msg.ok && msg.value !== undefined) pending.resolve(msg.value);
    else pending.reject(new Error(msg.error ?? "Read worker search failed"));
    this.drainQueue();
  }

  private failSlot(slot: WorkerSlot, error: Error): void {
    const pending = slot.pending;
    if (!pending) return;
    slot.pending = undefined;
    slot.busy = false;
    slot.worker.unref?.();
    this.activeCount -= 1;
    pending.reject(error);
    this.drainQueue();
  }

  private drainQueue(): void {
    if (this.closed) return;
    while (this.queue.length > 0) {
      const idle = this.slots.find((slot) => !slot.busy);
      if (!idle) return;
      const next = this.queue.shift()!;
      next.cleanupAbort();
      void this.runOnSlot(idle, next.input).then(next.resolve, next.reject);
    }
  }

  private async runOnSlot(
    slot: WorkerSlot,
    input: HttpReadWorkerSearchInput,
  ): Promise<MemoryContext> {
    slot.busy = true;
    this.activeCount += 1;
    slot.worker.ref?.();
    try {
      await slot.ready;
    } catch (error) {
      slot.busy = false;
      slot.worker.unref?.();
      this.activeCount -= 1;
      this.drainQueue();
      throw error;
    }
    const id = this.nextId++;
    let sharedState = input.sharedState;
    if (sharedState) {
      const known = slot.syncedKeys.get(input.namespace);
      if (known === sharedState.key) sharedState = undefined;
      else {
        slot.syncedKeys.set(input.namespace, sharedState.key);
        this.sharedSyncCount += 1;
      }
    }
    return new Promise<MemoryContext>((resolve, reject) => {
      slot.pending = { id, resolve, reject };
      slot.worker.postMessage({
        id,
        namespace: input.namespace,
        text: input.text,
        options: input.options,
        ...(input.semantic ? { semantic: input.semantic } : {}),
        ...(sharedState ? { sharedState } : {}),
      });
    });
  }

  private async closeSlot(slot: WorkerSlot): Promise<void> {
    try {
      slot.worker.ref?.();
      await slot.ready;
      await new Promise<void>((resolve) => {
        const onMsg = (msg: WorkerReply) => {
          if (msg.closed) {
            slot.worker.off("message", onMsg);
            resolve();
          }
        };
        slot.worker.on("message", onMsg);
        slot.worker.postMessage({ close: true });
      });
    } catch {
      // Ignore worker shutdown races when the worker already exited or errored.
    }
    await slot.worker.terminate();
  }
}
