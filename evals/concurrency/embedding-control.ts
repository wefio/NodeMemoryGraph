import { bestExtraItems, residualCapacity, type CapacityEstimate } from "./embedding-plan.ts";
import type { EmbeddingModelCard } from "../../src/providers/embedding-model-cards.ts";
import {
  EmbeddingRateLimiter,
  RATE_LIMIT_SAFETY_FACTOR,
} from "../../src/providers/embedding-providers/http.ts";

type Card = Pick<EmbeddingModelCard, "rpmLimit" | "tpmLimit" | "maxBatchSize">;
export type Heads = { query?: number; background?: number }; // estimated tokens per ready HTTP request
export type Lane = keyof Heads;
export type Outcome = number | "cancel" | "timeout" | "network";
export type Permit = {
  lane: Lane;
  finish(now: number, status: Outcome, retryAfterMs?: number): void;
};
type Options = { limiter?: Pick<EmbeddingRateLimiter, "reserve">; random?: () => number };
export type CapacitySample = CapacityEstimate & { sampledAt: number; expiresAt: number };

const SEED_RTT = 400;
const FLOOR_MS = 15_000;
const MAX_QUERY_RUN = 7;
const MAX_LINGER = 30;

function rate(perMinute?: number) {
  if (perMinute === undefined) return Infinity;
  if (!Number.isFinite(perMinute) || perMinute * RATE_LIMIT_SAFETY_FACTOR < 1)
    throw new RangeError("A quota must accommodate at least one unit");
  return (perMinute * RATE_LIMIT_SAFETY_FACTOR) / 60;
}

/** Smooth a full minute bucket. A protected credit is spent only by queries. */
class Pacer {
  readonly rps: number;
  readonly tokensPerSec: number;
  private requests = Infinity;
  private tokens = Infinity;
  private last?: number;
  private readonly card: Card;
  private readonly hard: Pick<EmbeddingRateLimiter, "reserve">;

  constructor(card: Card, hard: Pick<EmbeddingRateLimiter, "reserve">) {
    this.rps = rate(card.rpmLimit);
    this.tokensPerSec = rate(card.tpmLimit);
    this.card = card;
    this.hard = hard;
  }

  check(cost: number) {
    if (!Number.isSafeInteger(cost) || cost < 1 || cost > this.tokensPerSec * 60)
      throw new RangeError("Split the request or correct its token estimate");
  }

  private refill(now: number, { rps, tokensPerSec }: CapacityEstimate, heads: Heads) {
    const elapsed = (now - (this.last ?? now)) / 1000;
    this.last = now;
    // Two ms of slack avoid accumulating timer rounding on every dispatch.
    if (Number.isFinite(rps))
      this.requests = Math.min(2 + 0.002 * rps, this.requests + elapsed * rps);
    if (Number.isFinite(tokensPerSec)) {
      const batch = Math.max(heads.query ?? 0, heads.background ?? 0, 0.25 * tokensPerSec);
      this.tokens = Math.min(
        batch + 128 + 0.002 * tokensPerSec,
        this.tokens + elapsed * tokensPerSec,
      );
    }
  }

  reserve(now: number, capacity: CapacityEstimate, heads: Heads, lane: Lane): number {
    this.refill(now, capacity, heads);
    const cost = heads[lane]!;
    const background = lane === "background";
    const requests = background ? 2 : 1;
    const tokens = cost + (background ? 128 : 0);
    const delay = Math.max(
      Math.max(0, requests - this.requests) / capacity.rps,
      Math.max(0, tokens - this.tokens) / capacity.tokensPerSec,
    );
    if (delay > 0) return Math.ceil(1000 * delay);
    const wait = this.hard.reserve({ ...this.card, estimatedTokens: cost }, now);
    if (wait > 0) return wait;
    this.requests--;
    this.tokens -= cost;
    return 0;
  }
}

/** One fixed-size estimator per workload class. Expire a stale route even without idle periods. */
class DelayBand {
  private since?: number;
  private previous = Infinity;
  private current = Infinity;
  private epochMin = Infinity;
  private peak = 0;
  private count = 0;
  private lastSample?: number;
  variation = 0;
  private probe?: { start: number; min: number; count: number };
  mean = 0;

  get base() {
    return Math.min(this.previous, this.current);
  }

  probeAfterDrain(now: number) {
    this.probe = { start: now, min: Infinity, count: 0 };
  }

