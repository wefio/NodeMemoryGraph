import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { DrrNamespaceScheduler } from "../../src/host/http/embedding-piggyback-batcher.ts";
import { exercise, latency, type Pipeline } from "./http-pipeline.ts";
import { measureEgress } from "./http-egress.ts";

const repeat = (n: number, cost = 40): number[] => Array(n).fill(cost);
const range = (n: number) => Array.from({ length: n }, (_, i) => i);

// The HTTP sweeper does not call this class. Isolate its selection policy under equal-length
// backlog, charging one ten-slot transport at a time, without attributing its turns to HTTP.
export function standaloneDrr(large: number, small: number) {
  const drr = new DrrNamespaceScheduler();
  const queue = range(small + 1).map((id) => ({ namespace: String(id), pending: id ? 3 : large }));
  let run = 0;
  let longest = 0;
  let smallAtLargeDrain = 0;
  while (queue[0]!.pending) {
    const next = drr.selectNext(queue);
    assert.ok(next);
    const row = queue[Number(next)]!;
    const count = Math.min(10, row.pending);
    assert.ok(count > 0);
    drr.charge(next, count * 40);
    row.pending -= count;
    run = next === "0" ? run + 1 : 0;
    longest = Math.max(longest, run);
    if (next !== "0") smallAtLargeDrain++;
  }
  return { longestLargeRun: longest, smallServedBeforeLargeDrain: smallAtLargeDrain };
}

async function cold(p: Pipeline) {
  const start = performance.now();
  async function whale() {
    await p.add(0, "bulk0", repeat(100));
    const fill = async () => {
      for (let i = 1; i < 50; i++) await p.add(0, `bulk${i}`, repeat(100));
    };
    const [first] = await Promise.all([p.search(0, "tenant0 cobalt lantern bulk0"), fill()]);
    const last = await p.search(0, "tenant0 cobalt lantern bulk49");
    return {
      firstMs: Math.round(first.ms),
      lastMs: Math.round(last.ms),
      doneMs: Math.round(performance.now() - start),
    };
  }
  async function small(id: number) {
    await p.add(id, "small", repeat(3));
    const result = await p.search(id, `tenant${id} cobalt lantern small`);
    assert.equal(result.data.length, 3);
    return { ms: result.ms, doneMs: performance.now() - start };
  }
  const [big, others] = await Promise.all([
    whale(),
    Promise.all(range(49).map((i) => small(i + 1))),
  ]);
  const status = await p.status();
  assert.ok(status.piggyback.batchesAugmented > 0, "Cross-tenant batches were not exercised");
  return {
    whale: big,
    standaloneDrr: standaloneDrr(5000, 49),
    smallSearchMs: latency(others.map((s) => s.ms)),
    smallWriteAndSearchMs: latency(others.map((s) => s.doneMs)),
    smallBeforeWhale: others.filter((s) => s.doneMs < big.doneMs).length,
  };
}

async function mixed(p: Pipeline, compare = false) {
  const short: number[] = [];
  const mix: number[] = [];
  const solo: number[] = [];
  for (const i of range(40)) {
    const isMixed = i % 4 === 1 || i % 4 === 2;
    const costs = isMixed ? [...repeat(5, 500), ...repeat(5)] : repeat(10);
    await p.add(i, "mixed", costs);
    const hit = await p.search(i, `tenant${i} cobalt lantern mixed`);
    (isMixed ? mix : short).push(hit.ms);
  }
  await p.add(40, "long", repeat(30, 500));
  await p.drain();
  for (const id of range(20)) solo.push((await p.search(id, `tenant${id} cobalt control`)).ms);
  const batches = p.calls.filter((a) => a.query && a.docs.length);
  const paired = batches.filter((a) => a.status === 200 && a.tokens >= 500);
  const over = batches.filter((a) => a.tokens > 600);
  assert.equal(over.length, 0, "Excess foreground document budget under mixed load");
  if (!compare) assert.ok(paired.length > 0, "No mixed foreground call reached the provider");
  assert.ok(
    p.calls.some((a) => !a.query && a.tokens === 5000),
    "Missing long batches",
  );
  return {
    queryOnlyMs: latency(solo),
    shortMs: latency(short),
    mixedMs: latency(mix),
    with500TokenDoc: paired.length,
    over600: paired.length ? over.length : null,
    guardObserved: paired.length > 0,
    mixedMinusShortP95Ms: latency(mix).p95 - latency(short).p95,
  };
}

