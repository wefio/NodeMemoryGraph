import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

import { parseLocalMemoryHttpConfig } from "../../src/host/http/local-memory-http-config.ts";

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
