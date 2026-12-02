import type { SchedulingObjective } from "../../scheduler/config/capability-config.ts";
import type { ComputeCostHint } from "../compute-contracts.ts";
import type { PhysicalExecutionPlan, PhysicalNodePlan } from "../compute-planner.ts";

export interface OpCostStats {
  invocations: number;
  emaCpuMs: number;
  emaSerializedBytes: number;
  emaCommunicationMs: number;
}

export interface NodeCostEstimate {
  readonly cpuMs: number;
  readonly waitMs: number;
  readonly transferMs: number;
  readonly totalMs: number;
}

export interface WorkerPlacementTarget {
  readonly id: string;
  readonly kind: "inline" | "worker_thread" | "domain" | "external";
  readonly capacity: number;
  readonly activeLoad: number;
  estimatedQueueWaitMs(payloadBytes: number): number;
}

export interface PlacementDecision {
  readonly targetId: string;
  readonly offload: boolean;
  readonly localEftMs: number;
  readonly targetEftMs: number;
  readonly reason: string;
}

const DEFAULT_BASE_MS = 0.08;
const DEFAULT_PER_ITEM_US = 2.0;
const WORKER_SWITCH_OVERHEAD_MS = 0.35;
const IPC_BYTES_PER_MS = 32_768;

/**
 * Rolling ring-buffer median estimator (inspired by DeepInfer SamplerRuntimeEstimator).
 * Ignores isolated GC/I/O spikes once at least minSamples observations are recorded.
 */
export class SlidingMedianEstimator {
  private readonly samples: number[];
  private readonly windowSize: number;
  private readonly minSamples: number;
  private count = 0;
  private next = 0;
  private median: number | undefined;

  constructor(windowSize = 15, minSamples = 3) {
    this.windowSize = Math.max(1, windowSize);
    this.minSamples = Math.max(1, Math.min(this.windowSize, minSamples));
    this.samples = new Array<number>(this.windowSize).fill(0);
  }

  get sampleCount(): number {
    return this.count;
  }

  update(value: number): void {
    const clamped = Number.isFinite(value) ? Math.max(0, value) : 0;
    this.samples[this.next] = clamped;
    this.next = (this.next + 1) % this.windowSize;
    this.count = Math.min(this.count + 1, this.windowSize);
    if (this.count >= this.minSamples) {
      this.median = computeMedian(this.samples.slice(0, this.count));
    }
  }

  get(): number | undefined {
    return this.count >= this.minSamples ? this.median : undefined;
  }
}

/**
 * Two-level robust residual-slope estimator (inspired by DeepInfer ForwardRuntimeEstimator).
 * Computes a median per bucket size over a bounded history, then takes the median across
 * qualified buckets so isolated anomalies cannot distort linear item-scaling estimates.
 */
export class ResidualSlopeEstimator {
  private readonly maxSamples: number;
  private readonly minBucketSamples: number;
  private readonly window: Array<{ readonly bucket: number; readonly residual: number }> = [];
  private readonly buckets = new Map<number, number[]>();
  private cachedSlope = 0;

  constructor(maxSamples = 64, minBucketSamples = 3) {
    this.maxSamples = Math.max(4, maxSamples);
    this.minBucketSamples = Math.max(1, minBucketSamples);
  }

  update(bucket: number, normalizedResidual: number): void {
    if (!Number.isFinite(normalizedResidual)) return;
    if (this.window.length >= this.maxSamples) {
      const oldest = this.window.shift()!;
      const entries = this.buckets.get(oldest.bucket);
      if (entries) {
        entries.shift();
        if (entries.length === 0) this.buckets.delete(oldest.bucket);
      }
    }
    this.window.push({ bucket, residual: normalizedResidual });
    let entries = this.buckets.get(bucket);
    if (!entries) {
      entries = [];
      this.buckets.set(bucket, entries);
    }
    entries.push(normalizedResidual);
    this.recompute();
  }

  get(): number {
    return this.cachedSlope;
  }

  private recompute(): void {
    const bucketMedians: number[] = [];
    for (const entries of this.buckets.values()) {
      if (entries.length >= this.minBucketSamples) {
        bucketMedians.push(computeMedian(entries));
      }
    }
    this.cachedSlope = bucketMedians.length > 0 ? Math.max(0, computeMedian(bucketMedians)) : 0;
  }
}

function computeMedian(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) * 0.5 : sorted[mid]!;
}

/** Calibrated per-operator cost model combining static ComputeCostHint with rolling EMA + robust median telemetry. */
export class ComputeCostModel {
  private readonly stats = new Map<string, OpCostStats>();
  private readonly bySize = new Map<string, OpCostStats>();
  private readonly cpuMedians = new Map<string, SlidingMedianEstimator>();
  private readonly bySizeCpuMedians = new Map<string, SlidingMedianEstimator>();
  private readonly waitMedians = new Map<string, SlidingMedianEstimator>();
  private readonly slopeEstimators = new Map<string, ResidualSlopeEstimator>();
  /** Observed interruption/I/O wait per operator, kept out of the CPU samples. */
  private readonly waits = new Map<string, number>();
  private readonly alpha: number;