async function seed(p: Pipeline) {
  // One document suffices to race the cold foreground seed against its own async backfill.
  await p.add(0, "seed", [601]);
  const result = await p.search(0, "cobalt lantern seed");
  const status = await p.drain();
  return {
    mode: result.retrieval_mode,
    foregroundDocTokens: p.calls.filter((a) => a.query).map((a) => a.tokens),
    over600: p.calls.some((a) => a.query && a.tokens > 600),
    releasesForOneRow: status.backpressure.totalReleased,
  };
}

async function cachedSeed(p: Pipeline) {
  // Equal cold histories, but the second tenant reuses the first tenant's query vector.
  const run = async (id: number) => {
    const before = (await p.status()).backpressure.totalReleased;
    const from = p.calls.length;
    await p.add(id, "cold", repeat(10, 500));
    const hit = await p.search(id, "cobalt lantern cold");
    const end = await p.drain();
    const calls = p.calls.slice(from);
    return {
      searchMs: Math.round(hit.ms),
      mode: hit.retrieval_mode,
      released: end.backpressure.totalReleased - before,
      queryBatches: calls.filter((a) => a.query).map((a) => a.tokens),
      docBatches: calls.filter((a) => !a.query).map((a) => a.tokens),
      queryCacheHits: end.queryCache.hits,
    };
  };
  const miss = await run(0);
  const hit = await run(1);
  assert.ok(hit.queryCacheHits > miss.queryCacheHits, "Cold cache reuse did not occur");
  return { miss, hit };
}

type Sample = { ms: number; pending: number; waiters: number; released: number; rejected: number };

export function pressureStats(samples: Sample[], soft: number, hard: number) {
  assert.ok(samples.length >= 2 && soft > 0 && hard > soft);
  const crossings = (mark: number) =>
    samples.slice(1).filter((s, i) => s.pending >= mark && samples[i]!.pending < mark).length;
  let stalled = 0;
  let longest = 0;
  for (const [i, s] of samples.entries()) {
    const prev = samples[i - 1];
    if (!prev) continue;
    stalled = prev.pending > 0 && prev.released === s.released ? stalled + s.ms - prev.ms : 0;
    longest = Math.max(stalled, longest);
  }
  return {
    peakPending: Math.max(...samples.map((s) => s.pending)),
    peakWaiters: Math.max(...samples.map((s) => s.waiters)),
    softCrossings: crossings(soft),
    hardCrossings: crossings(hard),
    longestNoCreditMs: longest,
  };
}

async function shock(p: Pipeline) {
  const start = performance.now();
  const samples: Sample[] = [];
  let finished = false;
  async function monitor() {
    while (!finished) {
      const { pool, backpressure: b } = await p.status();
      samples.push({
        ms: Math.round(performance.now() - start),
        pending: pool.pendingVectors,
        waiters: b.waiters,
        released: b.totalReleased,
        rejected: b.rejectedCount,
      });
      await p.wait(100);
    }
  }
  async function traffic() {
    await p.add(0, "burst", repeat(110));
    const reads = async () => {
      for (const i of range(35)) {
        await p.search(0, `cobalt lantern probe${i}`);
        await p.wait(80);
      }
    };
    const writer = async (id: number) => {
      for (const i of range(3)) await p.add(id, `load${i}`, repeat(20));
    };
    await Promise.all([reads(), ...range(6).map((id) => writer(id + 1))]);
    const stopped = Math.round(performance.now() - start);
    const { backpressure: b } = await p.drain();
    const drained = Math.round(performance.now() - start);
    assert.ok(b.rejectedCount > 0 && b.softHits > 0, "No ingress pressure");
    const recovered = await p.add(0, "recovery", repeat(10));
    assert.equal(recovered, "none");
    await p.drain();
    finished = true;
    return { stopped, drained, b };
  }
  const [{ stopped, drained, b }] = await Promise.all([traffic(), monitor()]);
  const stats = pressureStats(samples, b.softGlobalPending, b.hardGlobalPending);
  const tail = samples.filter((s) => s.ms > stopped && s.ms < drained);
  assert.ok(tail.length, "Missing post-ingress samples");
  const rebounds = tail.slice(1).filter((s, i) => s.pending > tail[i]!.pending).length;
  assert.equal(rebounds, 0, "Pending queue increased after ingress stopped");
  const faults = p.calls.filter((a) => a.cause === "injected");
  assert.deepEqual(
    faults.map((a) => a.status),
    [429, 503, 429, 503],
  );
  const bg = p.calls.filter((a) => !a.query && a.status === 200);
  const during = bg.filter((a) => a.factor === 2);
  assert.ok(during.length && bg.some((a) => a.start > faults.at(-1)!.start && a.factor === 1));
  return {
    ...stats,
    stoppedMs: stopped,
    backgroundDuringShock: during.length,
    postTrafficDrainMs: drained - stopped,
    rebounds,
    samples: samples.filter(
      (s, i) => i % 5 === 0 || s.rejected !== samples[i - 1]?.rejected || s === samples.at(-1),
    ),
  };
}

