import { ResidentMemoryBudget, type ResidentCache } from "./resident-memory.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import {
  resolveLayeredConfig,
  type RuntimePolicy,
  type RuntimePowerProfile,
} from "../../config/capability-config.ts";
import {
  INPUT_NODE_ID,
  type ComputeEffectKind,
  type ComputeCostHint,
  type ComputeResourceProfile,
} from "../compute-contracts.ts";
import type { ComputeRegistry } from "../compute-graph.ts";
import {
  gatherNodeInputs,
  inputSignature,
  invokeNodeAsync,
  memoContextSignature,
  prepareNodeMemo,
  releaseConsumedInputs,
  safeCloneForCache,
  unwrapDefaultPayload,
  type ComputeExecutionDiagnostics,
  type ComputeMemoCache,
} from "../compute-graph.ts";
import type { PhysicalExecutionPlan, PhysicalNodePlan } from "../compute-planner.ts";
import {
  hasNamedResources,
  ResourceLockManager,
  ResourceUnavailableError,
  type ResourceAcquireResult,
} from "../resource-locks.ts";
import {
  ComputeCostModel,
  computeUpwardRanks,
  estimateTransferMs,
  evaluatePlacementCost,
} from "./cost-model.ts";
export {
  ResourceLockManager,
  ResourceUnavailableError,
  type ResourceAcquireResult,
  type ResourceAllocStatus,
} from "../resource-locks.ts";
import {
  availableHostCores,
  HostLoadGovernor,
  type AdaptiveDispatchBudget,
} from "./load-governor.ts";
import {
  estimateWorkerPayloadBytes,
  extractWorkerTransferables,
  LocalWorkerThreadPool,
  SchedulingDomain,
  type RuntimeWorker,
  type WorkerTaskRequest,
} from "./worker-pool.ts";

export type TaskPriority = "foreground" | "normal" | "background";

export interface RetryPolicy {
  readonly maxAttempts: number;
  readonly delayMs?: number;
}

export interface ScheduledTaskOptions {
  readonly priority?: TaskPriority;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly resources?: ComputeResourceProfile;
  readonly effect?: ComputeEffectKind;
  readonly idempotentWrite?: boolean;
  readonly retryPolicy?: RetryPolicy;
  readonly upwardRankMs?: number;
  readonly label?: string;
  /** A cache identifies the single projection owner for a root snapshot. */
  readonly snapshotRead?: boolean | ResidentCache;
  readonly onAdmission?: (queueMs: number, resourceWaitMs: number) => void;
}

/** Event-driven zero-poll wait latch replacing setInterval/setTimeout polling loops. */
export class ZeroPollLatch {
  private count = 0;
  private waiters: Array<() => void> = [];

  get current(): number {
    return this.count;
  }

  increment(): void {
    this.count += 1;
  }

  decrement(): void {
    this.count = Math.max(0, this.count - 1);
    if (this.count === 0) {
      const pending = this.waiters;
      this.waiters = [];
      for (const resolve of pending) resolve();
    }
  }

  async waitForZero(timeoutMs?: number, timeoutError?: () => Error): Promise<void> {
    if (this.count === 0) return;
    if (timeoutMs !== undefined && timeoutMs <= 0) {
      throw timeoutError ? timeoutError() : new Error(`Timed out waiting after ${timeoutMs}ms`);
    }
    await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onZero = () => {
        if (timer) clearTimeout(timer);
        resolve();
      };
      this.waiters.push(onZero);
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== onZero);
          reject(
            timeoutError ? timeoutError() : new Error(`Timed out waiting after ${timeoutMs}ms`),
          );
        }, timeoutMs);
        timer.unref?.();
      }
    });
  }
}

/** Nginx/Singleflight concurrent identical cacheable computation deduplicator. */
export class InFlightCoalescer {
  private readonly pending = new Map<string, Promise<unknown>>();

  get size(): number {
    return this.pending.size;
  }

  async coalesce<T>(key: string, run: () => Promise<T>): Promise<{ value: T; coalesced: boolean }> {
    const existing = this.pending.get(key);
    if (existing) {
      const shared = safeCloneForCache(await existing);
      if (shared.ok) return { value: shared.value as T, coalesced: true };
      return { value: await run(), coalesced: false };
    }
    const promise = Promise.resolve()
      .then(run)
      .finally(() => this.pending.delete(key));
    this.pending.set(key, promise);
    const result = await promise;
    const isolated = safeCloneForCache(result);
    return { value: (isolated.ok ? isolated.value : result) as T, coalesced: false };
  }
}

interface RuntimeScope {
  readonly scan?: import("../shared-scan.ts").SharedScan;
  readonly policy: RuntimePolicy;
  readonly scheduler?: UnifiedRuntimeScheduler;
  readonly priority?: TaskPriority;
  readonly signal?: AbortSignal;
  readonly readPermit?: {
    active: boolean;
    owner: UnifiedRuntimeScheduler;
    snapshot: ScheduledTaskOptions["snapshotRead"];
    releases: Array<() => void>;
  };
  readonly admission?: { active: boolean; locked: boolean; priority?: TaskPriority };
}

const scope = new AsyncLocalStorage<RuntimeScope>();
/** Keep the shared scan capacity aware of columns pinned through feedback. */
export function reserveReadWorkspace(bytes: number) {
  const permit = scope.getStore()?.readPermit;
  if (permit?.active) permit.releases.push(permit.owner.residentMemory.reserveWorkspace(bytes));
}

export function currentScan() {
  const current = scope.getStore();
  return current?.readPermit?.active ? current.scan : undefined;
}