  constructor(alpha = 0.25) {
    this.alpha = Math.max(0.05, Math.min(0.9, alpha));
  }

  observe(op: string, sample: CostSample): void {
    const cpu = Math.max(0, sample.cpuMs);
    this.update(this.stats, op, sample);
    this.recordMedian(this.cpuMedians, op, cpu);
    if (sample.itemCount !== undefined) {
      const bucketKey = sizeKey(op, sample.itemCount);
      this.update(this.bySize, bucketKey, sample);
      this.recordMedian(this.bySizeCpuMedians, bucketKey, cpu);
      const bucket = Math.max(1, sample.itemCount);
      let slopes = this.slopeEstimators.get(op);
      if (!slopes) {
        slopes = new ResidualSlopeEstimator();
        this.slopeEstimators.set(op, slopes);
      }
      slopes.update(Math.floor(Math.log2(bucket)), (cpu - DEFAULT_BASE_MS) / bucket);
    }
  }

  /**
   * Record the wall time an operator spent suspended (I/O, timers, provider calls).
   * It is a separate sample so an I/O-bound operator never rewrites its CPU estimate.
   */
  observeWait(op: string, waitMs: number): void {
    const wait = Math.max(0, waitMs);
    const previous = this.waits.get(op);
    const a = this.alpha;
    this.waits.set(op, previous === undefined ? wait : (1 - a) * previous + a * wait);
    this.recordMedian(this.waitMedians, op, wait);
  }

  /** Clears stale timeout spikes after a successful recovery probe so healthy latency takes effect immediately. */
  resetWaitHistory(op: string, observedMs: number): void {
    const wait = Math.max(0, observedMs);
    this.waitMedians.delete(op);
    this.waits.set(op, wait);
    this.recordMedian(this.waitMedians, op, wait);
  }

  private recordMedian(
    store: Map<string, SlidingMedianEstimator>,
    key: string,
    value: number,
  ): void {
    let estimator = store.get(key);
    if (!estimator) {
      estimator = new SlidingMedianEstimator();
      store.set(key, estimator);
    }
    estimator.update(value);
  }

  private update(stats: Map<string, OpCostStats>, key: string, sample: CostSample): void {
    const cpu = Math.max(0, sample.cpuMs);
    const prev = stats.get(key);
    const bytes = sample.serializedBytes ?? prev?.emaSerializedBytes ?? 0;
    const communication = sample.communicationMs ?? prev?.emaCommunicationMs ?? 0;
    if (!prev) {
      stats.set(key, {
        invocations: 1,
        emaCpuMs: cpu,
        emaSerializedBytes: bytes,
        emaCommunicationMs: communication,
      });
      return;
    }
    const a = this.alpha;
    prev.invocations += 1;
    prev.emaCpuMs = (1 - a) * prev.emaCpuMs + a * cpu;
    prev.emaSerializedBytes = (1 - a) * prev.emaSerializedBytes + a * bytes;
    prev.emaCommunicationMs = (1 - a) * prev.emaCommunicationMs + a * communication;
  }

  getStats(op: string): OpCostStats | undefined {
    const found = this.stats.get(op);
    return found ? { ...found } : undefined;
  }

  estimateStageMs(op: string, fallbackMs: number, itemCount = 16): number {
    const sizeBucketMedian = this.bySizeCpuMedians.get(sizeKey(op, itemCount))?.get();
    const cpu = sizeBucketMedian ?? this.cpuMedians.get(op)?.get() ?? this.stats.get(op)?.emaCpuMs;
    const wait = this.waitMedians.get(op)?.get() ?? this.waits.get(op);
    if (cpu === undefined && wait === undefined) return Math.max(0, fallbackMs);
    return Math.max(0, (cpu ?? 0) + (wait ?? 0));
  }

  estimate(op: string, hint: ComputeCostHint | undefined, itemCount = 16): NodeCostEstimate {
    const bucketKey = sizeKey(op, itemCount);
    const measured = this.resolveMeasuredStats(op, bucketKey, hint);
    const cpuMs =
      this.resolveRobustCpu(op, bucketKey, hint) ??
      (measured ? measured.emaCpuMs : this.estimateHintCpu(op, hint, itemCount));
    const waitMs = this.resolveWaitMs(op);
    const transferMs = measured ? measured.emaSerializedBytes / IPC_BYTES_PER_MS : 0;
    return { cpuMs, waitMs, transferMs, totalMs: cpuMs + waitMs };
  }

  private resolveMeasuredStats(
    op: string,
    bucketKey: string,
    hint: ComputeCostHint | undefined,
  ): OpCostStats | undefined {
    const sized = this.bySize.get(bucketKey);
    if (sized) return sized;
    return hint ? undefined : this.stats.get(op);
  }