type Read = Awaited<ReturnType<Pipeline["search"]>>;

export function checkVisible(
  result: Pick<Read, "data" | "rendered">,
  deleted: Set<string>,
  labels: string[],
) {
  for (const hit of result.data) assert.ok(!deleted.has(hit.id), `Deleted ID ${hit.id}`);
  const response = JSON.stringify(result);
  for (const label of labels) assert.ok(!response.includes(label), `Deleted text ${label}`);
  assert.ok(
    result.data.some((hit) => hit.preview.includes(" keep-")),
    "Lost control row",
  );
}

async function cache(p: Pipeline) {
  const tenants = range(3);
  const labels = range(3).map((i) => `victim${i}`);
  const read = (id: number) => p.search(id, "cobalt lantern", 20);
  await Promise.all(
    tenants.map(async (id) => {
      await p.add(id, "keep", [40]);
      for (const label of labels) await p.add(id, label, [40]);
    }),
  );
  await p.drain();
  const known = new Map<number, Read["data"]>();
  for (const id of tenants) {
    const before = await read(id);
    assert.equal(before.retrieval_mode, "hybrid");
    assert.equal(before.data.length, 1 + labels.length);
    known.set(id, before.data);
  }
  const warm = await p.status();
  assert.ok(warm.cache.vectors > 0 && warm.pool.sharedHub.refs >= tenants.length);
  let postDeleteReads = 0;
  async function race(id: number) {
    const deleted = new Set<string>();
    const removed: string[] = [];
    const checked = async () => {
      const result = await read(id);
      assert.equal(result.retrieval_mode, "hybrid");
      checkVisible(result, deleted, removed);
      if (removed.length) postDeleteReads++;
    };
    for (const label of labels) {
      // A read started before the acknowledgement can see either side of this deletion.
      const victim = known.get(id)!.find((r) => r.preview.includes(` ${label}-`));
      assert.ok(victim);
      const [ids] = await Promise.all([p.remove(id, label, 1), ...range(16).map(checked)]);
      assert.deepEqual(ids, [victim.id]);
      deleted.add(ids[0]!);
      removed.push(label);
      await Promise.all(range(16).map(checked));
    }
  }
  await Promise.all(tenants.map(race));
  // Also delete a document whose provider response has not returned yet.
  await p.add(0, "inflight", [500]);
  while (!p.calls.some((a) => a.docs.some((s) => s.includes(" inflight-")))) await p.wait(5);
  const ids = await p.remove(0, "inflight", 1);
  const inFlightAtAck = p.calls.some((a) => a.elapsedMs === undefined && a.tokens === 500);
  assert.ok(inFlightAtAck, "Missed delete/backfill overlap");
  const end = await p.drain();
  checkVisible(await read(0), new Set(ids), [...labels, "inflight-"]);
  assert.ok(end.queryCache.hits > warm.queryCache.hits);
  assert.equal(p.calls.filter((a) => a.query).length, 1);
  return {
    postDeleteReads: postDeleteReads + 1,
    inFlightAtAck,
    warmVectorBytes: warm.cache.vectors,
  };
}

async function fts(p: Pipeline) {
  await p.add(0, "pair", [40, 40]);
  await p.remove(0, "pair", 2);
  return { deleted: 2 };
}

const scenarios = { cold, mixed, shock, cache };
const probes = { seed, cachedSeed, fts };

export async function main(args: string[]) {
  const { values } = parseArgs({
    args,
    options: { scenario: { type: "string" }, "server-root": { type: "string" } },
  });
  const root = resolve(values["server-root"] ?? resolve(import.meta.dirname, "../.."));
  const all = { ...scenarios, ...probes };
  const selected =
    values.scenario === undefined
      ? Object.entries(scenarios)
      : Object.entries(all).filter(([name]) => name === values.scenario);
  const revision = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  if (values.scenario === "egress") return measureEgress(root, revision);
  assert.ok(selected.length, `Expected --scenario ${Object.keys(all).join("|")}|egress`);
  for (const [scenario, run] of selected) {
    const meta = {
      scenario,
      revision,
      at: new Date().toISOString(),
      node: process.version,
      input: "loopback/text-embedding-v4",
    };
    const result = await exercise(root, scenario, (p) =>
      run(p, values["server-root"] !== undefined),
    );
    console.log(JSON.stringify({ ...meta, ...result }));
  }
}

if (import.meta.main) await main(process.argv.slice(2));
