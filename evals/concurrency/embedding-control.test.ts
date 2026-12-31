import assert from "node:assert/strict";
import { test } from "node:test";
import { seededRandom } from "../../tests/helpers/boundaries.ts";
import { resolveEmbeddingModelCard } from "../../src/providers/embedding-model-cards.ts";
import { EmbeddingAdmission, type Heads } from "./embedding-control.ts";
import { bestExtraItems, residualCapacity } from "./embedding-plan.ts";
import { simulate } from "./embedding-sim.ts";

const card = resolveEmbeddingModelCard("text-embedding-v4", {})!;
const both = { query: 40, background: 400 };

function start(c: EmbeddingAdmission, now: number, heads: Heads) {
  const permit = c.tryStart(now, heads);
  assert.ok("lane" in permit, "expected a permit");
  return permit;
}

test("fluid optimum leaves room for the query's rate, tokens and in-flight time", () => {
  const input = {
    rps: 25.5,
    tokensPerSec: 17_000,
    queryRps: 1,
    queryTokensPerSec: 40,
    itemTokens: 40,
    slots: 24,
    rttMs: 400,
    batchSize: 10,
  };
  assert.equal(residualCapacity(input).docsPerSec, 245);
  assert.equal(residualCapacity(input).slotsNeeded, 11);
  assert.equal(residualCapacity({ ...input, slots: 6 }).docsPerSec, 125);
  assert.equal(residualCapacity({ ...input, itemTokens: 500 }).docsPerSec, 33.92);
  assert.equal(residualCapacity({ ...input, queryRps: 5, slots: 6 }).docsPerSec, 100);
  assert.equal(residualCapacity({ ...input, queryRps: 26 }).feasible, false);
});

test("the proposed slot count is minimal by independent integer enumeration", () => {
  const rng = seededRandom(20387);
  for (let i = 0; i < 5000; i++) {
    const slots = 2 + Math.floor(31 * rng());
    const rttMs = 100 + 1100 * rng();
    const queryRps = Math.min(5, (slots * 800) / rttMs) * rng();
    const itemTokens = 1 + 2000 * rng();
    const input = {
      slots,
      rttMs,
      queryRps,
      queryTokensPerSec: 40 * queryRps,
      rps: 25.5,
      tokensPerSec: 17_000,
      itemTokens,
      batchSize: 10,
    };
    const plan = residualCapacity(input);
    let best = -1;
    let width = 0;
    for (let w = 1; w <= slots; w++) {
      const capacity = Math.min(
        25.5 - queryRps,
        (17_000 - 40 * queryRps) / (10 * itemTokens),
        ((w - 1) * 1000) / rttMs,
        (w * 1000) / rttMs - queryRps,
      );
      if (capacity > best) {
        best = capacity;
        width = w;
      }
    }
    assert.ok(Math.abs(plan.docsPerSec - best * 10) < 1e-8);
    assert.equal(plan.slotsNeeded, width);
  }
});

test("four candidates match every integer batch choice in 10,000 random forecasts", () => {
  const rng = seededRandom(92161);
  for (let i = 0; i < 10_000; i++) {
    const ready = 1 + Math.floor(16 * rng());
    const additional = Math.floor(128 * rng());
    const arrivalsPerMs = 0.01 + 5 * rng();
    const requestMs = 1 + rng() * 500;
    const itemMs = i % 10 ? 30 * rng() : 0;
    const optimum = bestExtraItems({ ready, additional, arrivalsPerMs, requestMs, itemMs });
    const objective = (k: number) =>
      (ready + k) / (k / arrivalsPerMs + Math.max(requestMs, itemMs * (ready + k)));
    assert.ok(Number.isInteger(optimum) && optimum >= 0 && optimum <= additional);
    for (let k = 0; k <= additional; k++) assert.ok(objective(optimum) + 1e-10 >= objective(k));
  }
  assert.equal(
    bestExtraItems({ ready: 1, additional: 9, arrivalsPerMs: 1, requestMs: 1, itemMs: 0 }),
    0,
  );
});

