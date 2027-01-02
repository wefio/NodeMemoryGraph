import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

import { parseLocalMemoryHttpConfig } from "../../src/host/http/local-memory-http-config.ts";
import { parseImageS3, s3ObjectUrl } from "../../src/host/http/image-objects.ts";

const fixtureDir = resolve("local-http-config-fixture");
const path = resolve(fixtureDir, "http.json");
const base = { databasePath: "memory.sqlite" };

test("HTTP config resolves relative DB paths and defaults to an unauthenticated loopback listener", () => {
  assert.deepEqual(parseLocalMemoryHttpConfig(base, path, {}), {
    databasePath: resolve(fixtureDir, "memory.sqlite"),
    host: "127.0.0.1",
    port: 8787,
    apiKey: undefined,
    defaultTopK: 20,
    maxRequestBytes: 48 * 1024 * 1024,
  });
});

test("HTTP config honors explicit bind, port zero, search and body budgets, and env-backed auth", () => {
  const databasePath = resolve("another-fixture.sqlite");
  assert.deepEqual(
    parseLocalMemoryHttpConfig(
      {
        databasePath,
        host: "0.0.0.0",
        port: 0,
        defaultTopK: 5,
        maxRequestBytes: 4096,
        apiKeyEnv: "NMG_TEST_HTTP_KEY",
      },
      path,
      { NMG_TEST_HTTP_KEY: "fixture-key" },
    ),
    {
      databasePath,
      host: "0.0.0.0",
      port: 0,
      apiKey: "fixture-key",
      defaultTopK: 5,
      maxRequestBytes: 4096,
    },
  );
});

test("HTTP config permits rendered-length admission as a paired benchmark mode", () => {
  const result = parseLocalMemoryHttpConfig(
    { ...base, searchLengthExponent: 0.75, searchBudgetAdmission: "rendered" },
    path,
    {},
  );
  assert.equal(result.searchLengthExponent, 0.75);
  assert.equal(result.searchBudgetAdmission, "rendered");
  assert.throws(
    () => parseLocalMemoryHttpConfig({ ...base, searchBudgetAdmission: "after-ranking" }, path, {}),
    /searchBudgetAdmission/u,
  );
});

test("HTTP config refuses unknown fields, invalid limits and an unprotected public bind", () => {
  for (const [value, message] of [
    [null, /JSON object/u],
    [{}, /databasePath/u],
    [{ ...base, listenPort: 9000 }, /Unknown HTTP configuration field: listenPort/u],
    [{ ...base, host: "0.0.0.0" }, /apiKeyEnv is required/u],
    [{ ...base, apiKeyEnv: "MISSING_KEY" }, /variable is empty: MISSING_KEY/u],
    [{ ...base, apiKeyEnv: "not-a-variable" }, /environment variable name/u],
    [{ ...base, port: 65536 }, /port must be an integer/u],
    [{ ...base, defaultTopK: 0 }, /defaultTopK must be an integer/u],
    [{ ...base, maxRequestBytes: "1024" }, /maxRequestBytes must be an integer/u],
  ] as const) {
    assert.throws(() => parseLocalMemoryHttpConfig(value, path, {}), message);
  }
});

test("explicit search accepts body budgets with independent preview rollback", () => {
  const config = parseLocalMemoryHttpConfig(
    { ...base, focusSearchPreview: false, searchBudgetAdmission: "body" },
    path,
    {},
  );
  assert.equal(config.searchBudgetAdmission, "body");
  assert.equal(config.focusSearchPreview, false);
  assert.throws(
    () => parseLocalMemoryHttpConfig({ ...base, focusSearchPreview: 1 }, path, {}),
    /focusSearchPreview/,
  );
});

test("HTTP config validates shortMemoryReferences boolean toggle", () => {
  assert.equal(
    parseLocalMemoryHttpConfig({ ...base, shortMemoryReferences: true }, path, {})
      .shortMemoryReferences,
    true,
  );
  assert.equal(
    parseLocalMemoryHttpConfig({ ...base, shortMemoryReferences: false }, path, {})
      .shortMemoryReferences,
    false,
  );
  assert.throws(
    () => parseLocalMemoryHttpConfig({ ...base, shortMemoryReferences: "yes" }, path, {}),
    /shortMemoryReferences/u,
  );
});

test("HTTP config validates backendPoolSize", () => {
  assert.equal(
    parseLocalMemoryHttpConfig({ ...base, backendPoolSize: 16 }, path, {}).backendPoolSize,
    16,
  );
  assert.throws(
    () => parseLocalMemoryHttpConfig({ ...base, backendPoolSize: 0 }, path, {}),
    /backendPoolSize/u,
  );
  assert.throws(
    () => parseLocalMemoryHttpConfig({ ...base, backendPoolSize: 999 }, path, {}),
    /backendPoolSize/u,
  );
});

