import type { EmbeddingModelCard } from "../../src/providers/embedding-model-cards.ts";
import type { CapacitySample, Lane, Outcome } from "./embedding-control.ts";

type Axis = "rps" | "tokensPerSec";
type Rates = Record<Axis, number>;
type Bound = { value: number; until: number };
type Challenge = Bound & { axis: Axis; dispatched: boolean };
type Start = { at: number; lane: Lane; tokens: number; active: number };
export type Ticket = Start & { offered: Rates; probe: boolean };

const LIFE = 30_000;
const BIN = 100;
const CREDITS = 64;
const TOKEN_CREDIT = 2_000;

// Group starts by local time, with no access to the server's clock or bucket boundaries.
// Keep the pressure preceding a rejection on its ticket, independent of response ordering.
class Pressure {
  private bins = Array.from({ length: 21 }, () => ({
    id: -Infinity,
    first: 0,
    count: 0,
    tokens: 0,
  }));

  issue(at: number, tokens: number): Rates {
    const id = Math.floor(at / BIN);
    const bin = this.bins[id % this.bins.length]!;
    if (bin.id !== id) {
      bin.id = id;
      bin.first = at;
      bin.count = bin.tokens = 0;
    }
    bin.count++;
    bin.tokens += tokens;
    return this.read(at);
  }

  read(at: number): Rates {
    const id = Math.floor(at / BIN);
    let requests = 0;
    let tokens = 0;
    let earliest = at;
    for (const bin of this.bins) {
      const age = id - bin.id;
      if (age <= 0 || age > 20) continue;
      if (age <= 10) requests += bin.count;
      earliest = Math.min(earliest, bin.first);
      tokens += bin.tokens;
    }
    // Measure the duration actually spanned by large, infrequent charges. The next
    // start closes the interval. A cold burst cannot establish a sustained rate.
    const span = at - earliest;
    if (!requests || span < 1000) return { rps: 0, tokensPerSec: 0 };
    return { rps: requests, tokensPerSec: (1000 * tokens) / span };
  }
}

class Latency {
  private reference?: { at: number; busy: number; ms: number };
  private consecutive = 0;
  private last = 0;
  private jitter = 0;

  // A slower path alone cannot identify a quota. Require a load increase in the same band.
  knee(now: number, ms: number, busy: number) {
    const prior = this.reference;
    if (this.last) this.jitter += (Math.abs(ms - this.last) - this.jitter) / 8;
    this.last = ms;
    if (!prior || now - prior.at >= LIFE || busy < prior.busy) {
      this.reference = { at: now, busy, ms };
      this.consecutive = 0;
      return false;
    }
    if (busy === prior.busy) prior.ms += (ms - prior.ms) / 8;
    const elevated = busy > prior.busy && ms > 1.35 * prior.ms + 2 * this.jitter;
    this.consecutive = elevated ? this.consecutive + 1 : 0;
    return this.consecutive >= 4;
  }
}

/** Independent one-key observer. All inputs are visible to one client. No probe owns a request. */
export class EmbeddingCapacityEstimator {
  private readonly nominal: Rates;
  private readonly pressure = new Pressure();
  private readonly bands = { query: new Latency(), short: new Latency(), long: new Latency() };
  private readonly probes: boolean;
  private readonly random: () => number;
  private readonly bounds: Partial<Record<Axis, Bound>> = {};
  private rtt = 0;
  private lastSuccess = -Infinity;
  private quietUntil = -Infinity;
  private nextProbe = 0;
  private credits = 0;
  private challenge?: Challenge;
  private kneeUntil = -Infinity;
  private latest = -Infinity;
  private cuts = 0;
  private knees = 0;

  constructor(
    card: Pick<EmbeddingModelCard, "rpmLimit" | "tpmLimit">,
    options: { probes: boolean; random: () => number },
  ) {
    if (
      !card.rpmLimit ||
      !card.tpmLimit ||
      Math.min(card.rpmLimit, card.tpmLimit) <= 0 ||
      !Number.isFinite(card.rpmLimit + card.tpmLimit)
    )
      throw new RangeError("Both quota axes are required");
    this.nominal = { rps: card.rpmLimit / 60, tokensPerSec: card.tpmLimit / 60 };
    this.probes = options.probes;
    this.random = options.random;
  }

  start(input: Start): Ticket {
    if (
      !Number.isFinite(input.at) ||
      input.at < 0 ||
      !Number.isSafeInteger(input.tokens) ||
      input.tokens < 1
    )
      throw new RangeError("Expected nonnegative dispatch time and positive tokens");
    const trial = this.challenge;
    const probe =
      input.lane === "background" && !!trial && !trial.dispatched && input.at < trial.until;
    if (probe) trial.dispatched = true;
    return { ...input, offered: this.pressure.issue(input.at, input.tokens), probe };
  }