  observe(now: number, sample: number, busy: number) {
    const age = now - (this.since ??= now);
    if (age >= FLOOR_MS) {
      this.previous = age < 2 * FLOOR_MS ? this.current : Infinity;
      this.since += Math.floor(age / FLOOR_MS) * FLOOR_MS;
      this.current = Infinity;
    }
    this.current = Math.min(this.current, sample);
    if (this.lastSample !== undefined) {
      const difference = Math.abs(sample - this.lastSample);
      this.variation += (difference - this.variation) / 16;
    }
    this.lastSample = sample;
    this.mean = this.mean ? this.mean + (sample - this.mean) / 8 : sample;
    this.peak = Math.max(this.peak, busy);
    this.epochMin = Math.min(this.epochMin, sample);
    this.count++;
    this.checkRoute(now, sample, busy);
  }

  private checkRoute(now: number, sample: number, busy: number) {
    if (this.probe && now - this.probe.start > 5000) this.probe = undefined;
    if (sample <= this.base * 1.35) {
      this.probe = undefined;
      return;
    }
    if (busy <= 2 && !this.probe) this.probeAfterDrain(now);
    if (!this.probe) return;
    this.probe.min = Math.min(this.probe.min, sample);
    if (++this.probe.count === 5) {
      this.previous = Infinity;
      this.current = this.probe.min;
      this.since = now;
      this.probe = undefined;
    }
  }

  closeEpoch(): number {
    if (!this.count) return 0;
    const vegas = this.peak * Math.max(0, 1 - this.base / this.mean);
    // Half the width of uniform jitter is 1.5 times the mean absolute pair difference.
    const noise = (this.peak * 1.5 * this.variation) / this.mean;
    const persistent = this.count >= 4 && this.epochMin > 1.1 * this.base;
    this.resetEpoch();
    return persistent ? Math.max(0, vegas - noise) : 0;
  }

  resetEpoch() {
    this.peak = this.count = 0;
    this.epochMin = Infinity;
  }
}

type Attempt = {
  lane: Lane;
  tokens: number;
  start: number;
  busy: number;
  generation: number;
  route: number;
};

function delayBands() {
  return { query: new DelayBand(), small: new DelayBand(), large: new DelayBand() };
}

/** One policy per quota domain. All timestamps use the same monotonic clock, in ms. */
export class EmbeddingAdmission {
  private readonly card: Card;
  private readonly pacer: Pacer;
  private readonly random: () => number;
  private readonly reserve: number;
  private readonly hardCap: number;
  private external?: CapacitySample;
  private bands = delayBands();
  private route = 0;
  private active = 0;
  private documents = 0;
  private queryRun = 0;
  private epochStart?: number;
  private saturated = false;
  private sent = 0;
  private charged = 0;
  private queryCount = 0;
  private queryCharge = 0;
  private queryRps = 0;
  private queryTokensPerSec = 0;
  private window = 1;
  private share = 1;
  private averageCost = 0;
  private rtt = SEED_RTT;
  private variation = 0;
  private lastQuotaLoss = -Infinity;
  private observedLoad = 1;
  private holdUntil = 0;
  private generation = 0;
  private failures = 0;
  private lastLoss?: { window: number; quota: boolean };

  constructor(card: Card, hardCap: number, options: Options = {}) {
    if (!Number.isSafeInteger(hardCap) || hardCap < 1) throw new RangeError("Invalid HTTP cap");
    if (!Number.isSafeInteger(card.maxBatchSize) || card.maxBatchSize < 1)
      throw new RangeError("Invalid batch size");
    this.card = card;
    this.reserve = Number(hardCap > 1);
    this.hardCap = hardCap;
    this.pacer = new Pacer(card, options.limiter ?? new EmbeddingRateLimiter());
    this.random = options.random ?? Math.random;
  }

  /** Push a net budget. No probe I/O or privileged provider knowledge in the optimizer. */
  observeCapacity(now: number, estimate: CapacitySample) {
    const { rps, tokensPerSec, rttMs, sampledAt, expiresAt } = estimate;
    if (
      ![rps, tokensPerSec, rttMs, sampledAt, expiresAt].every(Number.isFinite) ||
      sampledAt > now ||
      rps < 0 ||
      tokensPerSec < 0 ||
      rttMs <= 0
    )
      throw new RangeError("Invalid capacity estimate");
    if (expiresAt <= now || sampledAt <= (this.external?.sampledAt ?? -Infinity)) return;
    const ratio = rttMs / this.capacity(now).rttMs;
    if (ratio > 1.35 || ratio < 1 / 1.35) {
      this.route++;
      this.bands = delayBands();
      this.rtt = rttMs;
      this.variation = 0;
    }
    this.external = { ...estimate };
  }

