import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { WorkerPlacementTarget } from "./cost-model.ts";

const workerOperators = new Map<string, WorkerOperator>();
const workerPreloadModules = new Set<string>();
type WorkerOperator = (
  inputs: Readonly<Record<string, unknown>>,
  context: unknown,
  params: Readonly<Record<string, unknown>>,
) => unknown;

export function defineLocalWorkerOperator(
  op: string,
  implementation: WorkerOperator,
  moduleUrl?: string,
): void {
  workerOperators.set(op, implementation);
  if (moduleUrl) workerPreloadModules.add(moduleUrl);
}

export function localWorkerOperator(op: string): WorkerOperator | undefined {
  return workerOperators.get(op);
}

export const WORKER_TRANSFERABLES = Symbol.for("nmg.workerTransferables");

/** Attach zero-copy transferable buffers without exposing them to structured-clone property walks. */
export function withWorkerTransferables<T extends object>(
  value: T,
  transferables: readonly ArrayBuffer[],
): T {
  if (transferables.length === 0) return value;
  Object.defineProperty(value, WORKER_TRANSFERABLES, {
    value: [...transferables],
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return value;
}

/** Extract deduplicated non-detached ArrayBuffers attached to a worker payload or reply. */
export function extractWorkerTransferables(value: unknown): ArrayBuffer[] | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = (value as { [WORKER_TRANSFERABLES]?: unknown })[WORKER_TRANSFERABLES];
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const seen = new Set<ArrayBuffer>();
  for (const item of raw) {
    if (item instanceof ArrayBuffer && item.byteLength > 0) seen.add(item);
  }
  return seen.size > 0 ? [...seen] : undefined;
}

export interface WorkerTaskRequest {
  readonly op: string;
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly context: unknown;
  readonly params: Readonly<Record<string, unknown>>;
  readonly transferables?: readonly ArrayBuffer[];
  readonly background?: boolean;
  readonly moduleUrl?: string;
}

export interface WorkerTaskResponse {
  readonly value: unknown;
  readonly cpuMs: number;
  readonly ipcMs: number;
  readonly queueMs?: number;
  readonly executionMs?: number;
  readonly workerId: string;
}

export interface RuntimeWorker extends WorkerPlacementTarget {
  supports(op: string): boolean;
  supportsOperator?(op: string, implementation: unknown): boolean;
  execute(task: WorkerTaskRequest, signal?: AbortSignal): Promise<WorkerTaskResponse>;
  close(): Promise<void>;
}

interface WorkerCall {
  readonly request: WorkerTaskRequest;
  readonly enqueuedAt: number;
  readonly resolve: (result: WorkerTaskResponse) => void;
  readonly reject: (error: unknown) => void;
  readonly signal?: AbortSignal;
  readonly cancel: () => void;
}

interface WorkerSlot {
  readonly id: string;
  readonly worker: Worker;
  readonly spawnedAt: number;
  ready: boolean;
  stopping: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
  active?: { call: WorkerCall; startedAt: number };
}

interface WorkerReply {
  readonly ready?: true;
  readonly ok?: boolean;
  readonly value?: unknown;
  readonly error?: string;
  readonly cpuMs: number;
  readonly executionMs: number;
  readonly sendIpcMs?: number;
}

function makeWorker(): Worker {
  const dir = dirname(fileURLToPath(import.meta.url));
  const js = join(dir, "worker-entry.js");
  const ts = join(dir, "worker-entry.ts");
  const source = import.meta.filename?.endsWith(".ts") || !existsSync(js);
  const preloadModules = [...workerPreloadModules];
  return new Worker(
    source ? ts : js,
    source
      ? { execArgv: ["--experimental-strip-types"], workerData: { preloadModules } }
      : { workerData: { preloadModules } },
  );
}

/** Price a plain data transfer without allocating a serialized copy or invoking accessors. */
function isSharedBuffer(value: unknown): value is SharedArrayBuffer {
  return typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer;
}

function priceBinaryValue(
  value: ArrayBuffer | SharedArrayBuffer | ArrayBufferView,
  transferred: Set<ArrayBufferLike> | undefined,
  seen: Set<object>,
): number {
  if (isSharedBuffer(value)) return 16;
  const buffer = ArrayBuffer.isView(value) ? value.buffer : value;
  if (isSharedBuffer(buffer)) return 16;
  if (transferred?.has(buffer)) {
    if (seen.has(buffer)) return 0;
    seen.add(buffer);
    return 32;
  }
  return value.byteLength + 16;
}

function primitivePayloadBytes(value: unknown): number | undefined {
  if (value === null || value === undefined || typeof value === "boolean") return 1;
  if (typeof value === "number") return 8;
  if (typeof value === "string") return Buffer.byteLength(value) + 4;
  return undefined;
}

function isBinaryTransferValue(
  value: object,
): value is ArrayBuffer | SharedArrayBuffer | ArrayBufferView {
  return value instanceof ArrayBuffer || isSharedBuffer(value) || ArrayBuffer.isView(value);
}

function visitPlainEntries(
  value: object,
  isRoot: boolean,
  onEntry: (keyBytes: number, item: unknown) => boolean,
): boolean {
  const entries = transferableEntries(value);
  if (!entries) return false;
  for (const [key, item] of entries) {
    if (isRoot && key === "transferables") continue;
    if (!onEntry(Buffer.byteLength(key) + 4, item)) return false;
  }
  return true;
}

export function estimateWorkerPayloadBytes(request: WorkerTaskRequest): number | undefined {
  const seen = new Set<object>();
  const transferred = request.transferables?.length
    ? new Set<ArrayBufferLike>(request.transferables)
    : undefined;
  let bytes = 0;
  const visit = (value: unknown, depth: number, isRoot: boolean): boolean => {
    if (depth > 32 || bytes > 2 ** 20) return false;
    const primBytes = primitivePayloadBytes(value);
    if (primBytes !== undefined) {
      bytes += primBytes;
      return true;
    }
    if (typeof value !== "object" || value === null) return false;
    if (isBinaryTransferValue(value)) {
      bytes += priceBinaryValue(value, transferred, seen);
      return bytes <= 2 ** 20;
    }
    if (!plainTransferObject(value)) return false;
    if (seen.has(value)) return true;
    seen.add(value);
    return visitPlainEntries(value, isRoot, (keyBytes, item) => {
      bytes += keyBytes;
      return visit(item, depth + 1, false);
    });
  };
  return visit(request, 0, true) ? bytes : undefined;
}

function transferableEntries(value: object): Array<[string, unknown]> | undefined {
  const entries: Array<[string, unknown]> = [];
  for (const key of Reflect.ownKeys(value)) {
    if (key === WORKER_TRANSFERABLES) continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (Array.isArray(value) && key === "length") continue;
    if (typeof key !== "string" || !descriptor.enumerable || !("value" in descriptor)) return;
    entries.push([key, descriptor.value]);
  }
  return entries;
}
function plainTransferObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || (Array.isArray(value) && proto === Array.prototype);
}