export function currentResidentMemoryLimit(): number | undefined {
  const current = scope.getStore();
  return (
    current?.readPermit?.owner.residentMemory.limit ?? current?.scheduler?.residentMemory.limit
  );
}

export function withSharedScan<T>(scan: NonNullable<RuntimeScope["scan"]>, run: () => T): T {
  return scope.run({ ...scope.getStore()!, scan }, run);
}

const sharedResidentMemory = new ResidentMemoryBudget(undefined, 1000);
const sharedLocks = new ResourceLockManager();
const defaults = resolveLayeredConfig({}).values.runtime as RuntimePolicy;
const NO_RELEASE = () => {};
const CPU_WINDOW_MS = 100;

export function withRuntimePolicy<T>(
  policy: RuntimePolicy | undefined,
  run: () => T,
  scheduler?: UnifiedRuntimeScheduler,
): T {
  const parent = scope.getStore();
  if (!policy && !scheduler) return run();
  return scope.run(
    {
      ...parent,
      policy: policy ?? parent?.policy ?? scheduler?.policy ?? defaults,
      scheduler: scheduler ?? parent?.scheduler,
    },
    run,
  );
}

interface QueuedEntry {
  readonly run: (signal: AbortSignal) => unknown;
  readonly options: ScheduledTaskOptions;
  readonly lifetime: RuntimeScope & { signal: AbortSignal };
  readonly enqueuedAt: number;
  readonly resolve: (v: unknown) => void;
  readonly reject: (e: unknown) => void;
  resourceWaitStarted?: number;
  finish(): void;
}

export interface RuntimeGraphOptions<TContext = unknown> {
  readonly memo?: ComputeMemoCache;
  readonly diagnostics?: ComputeExecutionDiagnostics;
  readonly priority?: TaskPriority;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly itemEstimate?: number;
  readonly invokeNodeAsync?: (
    node: PhysicalNodePlan,
    registry: ComputeRegistry<TContext>,
    inputs: Record<string, unknown>,
    context: TContext,
    memo: ComputeMemoCache | undefined,
    cacheable: boolean,
  ) => unknown;
}

type SchedulerOptions = Partial<RuntimePolicy> & {
  readonly residentMemory?: ResidentMemoryBudget;
  readonly costModel?: ComputeCostModel;
  readonly governor?: HostLoadGovernor;
  readonly domain?: SchedulingDomain;
  readonly locks?: ResourceLockManager;
  /** Ratio of background CPU ceiling above which active foreground traffic throttles background admission (DeepInfer watermark). */
  readonly backgroundWatermark?: number;
  /** Maximum deferred background checks before an ANY fallback point admits one task to prevent starvation. */
  readonly backgroundAnyInterval?: number;
};

interface GraphState<TContext> {
  readonly registry: ComputeRegistry<TContext>;
  readonly input: unknown;
  readonly context: TContext;
  readonly options: RuntimeGraphOptions<TContext>;
  readonly signal: AbortSignal;
  readonly outputs: Map<string, unknown>;
  readonly signatures?: Map<string, string>;
  readonly contextSig: string;
}

export class UnifiedRuntimeScheduler {
  readonly residentMemory: ResidentMemoryBudget;
  readonly costModel: ComputeCostModel;
  readonly governor: HostLoadGovernor;
  readonly domain: SchedulingDomain;
  readonly locks: ResourceLockManager;
  readonly coalescer = new InFlightCoalescer();
  readonly inFlightLatch = new ZeroPollLatch();
  readonly policy: RuntimePolicy;
  private readonly governors = new Map<RuntimePowerProfile, HostLoadGovernor>();
  private readonly queues: Record<TaskPriority, QueuedEntry[]> = {
    foreground: [],
    normal: [],
    background: [],
  };
  private readonly active: Record<TaskPriority, number> = {
    foreground: 0,
    normal: 0,
    background: 0,
  };
  private readonly shutdown = new AbortController();
  private activeReads = 0;
  private pumpPending = false;
  private backgroundTurn?: ReturnType<typeof setImmediate>;
  private stopWatchingLocks?: () => void;
  private budgetWake?: ReturnType<typeof setTimeout>;
  private cpuWindowStart = performance.now();
  private backgroundCpuMs = 0;
  private backgroundReservedMs = 0;
  private readonly backgroundWatermark: number;
  private readonly backgroundAnyInterval: number;
  private foregroundCompletions = 0;
  private backgroundSkippedSteps = 0;

  constructor(options: SchedulerOptions = {}) {
    this.policy = { ...defaults, ...options };
    this.backgroundWatermark = Math.max(0.1, Math.min(1, options.backgroundWatermark ?? 0.9));
    this.backgroundAnyInterval = Math.max(1, options.backgroundAnyInterval ?? 8);
    this.residentMemory = options.residentMemory ?? sharedResidentMemory;
    this.locks = options.locks ?? sharedLocks;
    this.costModel = options.costModel ?? new ComputeCostModel();
    this.governor = options.governor ?? new HostLoadGovernor({ profile: this.policy.profile });
    this.governors.set(this.policy.profile, this.governor);
    this.domain =
      options.domain ??
      new SchedulingDomain("local-domain", [
        new LocalWorkerThreadPool({
          maxWorkers: options.maxWorkers || Math.min(64, availableHostCores()),
        }),
      ]);
  }

  /** Pre-spawn and retain warm worker threads for pipeline parallelism. */
  warmupWorkers(count?: number): void {
    for (const leaf of this.domain.leaves()) {
      if (leaf instanceof LocalWorkerThreadPool) leaf.warmup(count);
    }
  }

