import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  dimensions,
  mockProvider,
  model,
  SecondBucket,
  serviceMs,
  upstreamPolicy,
} from "../../evals/concurrency/http-embedding-mock.ts";
import { checkVisible, main, pressureStats } from "../../evals/concurrency/http-pipeline-chaos.ts";
import { document, latency } from "../../evals/concurrency/http-pipeline.ts";
import { observeSqlite } from "../../evals/concurrency/http-sqlite-observer.ts";
import { estimateEmbeddingTokens } from "../../src/providers/embedding-model-cards.ts";
import { boundary } from "../helpers/boundaries.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";

test("v4 mock uses the measured knots, a discrete second and bounded loss bursts", () => {
  assert.deepEqual([0, 400, 5000].map(serviceMs), [52, 74, 360]);
  for (const { value } of boundary(600, { label: "doc tokens", neighbors: [-1, 1] }))
    assert.equal(estimateEmbeddingTokens([document(0, "input", value)]), value);
  const bucket = new SecondBucket();
  for (let i = 0; i < 30; i++) assert.ok(bucket.take(17));
  assert.equal(bucket.take(1016), false);
  assert.ok(bucket.take(1017));
  for (let i = 0; i < 30; i++) assert.ok(bucket.take(6017));
  assert.equal(bucket.take(6017), false);
  assert.equal(upstreamPolicy(5, false, true).status, 200);
  assert.equal(upstreamPolicy(14, true, false).cause, "bucket");
  assert.deepEqual(
    [3, 4, 48, 49].map((n) => upstreamPolicy(n, true, true).factor),
    [1, 2, 2, 1],
  );
});

test("the loopback server caps actual HTTP calls, reports retryable errors and resets quota", async () => {
  let now = 0;
  const mock = await mockProvider(true, () => now);
  const request = (input: string[]) =>
    fetch(mock.baseUrl + "/embeddings", {
      method: "POST",
      body: JSON.stringify({ model, dimensions, input }),
      signal: AbortSignal.timeout(5000),
    });
  try {
    const burst = await Promise.all(Array.from({ length: 31 }, () => request(["Q:repeat"])));
    const replies = await Promise.all(burst.map((r) => r.json()));
    assert.equal(burst.filter((r) => r.status === 503).length, 1);
    const throttled = burst.filter((r) => r.status === 429);
    assert.equal(throttled.length, 3);
    assert.ok(throttled.every((r) => r.headers.get("retry-after") === "1"));
    assert.equal(replies.filter((r) => r.error?.message === "bucket").length, 1);
    assert.equal(replies.filter((r) => r.data?.[0].embedding.length === 1024).length, 27);
    now = 1000;
    const paired = await request(["Q:find", document(0, "x", 500)]);
    assert.equal(paired.status, 200);
    const { data } = await paired.json();
    assert.deepEqual(
      data.map((row: { index: number }) => row.index),
      [0, 1],
    );
    assert.notDeepEqual(data[0].embedding, data[1].embedding);
    assert.equal(mock.attempts.at(-1)?.tokens, 500);
    assert.deepEqual(mock.errors, []);
    const invalid = await request(Array(11).fill("oversize"));
    assert.equal(invalid.status, 400);
    await invalid.text();
  } finally {
    await mock.close();
  }
});

test("a deleted ID or text in either search representation fails even with a surviving row", () => {
  const keep = { id: "a", preview: "tenant0 cobalt lantern keep-0" };
  const visible = (id: string, rendered: string) =>
    checkVisible({ data: [keep, { id, preview: "other" }], rendered }, new Set(["gone"]), [
      "victim",
    ]);
  visible("b", "ok");
  assert.throws(() => visible("gone", "ok"), /Deleted ID/u);
  assert.throws(() => visible("b", "tenant0 victim-0"), /Deleted text/u);
  assert.throws(() => checkVisible({ data: [], rendered: "" }, new Set(), []), /control row/u);
});

test("pressure counts upward crossings and time with pending work but no credits", () => {
  const samples = [0, 4, 8, 8, 1, 4, 0].map((pending, i) => ({
    ms: i * 100,
    pending,
    waiters: Number(pending > 4),
    released: i < 4 ? 0 : i,
    rejected: 0,
  }));
  assert.deepEqual(pressureStats(samples, 4, 8), {
    peakPending: 8,
    peakWaiters: 1,
    softCrossings: 2,
    hardCrossings: 1,
    longestNoCreditMs: 200,
  });
  assert.throws(() => latency([]));
  assert.throws(() => latency([Number.NaN]));
});

test("SQLite telemetry detects a writer lock even when the child catches the failure", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-busy-"));
  t.after(() => removeTempDirectory(dir));
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { DatabaseSync } from "node:sqlite";
    const owner = new DatabaseSync("lock.db");
    const other = new DatabaseSync("lock.db");
    owner.exec("BEGIN IMMEDIATE");
    try { other.exec("BEGIN IMMEDIATE"); }
    catch (error) { if (error.errcode !== 5) throw error; }
    other.close();
    owner.close();
  `,
    ],
    {
      cwd: dir,
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, NODE_OPTIONS: observeSqlite },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /SQLITE_BUSY exec/u);
});

test("the command rejects unknown scenarios and drains a real temporary server", async () => {
  await assert.rejects(main(["--scenario", "missing"]), /Expected --scenario/u);
  const entry = resolve(import.meta.dirname, "../../evals/concurrency/http-pipeline-chaos.ts");
  const row = JSON.parse(
    execFileSync(process.execPath, [entry, "--scenario", "seed"], {
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, NMG_EMBED_PROVIDER: "unusable", NMG_EMBED_BASE_URL: "invalid" },
    }),
  );
  assert.equal(row.scenario, "seed");
  assert.equal(row.live, 1);
  assert.equal(row.addMs.n, 1);
  assert.equal(row.searchMs.n, 1);
  assert.equal(row.pool.pendingVectors, 0);
  assert.ok(row.upstream.successfulDocInputs >= 1);
});