/** Lazy worker_threads pool. A slot is reusable only after a reply or thread termination. */
export class LocalWorkerThreadPool implements RuntimeWorker {
  readonly id: string;
  readonly kind = "worker_thread" as const;
  readonly maxWorkers: number;
  private minWarmWorkers: number;
  private readonly slots = new Set<WorkerSlot>();
  private readonly queue: WorkerCall[] = [];
  private nextId = 0;
  private startupEstimateMs = 35;
  private taskEstimateMs = 8;
  private closed = false;

  constructor(
    options: {
      readonly id?: string;
      readonly maxWorkers?: number;
      readonly minWarmWorkers?: number;
    } = {},
  ) {
    this.id = options.id ?? "local-worker-pool";
    this.maxWorkers = Math.max(1, Math.floor(options.maxWorkers ?? 2));
    this.minWarmWorkers = Math.min(
      this.maxWorkers,
      Math.max(0, Math.floor(options.minWarmWorkers ?? 0)),
    );
    this.ensureWarmWorkers();
  }

  /** Retain and pre-spawn up to `count` ready worker threads (unref'd when idle). */
  warmup(count = this.maxWorkers): void {
    if (this.closed) return;
    const target = Math.min(this.maxWorkers, Math.max(0, Math.floor(count)));
    if (target > this.minWarmWorkers) this.minWarmWorkers = target;
    this.ensureWarmWorkers();
  }

  hasWarmWorkers(): boolean {
    return this.minWarmWorkers > 0 && this.slots.size > 0;
  }

  hasIdleReadySlot(): boolean {
    if (this.queue.length > 0) return false;
    for (const slot of this.slots) {
      if (slot.ready && !slot.stopping && !slot.active) return true;
    }
    return false;
  }

  private ensureWarmWorkers(): void {
    while (!this.closed && this.slots.size < this.minWarmWorkers) {
      try {
        this.spawn();
      } catch {
        break;
      }
    }
  }

  get capacity(): number {
    return this.maxWorkers;
  }

  get activeLoad(): number {
    let active = this.queue.length;
    for (const slot of this.slots) if (slot.active) active += 1;
    return active;
  }

  supports(op: string): boolean {
    return workerOperators.has(op);
  }

