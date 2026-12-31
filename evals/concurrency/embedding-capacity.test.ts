import assert from "node:assert/strict";
import { test } from "node:test";
import { BeijingQuota, beijingPhases, serviceMs } from "./embedding-beijing.ts";
import { EmbeddingCapacityEstimator } from "./embedding-capacity.ts";
import { study } from "./embedding-capacity-study.ts";
import { simulate, simulatePair } from "./embedding-sim.ts";

const card = { rpmLimit: 1800, tpmLimit: 1_200_000 };
const local = { rps: 25.5, tokensPerSec: 17_000 };
function create(probes = true) {
  return new EmbeddingCapacityEstimator(card, { probes, random: () => 0 });
}
function issue(e: EmbeddingCapacityEstimator, at: number, tokens = 200, active = 1) {
  return e.start({ at, lane: "background", tokens, active });
}
function train(
  e: EmbeddingCapacityEstimator,
  from: number,
  count: number,
  interval = 50,
  tokens = 200,
) {
  for (let i = 0; i < count; i++) {
    const at = from + i * interval;
    const t = issue(e, at, tokens);
    assert.equal(t.probe, false);
    e.finish(t, at + 40, 200);
  }
}
function primed(probes = true) {
  const e = create(probes);
  train(e, 0, 40);
  e.finish(issue(e, 2000), 2040, 429, 1000);
  train(e, 3100, 128);
  return e;
}

test("unknown or invalid budgets cannot silently become an estimate", () => {
  for (const rpmLimit of [0, -1, Infinity, NaN, undefined]) {
    assert.throws(
      () =>
        new EmbeddingCapacityEstimator({ ...card, rpmLimit }, { probes: true, random: () => 0 }),
      RangeError,
    );
  }
  assert.throws(() => issue(create(), 0, 0), RangeError);
  const e = create();
  e.finish(issue(e, 0), 40, 429);
  assert.equal(e.snapshot(40).quietUntil, 540);
  train(e, 600, 50);
  assert.equal(e.sample(3100, local, true), undefined);
  assert.equal(e.snapshot(3100).rps, 30);
});

test("a lone start before an idle second cannot identify a token limit", () => {
  const e = create();
  e.finish(issue(e, 0), 40, 200);
  e.finish(issue(e, 1200), 1240, 429);
  assert.equal(e.sample(1800, local, true), undefined);
  assert.equal(e.snapshot(1800).tokensPerSec, 20_000);
});

test("delayed quota responses use send-time pressure, cut once and extend the hold", () => {
  const e = create();
  train(e, 0, 40);
  const a = issue(e, 2000);
  const b = issue(e, 2050);
  const old = issue(e, 2100);
  e.finish(b, 2200, 429, 1000);
  e.finish(a, 2300, 429, 2000);
  e.finish(old, 2400, 200);
  const state = e.snapshot(2400);
  assert.equal(state.cuts, 1);
  assert.equal(state.quietUntil, 4300);
  assert.ok(Math.abs(state.rps - 18.8) < 1e-8);
  assert.equal(state.tokensPerSec, 20_000);
  assert.equal(e.sample(4299, local, true), undefined);
  assert.equal(e.sample(4300, local, true)!.rttMs, 40);
  assert.equal(e.sample(4300, local, true), undefined);
  assert.equal(e.sample(8000, local, true), undefined);
  train(e, 32000, 2);
  assert.equal(e.sample(32100, local, true)!.expiresAt, 32200);
  assert.equal(e.sample(32200, local, true), undefined);
});

test("a long-batch rejection reduces only the token budget and errors supply no quota evidence", () => {
  const e = create();
  train(e, 0, 4, 500, 5000);
  e.finish(issue(e, 2000, 5000), 2040, 429, NaN);
  const sample = e.sample(2540, local, false)!;
  assert.equal(sample.rps, 30);
  assert.equal(sample.tokensPerSec, 9400);
  for (const status of ["timeout", "network", 503, "cancel"] as const) {
    e.finish(issue(e, 3000), 3100, status);
  }
  assert.equal(e.snapshot(3100).cuts, 1);
  assert.equal(e.snapshot(3100).tokensPerSec, 9400);
});

test("only one real background start can spend the probe, within the local allowance", () => {
  const e = primed();
  const base = e.snapshot(9500).rps;
  assert.equal(e.sample(9500, local, false)!.rps, base);
  assert.equal(e.sample(9501, { ...local, rps: 15 }, true)!.rps, base);
  const offer = e.sample(9502, { ...local, rps: 20 }, true)!;
  assert.equal(offer.rps, 20);
  const probe = issue(e, 9502);
  assert.ok(probe.probe);
  const other = issue(e, 9503);
  assert.ok(!other.probe);
  assert.equal(e.sample(9504, local, true)!.rps, base);
  e.finish(other, 9543, 200);
  e.finish(probe, 9550, 200);
  assert.equal(e.sample(9551, local, true)!.rps, base * 1.05);
  assert.equal(e.snapshot(32040).rps, 30);
  assert.equal(primed(false).sample(9500, local, true)!.rps, base);
});