  /** True when at least one worker pool holds pre-warmed slots. */
  hasWarmWorkers(): boolean {
    for (const leaf of this.domain.leaves()) {
      if (leaf instanceof LocalWorkerThreadPool && leaf.hasWarmWorkers()) return true;
    }
    return false;
  }

  /** True when foreground throughput pipelining should stream requests through warm workers. */
  isThroughputPipelineActive(): boolean {
    return (
      (scope.getStore()?.policy ?? this.policy).objective === "throughput" && this.hasWarmWorkers()
    );
  }

  /** True when another foreground or normal request is competing on the main thread. */
  hasConcurrentForegroundWork(): boolean {
    const activePeers = this.active.foreground + this.active.normal - 1;
    return activePeers > 0 || Boolean(scope.getStore()?.scan);
  }

  private effectiveLocalQueueDepth(policy: RuntimePolicy, isBackground: boolean): number {
    const base = readyCpuCount(this.queues);
    if (isBackground || policy.objective !== "throughput") return base;
    const scanPeers = scope.getStore()?.scan ? 2 : 0;
    const activePeers = Math.max(0, this.active.foreground + this.active.normal - 1);
    return base + Math.max(activePeers, scanPeers);
  }

  private pipelinePrefetchAllowance(limit: number): number {
    if (limit <= 0 || !scope.getStore()?.readPermit?.active) return 0;
    return this.isThroughputPipelineActive() ? 1 : 0;
  }

  private workerLimitForPolicy(
    policy: RuntimePolicy,
    budget: AdaptiveDispatchBudget,
    isBackground: boolean,
  ): { preferOffload: boolean; limit: number } {
    const { rawWorkers, preferOffload } = resolveWorkerPlacementBudget(
      policy,
      budget,
      isBackground,
    );
    const limit = Math.min(
      policy.maxWorkers || Infinity,
      Math.floor(rawWorkers / (policy.hostPartitions ?? 1)),
    );
    return { preferOffload, limit };
  }

  /** Check offload eligibility and EFT before packing a large zero-copy CandidateFrame. */
  canOffloadBatch(
    op: string,
    costHint: ComputeCostHint | undefined,
    itemCount: number,
    approxPayloadBytes: number,
  ): boolean {
    const current = scope.getStore();
    if (current?.admission?.locked || this.domain.capacity <= 0) return false;
    // An isolated single-request snapshot read runs fastest inline with zero pack/IPC cost.
    if (current?.readPermit?.active && !this.hasConcurrentForegroundWork()) return false;
    const policy = current?.policy ?? this.policy;
    const isBackground = current?.priority === "background";
    const { preferOffload, limit } = this.workerLimitForPolicy(
      policy,
      this.budget(policy),
      isBackground,
    );
    const prefetch = this.pipelinePrefetchAllowance(limit);
    if (!preferOffload || this.domain.activeLoad >= limit + prefetch) return false;
    if (!this.exceedsOffloadFloor(op, costHint, itemCount)) return false;
    return this.hasAdvantageousWorker(
      op,
      costHint,
      itemCount,
      approxPayloadBytes,
      policy,
      isBackground,
      prefetch,
    );
  }

  private hasAdvantageousWorker(
    op: string,
    costHint: ComputeCostHint | undefined,
    itemCount: number,
    approxPayloadBytes: number,
    policy: RuntimePolicy,
    isBackground: boolean,
    prefetch: number,
  ): boolean {
    const candidates = this.domain
      .leaves()
      .filter((worker) => worker.activeLoad < worker.capacity + prefetch && worker.supports(op));
    if (candidates.length === 0) return false;
    const est = this.costModel.estimate(op, costHint, itemCount);
    const localDepth = this.effectiveLocalQueueDepth(policy, isBackground);
    const localEft = (1 + localDepth) * est.cpuMs + est.waitMs;
    const transferMs = estimateTransferMs(this.costModel.getStats(op), approxPayloadBytes);
    const queueMs = Math.min(...candidates.map((w) => w.estimatedQueueWaitMs(approxPayloadBytes)));
    const targetEft = queueMs + transferMs + est.cpuMs;
    return targetEft < localEft * (policy.objective === "throughput" ? 1.05 : 0.92);
  }

  /** True when at least one worker capable of `op` is ready and idle with capacity. */
  hasIdleWorker(op: string): boolean {
    for (const leaf of this.domain.leaves()) {
      if (
        leaf.supports(op) &&
        leaf.activeLoad < leaf.capacity &&
        leaf.estimatedQueueWaitMs(0) === 0
      ) {
        return true;
      }
    }
    return false;
  }

  get activeCounts() {
    return {
      ...this.active,
      activeReads: this.activeReads,
      queuedBackground: this.queues.background.length,
      foregroundCompletions: this.foregroundCompletions,
      backgroundSkippedSteps: this.backgroundSkippedSteps,
    };
  }

  /** An already admitted caller can run small, synchronous CPU work inline. */
  exceedsOffloadFloor(op: string, hint: ComputeCostHint | undefined, itemCount: number): boolean {
    const policy = scope.getStore()?.policy ?? this.policy;
    return this.costModel.estimate(op, hint, itemCount).cpuMs >= policy.minOffloadCpuMs;
  }

  // A local, synchronous batch with no ready CPU competitors already wins
  // the latency objective. Avoid walking its entire transfer payload.
  canPlaceBatch(): boolean {
    const current = scope.getStore();
    return (
      !current?.admission?.locked &&
      this.domain.capacity > 0 &&
      ((current?.policy ?? this.policy).objective === "throughput" ||
        readyCpuCount(this.queues) > 0)
    );
  }