test("cold width, query headroom, idle/full bypass, remaining linger and TPM knee", () => {
  const c = new EmbeddingAdmission(card, 24);
  const pending = { depth: 1, ageMs: 0, arrivalsPerMs: 1, itemTokens: 40 };
  assert.equal(c.lingerMs(0, pending), 0);
  const bg = start(c, 0, { background: 400 });
  assert.equal(c.snapshot(0).window, 11);
  assert.ok(c.lingerMs(0, pending) > 0);
  assert.equal(c.lingerMs(0, { ...pending, depth: 10 }), 0);
  assert.equal(c.lingerMs(30, { ...pending, ageMs: 30 }), 0);
  assert.equal(c.lingerMs(0, { ...pending, arrivalsPerMs: 0.01 }), 0);
  assert.equal(c.lingerMs(0, { ...pending, depth: 2, itemTokens: 500 }), 0);
  const query = start(c, 0, both);
  assert.equal(query.lane, "query");
  query.finish(300, 200);
  bg.finish(500, 200);
  assert.equal(c.snapshot(500).minMs.small, 500);
  assert.equal(c.snapshot(500).minMs.query, 300);
  const long = new EmbeddingAdmission(card, 24);
  start(long, 0, { background: 5000 });
  assert.equal(long.snapshot(0).window, 2);
});

test("a continuous query stream gives a ready backfill a turn even at cap one", () => {
  const c = new EmbeddingAdmission(card, 1);
  const order = [];
  for (let i = 0; i < 24; i++) {
    const a = start(c, 100 * i, both);
    order.push(a.lane);
    assert.deepEqual(c.tryStart(100 * i, both), { waitMs: Infinity });
    a.finish(100 * i + 90, 200);
  }
  assert.deepEqual(
    order,
    Array(3)
      .fill([...Array(7).fill("query"), "background"])
      .flat(),
  );
});

test("an exhausted background window keeps a query slot and budget", () => {
  const c = new EmbeddingAdmission(card, 2);
  const bg = start(c, 0, { background: 5000 });
  assert.deepEqual(c.tryStart(1, { background: 5000 }), { waitMs: Infinity });
  const q = start(c, 1, both);
  assert.equal(q.lane, "query");
  q.finish(401, "cancel");
  bg.finish(402, 400);
  assert.equal(c.snapshot(402).active, 0);
  assert.equal(c.snapshot(402).minMs.query, Infinity);
  assert.throws(() => q.finish(403, 200), /released/);
});

test("one multiplicative decrease per flight, a later deadline still binds, no speculative debit", () => {
  let count = 0;
  const c = new EmbeddingAdmission(card, 24, {
    random: () => 0,
    limiter: {
      reserve: () => {
        count++;
        return 0;
      },
    },
  });
  const permits = [0, 50, 100].map((t) => start(c, t, { background: 400 }));
  permits[0]!.finish(300, 429, 1000);
  permits[1]!.finish(400, 429, 2000);
  permits[2]!.finish(450, 200);
  assert.equal(c.snapshot(450).window, 8);
  assert.equal(c.snapshot(450).share, 0.6);
  assert.equal(c.snapshot(450).minMs.small, Infinity);
  assert.deepEqual(c.tryStart(500, both), { waitMs: 1900 });
  assert.equal(count, 3);
  const q = start(c, 2400, both);
  assert.equal(q.lane, "query");
  q.finish(2500, 503, 1200);
  assert.equal(c.snapshot(2500).window, 5);
  assert.equal(c.snapshot(2500).holdUntil, 3700);
  assert.equal(c.snapshot(2500).share, 0.6);
});

test("single-axis and unlimited cards remain usable, impossible charges fail before debit", () => {
  for (const quota of [{ rpmLimit: 60 }, { tpmLimit: 6000 }]) {
    const c = new EmbeddingAdmission({ maxBatchSize: 10, ...quota }, 4);
    start(c, 0, { background: 80 }).finish(30, 200);
    const wait = c.tryStart(31, { background: 80 });
    assert.ok("waitMs" in wait && Number.isFinite(wait.waitMs) && wait.waitMs > 0);
    start(c, 31 + wait.waitMs, { background: 80 });
  }
  const c = new EmbeddingAdmission({ maxBatchSize: 1 }, 2);
  start(c, 0, both);
  start(c, 0, both);
  assert.throws(() => new EmbeddingAdmission(card, 0), RangeError);
  assert.throws(
    () => new EmbeddingAdmission(card, 2).tryStart(0, { background: 1_020_001 }),
    RangeError,
  );
});