test("HTTP overload limits default off, resolve independently and prefer explicit JSON", () => {
  const env = {
    NMG_HTTP_MAX_IN_FLIGHT_REQUESTS: "8",
    NMG_HTTP_EGRESS_BYTES_PER_SECOND: "625000",
    NMG_HTTP_EGRESS_BURST_BYTES: "125000",
  };
  const defaults = parseLocalMemoryHttpConfig(base, path, {});
  assert.deepEqual(parseLocalMemoryHttpConfig(base, path, env), {
    ...defaults,
    maxInFlightRequests: 8,
    egressBytesPerSecond: 625_000,
    egressBurstBytes: 125_000,
  });
  const limits = { maxInFlightRequests: 0, egressBytesPerSecond: 1, egressBurstBytes: 2 };
  assert.deepEqual(parseLocalMemoryHttpConfig({ ...base, ...limits }, path, env), {
    ...defaults,
    ...limits,
  });
  const rate = parseLocalMemoryHttpConfig({ ...base, egressBytesPerSecond: 10 }, path, {});
  assert.equal(rate.egressBurstBytes, 10);
  assert.equal(rate.maxInFlightRequests, undefined);
});

test("HTTP overload rejects malformed JSON, env and a burst without a rate", () => {
  for (const key of ["maxInFlightRequests", "egressBytesPerSecond", "egressBurstBytes"]) {
    for (const invalid of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, null, true, "1"]) {
      assert.throws(
        () =>
          parseLocalMemoryHttpConfig(
            { ...base, egressBytesPerSecond: 1, [key]: invalid },
            path,
            {},
          ),
        new RegExp(key, "u"),
      );
    }
  }
  for (const invalid of ["", "1e5", "0x20", "1.5", "-1", "100MB", "9007199254740992"]) {
    assert.throws(
      () => parseLocalMemoryHttpConfig(base, path, { NMG_HTTP_EGRESS_BYTES_PER_SECOND: invalid }),
      /NMG_HTTP_EGRESS_BYTES_PER_SECOND/u,
    );
  }
  for (const invalid of [
    { egressBurstBytes: 1 },
    { egressBytesPerSecond: 0, egressBurstBytes: 1 },
    { egressBytesPerSecond: 1, egressBurstBytes: 0 },
  ]) {
    assert.throws(
      () => parseLocalMemoryHttpConfig({ ...base, ...invalid }, path, {}),
      /egressBurstBytes/u,
    );
  }
});

test("HTTP config validates backpressure and sweeper options", () => {
  const parsed = parseLocalMemoryHttpConfig(
    {
      ...base,
      backpressureSoftPending: 100,
      backpressureHardPending: 1000,
      backfillSweepIntervalMs: 15_000,
    },
    path,
    {},
  );
  assert.equal(parsed.backpressureSoftPending, 100);
  assert.equal(parsed.backpressureHardPending, 1000);
  assert.equal(parsed.backfillSweepIntervalMs, 15_000);
  assert.throws(
    () => parseLocalMemoryHttpConfig({ ...base, backpressureSoftPending: -1 }, path, {}),
    /backpressureSoftPending/u,
  );
  assert.throws(
    () => parseLocalMemoryHttpConfig({ ...base, backpressureHardPending: "high" }, path, {}),
    /backpressureHardPending/u,
  );
  assert.throws(
    () => parseLocalMemoryHttpConfig({ ...base, backfillSweepIntervalMs: -5 }, path, {}),
    /backfillSweepIntervalMs/u,
  );
});

test("HTTP config validates asyncVectorBackfill and backendPoolIdleTtlMs", () => {
  const parsed = parseLocalMemoryHttpConfig(
    { ...base, asyncVectorBackfill: false, backendPoolIdleTtlMs: 30_000 },
    path,
    {},
  );
  assert.equal(parsed.asyncVectorBackfill, false);
  assert.equal(parsed.backendPoolIdleTtlMs, 30_000);
  assert.throws(
    () => parseLocalMemoryHttpConfig({ ...base, asyncVectorBackfill: "no" }, path, {}),
    /asyncVectorBackfill/u,
  );
  assert.throws(
    () => parseLocalMemoryHttpConfig({ ...base, backendPoolIdleTtlMs: -1 }, path, {}),
    /backendPoolIdleTtlMs/u,
  );
});

test("HTTP config validates stablePromptPrefix boolean toggle", () => {
  assert.equal(
    parseLocalMemoryHttpConfig({ ...base, stablePromptPrefix: true }, path, {}).stablePromptPrefix,
    true,
  );
  assert.equal(
    parseLocalMemoryHttpConfig({ ...base, stablePromptPrefix: false }, path, {}).stablePromptPrefix,
    false,
  );
  assert.throws(
    () => parseLocalMemoryHttpConfig({ ...base, stablePromptPrefix: 1 }, path, {}),
    /stablePromptPrefix/u,
  );
});