  private budget(policy: RuntimePolicy): AdaptiveDispatchBudget {
    let governor = this.governors.get(policy.profile);
    if (!governor) {
      governor = new HostLoadGovernor({ profile: policy.profile });
      this.governors.set(policy.profile, governor);
    }
    return governor.sampleHost();
  }

  // Nested tasks carry independent cancellation and resource ownership.
  rootReadPolicy() {
    const current = scope.getStore();
    if (current?.signal || current?.admission || current?.readPermit) return undefined;
    return current?.policy ?? this.policy;
  }

  // A root read reserves capacity before opening its transaction. Descendant
  // plans share the permit and can still drain when every slot is occupied.
  runRead<T>(
    read: () => Promise<T>,
    onAdmission?: (ms: number) => void,
    cache?: ResidentCache,
  ): Promise<T> {
    const run = cache ? () => this.residentMemory.use(cache, read) : read;
    const parent = scope.getStore();
    const limit = (parent?.policy ?? this.policy).maxConcurrentReads;
    if (!limit && !cache) return run();
    const permit = parent?.readPermit;
    if (permit?.active && (permit.owner === this || permit.snapshot === cache)) return run();
    // Waiting while holding a resource could block the very reader that
    // must finish to free capacity.
    if (holdsNamedResources(parent))
      return Promise.reject(
        new Error("Cannot queue a snapshot read while holding named resources"),
      );
    return this.runTask(run, {
      snapshotRead: cache ?? true,
      onAdmission:
        onAdmission && ((queueMs, resourceWaitMs) => onAdmission(queueMs + resourceWaitMs)),
    });
  }

