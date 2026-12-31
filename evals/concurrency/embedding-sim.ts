import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { percentileNearestRank } from "../../scripts/lib/stats.ts";
import { seededRandom } from "../../tests/helpers/boundaries.ts";
import {
  deriveChunkConcurrencyFromCard,
  resolveEmbeddingModelCard,
} from "../../src/providers/embedding-model-cards.ts";
import {
  EmbeddingRateLimiter,
  RATE_LIMIT_SAFETY_FACTOR,
} from "../../src/providers/embedding-providers/http.ts";
import { EmbeddingAdmission, type Heads, type Lane, type Permit } from "./embedding-control.ts";
import { residualCapacity } from "./embedding-plan.ts";

const card = resolveEmbeddingModelCard("text-embedding-v4", {})!;
const batch = card.maxBatchSize;
const rpm = card.rpmLimit! / 60;
const tpm = card.tpmLimit! / 60;
const scenarios = ["short", "long", "shock", "switch", "burst"] as const;
type Scenario = (typeof scenarios)[number];
type Mode = "adaptive" | "fixed" | "no-linger" | "known" | "late";
type Phase = { start: number; end: number; rps: number; rtt: number; cost: number };

function phases(scenario: Scenario): Phase[] {
  const first = { start: 0, end: 60_000, rps: rpm, rtt: 400, cost: 40 };
  if (scenario === "shock")
    return [
      first,
      { ...first, start: 60_000, end: 120_000, rps: 14, rtt: 800 },
      { ...first, start: 120_000, end: 240_000, rtt: 800 },
    ];
  if (scenario === "switch")
    return [
      first,
      { ...first, start: 60_000, end: 120_000, cost: 500 },
      { ...first, start: 120_000, end: 180_000 },
    ];
  return [{ ...first, end: 120_000, cost: scenario === "long" ? 500 : 40 }];
}

// Comparison arm with the same hard bucket and one query slot. No soft pacing or feedback.
class Fixed {
  private limiter = new EmbeddingRateLimiter();
  private active = 0;
  private background = 0;
  private cap: number;
  private until = 0;

  constructor(cap: number) {
    this.cap = cap;
  }

  tryStart(now: number, heads: Heads): Permit | { waitMs: number } {
    if (now < this.until) return { waitMs: this.until - now };
    const lane = heads.query === undefined ? "background" : "query";
    if (
      this.active >= this.cap ||
      (lane === "background" && this.background >= Math.max(1, this.cap - 1))
    )
      return { waitMs: Infinity };
    const waitMs = this.limiter.reserve({ ...card, estimatedTokens: heads[lane] }, now);
    if (waitMs) return { waitMs };
    this.active++;
    if (lane === "background") this.background++;
    return {
      lane,
      finish: (end, status, retryAfter) => {
        this.active--;
        if (lane === "background") this.background--;
        if (status === 429) this.until = Math.max(this.until, end + retryAfter!);
      },
    };
  }
}

// Independent provider. Another process can consume RPM without changing the local card.
class Provider {
  private requests = rpm / 4;
  private tokens = tpm;
  private last = 0;
  private random: () => number;

  constructor(seed: number) {
    this.random = seededRandom(seed);
  }

  send(now: number, p: Phase, cost: number) {
    const seconds = (now - this.last) / 1000;
    this.last = now;
    this.requests = Math.min(p.rps / 4, this.requests + seconds * p.rps);
    this.tokens = Math.min(tpm, this.tokens + seconds * tpm);
    const rejected = this.requests < 1 || this.tokens < cost;
    if (!rejected) {
      this.requests--;
      this.tokens -= cost;
    }
    const noise = 0.5 + this.random() + (this.random() < 0.02 ? 0.3 : 0);
    return { end: now + Math.round(p.rtt * noise), status: rejected ? 429 : 200 };
  }
}

class Metrics {
  attempts = 0;
  throttled = 0;
  good = 0;
  tokens = 0;
  batches = 0;
  documents = 0;
  offered = 0;
  failures = 0;
  query: number[] = [];
  background: number[] = [];
  queue: number[] = [];
  phase: Phase;

  constructor(phase: Phase) {
    this.phase = phase;
  }

  dispatch(status: number, job: Job, tokens: number) {
    this.attempts++;
    if (status === 429) {
      this.throttled++;
      return;
    }
    this.good++;
    this.tokens += tokens;
    if (job.lane === "background") {
      this.batches++;
      this.documents += job.items.length;
    }
  }