  private resolveRobustCpu(
    op: string,
    bucketKey: string,
    hint: ComputeCostHint | undefined,
  ): number | undefined {
    const sized = this.bySizeCpuMedians.get(bucketKey)?.get();
    if (sized !== undefined) return sized;
    if (hint) return undefined;
    return this.cpuMedians.get(op)?.get();
  }

  private estimateHintCpu(
    op: string,
    hint: ComputeCostHint | undefined,
    itemCount: number,
  ): number {
    const baseMs = hint?.baseMs ?? DEFAULT_BASE_MS;
    const perItemUs = hint?.perItemUs ?? DEFAULT_PER_ITEM_US;
    const linearMs = (perItemUs * itemCount) / 1000;
    if (hint?.perItemUs !== undefined) return baseMs + linearMs;
    const slope = this.slopeEstimators.get(op)?.get() ?? 0;
    return baseMs + Math.max(linearMs, slope * Math.max(1, itemCount));
  }

  private resolveWaitMs(op: string): number {
    return this.waitMedians.get(op)?.get() ?? this.waits.get(op) ?? 0;
  }
}

interface CostSample {
  readonly cpuMs: number;
  readonly serializedBytes?: number;
  readonly communicationMs?: number;
  readonly itemCount?: number;
}

function sizeKey(op: string, items: number): string {
  return op + ":" + Math.floor(Math.log2(Math.max(1, items)));
}

/** HEFT upward critical-path rank (rank_u) across a compiled PhysicalExecutionPlan. */
export function computeUpwardRanks(
  plan: PhysicalExecutionPlan,
  costModel: ComputeCostModel,
  itemCount = 16,
): Map<string, number> {
  const ranks = new Map<string, number>();
  for (let i = plan.order.length - 1; i >= 0; i -= 1) {
    const node = plan.order[i]!;
    const est = costModel.estimate(node.op, node.capabilities.costHint, itemCount);
    const children = plan.dependencies.followers.get(node.id) ?? [];
    let maxChild = 0;
    for (const child of children) {
      maxChild = Math.max(maxChild, ranks.get(child.id) ?? 0);
    }
    ranks.set(node.id, est.totalMs + maxChild);
  }
  return ranks;
}

/**
 * Evaluate whether executing a pure node locally or offloading to a worker improves the chosen objective.
 * Refuses worker offload for microsecond operators or non-pure/unparallelizable operations.
 */
export function evaluatePlacementCost(options: {
  readonly node: PhysicalNodePlan;
  readonly costModel: ComputeCostModel;
  readonly itemCount: number;
  readonly payloadBytes: number;
  readonly minOffloadCpuMs: number;
  readonly objective: SchedulingObjective;
  readonly localQueueDepth: number;
  readonly candidates: readonly WorkerPlacementTarget[];
  readonly preferOffload: boolean;
}): PlacementDecision {
  const est = options.costModel.estimate(
    options.node.op,
    options.node.capabilities.costHint,
    options.itemCount,
  );
  const localEftMs = (1 + options.localQueueDepth) * est.cpuMs + est.waitMs;
  const eligible =
    options.preferOffload &&
    options.node.capabilities.effect === "pure" &&
    options.node.capabilities.parallelSafe &&
    options.node.capabilities.resources.execution !== "async_io" &&
    est.cpuMs >= options.minOffloadCpuMs &&
    options.candidates.length > 0;

  if (!eligible) {
    return {
      targetId: "inline",
      offload: false,
      localEftMs,
      targetEftMs: localEftMs,
      reason:
        est.cpuMs < options.minOffloadCpuMs ? "below_min_offload_cpu_threshold" : "local_affinity",
    };
  }

  let bestTarget: WorkerPlacementTarget | undefined;
  let bestEft = Number.POSITIVE_INFINITY;
  const transferMs = estimateTransferMs(
    options.costModel.getStats(options.node.op),
    options.payloadBytes,
  );
  for (const worker of options.candidates) {
    if (worker.kind === "inline") continue;
    const queueMs = worker.estimatedQueueWaitMs(options.payloadBytes);
    const eft = queueMs + transferMs + est.cpuMs;
    if (eft < bestEft) {
      bestEft = eft;
      bestTarget = worker;
    }
  }

  const thresholdFactor = options.objective === "throughput" ? 1.05 : 0.92;
  if (bestTarget && bestEft < localEftMs * thresholdFactor) {
    return {
      targetId: bestTarget.id,
      offload: true,
      localEftMs,
      targetEftMs: bestEft,
      reason: "worker_eft_advantage",
    };
  }
  return {
    targetId: "inline",
    offload: false,
    localEftMs,
    targetEftMs: bestEft,
    reason: "local_eft_faster",
  };
}

function estimateTransferMs(stats: OpCostStats | undefined, bytes: number): number {
  const measured = stats?.emaSerializedBytes
    ? (stats.emaCommunicationMs * bytes) / stats.emaSerializedBytes
    : 0;
  return Math.max(measured, bytes / IPC_BYTES_PER_MS + WORKER_SWITCH_OVERHEAD_MS);
}