test("external bounds expire, cannot raise card limits and cannot spend during a zero budget", () => {
  const c = new EmbeddingAdmission(card, 24);
  const signal = { rps: 0, tokensPerSec: 1000, rttMs: 400, sampledAt: 0, expiresAt: 300 };
  c.observeCapacity(0, signal);
  assert.deepEqual(c.tryStart(50, both), { waitMs: 250 });
  c.observeCapacity(299, { ...signal, expiresAt: 299, rps: 200 });
  assert.deepEqual(c.tryStart(299, both), { waitMs: 1 });
  c.observeCapacity(300, {
    ...signal,
    sampledAt: 300,
    rps: 9999,
    tokensPerSec: 1e7,
    expiresAt: 500,
  });
  c.observeCapacity(300, { ...signal, sampledAt: 299, expiresAt: 700 });
  assert.equal(c.snapshot(300).capacity.rps, 25.5);
  start(c, 300, { background: 400 });
  assert.equal(c.snapshot(300).window, 11);
  assert.throws(() => c.observeCapacity(301, { ...signal, rps: NaN }), RangeError);
});

test("a delayed residual quota is an absolute bound, and a provider hold still takes priority", () => {
  const c = new EmbeddingAdmission(card, 24, { random: () => 0 });
  start(c, 0, { background: 400 }).finish(300, 429, 2000);
  c.observeCapacity(500, {
    sampledAt: 200,
    expiresAt: 4000,
    rps: 14,
    tokensPerSec: 20_000,
    rttMs: 800,
  });
  assert.equal(c.snapshot(500).capacity.rps, 14);
  assert.deepEqual(c.tryStart(500, both), { waitMs: 1800 });
  assert.ok(Math.abs(c.snapshot(4000).capacity.rps - 15.3) < 1e-10);
});

test("a refusal by the hard bucket does not consume a soft credit or create a flight", () => {
  let calls = 0;
  const c = new EmbeddingAdmission(card, 2, {
    limiter: { reserve: () => (++calls === 1 ? 10 : 0) },
  });
  assert.deepEqual(c.tryStart(0, { background: 400 }), { waitMs: 10 });
  assert.equal(c.snapshot(0).active, 0);
  assert.equal(start(c, 10, { background: 400 }).lane, "background");
  assert.equal(calls, 2);
});

test("short-lived high samples preserve the floor, a drained path and old minima can rebase", () => {
  const c = new EmbeddingAdmission(card, 24);
  start(c, 0, { background: 400 }).finish(200, 200);
  for (let i = 1; i <= 5; i++) {
    const t = 1000 * i;
    start(c, t, { background: 400 }).finish(t + 500, 200);
    assert.equal(c.snapshot(t + 500).minMs.small, i < 5 ? 200 : 500);
  }
  start(c, 40_000, { background: 400 }).finish(40_580, 200);
  assert.equal(c.snapshot(40_580).minMs.small, 580);
});

test("a stable queue increases Vegas delay at high occupancy and contracts the window", () => {
  const c = new EmbeddingAdmission({ maxBatchSize: 10 }, 9);
  const queue = Array.from({ length: 8 }, () => start(c, 0, { background: 400 }));
  for (let t = 200; t <= 1000; t += 200) {
    for (const a of queue) a.finish(t, 200);
    for (let i = 0; i < 8; i++) queue[i] = start(c, t, { background: 400 });
  }
  // The first epoch straddles the step. The next one contains only congested samples.
  for (let t = 1400; t <= 3400; t += 400) {
    for (let i = 0; i < 8; i++) {
      queue[i]!.finish(t, 200);
      if (t < 3400) queue[i] = start(c, t, { background: 400 });
    }
    assert.equal(c.snapshot(t).minMs.small, 200);
  }
  assert.ok(c.snapshot(3400).window < 8);
});

test("simulation replays exactly, drains pending work and reports loss and coalescing costs", () => {
  const config = { scenario: "shock", cap: 24, mode: "adaptive", seed: 42 } as const;
  const result = simulate(config);
  assert.deepEqual(simulate(config), result);
  assert.equal(result[1]!.queries, 60);
  assert.ok(result[1]!.rejects > 0 && result[1]!.rejects < result[1]!.tries);
  assert.ok(result.every((r) => r.failedItems === 0));
  const burst = { ...config, scenario: "burst" } as const;
  const baseline = simulate({ ...burst, mode: "no-linger" })[0]!;
  const micro = simulate(burst)[0]!;
  assert.equal(micro.docsSec, baseline.docsSec);
  assert.ok(micro.tries < baseline.tries);
});