  private capacity(now: number) {
    const feed = this.external && now < this.external.expiresAt ? this.external : undefined;
    // Both bounds describe the same net capacity. Multiplication would count a loss twice.
    const net = (local: number, external = Infinity) =>
      Math.min((Number.isFinite(local) ? local : external) * this.share, external);
    return {
      rps: net(this.pacer.rps, feed?.rps),
      tokensPerSec: net(this.pacer.tokensPerSec, feed?.tokensPerSec),
      rttMs: feed?.rttMs ?? this.rtt,
      queryRps: this.queryRps,
      queryTokensPerSec: this.queryTokensPerSec,
    };
  }

  private bound(now: number) {
    const capacity = this.capacity(now);
    const extraMs = Math.min(capacity.rttMs * 0.5, 1.35 * this.variation);
    const { slotsNeeded } = residualCapacity({
      ...capacity,
      slots: this.hardCap,
      rttMs: capacity.rttMs + extraMs,
      itemTokens: this.averageCost || 1,
      batchSize: 1,
    });
    return Math.max(1, slotsNeeded - this.reserve);
  }

  snapshot(now: number) {
    return {
      active: this.active,
      background: this.documents,
      window: this.window,
      limit: this.window + this.reserve,
      ceiling: this.bound(now),
      share: this.share,
      capacity: this.capacity(now),
      holdUntil: this.holdUntil,
      meanTokens: this.averageCost,
      rttMs: this.rtt,
      minMs: {
        query: this.bands.query.base,
        small: this.bands.small.base,
        large: this.bands.large.base,
      },
    };
  }

  /** Call before materializing the background batch. Anchor to the oldest item, never slide. */
  lingerMs(
    now: number,
    input: {
      depth: number;
      ageMs: number;
      itemTokens: number;
      arrivalsPerMs: number;
      batchSize?: number;
    },
  ) {
    const { depth, ageMs, itemTokens, arrivalsPerMs, batchSize = this.card.maxBatchSize } = input;
    const size = Math.min(batchSize, this.card.maxBatchSize);
    if (!this.documents || depth < 1 || depth >= size || !(arrivalsPerMs > 0)) return 0;
    const load = Math.min(1, this.documents / this.window);
    const fill = (depth - 1) / (size - 1);
    const room = Math.max(0, MAX_LINGER * (load + (1 - load) * fill) - ageMs);
    const additional = Math.min(size - depth, Math.floor(room * arrivalsPerMs));
    const capacity = residualCapacity({
      ...this.capacity(now),
      slots: this.window + this.reserve,
      itemTokens,
      batchSize: size,
    });
    const extra = bestExtraItems({ ready: depth, additional, arrivalsPerMs, ...capacity });
    return Math.ceil(extra / arrivalsPerMs);
  }

  /** Recheck on enqueue, cancellation, release or deadline. Infinity means wait for an event. */
  tryStart(now: number, heads: Heads): Permit | { waitMs: number } {
    if (heads.background !== undefined) this.pacer.check(heads.background);
    if (heads.query !== undefined) this.pacer.check(heads.query);
    if (now < this.holdUntil) return { waitMs: this.holdUntil - now };
    const lane = this.pick(heads);
    if (!lane) return { waitMs: Infinity };
    const capacity = this.capacity(now);
    const ttl =
      this.external && now < this.external.expiresAt ? this.external.expiresAt - now : Infinity;
    if (!capacity.rps || !capacity.tokensPerSec) return { waitMs: ttl };
    const waitMs = this.pacer.reserve(now, capacity, heads, lane);
    if (waitMs > 0) return { waitMs: Math.min(waitMs, ttl) };
    return this.start(now, lane, heads);
  }

  private pick(heads: Heads): Lane | undefined {
    if (this.active >= this.window + this.reserve) return;
    const ready = heads.background !== undefined && this.documents < this.window;
    if (heads.query !== undefined && (!ready || this.queryRun < MAX_QUERY_RUN)) return "query";
    if (ready) return "background";
  }

  private start(now: number, lane: Lane, heads: Heads): Permit {
    const tokens = heads[lane]!;
    if (!this.averageCost) {
      this.averageCost = heads.background ?? tokens;
      this.window = this.bound(now);
    } else if (lane === "background") this.averageCost += (tokens - this.averageCost) / 8;
    if (this.epochStart === undefined && !this.active) {
      for (const band of Object.values(this.bands)) band.probeAfterDrain(now);
    }
    this.epochStart ??= now;
    this.sent++;
    this.charged += tokens;
    if (lane === "background") this.documents++;
    else {
      this.queryCount++;
      this.queryCharge += tokens;
    }
    this.queryRun = lane === "query" && heads.background !== undefined ? this.queryRun + 1 : 0;
    const attempt = {
      lane,
      tokens,
      start: now,
      busy: ++this.active,
      generation: this.generation,
      route: this.route,
    };
    this.saturated ||= this.documents >= this.window || this.active >= this.window + this.reserve;
    let done = false;
    return {
      lane,
      finish: (end, status, retryAfterMs) => {
        if (done) throw new Error("Permit already released");
        done = true;
        this.finish(attempt, end, status, retryAfterMs);
      },
    };
  }