  supportsOperator(op: string, implementation: unknown): boolean {
    return workerOperators.has(op) && workerOperators.get(op) === implementation;
  }

  estimatedQueueWaitMs(_payloadBytes: number): number {
    let readyCount = 0;
    let soonestMs = Number.POSITIVE_INFINITY;
    const now = performance.now();
    for (const slot of this.slots) {
      if (!slot.ready || slot.stopping) continue;
      readyCount += 1;
      if (!slot.active) return 0;
      const remaining = Math.max(0.5, this.taskEstimateMs - (now - slot.active.startedAt));
      if (remaining < soonestMs) soonestMs = remaining;
    }
    if (readyCount === 0 || this.slots.size < this.maxWorkers) {
      return this.startupEstimateMs + this.queue.length * this.taskEstimateMs;
    }
    return soonestMs + (this.queue.length * this.taskEstimateMs) / readyCount;
  }

  execute(request: WorkerTaskRequest, signal?: AbortSignal): Promise<WorkerTaskResponse> {
    if (this.closed) return Promise.reject(new Error("Worker pool is closed"));
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const call: WorkerCall = {
        request,
        signal,
        resolve,
        reject,
        enqueuedAt: performance.now(),
        cancel: () => this.cancel(call),
      };
      signal?.addEventListener("abort", call.cancel, { once: true });
      this.queue.push(call);
      this.pump();
    });
  }

  private cancel(call: WorkerCall): void {
    const queued = this.queue.indexOf(call);
    if (queued >= 0) {
      this.queue.splice(queued, 1);
      this.reject(call, call.signal?.reason);
    } else {
      const active = [...this.slots].find((slot) => slot.active?.call === call);
      if (active) this.stop(active);
    }
  }

  private reject(call: WorkerCall, error: unknown): void {
    call.signal?.removeEventListener("abort", call.cancel);
    call.reject(error);
  }

  private spawn(): void {
    const worker = makeWorker();
    const slot: WorkerSlot = {
      id: this.id + "#" + this.nextId++,
      worker,
      spawnedAt: performance.now(),
      ready: false,
      stopping: false,
    };
    this.slots.add(slot);
    let fault: unknown;
    worker.on("message", (message: WorkerReply) => this.receive(slot, message));
    worker.on("error", (error) => {
      fault = error;
    });
    worker.on("exit", (code) => {
      clearTimeout(slot.idleTimer);
      this.slots.delete(slot);
      const error = fault ?? new Error("Worker exited with code " + code);
      if (slot.active) this.reject(slot.active.call, slot.active.call.signal?.reason ?? error);
      if (!slot.ready && !slot.stopping) {
        for (const call of this.queue.splice(0)) this.reject(call, error);
      }
      this.pump();
    });
  }

  private receive(slot: WorkerSlot, message: WorkerReply): void {
    if (slot.stopping) return;
    if (message.ready) {
      slot.ready = true;
      const startupMs = performance.now() - slot.spawnedAt;
      this.startupEstimateMs = 0.75 * this.startupEstimateMs + 0.25 * startupMs;
    }
    const active = slot.active;
    if (active) {
      slot.active = undefined;
      this.complete(slot, active.call, message, active.startedAt);
    }
    slot.worker.unref();
    this.pump();
    if (!slot.active && this.slots.size > this.minWarmWorkers) {
      slot.idleTimer = setTimeout(() => {
        if (!slot.active && this.slots.size > this.minWarmWorkers) void this.stop(slot);
      }, 15_000);
      slot.idleTimer.unref?.();
    }
  }

  private complete(
    slot: WorkerSlot,
    call: WorkerCall,
    message: WorkerReply,
    startedAt: number,
  ): void {
    if (!message.ok) {
      this.reject(call, new Error(message.error ?? "Worker task failed"));
      return;
    }
    if (Number.isFinite(message.executionMs) && message.executionMs > 0) {
      this.taskEstimateMs = 0.8 * this.taskEstimateMs + 0.2 * message.executionMs;
    }
    call.signal?.removeEventListener("abort", call.cancel);
    const wallIpcMs = Math.max(0, performance.now() - startedAt - message.executionMs);
    const ipcMs =
      typeof message.sendIpcMs === "number"
        ? Math.min(wallIpcMs, message.sendIpcMs + 0.15)
        : wallIpcMs;
    call.resolve({
      value: message.value,
      cpuMs: message.cpuMs,
      executionMs: message.executionMs,
      ipcMs,
      queueMs: startedAt - call.enqueuedAt,
      workerId: slot.id,
    });
  }

  private pump(): void {
    if (this.closed || this.queue.length === 0) return;
    for (const slot of this.slots) {
      if (this.queue.length === 0) break;
      if (slot.ready && !slot.stopping && !slot.active) this.dispatch(slot);
    }
    const starting = [...this.slots].filter((slot) => !slot.ready && !slot.stopping).length;
    let starts = Math.min(this.maxWorkers - this.slots.size, this.queue.length - starting);
    while (starts-- > 0) {
      try {
        this.spawn();
      } catch (error) {
        for (const call of this.queue.splice(0)) this.reject(call, error);
      }
    }
  }

  private dispatch(slot: WorkerSlot): void {
    clearTimeout(slot.idleTimer);
    const call = this.queue.shift()!;
    slot.active = { call, startedAt: performance.now() };
    slot.worker.ref();
    try {
      const sentEpochMs = performance.timeOrigin + performance.now();
      const transfers = call.request.transferables;
      const wire = {
        op: call.request.op,
        inputs: call.request.inputs,
        context: call.request.context,
        params: call.request.params,
        sentEpochMs,
        ...(call.request.background !== undefined ? { background: call.request.background } : {}),
        ...(call.request.moduleUrl !== undefined ? { moduleUrl: call.request.moduleUrl } : {}),
      };
      if (transfers?.length) slot.worker.postMessage(wire, [...transfers]);
      else slot.worker.postMessage(wire);
    } catch (error) {
      slot.active = undefined;
      slot.worker.unref();
      this.reject(call, error);
      this.pump();
    }
  }

  private stop(slot: WorkerSlot): Promise<number> {
    clearTimeout(slot.idleTimer);
    slot.stopping = true;
    return slot.worker.terminate();
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const call of this.queue.splice(0)) this.reject(call, new Error("Worker pool closed"));
    await Promise.all([...this.slots].map((slot) => this.stop(slot)));
  }
}

