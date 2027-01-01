import { DatabaseSync } from "node:sqlite";
import {
  CreditBackpressureGate,
  type CreditBackpressureSnapshot,
} from "../../compute/runtime/backpressure.ts";

export interface HttpBackpressureOptions {
  readonly softGlobalPending?: number;
  readonly softNamespacePending?: number;
  /** Optional hard reject watermark (0 disables 429 rejections). */
  readonly hardGlobalPending?: number;
  /** RED early-429 onset fraction of hardGlobalPending (default 0.5). */
  readonly earlyRejectRatio?: number;
  /** Injectable RNG for deterministic RED tests (default Math.random). */
  readonly random?: () => number;
  readonly acquireTimeoutMs?: number;
  readonly initialBurst?: number;
  readonly maxCredits?: number;
}

export type CongestionLevel = "none" | "soft" | "red";

export type BeforeAddDecision =
  | {
      readonly action: "reject";
      readonly retryAfterSeconds: number;
      readonly congestion: CongestionLevel;
      readonly early?: boolean;
    }
  | {
      readonly action: "allow";
      readonly backpressure: boolean;
      readonly congestion: CongestionLevel;
      readonly waitedMs: number;
    };

export interface HttpBackpressureSnapshot extends CreditBackpressureSnapshot {
  readonly softGlobalPending: number;
  readonly softNamespacePending: number;
  readonly hardGlobalPending: number;
  readonly earlyRejectRatio: number;
  readonly softHits: number;
  readonly earlyRejectedCount: number;
  readonly rejectedCount: number;
  readonly egressDocsPerSec: number;
}

const EGRESS_WINDOW_MS = 60_000;
const DEFAULT_SOFT_PENDING = 200;
const DEFAULT_EARLY_REJECT_RATIO = 0.5;
const DEFAULT_ACQUIRE_TIMEOUT_MS = 2_000;
const DEFAULT_SWEEP_INTERVAL_MS = 30_000;

function shouldRejectRed(
  globalPending: number,
  hardGlobalPending: number,
  earlyRejectRatio: number,
  random: () => number,
): "none" | "early" | "hard" {
  if (hardGlobalPending <= 0) return "none";
  if (globalPending >= hardGlobalPending) return "hard";
  const earlyStart = Math.floor(hardGlobalPending * earlyRejectRatio);
  if (globalPending < earlyStart || earlyStart >= hardGlobalPending) return "none";
  const probability = (globalPending - earlyStart) / (hardGlobalPending - earlyStart);
  return random() < probability ? "early" : "none";
}

/** Dual-layer watermark + credit-based backpressure controller with RED early 429 for HTTP /add. */
export class HttpBackpressureController {
  private readonly gate: CreditBackpressureGate;
  private readonly softGlobalPending: number;
  private readonly softNamespacePending: number;
  private readonly hardGlobalPending: number;
  private readonly earlyRejectRatio: number;
  private readonly random: () => number;
  private readonly acquireTimeoutMs: number;
  private softHits = 0;
  private earlyRejectedCount = 0;
  private rejectedCount = 0;
  private readonly egressLog: Array<{ at: number; count: number }> = [];

  constructor(options: HttpBackpressureOptions = {}) {
    this.softGlobalPending = Math.max(
      0,
      Math.floor(options.softGlobalPending ?? DEFAULT_SOFT_PENDING),
    );
    this.softNamespacePending = Math.max(
      0,
      Math.floor(options.softNamespacePending ?? options.softGlobalPending ?? DEFAULT_SOFT_PENDING),
    );
    this.hardGlobalPending = Math.max(0, Math.floor(options.hardGlobalPending ?? 0));
    const ratio = options.earlyRejectRatio ?? DEFAULT_EARLY_REJECT_RATIO;
    this.earlyRejectRatio = Number.isFinite(ratio) ? Math.min(1, Math.max(0.01, ratio)) : 0.5;
    this.random = options.random ?? Math.random;
    this.acquireTimeoutMs = Math.max(
      0,
      Math.floor(options.acquireTimeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS),
    );
    this.gate = new CreditBackpressureGate({
      initialBurst: options.initialBurst ?? 20,
      maxCredits: options.maxCredits ?? 64,
    });
  }

