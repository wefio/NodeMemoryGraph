import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  CF_MAX_NEIGHBORS_PER_ITEM,
  InMemoryImplicitCfStore,
  computeCfAssociationScore,
} from "../../src/engine/operators/implicit-cf-graph.ts";
import {
  ensureSqliteImplicitCf,
  readSqliteImplicitCfNeighbors,
  recordSqliteImplicitCf,
} from "../../src/backends/sqlite/sqlite-implicit-cf.ts";

const NS = "cf-math";

test("SQLite reads all CF seeds in one indexed query and keeps reference order and scores", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  ensureSqliteImplicitCf(db);
  const store = new InMemoryImplicitCfStore();
  const now = "2026-11-30T00:00:00.000Z";
  for (const [sessionId, memoryIds] of [
    ["a", ["first", "target"]],
    ["b", ["second", "target"]],
    ["c", ["second", "other"]],
  ] as const) {
    const input = { namespace: NS, sessionId, memoryIds, now };
    store.record(input);
    recordSqliteImplicitCf(db, input);
  }
  recordSqliteImplicitCf(db, {
    namespace: "other",
    sessionId: "a",
    memoryIds: ["first", "secret"],
    now,
  });
  const prepare = t.mock.method(db, "prepare");
  const seeds = ["second", "first", "missing", "second"];
  assert.deepEqual(readSqliteImplicitCfNeighbors(db, NS, seeds), store.neighbors(NS, seeds));
  assert.equal(prepare.mock.callCount(), 1);
});

function record(
  store: InMemoryImplicitCfStore,
  sessionId: string,
  memoryIds: string[],
  signal?: "co_get" | "remember_closure" | "helpful" | "contradicted",
) {
  store.record({ namespace: NS, sessionId, memoryIds, ...(signal ? { signal } : {}) });
}

test("cold-start pairs stay weak while repeated independent sessions converge", () => {
  const score = (sessions: number) =>
    computeCfAssociationScore({
      coCount: sessions,
      posCredit: 0,
      negPenalty: 0,
      sourceCount: sessions,
      targetCount: sessions,
    });
  assert.ok(score(1) < 0.3);
  assert.ok(score(2) >= 0.46);
  assert.ok(score(3) > score(2));
});

test("hub memories are squashed below specifically co-used memories", () => {
  const hub = computeCfAssociationScore({
    coCount: 3,
    posCredit: 0,
    negPenalty: 0,
    sourceCount: 3,
    targetCount: 60,
  });
  const specific = computeCfAssociationScore({
    coCount: 3,
    posCredit: 0,
    negPenalty: 0,
    sourceCount: 3,
    targetCount: 3,
  });
  assert.ok(hub < 0.36 && specific > hub);
});

test("negative evidence lowers the score", () => {
  const base = { coCount: 3, posCredit: 0, sourceCount: 3, targetCount: 3 };
  const clean = computeCfAssociationScore({ ...base, negPenalty: 0 });
  const penalized = computeCfAssociationScore({ ...base, negPenalty: 3 });
  assert.ok(penalized < clean);
});

test("repeated reads in one session count as a single vote", () => {
  const store = new InMemoryImplicitCfStore();
  for (let i = 0; i < 10; i += 1) record(store, "same", ["a", "b"]);
  const [neighbor] = store.neighbors(NS, ["a"]);
  assert.equal(neighbor?.targetMemoryId, "b");
  assert.equal(neighbor?.coCount, 1);
  assert.equal(neighbor?.sourceCount, 1);
});

test("remember closure only counts after reads in the same session", () => {
  const store = new InMemoryImplicitCfStore();
  record(store, "cold", ["fix"], "remember_closure");
  assert.deepEqual(store.neighbors(NS, ["fix"]), []);
  record(store, "warm", ["symptom"]);
  record(store, "warm", ["fix"], "remember_closure");
  const [neighbor] = store.neighbors(NS, ["symptom"]);
  assert.equal(neighbor?.targetMemoryId, "fix");
  assert.ok((neighbor?.posCredit ?? 0) > 0);
});

test("outgoing neighbors are bounded and keep the strongest", () => {
  const store = new InMemoryImplicitCfStore();
  for (let i = 0; i < CF_MAX_NEIGHBORS_PER_ITEM + 6; i += 1) {
    record(store, `weak-${i}`, ["anchor", `weak-${i}`]);
  }
  for (const session of ["s1", "s2", "s3"]) record(store, session, ["anchor", "strong"]);
  const neighbors = store.neighbors(NS, ["anchor"], 64);
  assert.ok(neighbors.length <= CF_MAX_NEIGHBORS_PER_ITEM);
  assert.equal(neighbors[0]?.targetMemoryId, "strong");
});

test("helpful and contradicted votes move the score in opposite directions", () => {
  const store = new InMemoryImplicitCfStore();
  record(store, "s1", ["a", "b"]);
  record(store, "s2", ["a", "b"]);
  const base = store.neighbors(NS, ["a"])[0]!.score;
  record(store, "s3", ["a", "b"], "helpful");
  const boosted = store.neighbors(NS, ["a"])[0]!.score;
  record(store, "s4", ["a", "b"], "contradicted");
  const mixed = store.neighbors(NS, ["a"])[0]!.score;
  assert.ok(boosted > base);
  assert.ok(mixed < boosted);
});
