import assert from "node:assert/strict";
import test from "node:test";

import { parseLocalMemoryHttpConfig } from "../../src/host/http/local-memory-http-config.ts";
import {
  createTenantPolicer,
  type TenantPolicerDecision,
  type TenantPolicerOptions,
} from "../../src/host/http/tenant-policer.ts";

function fixture(options: TenantPolicerOptions, start = 0) {
  let now = start;
  const policer = createTenantPolicer(options, () => now);
  assert.ok(policer);
  return { policer, advance: (ms: number) => (now += ms) };
}

function rejected(decision: TenantPolicerDecision, code: string, seconds: number) {
  assert.equal(decision.action, "reject");
  assert.equal(decision.status, 429);
  assert.equal(decision.error.code, code);
  assert.ok(decision.error.message.length > 0);
  assert.equal(decision.retryAfterSeconds, seconds);
  assert.deepEqual(decision.headers, { "Retry-After": String(seconds) });
}

const alice = { tenantId: "a", userId: "alice" };
const bob = { tenantId: "a", userId: "bob" };
const other = { tenantId: "b", userId: "alice" };

test("no thresholds means no controller, clock reads or HTTP config field", () => {
  for (const tenantPolicer of [undefined, {}, { tenantRpm: 0, embeddingTokensPerDay: 0 }]) {
    const config = parseLocalMemoryHttpConfig(
      { databasePath: "db", tenantPolicer },
      "http.json",
      {},
    );
    assert.ok(!Object.hasOwn(config, "tenantPolicer"));
    assert.equal(
      createTenantPolicer(tenantPolicer, () => assert.fail("clock read")),
      undefined,
    );
  }
});

