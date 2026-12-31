export interface CreditBackpressureOptions {
  /** Initial credit burst available before waiting begins (default 20). */
  readonly initialBurst?: number;
  /** Maximum credits retained at once (default 64). */
  readonly maxCredits?: number;
}

export interface CreditAcquireResult {
  readonly acquired: boolean;
  readonly waitedMs: number;
}

export interface CreditBackpressureSnapshot {
  readonly credits: number;
  readonly maxCredits: number;
  readonly waiters: number;
  readonly totalWaits: number;
  readonly totalTimeouts: number;
  readonly totalReleased: number;
}

interface CreditWaiter {
  readonly cost: number;
  readonly settle: (acquired: boolean) => void;
}

/**
 * Generic FIFO credit-based backpressure gate for producer/consumer flow control.
 * Consumers call `release(n)` when work completes; producers call `acquire(cost, timeoutMs)`
 * under backpressure so ingress smoothly tracks egress without thundering herds.
 */
export class CreditBackpressureGate {
  readonly maxCredits: number;
  private credits: number;
  private readonly waiters: CreditWaiter[] = [];
  private totalWaits = 0;
  private totalTimeouts = 0;
  private totalReleased = 0;

  constructor(options: CreditBackpressureOptions = {}) {
    this.maxCredits = Math.max(1, Math.floor(options.maxCredits ?? 64));
    const burst = Math.max(0, Math.floor(options.initialBurst ?? 20));
    this.credits = Math.min(this.maxCredits, burst);
  }

  acquire(cost: number, timeoutMs: number, signal?: AbortSignal): Promise<CreditAcquireResult> {
    const effectiveCost = Math.min(this.maxCredits, Math.max(1, Math.floor(cost)));
    if (this.credits >= effectiveCost && this.waiters.length === 0) {
      this.credits -= effectiveCost;
      return Promise.resolve({ acquired: true, waitedMs: 0 });
    }
    this.totalWaits += 1;
    if (signal?.aborted || timeoutMs <= 0) {
      this.totalTimeouts += 1;
      return Promise.resolve({ acquired: false, waitedMs: 0 });
    }
    const started = performance.now();
    return new Promise<CreditAcquireResult>((resolve) => {
      let done = false;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const settle = (acquired: boolean) => {
        if (done) return;
        done = true;
        cleanup();
        if (!acquired) this.totalTimeouts += 1;
        resolve({ acquired, waitedMs: Math.max(0, performance.now() - started) });
      };
      const waiter: CreditWaiter = { cost: effectiveCost, settle };
      const onAbort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        settle(false);
      };
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        settle(false);
      }, timeoutMs);
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  release(credits: number): void {
    const amount = Math.floor(credits);
    if (amount <= 0) return;
    this.totalReleased += amount;
    this.credits = Math.min(this.maxCredits, this.credits + amount);
    while (this.waiters.length > 0 && this.credits >= this.waiters[0]!.cost) {
      const next = this.waiters.shift()!;
      this.credits -= next.cost;
      next.settle(true);
    }
  }

  snapshot(): CreditBackpressureSnapshot {
    return {
      credits: this.credits,
      maxCredits: this.maxCredits,
      waiters: this.waiters.length,
      totalWaits: this.totalWaits,
      totalTimeouts: this.totalTimeouts,
      totalReleased: this.totalReleased,
    };
  }
}