  report(config: Config) {
    const p = this.phase;
    const seconds = (p.end - p.start) / 1000;
    const requests = this.good / (seconds * Math.min(p.rps, rpm * RATE_LIMIT_SAFETY_FACTOR));
    const tokens = this.tokens / (seconds * tpm * RATE_LIMIT_SAFETY_FACTOR);
    const capacity = residualCapacity({
      rps: Math.min(p.rps, rpm * RATE_LIMIT_SAFETY_FACTOR),
      tokensPerSec: tpm * RATE_LIMIT_SAFETY_FACTOR,
      slots: config.cap,
      rttMs: p.rtt * 1.006,
      queryRps: 1,
      queryTokensPerSec: 40,
      itemTokens: p.cost,
      batchSize: batch,
    });
    assert.equal(this.good + this.throttled, this.attempts);
    assert.equal(this.offered, this.background.length + this.query.length + this.failures);
    assert.ok(this.batches && this.background.length && this.query.length && this.queue.length);
    const result = {
      fromSec: p.start / 1000,
      tries: this.attempts,
      ok: this.good,
      rejects: this.throttled,
      utilPct: round(100 * Math.max(requests, tokens)),
      docsSec: round(this.documents / seconds),
      fluidDocsSec: round(
        Math.min(capacity.docsPerSec, config.scenario === "burst" ? 125 : Infinity),
      ),
      batch: round(this.documents / this.batches),
      qP95: percentileNearestRank(this.query, 0.95),
      qWaitP95: percentileNearestRank(this.queue, 0.95),
      bgP95: percentileNearestRank(this.background, 0.95),
      pct429: round((100 * this.throttled) / this.attempts),
      queries: this.query.length,
      failedItems: this.failures,
    };
    assert.ok(Object.values(result).every(Number.isFinite));
    return result;
  }
}

const round = (value: number) => Math.round(value * 100) / 100;
type Item = { born: number; cost: number; cohort: Metrics };
type Job = { lane: Lane; items: Item[]; retries: number };
type Completion = { permit: Permit; job: Job; status: number };
type Config = { scenario: Scenario; cap: number; mode: Mode; seed: number };

class Trial {
  private config: Config;
  private policy: EmbeddingAdmission | Fixed;
  private provider: Provider;
  private stats: Metrics[];
  private current: Metrics;
  private stop: number;
  private events = new Map<number, Completion[]>();
  private queries: Job[] = [];
  private retries: Job[] = [];
  private pending: Item[] = [];
  private wake = Infinity;
  private deadline = Infinity;
  private lastArrival?: number;
  private arrivalsPerMs = 0;

  constructor(config: Config) {
    this.config = config;
    this.policy =
      config.mode === "fixed"
        ? new Fixed(config.cap)
        : new EmbeddingAdmission(card, config.cap, { random: seededRandom(config.seed ^ 0xabcd) });
    this.provider = new Provider(config.seed);
    this.stats = phases(config.scenario).map((p) => new Metrics(p));
    this.current = this.stats[0]!;
    this.stop = this.stats.at(-1)!.phase.end;
  }

  private item(now: number, cost: number) {
    this.current.offered++;
    this.wake = now;
    return { born: now, cost, cohort: this.current };
  }

  private arrive(now: number) {
    if (now % 1000 === 137)
      this.queries.push({ lane: "query", items: [this.item(now, 40)], retries: 0 });
    if (this.config.scenario === "burst") {
      if (now % 80 < 10) this.enqueue(now);
    } else if (now === 0) {
      this.replenish(now, 300);
    }
  }

  private enqueue(now: number) {
    if (this.lastArrival !== undefined) {
      const rate = 1 / Math.max(1, now - this.lastArrival);
      this.arrivalsPerMs += (rate - this.arrivalsPerMs) / 8;
    }
    this.lastArrival = now;
    this.pending.push(this.item(now, this.current.phase.cost));
  }

  private replenish(now: number, count: number) {
    if (this.config.scenario === "burst" || now >= this.stop) return;
    for (let i = 0; i < count; i++) this.enqueue(now);
  }

  private complete(now: number) {
    const completed = this.events.get(now);
    if (!completed) return;
    this.events.delete(now);
    this.wake = now;
    for (const { permit, job, status } of completed) {
      permit.finish(now, status, status === 429 ? 1000 : undefined);
      if (status === 429 && job.retries < 2) {
        job.retries++;
        (job.lane === "query" ? this.queries : this.retries).push(job);
        continue;
      }
      for (const item of job.items) {
        if (status === 200) item.cohort[job.lane].push(now - item.born);
        else item.cohort.failures++;
      }
      if (job.lane === "background") this.replenish(now, job.items.length);
    }
  }