test("HTTP config validates presentationOrder modes", () => {
  for (const mode of ["session-chronological", "relevance", "chronological"] as const) {
    const config = parseLocalMemoryHttpConfig({ ...base, presentationOrder: mode }, path, {});
    assert.equal(config.presentationOrder, mode);
  }
  assert.throws(
    () => parseLocalMemoryHttpConfig({ ...base, presentationOrder: "newest" }, path, {}),
    /presentationOrder/u,
  );
});

test("HTTP diagnostics require a separate key and loopback binding", () => {
  const config = { ...base, apiKeyEnv: "API", adminKeyEnv: "ADMIN" };
  const env = { API: "user", ADMIN: "operator" };
  assert.throws(() => parseLocalMemoryHttpConfig(config, path, { API: "user" }), /empty: ADMIN/);
  assert.throws(
    () => parseLocalMemoryHttpConfig(config, path, { ...env, ADMIN: env.API }),
    /different key/,
  );
  assert.throws(
    () => parseLocalMemoryHttpConfig({ ...config, host: "0.0.0.0" }, path, env),
    /loopback/,
  );
  assert.equal(
    parseLocalMemoryHttpConfig({ ...config, host: "::1" }, path, env).adminKey,
    env.ADMIN,
  );
});

test("HTTP config parses tenantKeysEnv for multi-tenant key rotation and enforces uniqueness", () => {
  const config = { ...base, host: "0.0.0.0", tenantKeysEnv: "TENANTS" };
  const parsed = parseLocalMemoryHttpConfig(config, path, {
    TENANTS: JSON.stringify({
      "team-a": ["key-a-1", "key-a-2"],
      "team-b": "key-b-1",
    }),
  });
  assert.deepEqual(parsed.tenantKeys, [
    { tenantId: "team-a", key: "key-a-1" },
    { tenantId: "team-a", key: "key-a-2" },
    { tenantId: "team-b", key: "key-b-1" },
  ]);

  assert.throws(
    () =>
      parseLocalMemoryHttpConfig(config, path, {
        TENANTS: JSON.stringify({ "team-a": "dup", "team-b": "dup" }),
      }),
    /Duplicate API key/u,
  );
  assert.throws(
    () => parseLocalMemoryHttpConfig(config, path, { TENANTS: "not-json" }),
    /valid JSON/u,
  );
  assert.throws(
    () => parseLocalMemoryHttpConfig(config, path, { TENANTS: "{}" }),
    /non-empty JSON object/u,
  );
  assert.throws(
    () =>
      parseLocalMemoryHttpConfig(config, path, {
        TENANTS: JSON.stringify({ "bad tenant": "key-1" }),
      }),
    /Invalid tenant ID/u,
  );
  for (const badId of ["a..b", "..", ".hidden"]) {
    assert.throws(
      () =>
        parseLocalMemoryHttpConfig(config, path, {
          TENANTS: JSON.stringify({ [badId]: "key-1" }),
        }),
      /Invalid tenant ID/u,
    );
  }
  assert.throws(
    () =>
      parseLocalMemoryHttpConfig(
        { ...base, apiKeyEnv: "API", adminKeyEnv: "ADMIN", tenantKeysEnv: "TENANTS" },
        path,
        {
          API: "global-key",
          ADMIN: "admin-key",
          TENANTS: JSON.stringify({ "team-a": "global-key" }),
        },
      ),
    /must not reuse the key from apiKeyEnv/u,
  );
  assert.throws(
    () =>
      parseLocalMemoryHttpConfig(
        { ...base, apiKeyEnv: "API", adminKeyEnv: "ADMIN", tenantKeysEnv: "TENANTS" },
        path,
        {
          API: "global-key",
          ADMIN: "admin-key",
          TENANTS: JSON.stringify({ "team-a": "admin-key" }),
        },
      ),
    /must not reuse the key from adminKeyEnv/u,
  );
});

test("imageS3 supports virtual-hosted and path addressing styles", () => {
  const virtualHosted = parseImageS3({
    endpoint: "https://cos.ap-shanghai.myqcloud.com",
    bucket: "demo-1250000000",
    region: "ap-shanghai",
    addressingStyle: "virtual-hosted",
  });
  assert.equal(virtualHosted.addressingStyle, "virtual-hosted");
  assert.equal(
    s3ObjectUrl(virtualHosted, "ns/abc"),
    "https://demo-1250000000.cos.ap-shanghai.myqcloud.com/nmg/images/ns/abc",
  );

  const pathStyle = parseImageS3({
    endpoint: "https://s3.us-east-1.amazonaws.com",
    bucket: "demo-bucket",
    region: "us-east-1",
    addressingStyle: "path",
  });
  assert.equal(
    s3ObjectUrl(pathStyle, "ns/abc"),
    "https://s3.us-east-1.amazonaws.com/demo-bucket/nmg/images/ns/abc",
  );

  assert.throws(
    () =>
      parseImageS3({
        endpoint: "https://s3.us-east-1.amazonaws.com",
        bucket: "demo-bucket",
        region: "us-east-1",
        addressingStyle: "subdomain",
      }),
    /addressingStyle/u,
  );
});