/** Resource domains compose recursively. Placement can address the selected leaf directly. */
export class SchedulingDomain implements RuntimeWorker {
  readonly id: string;
  readonly kind = "domain" as const;
  private readonly workers: RuntimeWorker[] = [];

  constructor(id = "default-domain", initialWorkers: readonly RuntimeWorker[] = []) {
    this.id = id;
    for (const worker of initialWorkers) this.addWorker(worker);
  }

  addWorker(worker: RuntimeWorker): void {
    const leaves = worker instanceof SchedulingDomain ? worker.leaves() : [worker];
    const ids = new Set(this.leaves().map((leaf) => leaf.id));
    if (worker === this || (worker instanceof SchedulingDomain && worker.contains(this))) {
      throw new Error("Scheduling domain cycle");
    }
    if (leaves.some((leaf) => ids.has(leaf.id))) throw new Error("Duplicate worker id in domain");
    this.workers.push(worker);
  }

  // Bun 1.5 misses the cross-instance call in addWorker above.
  // eslint-disable-next-line @typescript-eslint/no-unused-private-class-members
  private contains(domain: SchedulingDomain): boolean {
    return (
      this === domain ||
      this.workers.some((worker) => worker instanceof SchedulingDomain && worker.contains(domain))
    );
  }

  getWorkers(): readonly RuntimeWorker[] {
    return this.workers;
  }

  leaves(): RuntimeWorker[] {
    return this.workers.flatMap((worker) =>
      worker instanceof SchedulingDomain ? worker.leaves() : [worker],
    );
  }

  get capacity(): number {
    return this.workers.reduce((sum, worker) => sum + worker.capacity, 0);
  }

  get activeLoad(): number {
    return this.workers.reduce((sum, worker) => sum + worker.activeLoad, 0);
  }

  supports(op: string): boolean {
    return this.workers.some((worker) => worker.supports(op));
  }

  estimatedQueueWaitMs(payloadBytes: number): number {
    return Math.min(...this.workers.map((worker) => worker.estimatedQueueWaitMs(payloadBytes)));
  }

  selectWorker(op: string, payloadBytes: number): RuntimeWorker | undefined {
    const candidates = this.leaves().filter((worker) => worker.supports(op));
    return candidates.sort(
      (a, b) => a.estimatedQueueWaitMs(payloadBytes) - b.estimatedQueueWaitMs(payloadBytes),
    )[0];
  }

  execute(task: WorkerTaskRequest, signal?: AbortSignal): Promise<WorkerTaskResponse> {
    const worker = this.selectWorker(task.op, estimateWorkerPayloadBytes(task) ?? 0);
    if (!worker) return Promise.reject(new Error("No worker supports op '" + task.op + "'"));
    return worker.execute(task, signal);
  }

  async close(): Promise<void> {
    await Promise.all(this.workers.map((worker) => worker.close()));
  }
}