  runTask<T>(
    run: (signal: AbortSignal) => Promise<T> | T,
    options: ScheduledTaskOptions = {},
  ): Promise<T> {
    const parent = scope.getStore();
    const controller = options.timeoutMs === undefined ? undefined : new AbortController();
    const signal = combineSignals(
      this.shutdown.signal,
      parent?.signal,
      options.signal,
      controller?.signal,
    );
    if (signal.aborted) return Promise.reject(signal.reason);
    if (holdsNamedResources(parent) && hasNamedResources(options.resources)) {
      return Promise.reject(
        new Error("A resource-holding task cannot acquire resources in a nested task"),
      );
    }
    const priority = options.priority ?? parent?.priority ?? "foreground";
    const lifetime = {
      ...parent,
      scheduler: this,
      policy: parent?.policy ?? this.policy,
      priority,
      signal,
    };
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const entry: QueuedEntry = {
        run,
        options,
        lifetime,
        enqueuedAt: performance.now(),
        reject,
        resolve: (value) => resolve(value as T),
        finish: () => {
          if (timer) clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          this.inFlightLatch.decrement();
        },
      };
      const onAbort = () => this.requestPump();
      if (controller) {
        timer = setTimeout(() => {
          const error = new Error("Task timed out after " + options.timeoutMs + "ms");
          controller.abort(error);
          reject(error);
        }, options.timeoutMs);
      }
      signal.addEventListener("abort", onAbort, { once: true });
      this.inFlightLatch.increment();
      this.queues[priority].push(entry);
      this.requestPump();
    });
  }

  private requestPump(): void {
    if (this.pumpPending) return;
    this.pumpPending = true;
    queueMicrotask(() => {
      this.pumpPending = false;
      this.pump();
    });
  }

  private pump(): void {
    this.stopWatchingLocks?.();
    this.stopWatchingLocks = undefined;
    this.drainQueue("foreground");
    this.drainQueue("normal");
    if (this.queues.background.length === 0 || this.backgroundTurn) return;
    this.backgroundTurn = setImmediate(() => {
      this.backgroundTurn = undefined;
      if (this.drainQueue("background", 1)) this.requestPump();
    });
  }

  private drainQueue(priority: TaskPriority, starts = Infinity): boolean {
    const queue = this.queues[priority];
    const now = performance.now();
    queue.sort((a, b) => compareReady(a, b, now));
    for (let i = 0; i < queue.length;) {
      const entry = queue[i]!;
      const signal = entry.lifetime.signal;
      if (signal.aborted) {
        queue.splice(i, 1);
        entry.reject(signal.reason);
        entry.finish();
        continue;
      }
      if (priority === "background" && !this.canAdmitBackground(entry, now)) {
        i += 1;
        continue;
      }
      if (
        entry.options.snapshotRead &&
        this.activeReads >= (entry.lifetime.policy.maxConcurrentReads || Infinity)
      ) {
        i++;
        continue;
      }
      const acquisition = this.acquireWithStatus(entry);
      if (acquisition.status === "NEVER") {
        queue.splice(i, 1);
        entry.reject(new ResourceUnavailableError(acquisition.reason));
        entry.finish();
        continue;
      }
      if (acquisition.status === "LATER") {
        i += 1;
        continue;
      }
      queue.splice(i, 1);
      this.dispatchEntry(priority, entry, acquisition.release);
      if (--starts === 0) return true;
    }
    return false;
  }

  private acquireWithStatus(entry: QueuedEntry): ResourceAcquireResult {
    const { snapshotRead, resources } = entry.options;
    const owner = typeof snapshotRead === "object" ? snapshotRead : undefined;
    if (!owner && !hasNamedResources(resources)) {
      return { status: "OK", release: NO_RELEASE };
    }
    const result = this.locks.tryAcquireWithStatus(resources, owner);
    if (result.status === "LATER") {
      entry.resourceWaitStarted ??= performance.now();
      this.stopWatchingLocks ??= this.locks.onRelease(() => this.requestPump());
    }
    return result;
  }

  private canAdmitBackground(entry: QueuedEntry, now: number): boolean {
    const parent = entry.lifetime.admission;
    const nested = parent?.active && parent.priority === "background";
    const budget = this.budget(entry.lifetime.policy);
    const limit = Math.min(
      entry.lifetime.policy.maxConcurrentBackground,
      budget.maxBackgroundConcurrency,
      this.active.foreground > 0 ? 1 : Infinity,
    );
    if (!nested && this.active.background >= limit) return false;
    this.refreshCpuWindow(now);
    const spent = this.backgroundCpuMs + this.backgroundReservedMs;
    const ceiling = Math.min(
      entry.lifetime.policy.backgroundCpuBudgetMs ?? Infinity,
      budget.backgroundCpuBudgetMs,
    );
    const ratio = Number.isFinite(ceiling) && ceiling > 0 ? spent / ceiling : 0;
    if (spent < ceiling && this.withinBackgroundWatermark(entry, now, ratio, nested)) return true;
    if ((nested || this.active.background === 0) && isAged(entry, now)) {
      this.backgroundSkippedSteps = 0;
      return true;
    }
    this.scheduleBudgetWake(now);
    return false;
  }

  private withinBackgroundWatermark(
    entry: QueuedEntry,
    now: number,
    ratio: number,
    nested: boolean | undefined,
  ): boolean {
    if (this.active.foreground === 0 || ratio < this.backgroundWatermark) {
      this.backgroundSkippedSteps = 0;
      return true;
    }
    if ((nested || this.active.background === 0) && isAged(entry, now)) {
      this.backgroundSkippedSteps = 0;
      return true;
    }
    if (this.backgroundSkippedSteps >= this.backgroundAnyInterval) {
      this.backgroundSkippedSteps = 0;
      return true;
    }
    this.backgroundSkippedSteps += 1;
    return false;
  }

  private scheduleBudgetWake(now: number): void {
    this.budgetWake ??= setTimeout(
      () => {
        this.budgetWake = undefined;
        this.requestPump();
      },
      Math.max(1, this.cpuWindowStart + CPU_WINDOW_MS - now),
    );
  }

  private refreshCpuWindow(now: number): void {
    if (now - this.cpuWindowStart < CPU_WINDOW_MS) return;
    this.cpuWindowStart = now;
    this.backgroundCpuMs = 0;
  }

  private dispatchEntry(priority: TaskPriority, entry: QueuedEntry, release: () => void): void {
    const parent = entry.lifetime.admission;
    const nested = parent?.active === true && parent.priority === priority;
    if (!nested) this.active[priority] += 1;
    const admission = {
      active: true,
      priority,
      // Snapshot admission alone must allow child operators to acquire named resources.
      locked:
        hasNamedResources(entry.options.resources) || Boolean(parent?.active && parent.locked),
    };
    const readPermit = entry.options.snapshotRead
      ? {
          active: true,
          owner: this,
          snapshot: entry.options.snapshotRead,
          releases: [] as Array<() => void>,
        }
      : entry.lifetime.readPermit;
    if (entry.options.snapshotRead) this.activeReads++;
    const run = () =>
      scope.run({ ...entry.lifetime, admission, readPermit }, () => this.invokeTask(entry));
    executeWithRetry(run, entry.options, entry.lifetime.signal)
      .then(entry.resolve, entry.reject)
      .finally(() => {
        admission.active = false;
        if (entry.options.snapshotRead && readPermit) {
          readPermit.active = false;
          for (const release of readPermit.releases) release();
          readPermit.releases.length = 0;
          this.activeReads--;
        }
        release();
        if (!nested) {
          this.active[priority] -= 1;
          if (priority === "foreground") this.foregroundCompletions += 1;
        }
        entry.finish();
        this.requestPump();
      });
  }

  private invokeTask(entry: QueuedEntry): unknown {
    const signal = entry.lifetime.signal;
    signal.throwIfAborted();
    if (entry.options.onAdmission) {
      const now = performance.now();
      const waitingSince = entry.resourceWaitStarted ?? now;
      entry.options.onAdmission(waitingSince - entry.enqueuedAt, now - waitingSince);
    }
    return this.runCpuSlice(() => entry.run(signal));
  }

  /** Charge an explicitly bounded synchronous slice, including after an I/O continuation. */
  runCpuSlice<T>(run: () => T): T {
    const current = scope.getStore();
    const start = current?.priority === "background" ? readThreadCpu() : undefined;
    try {
      return run();
    } finally {
      if (start) this.backgroundCpuMs += elapsedThreadCpu(start);
    }
  }

  /** All asynchronous plans, including composite children, use this dependency loop. */
  async executePlan<TIn, TOut, TContext>(
    plan: PhysicalExecutionPlan,
    registry: ComputeRegistry<TContext>,
    input: TIn,
    context: TContext,
    options: RuntimeGraphOptions<TContext> = {},
  ): Promise<TOut> {
    const failure = new AbortController();
    const deadline =
      options.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs);
    const signal = combineSignals(
      this.shutdown.signal,
      scope.getStore()?.signal,
      options.signal,
      deadline,
      failure.signal,
    );
    signal.throwIfAborted();
    if (options.diagnostics) options.diagnostics.plan = plan;
    if (!plan.order.length) return input as unknown as TOut;
    const state: GraphState<TContext> = {
      registry,
      input,
      context,
      options,
      signal,
      outputs: new Map([[INPUT_NODE_ID, input]]),
      signatures: options.memo ? new Map([[INPUT_NODE_ID, inputSignature(input)]]) : undefined,
      contextSig: options.memo ? memoContextSignature(context, plan) : "",
    };
    return this.runDependencies(plan, state, failure) as Promise<TOut>;
  }

  private async runDependencies<TContext>(
    plan: PhysicalExecutionPlan,
    state: GraphState<TContext>,
    failure: AbortController,
  ): Promise<unknown> {
    const remaining = new Map(plan.consumerCounts);
    const pending = new Map(plan.dependencies.counts);
    const ranks = computeUpwardRanks(
      plan,
      this.costModel,
      state.options.itemEstimate ?? sizeOfInput(state.input),
    );
    const ready = plan.order.filter((node) => pending.get(node.id) === 0);
    let finish!: () => void;
    const complete = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let inFlight = 0;
    const launch = (node: PhysicalNodePlan) => {
      inFlight += 1;
      this.executeNode(node, state, ranks.get(node.id))
        .then((value) => {
          if (state.signal.aborted) return;
          state.outputs.set(node.id, value);
          recordPeak(state.options.diagnostics, state.outputs.size);
          releaseConsumedInputs(node.incoming, remaining, state.outputs, plan.outputNodeId);
          for (const next of plan.dependencies.followers.get(node.id) ?? []) {
            const count = pending.get(next.id)! - 1;
            pending.set(next.id, count);
            if (count === 0) launch(next);
          }
        })
        .catch((error) => failure.abort(error))
        .finally(() => {
          inFlight -= 1;
          if (inFlight === 0) finish();
        });
    };
    for (const node of ready) launch(node);
    await complete;
    state.signal.throwIfAborted();
    return state.outputs.get(plan.outputNodeId);
  }

  private async executeNode<TContext>(
    node: PhysicalNodePlan,
    state: GraphState<TContext>,
    upwardRankMs: number | undefined,
  ): Promise<unknown> {
    const { memo, diagnostics } = state.options;
    const inputs = gatherNodeInputs(node.incoming, state.outputs, state.input);
    if (memo && state.signatures) {
      return this.executeMemoNode(node, state, inputs, upwardRankMs, memo, state.signatures);
    }
    const value = await this.runNode(node, state, inputs, upwardRankMs, state.signal);
    if (diagnostics) diagnostics.executedNodes += 1;
    return value;
  }

  private async executeMemoNode<TContext>(
    node: PhysicalNodePlan,
    state: GraphState<TContext>,
    inputs: Record<string, unknown>,
    upwardRankMs: number | undefined,
    memo: ComputeMemoCache,
    signatures: Map<string, string>,
  ): Promise<unknown> {
    const { diagnostics } = state.options;
    const cache = prepareNodeMemo(
      node,
      state.registry,
      signatures,
      state.contextSig,
      state.context,
    );
    const hit = cache.cacheable ? memo.get(cache.signature) : undefined;
    if (hit?.found) {
      if (diagnostics) diagnostics.cacheHits += 1;
      return hit.value;
    }
    const run = (signal: AbortSignal) =>
      this.runNode(node, state, inputs, upwardRankMs, signal, cache.cacheable);
    const result =
      cache.cacheable && mayCoalesce(node, state.options)
        ? await this.coalescer.coalesce(
            (state.options.priority ?? "foreground") + ":" + cache.signature,
            () => run(this.shutdown.signal),
          )
        : { value: await run(state.signal), coalesced: false };
    state.signal.throwIfAborted();
    if (cache.cacheable && !memo.set(cache.signature, result.value)) cache.taint();
    recordMemoResult(diagnostics, result.coalesced, cache.cacheable);
    return result.value;
  }

  private runNode<TContext>(
    node: PhysicalNodePlan,
    state: GraphState<TContext>,
    inputs: Record<string, unknown>,
    upwardRankMs: number | undefined,
    signal: AbortSignal,
    cacheable = false,
  ): Promise<unknown> {
    if (node.subgraphPlan) {
      const { priority, memo, invokeNodeAsync } = state.options;
      return this.executePlan(
        node.subgraphPlan,
        state.registry,
        unwrapDefaultPayload(inputs),
        state.context,
        {
          signal,
          priority,
          memo: cacheable ? memo : undefined,
          invokeNodeAsync,
        },
      );
    }
    const { resources, effect } = node.capabilities;
    const metrics = state.options.diagnostics?.runtime;
    return this.runTask(
      (activeSignal) => this.dispatchCompute(node, state, inputs, activeSignal, cacheable),
      {
        priority: state.options.priority,
        signal,
        resources,
        effect,
        upwardRankMs,
        onAdmission:
          metrics &&
          ((queueMs, resourceWaitMs) => {
            metrics.queueMs += queueMs;
            metrics.resourceWaitMs += resourceWaitMs;
          }),
      },
    );
  }

  private dispatchCompute<TContext>(
    node: PhysicalNodePlan,
    state: GraphState<TContext>,
    inputs: Record<string, unknown>,
    signal: AbortSignal,
    cacheable: boolean,
  ): unknown {
    const op = state.options.invokeNodeAsync ?? invokeNodeAsync;
    const local = () =>
      op(node, state.registry, inputs, state.context, state.options.memo, cacheable);
    const metrics = state.options.diagnostics?.runtime;
    const cpu = node.capabilities.resources.execution === "cpu" && node.kind === "operator";
    const itemCount = cpu ? (state.options.itemEstimate ?? sizeOfInput(inputs)) : 0;
    const placement = cpu ? this.selectPlacement(node, state, inputs, itemCount) : undefined;
    if (placement) return this.runWorker(node, placement, signal, itemCount, metrics);
    const maySuspend = node.capabilities.resources.execution === "async_io";
    return this.runInline(node.op, local, cpu ? itemCount : undefined, metrics, maySuspend || cpu);
  }

  private runInline(
    op: string,
    run: () => unknown,
    itemCount?: number,
    metrics?: ComputeExecutionDiagnostics["runtime"],
    measureWait = false,
  ): unknown {
    const sampleCpu = itemCount !== undefined || metrics !== undefined;
    if (!sampleCpu && !measureWait) return run();
    const wallStart = performance.now();
    const start = sampleCpu ? readThreadCpu() : undefined;
    const value = run();
    const cpuMs = start ? Math.min(elapsedThreadCpu(start), performance.now() - wallStart) : 0;
    if (start && itemCount !== undefined) this.costModel.observe(op, { cpuMs, itemCount });
    if (metrics) metrics.inlineCpuMs += cpuMs;
    if (!value || typeof (value as PromiseLike<unknown>).then !== "function") return value;
    // Interruption wait is its own sample: it informs critical-path ranks without
    // ever being billed as CPU for the same operator.
    const suspendStart = performance.now();
    return Promise.resolve(value).finally(() => {
      const waitMs = performance.now() - suspendStart;
      this.costModel.observeWait(op, waitMs);
      if (metrics) {
        metrics.asyncWallMs += waitMs;
        metrics.ioWaitMs += waitMs;
      }
    });
  }

  private selectPlacement<TContext>(
    node: PhysicalNodePlan,
    state: GraphState<TContext>,
    inputs: Record<string, unknown>,
    itemCount: number,
  ) {
    const current = scope.getStore()!;
    const policy = current.policy;
    const budget = this.budget(policy);
    const { rawWorkers, preferOffload } = resolveWorkerPlacementBudget(
      policy,
      budget,
      current.priority === "background",
    );
    const limit = Math.min(
      policy.maxWorkers || Infinity,
      Math.floor(rawWorkers / (policy.hostPartitions ?? 1)),
    );
    const prefetch = this.pipelinePrefetchAllowance(limit);
    if (this.domain.activeLoad >= limit + prefetch || current.admission?.locked) return;
    if (!this.exceedsOffloadFloor(node.op, node.capabilities.costHint, itemCount)) return;
    const fn = state.registry.get(node.op);
    const candidates = this.domain
      .leaves()
      .filter(
        (worker) =>
          worker.activeLoad < worker.capacity + prefetch && worker.supportsOperator?.(node.op, fn),
      );
    if (candidates.length === 0 || state.options.invokeNodeAsync) return;
    const transferables = extractWorkerTransferables(inputs.default);
    const request: WorkerTaskRequest = transferables?.length
      ? { op: node.op, inputs, context: state.context, params: node.params, transferables }
      : { op: node.op, inputs, context: state.context, params: node.params };
    const payloadBytes = estimateWorkerPayloadBytes(request);
    if (payloadBytes === undefined) return;
    const decision = evaluatePlacementCost({
      node,
      costModel: this.costModel,
      itemCount,
      payloadBytes,
      minOffloadCpuMs: policy.minOffloadCpuMs,
      objective: policy.objective,
      localQueueDepth: this.effectiveLocalQueueDepth(policy, current.priority === "background"),
      candidates,
      preferOffload,
    });
    const target = candidates.find((candidate) => candidate.id === decision.targetId);
    return target ? { target, request, payloadBytes } : undefined;
  }

  private async runWorker(
    node: PhysicalNodePlan,
    placement: { target: RuntimeWorker; request: WorkerTaskRequest; payloadBytes: number },
    signal: AbortSignal,
    itemCount: number,
    metrics?: ComputeExecutionDiagnostics["runtime"],
  ): Promise<unknown> {
    const background = scope.getStore()?.priority === "background";
    const reserved = background
      ? this.costModel.estimate(node.op, node.capabilities.costHint, itemCount).cpuMs
      : 0;
    this.backgroundReservedMs += reserved;
    try {
      const result = await placement.target.execute(placement.request, signal);
      if (background) this.backgroundCpuMs += result.cpuMs;
      this.costModel.observe(node.op, {
        cpuMs: result.cpuMs,
        itemCount,
        serializedBytes: placement.payloadBytes,
        communicationMs: result.ipcMs,
      });
      if (metrics) {
        metrics.workerNodes += 1;
        metrics.workerCpuMs += result.cpuMs;
        metrics.workerQueueMs += result.queueMs ?? 0;
        metrics.communicationMs += result.ipcMs;
      }
      return result.value;
    } finally {
      this.backgroundReservedMs -= reserved;
    }
  }

  async close(): Promise<void> {
    this.shutdown.abort(new Error("Scheduler is closed"));
    if (this.budgetWake) clearTimeout(this.budgetWake);
    this.requestPump();
    await this.domain.close();
    await this.inFlightLatch.waitForZero();
    this.stopWatchingLocks?.();
    for (const governor of this.governors.values()) governor.close();
  }
}