test("query arrival, a 429 and a congestion knee each stop an outstanding increase", () => {
  const e = primed();
  const base = e.snapshot(9500).rps;
  assert.ok(e.sample(9500, local, true)!.rps > base);
  assert.equal(e.sample(9501, local, false)!.rps, base);
  const q = e.start({ at: 9501, lane: "query", active: 1, tokens: 14 });
  assert.equal(q.probe, false);
  e.finish(q, 9701, 200);
  assert.equal(e.sample(9702, local, true)!.rttMs, 40);
  const rejected = primed();
  rejected.sample(9500, local, true);
  rejected.finish(issue(rejected, 9500), 9540, 429, 2000);
  assert.equal(rejected.sample(11_539, local, true), undefined);
  assert.ok(rejected.snapshot(11_540).rps <= base);
  const knee = primed();
  const tickets = Array.from({ length: 5 }, (_, i) => issue(knee, 9500 + i, 200, 3));
  for (const t of tickets) knee.finish(t, t.at + 100, 200);
  assert.equal(knee.snapshot(9605).knees, 1);
  assert.equal(knee.sample(9605, local, true)!.rps, base);
});

test("Beijing service anchors are distinct from the shifted per-second quota", () => {
  assert.equal(serviceMs("query", 14, 1, 0.5), 52);
  assert.equal(serviceMs("query", 14, 1, 0.95), 58);
  assert.equal(serviceMs("background", 200, 1, 0.5), 74);
  assert.equal(serviceMs("background", 200, 4, 0.5), 82);
  assert.equal(serviceMs("background", 5170, 1, 0.5), 360);
  assert.equal(serviceMs("background", 5170, 16, 0.5), 354);
  const quota = new BeijingQuota(233);
  const phase = beijingPhases("bj-short")[0]!;
  const attempts = Array.from({ length: 63 }, (_, i) => quota.accept(10 * i, phase, 200));
  assert.equal(attempts.filter(Boolean).length, 30);
  for (let i = 0; i < 32; i++) assert.equal(quota.accept(766, phase, 200), false);
  assert.equal(quota.accept(767, phase, 200), true);
  const tpm = beijingPhases("bj-tpm")[1]!;
  assert.equal(quota.accept(60_000, tpm, 5170), true);
  assert.equal(quota.accept(60_000, tpm, 5170), false);
  assert.equal(quota.accept(60_150, tpm, 5170), true);
});

test("an uncongested bucket needs no probe or extra request and no hidden capacity feed", () => {
  const c = { scenario: "bj-short", cap: 24, seed: 42 } as const;
  const a = simulate({ ...c, mode: "adaptive" })[0]!;
  const b = simulate({ ...c, mode: "estimated" })[0]!;
  assert.equal(a.tries, b.tries);
  assert.equal(a.docs, b.docs);
  assert.equal(b.learnedSeconds, 0);
  assert.equal(b.probes + b.rejects, 0);
  assert.ok(b.utilPct > 98);
  const hidden = simulate({ ...c, scenario: "bj-hidden", mode: "estimated" })[1]!;
  assert.equal(hidden.tpsMae, 17_200);
  assert.ok(hidden.rpsMae! > 0);
});

test("two independently seeded clients contend for one budget, with deterministic paired totals", () => {
  const c = { scenario: "bj-race", cap: 24, mode: "estimated", seed: 42 } as const;
  const [a, b] = simulatePair(c);
  assert.notEqual(a.seed, b.seed);
  assert.ok(a.rejects + b.rejects > 0);
  assert.ok(a.ok + b.ok <= 121 * 30);
  assert.equal(a.failedQueries + b.failedQueries, 0);
  assert.equal(a.rpsMae, null);
  const r = study("bj-race", [42]);
  assert.deepEqual(r.raw.estimated[0], [a, b]);
  const result = r.results[0]!;
  assert.equal(result.estimated.docsSec, (a.docs + b.docs) / 120);
  assert.equal(result.estimated.qP95, Math.max(a.qP95, b.qP95));
  assert.equal(result.passive.probes, 0);
  assert.equal(r.raw.mixed![0]![1]!.mode, "adaptive");
});

test("whole-run rates are duration weighted and bootstrap differences are seed-paired", () => {
  const { raw, results } = study("bj-shared", [42, 43]);
  const total = results[0]!;
  const rate = (rows: typeof raw.estimated) => rows.flat().reduce((v, r) => v + r.docs, 0) / 480;
  assert.equal(total.estimated.docsSec, rate(raw.estimated));
  assert.ok(
    Math.abs(total.vsLocal.docsSec.delta - (rate(raw.estimated) - rate(raw.adaptive))) < 1e-9,
  );
  assert.ok(total.estimated.probes! > 0);
  assert.ok(total.estimated.probePct! < 1);
  assert.equal(total.estimated.failures, 0);
  assert.equal(results[1]!.vsLocal.docsSec.hi, 0);
});