  async beforeAdd(params: {
    globalPending: number;
    namespacePending: number;
    messageCount: number;
    signal?: AbortSignal;
  }): Promise<BeforeAddDecision> {
    const red = shouldRejectRed(
      params.globalPending,
      this.hardGlobalPending,
      this.earlyRejectRatio,
      this.random,
    );
    if (red !== "none") {
      this.rejectedCount += 1;
      if (red === "early") this.earlyRejectedCount += 1;
      return {
        action: "reject",
        retryAfterSeconds: 5,
        congestion: "red",
        ...(red === "early" ? { early: true } : {}),
      };
    }
    const inRedZone =
      this.hardGlobalPending > 0 &&
      params.globalPending >= Math.floor(this.hardGlobalPending * this.earlyRejectRatio);
    const overSoftGlobal =
      this.softGlobalPending > 0 && params.globalPending >= this.softGlobalPending;
    const overSoftNs =
      this.softNamespacePending > 0 && params.namespacePending >= this.softNamespacePending;
    if (!overSoftGlobal && !overSoftNs) {
      return {
        action: "allow",
        backpressure: false,
        congestion: inRedZone ? "red" : "none",
        waitedMs: 0,
      };
    }
    this.softHits += 1;
    const result = await this.gate.acquire(
      params.messageCount,
      this.acquireTimeoutMs,
      params.signal,
    );
    return {
      action: "allow",
      backpressure: !result.acquired,
      congestion: inRedZone ? "red" : "soft",
      waitedMs: result.waitedMs,
    };
  }

  recordEgress(count: number, nowMs = Date.now()): void {
    const amount = Math.floor(count);
    if (amount <= 0) return;
    this.gate.release(amount);
    this.egressLog.push({ at: nowMs, count: amount });
    this.pruneEgress(nowMs);
  }

  private pruneEgress(nowMs: number): void {
    const cutoff = nowMs - EGRESS_WINDOW_MS;
    while (this.egressLog.length > 0 && this.egressLog[0]!.at < cutoff) {
      this.egressLog.shift();
    }
  }

  snapshot(nowMs = Date.now()): HttpBackpressureSnapshot {
    this.pruneEgress(nowMs);
    const total = this.egressLog.reduce((sum, entry) => sum + entry.count, 0);
    return {
      ...this.gate.snapshot(),
      softGlobalPending: this.softGlobalPending,
      softNamespacePending: this.softNamespacePending,
      hardGlobalPending: this.hardGlobalPending,
      earlyRejectRatio: this.earlyRejectRatio,
      softHits: this.softHits,
      earlyRejectedCount: this.earlyRejectedCount,
      rejectedCount: this.rejectedCount,
      egressDocsPerSec: Number((total / (EGRESS_WINDOW_MS / 1000)).toFixed(2)),
    };
  }
}

export interface SweeperSnapshot {
  readonly intervalMs: number;
  readonly paused: boolean;
  readonly sweeps: number;
  readonly drainedNamespaces: number;
  readonly lastPendingNamespaces: number;
  readonly pendingTotalDocs: number;
  readonly lastSweepAt: string | null;
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1").get(name),
  );
}