function mayCoalesce<TContext>(
  node: PhysicalNodePlan,
  options: RuntimeGraphOptions<TContext>,
): boolean {
  return (
    node.capabilities.effect === "pure" &&
    !hasNamedResources(node.capabilities.resources) &&
    !node.subgraphPlan &&
    !options.signal &&
    options.timeoutMs === undefined &&
    !scope.getStore()?.signal
  );
}

function recordMemoResult(
  diagnostics: ComputeExecutionDiagnostics | undefined,
  coalesced: boolean,
  cacheable: boolean,
): void {
  if (!diagnostics) return;
  if (coalesced) {
    if (diagnostics.runtime) diagnostics.runtime.coalescedNodes += 1;
    return;
  }
  diagnostics.executedNodes += 1;
  if (!cacheable) diagnostics.cacheSkips += 1;
}

function recordPeak(diagnostics: ComputeExecutionDiagnostics | undefined, size: number): void {
  if (diagnostics) diagnostics.peakLiveOutputs = Math.max(diagnostics.peakLiveOutputs, size);
}

function combineSignals(...signals: Array<AbortSignal | undefined>): AbortSignal {
  const present = signals.filter((signal) => signal !== undefined);
  return present.length === 1 ? present[0]! : AbortSignal.any(present);
}

function holdsNamedResources(parent: RuntimeScope | undefined): boolean {
  return parent?.admission?.active === true && parent.admission.locked;
}