  private nextBatch(now: number): Job | undefined {
    if (this.retries.length) return this.retries[0];
    if (!this.pending.length) return;
    const age = now - this.pending[0]!.born;
    if (this.config.mode !== "no-linger" && this.policy instanceof EmbeddingAdmission) {
      const wait = this.policy.lingerMs(now, {
        depth: this.pending.length,
        ageMs: age,
        itemTokens: this.pending[0]!.cost,
        arrivalsPerMs: this.arrivalsPerMs,
      });
      this.deadline = Math.min(this.deadline, now + wait);
      if (now < this.deadline) {
        this.wake = Math.min(this.wake, this.deadline);
        return;
      }
    }
    return { lane: "background", items: this.pending.slice(0, batch), retries: 0 };
  }

  private dispatch(now: number) {
    this.wake = Infinity;
    const bg = this.nextBatch(now);
    const query = this.queries[0];
    if (!query && !bg) return false;
    const heads = {
      query: query?.items[0]?.cost,
      background: bg?.items.reduce((s, i) => s + i.cost, 0),
    };
    const next = this.policy.tryStart(now, heads);
    if ("waitMs" in next) {
      this.wake = Math.min(this.wake, now + next.waitMs);
      return false;
    }
    const job = next.lane === "query" ? this.queries.shift()! : bg!;
    if (job.lane === "background") {
      if (job.retries) this.retries.shift();
      else {
        this.pending.splice(0, job.items.length);
        this.deadline = Infinity;
      }
    } else if (!job.retries) {
      const item = job.items[0]!;
      item.cohort.queue.push(now - item.born);
    }
    const cost = heads[job.lane]!;
    const { end, status } = this.provider.send(now, this.current.phase, cost);
    if (now < this.stop) this.current.dispatch(status, job, cost);
    const list = this.events.get(end) ?? [];
    list.push({ job, permit: next, status });
    this.events.set(end, list);
    return true;
  }

  private updateSignal(now: number) {
    if (!(this.policy instanceof EmbeddingAdmission)) return;
    if (this.config.mode !== "known" && this.config.mode !== "late") return;
    const p = this.current.phase;
    const lag = this.config.mode === "late" ? 5000 : 0;
    if (now !== p.start + lag) return;
    this.policy.observeCapacity(now, {
      rps: p.rps,
      tokensPerSec: tpm,
      rttMs: 1.006 * p.rtt,
      sampledAt: p.start,
      expiresAt: p.end + lag,
    });
    this.wake = now;
  }

  run() {
    let phase = 0;
    for (let now = 0; now < this.stop + 900_000; now++) {
      if (now === this.current.phase.end && now < this.stop) this.current = this.stats[++phase]!;
      this.updateSignal(now);
      if (now < this.stop) this.arrive(now);
      this.complete(now);
      if (now >= this.wake)
        while (this.dispatch(now)) {
          /* fill all eligible slots */
        }
      if (
        now >= this.stop &&
        !this.events.size &&
        !this.pending.length &&
        !this.queries.length &&
        !this.retries.length
      )
        return this.stats.map((m) => ({ ...this.config, ...m.report(this.config) }));
    }
    throw new Error("Unfinished work after 900 s of drain");
  }
}

export function simulate(config: Config) {
  return new Trial(config).run();
}

function main() {
  const { values } = parseArgs({
    options: {
      seed: { type: "string", default: "42" },
      cap: { type: "string", default: "24" },
      scenario: { type: "string" },
      compare: { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  const seed = Number(values.seed);
  const cap = Number(values.cap);
  assert.ok(
    values.seed?.trim() && Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffffffff,
    "Invalid seed",
  );
  assert.ok(Number.isSafeInteger(cap) && cap > 0 && cap <= 256, "Expected --cap 1..256");
  const selected = scenarios.filter((s) => values.scenario === undefined || values.scenario === s);
  assert.ok(selected.length, "Expected --scenario short|long|shock|switch|burst");
  const rows = selected.flatMap((scenario) => {
    const config = { scenario, seed, cap };
    const rows = simulate({ ...config, mode: "adaptive" });
    if (values.compare) {
      const prior = deriveChunkConcurrencyFromCard(card);
      if (prior !== cap) rows.push(...simulate({ ...config, mode: "adaptive", cap: prior }));
      rows.push(...simulate({ ...config, mode: "fixed" }));
      if (scenario !== "switch" && scenario !== "burst")
        rows.push(...simulate({ ...config, mode: "known" }));
      if (scenario === "shock") rows.push(...simulate({ ...config, mode: "late" }));
      if (scenario === "burst") rows.push(...simulate({ ...config, mode: "no-linger" }));
    }
    return rows;
  });
  const meta = {
    input: "synthetic/text-embedding-v4",
    at: new Date().toISOString(),
    rows: rows.length,
    p95Unit: "ms",
    utilization: "max(accepted RPM/effective RPM, accepted TPM/effective TPM)",
  };
  if (values.json) console.log(JSON.stringify({ meta, rows }));
  else {
    console.log(meta);
    console.table(rows);
  }
}

if (import.meta.main) main();