  private finish(a: Attempt, now: number, status: Outcome, retryAfterMs?: number) {
    this.active--;
    if (a.lane === "background") this.documents--;
    if (status === "cancel") return;
    if (status === "network" || status === "timeout" || status === 429 || status >= 500) {
      this.loss(a.generation, now, status === 429, retryAfterMs);
      return;
    }
    if (status < 200 || status >= 300 || a.generation !== this.generation || a.route !== this.route)
      return;
    this.failures = 0;
    const band = this.bands[a.lane === "query" ? "query" : a.tokens <= 1024 ? "small" : "large"];
    band.observe(now, Math.max(1, now - a.start), Math.max(a.busy, this.active + 1));
    this.rtt += (Math.min(2 * band.base, band.mean) - this.rtt) / 8;
    this.variation += (band.variation - this.variation) / 8;
    if (now - this.epochStart! >= Math.max(1000, 2 * this.rtt)) this.update(now);
  }

  private update(now: number) {
    const q = Math.max(...Object.values(this.bands).map((band) => band.closeEpoch()));
    const capacity = this.capacity(now);
    const used =
      capacity.rps && capacity.tokensPerSec
        ? Math.max(this.sent / capacity.rps, this.charged / capacity.tokensPerSec)
        : 0;
    const duration = now - this.epochStart!;
    const nominal = Math.max(this.sent / this.pacer.rps, this.charged / this.pacer.tokensPerSec);
    this.observedLoad = (1000 * nominal) / duration;
    this.queryRps += ((1000 * this.queryCount) / duration - this.queryRps) / 4;
    this.queryTokensPerSec += ((1000 * this.queryCharge) / duration - this.queryTokensPerSec) / 4;
    if (q < 1 && 1000 * used >= 0.9 * duration) this.recover(now);
    const delta = q > 2 ? -1 : this.saturated && q < 1 ? 1 : 0;
    this.window = Math.max(1, Math.min(this.bound(now), this.window + delta));
    this.resetEpoch(now);
  }

  private resetEpoch(now?: number) {
    this.epochStart = now;
    this.saturated = false;
    this.sent = this.charged = 0;
    this.queryCount = this.queryCharge = 0;
  }

  private recover(now: number) {
    const elapsed = now - this.lastQuotaLoss;
    if (elapsed < 3000) return;
    this.share = Math.min(1, this.share + (elapsed < 20_000 ? 0.006 : 0.03));
  }

  private loss(generation: number, now: number, quota: boolean, retryAfterMs?: number) {
    const fresh = generation === this.generation;
    // A late explicit deadline remains binding, even for a closed generation.
    if (fresh || retryAfterMs !== undefined) {
      const fallback = fresh ? Math.min(8000, (quota ? 500 : 200) * 2 ** this.failures) : 0;
      const delay = Math.max(fallback, Number.isFinite(retryAfterMs) ? retryAfterMs! : 0);
      const jitter = Math.ceil(this.random() * Math.min(250, 0.1 * delay));
      this.holdUntil = Math.max(this.holdUntil, now + delay + jitter);
    }
    if (fresh) this.cut(quota);
    else if (quota && generation === this.generation - 1 && !this.lastLoss!.quota) {
      this.reduce(this.lastLoss!.window, true);
    }
  }

  private cut(quota: boolean) {
    this.generation++;
    this.failures = Math.min(6, this.failures + 1);
    this.reduce(this.window, quota);
    this.resetEpoch();
    for (const band of Object.values(this.bands)) band.resetEpoch();
  }

  private reduce(window: number, quota: boolean) {
    this.lastLoss = { window, quota };
    if (quota) {
      const beta = this.holdUntil - this.lastQuotaLoss > 30_000 ? 0.6 : 0.85;
      this.lastQuotaLoss = this.holdUntil;
      const offered = Math.min(this.share, Math.max(0.75 * this.share, this.observedLoad));
      this.share = Math.max(1 / 1024, offered * beta);
    }
    this.window = Math.max(1, Math.min(this.window, Math.floor(window * (quota ? 0.8 : 0.7))));
  }
}