function isAged(entry: QueuedEntry, now: number): boolean {
  return now - entry.enqueuedAt >= entry.lifetime.policy.starvationMaxWaitMs;
}

function compareReady(a: QueuedEntry, b: QueuedEntry, now: number): number {
  if (a.lifetime.priority === "background" && (isAged(a, now) || isAged(b, now))) {
    return a.enqueuedAt - b.enqueuedAt;
  }
  return (b.options.upwardRankMs ?? 0) - (a.options.upwardRankMs ?? 0);
}

function resolveWorkerPlacementBudget(
  policy: RuntimePolicy,
  budget: AdaptiveDispatchBudget,
  isBackground: boolean,
): { rawWorkers: number; preferOffload: boolean } {
  // On multi-core hosts under foreground throughput mode, main-thread ELU can
  // reach "heavy" while the worker core is still idle. Keep pipeline offload alive.
  if (
    !isBackground &&
    policy.objective === "throughput" &&
    !budget.thermalThrottled &&
    budget.loadState === "heavy" &&
    (budget.hostCpuUtilization ?? 0) < 0.95 &&
    availableHostCores() > 1
  ) {
    const rawWorkers =
      budget.recommendedWorkers > 0
        ? budget.recommendedWorkers
        : Math.max(1, availableHostCores() - 1);
    return { rawWorkers, preferOffload: budget.preferWorkerOffload || rawWorkers > 0 };
  }
  return { rawWorkers: budget.recommendedWorkers, preferOffload: budget.preferWorkerOffload };
}