  finish(ticket: Ticket, now: number, status: Outcome, retryAfterMs?: number) {
    if (status === 429) return this.throttled(ticket, now, retryAfterMs);
    if (typeof status !== "number" || status < 200 || status >= 300) {
      if (status !== "cancel") this.defer(now, retryAfterMs);
      return;
    }
    if (ticket.at < this.quietUntil) return;
    this.observeDelay(ticket, now);
    if (ticket.lane === "background") {
      const credit = Math.min(4, Math.max(1, ticket.tokens / TOKEN_CREDIT));
      this.credits = Math.min(CREDITS, this.credits + credit);
    }
    if (ticket.probe) this.acceptProbe(ticket, now);
  }

  private observeDelay(ticket: Ticket, now: number) {
    const ms = Math.max(1, now - ticket.at);
    const band = ticket.lane === "query" ? "query" : ticket.tokens <= 1024 ? "short" : "long";
    if (this.bands[band].knee(now, ms, ticket.active)) {
      if (now >= this.kneeUntil) this.knees++;
      this.kneeUntil = now + 5000;
      this.challenge = undefined;
    }
    if (ticket.lane !== "background") return;
    this.rtt = now - this.lastSuccess > 5000 ? ms : this.rtt + (ms - this.rtt) / 8;
    this.lastSuccess = now;
  }

  private defer(now: number, retryAfterMs = 500) {
    const delay = Number.isFinite(retryAfterMs) ? Math.max(500, retryAfterMs) : 500;
    this.quietUntil = Math.max(this.quietUntil, now + delay);
    this.challenge = undefined;
  }

  private throttled(ticket: Ticket, now: number, retryAfterMs?: number) {
    const fresh = ticket.at >= this.quietUntil;
    this.defer(now, retryAfterMs);
    if (!fresh) return;
    this.cuts++;
    this.nextProbe = this.quietUntil + 6000 + this.random() * 4000;
    this.credits = 0;
    const rates = ticket.offered;
    const axis =
      rates.rps / this.nominal.rps >= rates.tokensPerSec / this.nominal.tokensPerSec
        ? "rps"
        : "tokensPerSec";
    const observed = rates[axis];
    if (!observed) return;
    const previous = this.limit(axis, now);
    const lower = axis === "rps" ? 1 : ticket.tokens / 2;
    const value = Math.min(previous, Math.max(lower, 0.94 * observed));
    this.bounds[axis] = { value, until: now + LIFE };
  }

  private limit(axis: Axis, now: number) {
    const bound = this.bounds[axis];
    return bound && now < bound.until ? bound.value : this.nominal[axis];
  }

  private probeAxis(now: number, local: Rates): Axis | undefined {
    if (!this.probes || this.credits < CREDITS || this.challenge) return;
    if (now < Math.max(this.quietUntil, this.kneeUntil, this.nextProbe)) return;
    const issued = this.pressure.read(now);
    for (const axis of ["rps", "tokensPerSec"] as const) {
      const cap = this.limit(axis, now);
      if (cap < local[axis] && issued[axis] >= 0.85 * cap) return axis;
    }
  }

  private offerProbe(now: number, local: Rates) {
    const axis = this.probeAxis(now, local);
    if (!axis) return;
    const value = Math.min(local[axis], 1.15 * this.limit(axis, now));
    this.challenge = { axis, value, until: now + 1500, dispatched: false };
    this.credits = 0;
    this.nextProbe = now + 6000 + this.random() * 4000;
  }

  private acceptProbe(ticket: Ticket, now: number) {
    const trial = this.challenge;
    if (!trial || now >= trial.until || ticket.at < trial.until - 1500) return;
    const bound = this.bounds[trial.axis];
    // One success permits a small step. It never renews the original observation's lifetime.
    if (bound && now < bound.until) bound.value = Math.min(trial.value, 1.05 * bound.value);
    this.challenge = undefined;
  }

  snapshot(now: number) {
    return {
      rps: this.limit("rps", now),
      tokensPerSec: this.limit("tokensPerSec", now),
      cuts: this.cuts,
      knees: this.knees,
      quietUntil: this.quietUntil,
    };
  }

  private expiry(now: number) {
    let end = Math.min(now + 1000, this.lastSuccess + 5000);
    for (const bound of Object.values(this.bounds)) {
      if (bound.until > now) end = Math.min(end, bound.until);
    }
    return end;
  }

  /** Call on completion or a dispatch event with the local ceiling before any external limit. */
  sample(now: number, local: Rates, backlog: boolean): CapacitySample | undefined {
    if (now <= this.latest || now < this.quietUntil || now - this.lastSuccess >= 5000) return;
    if (this.challenge && (now >= this.challenge.until || (!backlog && !this.challenge.dispatched)))
      this.challenge = undefined;
    const { rps, tokensPerSec } = this.snapshot(now);
    if (rps === this.nominal.rps && tokensPerSec === this.nominal.tokensPerSec) return;
    if (backlog) this.offerProbe(now, local);
    this.latest = now;
    const sample = {
      rps,
      tokensPerSec,
      rttMs: this.rtt,
      sampledAt: now,
      expiresAt: this.expiry(now),
    };
    const trial = this.challenge;
    if (trial && !trial.dispatched) {
      sample[trial.axis] = trial.value;
      sample.expiresAt = Math.min(sample.expiresAt, trial.until);
    }
    return sample;
  }
}