test("HTTP config accepts independent rate units and validates the same limits as direct callers", () => {
  const read = (tenantPolicer: unknown) =>
    parseLocalMemoryHttpConfig({ databasePath: "db", tenantPolicer }, "http.json", {})
      .tenantPolicer;
  const options = {
    tenantRpm: 100,
    tenantBurst: 8,
    userRps: 1,
    userBurst: 2,
    embeddingTokensPerWindow: 500,
    embeddingWindowMs: 20_000,
    embeddingTokensPerDay: 8_000,
  };
  assert.deepEqual(read(options), options);
  for (const invalid of [
    null,
    [],
    "10",
    { rpm: 5 },
    { userRpm: -1 },
    { tenantRps: 1.2 },
    { userRps: 2, userRpm: 3 },
    { tenantRps: 1, tenantRpm: 1 },
    { tenantBurst: Infinity },
    { userBurst: "1" },
    { embeddingWindowMs: 0 },
    { embeddingTokensPerWindow: NaN },
    { embeddingTokensPerDay: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    assert.throws(() => read(invalid), /tenantPolicer/u);
  }
  assert.throws(() => createTenantPolicer({ userRps: 2, userRpm: 3 }), /tenantPolicer/u);
});

test("RPM starts full, absorbs only the configured burst and preserves fractional refills", () => {
  const { policer, advance } = fixture({ tenantRpm: 3, tenantBurst: 2 });
  assert.equal(policer.admit(alice).action, "allow");
  assert.equal(policer.admit(bob).action, "allow");
  rejected(policer.admit(alice), "tenant_rate_limit_exceeded", 20);
  assert.equal(policer.admit(other).action, "allow");
  advance(19_999);
  rejected(policer.admit(bob), "tenant_rate_limit_exceeded", 1);
  advance(1);
  assert.equal(policer.admit(bob).action, "allow");
  advance(600_000);
  assert.equal(policer.admit(alice).action, "allow");
  assert.equal(policer.admit(alice).action, "allow");
  rejected(policer.admit(alice), "tenant_rate_limit_exceeded", 20);
});

test("nested user buckets isolate tenants, share a missing-user bucket and never debit on refusal", () => {
  const { policer, advance } = fixture({ tenantRps: 2, userRps: 1 });
  assert.equal(policer.admit(alice).action, "allow");
  rejected(policer.admit(alice), "user_rate_limit_exceeded", 1);
  assert.equal(policer.admit(other).action, "allow");
  assert.equal(policer.admit(bob).action, "allow");
  rejected(policer.admit({ tenantId: "a" }), "tenant_rate_limit_exceeded", 1);
  advance(500);
  assert.equal(policer.admit({ tenantId: "a" }).action, "allow");
  rejected(policer.admit({ tenantId: "a" }), "user_rate_limit_exceeded", 1);
  advance(500);
  assert.equal(policer.admit(bob).action, "allow");
});

test("rolling TPM waits for enough charges and releases them at the exact cutoff", () => {
  const { policer, advance } = fixture({ embeddingTokensPerWindow: 10 });
  assert.equal(policer.reserveEmbedding("a", 3).action, "allow");
  advance(3_500);
  assert.equal(policer.reserveEmbedding("a", 4).action, "allow");
  advance(1_000);
  assert.equal(policer.reserveEmbedding("a", 3).action, "allow");
  rejected(policer.reserveEmbedding("a", 4), "embedding_window_limit_exceeded", 59);
  rejected(policer.reserveEmbedding("a", 3), "embedding_window_limit_exceeded", 56);
  assert.equal(policer.reserveEmbedding("b", 10).action, "allow");
  advance(55_499);
  rejected(policer.reserveEmbedding("a", 3), "embedding_window_limit_exceeded", 1);
  advance(1);
  assert.equal(policer.reserveEmbedding("a", 3).action, "allow");
  rejected(policer.reserveEmbedding("a", 1), "embedding_window_limit_exceeded", 4);
  advance(3_500);
  assert.equal(policer.reserveEmbedding("a", 4).action, "allow");
});

test("a short window keeps same-millisecond charges exact at the safe integer limit", () => {
  const limit = Number.MAX_SAFE_INTEGER;
  const { policer, advance } = fixture({ embeddingTokensPerWindow: limit, embeddingWindowMs: 37 });
  assert.equal(policer.reserveEmbedding("a", limit - 1).action, "allow");
  assert.equal(policer.reserveEmbedding("a", 1).action, "allow");
  advance(36);
  rejected(policer.reserveEmbedding("a", 1), "embedding_window_limit_exceeded", 1);
  assert.equal(policer.snapshot().tenants[0]!.embeddingWindowTokens, limit);
  advance(1);
  assert.equal(policer.reserveEmbedding("a", limit).action, "allow");
});

test("UTC midnight clears daily usage without clearing a longer rolling restriction", () => {
  const { policer, advance } = fixture(
    {
      embeddingTokensPerWindow: 5,
      embeddingWindowMs: 5_000,
      embeddingTokensPerDay: 6,
    },
    Date.UTC(2026, 11, 31, 23, 59, 51),
  );
  assert.equal(policer.reserveEmbedding("a", 5).action, "allow");
  rejected(policer.reserveEmbedding("a", 2), "embedding_daily_limit_exceeded", 9);
  advance(7_500);
  assert.equal(policer.reserveEmbedding("a", 1).action, "allow");
  rejected(policer.reserveEmbedding("a", 1), "embedding_daily_limit_exceeded", 2);
  rejected(policer.reserveEmbedding("a", 5), "embedding_window_limit_exceeded", 5);
  advance(1_500);
  assert.equal(policer.snapshot().tenants[0]!.embeddingDayTokens, 0);
  rejected(policer.reserveEmbedding("a", 5), "embedding_window_limit_exceeded", 4);
  assert.equal(policer.reserveEmbedding("a", 4).action, "allow");
  assert.equal(policer.reserveEmbedding("b", 5).action, "allow");
});

test("request and token charges commit together, while background reservations skip ingress", () => {
  const { policer } = fixture({ tenantRpm: 1, userRpm: 2, embeddingTokensPerDay: 10 });
  assert.equal(policer.reserveEmbedding("a", 8).action, "allow");
  rejected(
    policer.admit({ ...alice, embeddingTokens: 3 }),
    "embedding_daily_limit_exceeded",
    86_400,
  );
  assert.equal(policer.admit({ ...bob, embeddingTokens: 1 }).action, "allow");
  rejected(policer.admit({ ...alice, embeddingTokens: 1 }), "tenant_rate_limit_exceeded", 60);
  assert.equal(policer.reserveEmbedding("a", 1).action, "allow");
  assert.equal(policer.snapshot().tenants[0]!.embeddingDayTokens, 10);
  assert.equal(policer.admit({ ...other, embeddingTokens: 10 }).action, "allow");
});

test("same-tick requests and dispatches share the last tokens without overshooting either tenant", async () => {
  const { policer } = fixture({
    tenantRpm: 7,
    embeddingTokensPerWindow: 12,
    embeddingTokensPerDay: 15,
  });
  const results = await Promise.all(
    Array.from({ length: 64 }, (_, n) =>
      Promise.resolve().then(() => {
        const a = policer.admit({ ...alice, embeddingTokens: 2 });
        const b =
          n % 2 === 0
            ? policer.reserveEmbedding("b", 3)
            : policer.admit({ ...other, embeddingTokens: 3 });
        return { a, b };
      }),
    ),
  );
  assert.equal(results.filter(({ a }) => a.action === "allow").length, 6);
  assert.equal(results.filter(({ b }) => b.action === "allow").length, 4);
  assert.deepEqual(policer.snapshot(), {
    allowedCount: 10,
    rejectedCount: 118,
    rejectedByCode: { embedding_window_limit_exceeded: 118 },
    tenants: [
      {
        tenantId: "a",
        activeUsers: 0,
        requestTokens: 1,
        embeddingWindowTokens: 12,
        embeddingDayTokens: 12,
      },
      {
        tenantId: "b",
        activeUsers: 0,
        requestTokens: 5,
        embeddingWindowTokens: 12,
        embeddingDayTokens: 12,
      },
    ],
  });
  // A zero-cost operation can still use the last request credit.
  assert.equal(policer.admit(alice).action, "allow");
  rejected(policer.admit(bob), "tenant_rate_limit_exceeded", 9);
});

test("parallel callers cannot spend the same last user, tenant or daily credit", async () => {
  const { policer } = fixture({ tenantRps: 5, userRps: 2, embeddingTokensPerDay: 6 });
  const admitBatch = (userId: string) =>
    Promise.all(
      Array.from({ length: 10 }, () =>
        Promise.resolve().then(() => policer.admit({ tenantId: "a", userId, embeddingTokens: 1 })),
      ),
    );
  const batches = await Promise.all(["u1", "u2", "u3"].map(admitBatch));
  assert.deepEqual(
    batches.map((batch) => batch.filter((d) => d.action === "allow").length),
    [2, 2, 1],
  );
  const reservations = await Promise.all(
    Array.from({ length: 10 }, () =>
      Promise.resolve().then(() => policer.reserveEmbedding("a", 1)),
    ),
  );
  assert.equal(reservations.filter((d) => d.action === "allow").length, 1);
  assert.equal(policer.snapshot().tenants[0]!.embeddingDayTokens, 6);
});

test("invalid and impossible costs never debit or retain a caller", () => {
  const { policer } = fixture({
    tenantRpm: 1,
    embeddingTokensPerWindow: 3,
    embeddingTokensPerDay: 5,
  });
  for (const cost of [-1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => policer.admit({ ...alice, embeddingTokens: cost }), /embeddingTokens/u);
    assert.throws(() => policer.reserveEmbedding("a", cost), /embeddingTokens/u);
  }
  rejected(policer.admit({ ...alice, embeddingTokens: 4 }), "embedding_request_too_large", 1);
  assert.deepEqual(policer.snapshot().tenants, []);
  assert.equal(policer.admit({ ...alice, embeddingTokens: 3 }).action, "allow");
  assert.equal(policer.reserveEmbedding("a", 0).action, "allow");
  const daily = fixture({ embeddingTokensPerDay: 2 }).policer;
  rejected(daily.reserveEmbedding("a", 3), "embedding_request_too_large", 1);
  assert.equal(daily.reserveEmbedding("a", 2).action, "allow");
});

test("snapshots are detached, hide user IDs and reclaim only fully replenished state", () => {
  const { policer, advance } = fixture({ userRpm: 1, userBurst: 2, embeddingTokensPerWindow: 4 });
  assert.equal(policer.admit({ ...alice, embeddingTokens: 3 }).action, "allow");
  assert.equal(policer.admit(alice).action, "allow");
  rejected(policer.admit(alice), "user_rate_limit_exceeded", 60);
  const snapshot = policer.snapshot();
  assert.doesNotMatch(JSON.stringify(snapshot), /alice/u);
  assert.equal(snapshot.tenants[0]!.activeUsers, 1);
  snapshot.tenants[0]!.embeddingWindowTokens = 0;
  snapshot.rejectedByCode.user_rate_limit_exceeded = 100;
  assert.equal(policer.snapshot().tenants[0]!.embeddingWindowTokens, 3);
  advance(60_000);
  assert.equal(policer.snapshot().tenants[0]!.embeddingWindowTokens, 0);
  assert.equal(policer.admit(alice).action, "allow");
  rejected(policer.admit(alice), "user_rate_limit_exceeded", 60);
  advance(120_000);
  assert.deepEqual(policer.snapshot(), {
    allowedCount: 3,
    rejectedCount: 2,
    rejectedByCode: { user_rate_limit_exceeded: 2 },
    tenants: [],
  });
});

test("clock rollback across midnight cannot mint another full day or refill twice", () => {
  const { policer, advance } = fixture({ tenantRps: 1, embeddingTokensPerDay: 1 }, 86_400_000);
  assert.equal(policer.admit({ ...alice, embeddingTokens: 1 }).action, "allow");
  advance(-2_000);
  rejected(policer.reserveEmbedding("a", 1), "embedding_daily_limit_exceeded", 86_400);
  rejected(policer.admit(alice), "tenant_rate_limit_exceeded", 1);
  advance(2_999);
  rejected(policer.admit(alice), "tenant_rate_limit_exceeded", 1);
  advance(1);
  assert.equal(policer.admit(bob).action, "allow");
  rejected(policer.reserveEmbedding("a", 1), "embedding_daily_limit_exceeded", 86_399);
});

test("rate and budget refusals select the longest delay and do not charge another user", () => {
  const { policer, advance } = fixture({
    tenantRps: 1,
    userRpm: 2,
    userBurst: 1,
    embeddingTokensPerWindow: 4,
  });
  assert.equal(policer.admit({ ...alice, embeddingTokens: 4 }).action, "allow");
  rejected(policer.admit(alice), "user_rate_limit_exceeded", 30);
  rejected(policer.admit({ ...alice, embeddingTokens: 1 }), "embedding_window_limit_exceeded", 60);
  rejected(policer.admit(bob), "tenant_rate_limit_exceeded", 1);
  advance(1_000);
  assert.equal(policer.admit(bob).action, "allow");
  assert.equal(policer.snapshot().tenants[0]!.activeUsers, 2);
});