function queryPendingNamespaces(
  databasePath: string,
  indexId: string,
): Array<{ namespace: string; pending: number }> {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(databasePath, { readOnly: true });
    const hasProgressive = hasTable(db, "nmg_progressive_vectors_hot");
    const missingProgressive = hasProgressive
      ? "AND NOT EXISTS (SELECT 1 FROM nmg_progressive_vectors_hot p WHERE p.namespace = m.namespace AND p.model = ? AND p.id = m.id)"
      : "";
    const sql = `SELECT m.namespace AS namespace, count(*) AS pending
      FROM nmg_memories m
      WHERE m.status <> 'deleted' AND m.storage_state = '' AND m.has_forget = 0
        AND NOT EXISTS (
          SELECT 1 FROM nmg_memory_vectors v
          WHERE v.namespace = m.namespace AND v.model = ? AND v.id = m.id
        )
        ${missingProgressive}
      GROUP BY m.namespace
      LIMIT 512`;
    const params = hasProgressive ? [indexId, indexId] : [indexId];
    const rows = db.prepare(sql).all(...params) as Array<{ namespace: string; pending: number }>;
    return rows.map((row) => ({ namespace: String(row.namespace), pending: Number(row.pending) }));
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

/** Fair cross-namespace background sweeper that drains leftover pending vectors before /search hits them. */
export class CrossNamespaceBackfillSweeper {
  private readonly databasePath: string;
  private readonly indexId: string;
  private readonly intervalMs: number;
  private readonly drainNamespace: (namespace: string) => Promise<void>;
  private readonly lastServedAt = new Map<string, number>();
  private timer?: ReturnType<typeof setInterval>;
  private readonly draining = new Set<string>();
  private paused = false;
  private closed = false;
  private sweeps = 0;
  private drainedNamespaces = 0;
  private lastPendingNamespaces = 0;
  private pendingTotalDocs = 0;
  private lastSweepAt: string | null = null;

  constructor(options: {
    databasePath: string;
    indexId: string;
    intervalMs?: number;
    drainNamespace: (namespace: string) => Promise<void>;
  }) {
    this.databasePath = options.databasePath;
    this.indexId = options.indexId;
    this.intervalMs = Math.max(0, Math.floor(options.intervalMs ?? DEFAULT_SWEEP_INTERVAL_MS));
    this.drainNamespace = options.drainNamespace;
    if (this.intervalMs > 0) {
      this.timer = setInterval(() => {
        void this.sweepOnce().catch((error) => {
          process.stderr.write(`[nmg:backfill] sweep failed: ${String(error)}\n`);
        });
      }, this.intervalMs);
      this.timer.unref?.();
    }
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  isPaused(): boolean {
    return this.paused;
  }

  refreshPendingSummary(): { namespaces: number; totalDocs: number } {
    const pending = queryPendingNamespaces(this.databasePath, this.indexId);
    const totalDocs = pending.reduce((sum, item) => sum + item.pending, 0);
    this.lastPendingNamespaces = pending.length;
    this.pendingTotalDocs = totalDocs;
    return { namespaces: pending.length, totalDocs };
  }

  async sweepOnce(): Promise<number> {
    if (this.closed) return 0;
    const pending = queryPendingNamespaces(this.databasePath, this.indexId);
    this.sweeps += 1;
    this.lastPendingNamespaces = pending.length;
    this.pendingTotalDocs = pending.reduce((sum, item) => sum + item.pending, 0);
    this.lastSweepAt = new Date().toISOString();
    if (this.paused || pending.length === 0) return 0;
    pending.sort((a, b) => {
      const servedA = this.lastServedAt.get(a.namespace) ?? 0;
      const servedB = this.lastServedAt.get(b.namespace) ?? 0;
      return servedA !== servedB ? servedA - servedB : b.pending - a.pending;
    });
    // A retrying drain can span many ticks. Keep other namespaces eligible.
    const target = pending.find(({ namespace }) => !this.draining.has(namespace));
    if (!target) return 0;
    this.lastServedAt.set(target.namespace, Date.now());
    this.draining.add(target.namespace);
    try {
      await this.drainNamespace(target.namespace);
      this.drainedNamespaces += 1;
      return 1;
    } finally {
      this.draining.delete(target.namespace);
    }
  }

  snapshot(): SweeperSnapshot {
    return {
      intervalMs: this.intervalMs,
      paused: this.paused,
      sweeps: this.sweeps,
      drainedNamespaces: this.drainedNamespaces,
      lastPendingNamespaces: this.lastPendingNamespaces,
      pendingTotalDocs: this.pendingTotalDocs,
      lastSweepAt: this.lastSweepAt,
    };
  }

  close(): void {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