function readyCpuCount(queues: Record<TaskPriority, QueuedEntry[]>): number {
  return Object.values(queues)
    .flat()
    .filter((entry) => entry.options.resources?.execution === "cpu").length;
}

function sizeOfInput(input: unknown): number {
  if (Array.isArray(input) || typeof input === "string") return input.length;
  if (!input || typeof input !== "object") return 1;
  let size = 1;
  for (const value of Object.values(input)) {
    if (Array.isArray(value)) size = Math.max(size, value.length);
  }
  return size;
}

function readThreadCpu(): NodeJS.CpuUsage | undefined {
  try {
    return process.threadCpuUsage?.();
  } catch {
    return undefined;
  }
}

function elapsedThreadCpu(start: NodeJS.CpuUsage): number {
  const used = readThreadCpu();
  return used ? Math.max(0, (used.user - start.user + used.system - start.system) / 1000) : 0;
}

async function executeWithRetry(
  run: () => unknown,
  options: ScheduledTaskOptions,
  signal: AbortSignal,
): Promise<unknown> {
  const allowed = options.effect === "pure" || options.effect === "read" || options.idempotentWrite;
  const attempts = allowed ? Math.max(1, options.retryPolicy?.maxAttempts ?? 1) : 1;
  for (let attempt = 1; ; attempt += 1) {
    signal.throwIfAborted();
    try {
      const value = await run();
      signal.throwIfAborted();
      return value;
    } catch (error) {
      if (attempt >= attempts || signal.aborted) throw error;
      if (options.retryPolicy?.delayMs)
        await delay(options.retryPolicy.delayMs, undefined, { signal });
    }
  }
}

export function withSyncResources<T>(resources: ComputeResourceProfile, run: () => T): T {
  const parent = scope.getStore();
  if (holdsNamedResources(parent)) {
    throw new Error("A resource-holding task cannot acquire resources in a nested task");
  }
  const locks = parent?.scheduler?.locks ?? sharedLocks;
  const release = locks.tryAcquire(resources);
  if (!release) throw new Error("Synchronous compute resource is busy");
  const admission = { active: true, locked: true };
  const finish = () => {
    admission.active = false;
    release();
  };
  let asynchronous = false;
  try {
    const value = scope.run({ ...parent, policy: parent?.policy ?? defaults, admission }, run);
    asynchronous = Boolean(
      value && typeof (value as unknown as PromiseLike<unknown>).then === "function",
    );
    if (asynchronous) void Promise.resolve(value).then(finish, finish);
    return value;
  } finally {
    if (!asynchronous) finish();
  }
}

let sharedScheduler: UnifiedRuntimeScheduler | undefined;

export function getSharedRuntimeScheduler(): UnifiedRuntimeScheduler {
  sharedScheduler ??= new UnifiedRuntimeScheduler();
  return sharedScheduler;
}

export function getRuntimeScheduler(): UnifiedRuntimeScheduler {
  return scope.getStore()?.scheduler ?? getSharedRuntimeScheduler();
}
