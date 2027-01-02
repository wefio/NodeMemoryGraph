import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { gunzipSync } from "node:zlib";

import {
  LocalBackendPool,
  createLocalMemoryHttpServer,
} from "../../src/host/http/local-memory-http.ts";
import type { LocalMemoryHttpConfig } from "../../src/host/http/local-memory-http-config.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";

const apiKey = "api-key-private";
const adminKey = "admin-key-private";
const search = { user_id: "user-id-private", query: "saffron-private", top_k: 100 };
const headers = { authorization: "Bearer " + apiKey, "content-type": "application/json" };

async function listen(t: TestContext, options: Partial<LocalMemoryHttpConfig> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "nmg-shed-"));
  const databasePath = join(dir, "memory.sqlite");
  const pool = new LocalBackendPool(databasePath);
  const server = createLocalMemoryHttpServer(
    {
      databasePath,
      apiKey,
      adminKey,
      host: "127.0.0.1",
      port: 0,
      defaultTopK: 5,
      maxRequestBytes: 1024 * 1024,
      ...options,
    },
    pool,
  );
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    await pool.closeAll();
    removeTempDirectory(dir);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const post = (path = "/search", body: object = search, encoding = "identity") =>
    fetch(base + path, {
      method: "POST",
      headers: { ...headers, "accept-encoding": encoding },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
  async function status() {
    const response = await fetch(base + "/admin/status", {
      headers: { authorization: "Bearer " + adminKey },
    });
    assert.equal(response.status, 200);
    const data = await response.json();
    const copy = await copyDiagnostics(data);
    const report = JSON.stringify(data);
    assert.doesNotMatch(report, /"(?:apiKey|adminKey|user_id|query|dir)"\s*:/u);
    for (const secret of [apiKey, adminKey, search.user_id, search.query, dir]) {
      assert.ok(!report.includes(JSON.stringify(secret).slice(1, -1)));
      assert.ok(!copy.includes(secret));
    }
    return { data, copy };
  }
  async function holdUpload() {
    const received = once(server, "request");
    const client = request(base + "/search", { method: "POST", headers, agent: false });
    const response = once(client, "response");
    client.write("{");
    await received;
    return async () => {
      client.end(JSON.stringify(search).slice(1));
      const [result] = await response;
      result.resume();
      assert.equal(result.statusCode, 200);
    };
  }
  return { base, pool, dir, post, status, holdUpload };
}

// Exercise the shipped refresh and clipboard handlers with a minimal DOM.
async function copyDiagnostics(data: object) {
  const script = await readFile(new URL("../../onlion/diagnostics.js", import.meta.url), "utf8");
  const elements = new Map();
  const document = {
    getElementById(id: string) {
      if (!elements.has(id))
        elements.set(id, { value: adminKey, replaceChildren() {}, setAttribute() {} });
      return elements.get(id);
    },
    createElement: () => ({ append() {} }),
  };
  let copied = "";
  await runInNewContext(script + "\nrefresh()", {
    document,
    AbortSignal,
    fetch: async () => Response.json(data),
    navigator: {
      clipboard: {
        writeText(text: string) {
          copied = text;
        },
      },
    },
    setTimeout() {},
  });
  document.getElementById("copy").onclick();
  assert.match(copied, /NMG Admin Snapshot/u);
  return copied;
}

async function rejected(response: Response, reason: "inflight" | "egress") {
  assert.equal(response.status, 503);
  assert.match(response.headers.get("retry-after") ?? "", /^[1-9]\d*$/u);
  const { error } = await response.json();
  assert.equal(error.code, "service_overloaded");
  assert.equal(error.reason, reason);
  return Number(response.headers.get("retry-after"));
}

test("default listener keeps concurrent requests, response encoding and diagnostics unchanged", async (t) => {
  const { holdUpload, post, status } = await listen(t);
  const finish = await holdUpload();
  const response = await post("/search", search, "gzip");
  assert.equal(response.status, 200);
  assert.equal(response.headers.has("content-encoding"), false);
  assert.equal(response.headers.has("retry-after"), false);
  await finish();
  const { data, copy } = await status();
  assert.ok(!Object.hasOwn(data, "shed"));
  assert.doesNotMatch(copy, /shed:/u);
});

test("shared cap rejects before body, quota and storage, then releases the slot", async (t) => {
  const { base, pool, holdUpload, post, status } = await listen(t, {
    maxInFlightRequests: 1,
    tenantPolicer: { tenantRpm: 1, tenantBurst: 2 },
  });
  const finish = await holdUpload();
  assert.equal((await fetch(base + "/health")).status, 200);
  assert.equal((await fetch(base + "/search", { method: "POST" })).status, 401);
  // Invalid bodies would return 400 if the requests reached the parser.
  for (const route of ["/add", "/search/", "/delete"])
    await rejected(await post(route, {}), "inflight");
  assert.equal(pool.snapshot().misses, 0);
  const { data, copy } = await status();
  assert.deepEqual(data.shed, { inflight: 3, egress: 0 });
  assert.match(copy, /^shed: inflight=3 egress=0$/mu);
  assert.equal(data.tenantPolicer.allowedCount, 0);
  await finish();
  assert.equal((await post("/search", {})).status, 400);
  assert.equal((await post()).status, 200);
  assert.equal((await post()).status, 429);
  assert.equal((await post()).status, 429);
  assert.deepEqual((await status()).data.shed, data.shed);
});

test("egress alone sheds new searches, skips writes and refills without a timer", async (t) => {
  const { post, status, pool } = await listen(t, {
    egressBytesPerSecond: 100,
    egressBurstBytes: 1,
  });
  assert.equal((await post("/search", {})).status, 400);
  const first = await post();
  assert.equal(first.status, 200);
  const bytes = (await first.arrayBuffer()).byteLength;
  const before = pool.snapshot();
  const retry = await rejected(await post(), "egress");
  assert.equal(pool.snapshot().hits, before.hits);
  assert.equal((await post("/delete", { user_id: search.user_id, all: true })).status, 200);
  const { data, copy } = await status();
  assert.deepEqual(data.shed, { inflight: 0, egress: 1 });
  assert.match(copy, /^shed: inflight=0 egress=1$/mu);
  assert.ok(retry <= Math.ceil(bytes / 100));
  await sleep(retry * 1000);
  assert.equal((await post()).status, 200);
});

test("diagnostics never copy upstream error text into the status or clipboard", async (t) => {
  const { pool, dir, status } = await listen(t);
  const snapshot = pool.snapshot();
  t.mock.method(pool, "snapshot", () => ({
    ...snapshot,
    lastBackfillError: `Error: HTTP 422 ${apiKey} ${adminKey} ${search.user_id} ${search.query} ${dir}`,
  }));
  const { data, copy } = await status();
  assert.equal(data.pool.lastBackfillError, "HTTP 422");
  assert.match(copy, /lastErr=HTTP 422/u);
});

for (const encoding of ["GZip", "gzip;q=0, *;q=1"]) {
  test(`egress charges the encoded HTTP body with Accept-Encoding ${encoding}`, async (t) => {
    const { base, post } = await listen(t, {
      egressBytesPerSecond: 1,
      searchPreviewCodePoints: 0,
      searchMaxCharacters: 16_000,
    });
    const added = await post("/add", {
      user_id: search.user_id,
      session_id: "session",
      request_id: "seed",
      messages: [{ role: "user", content: (search.query + " 中文 ").repeat(300) }],
    });
    assert.equal(added.status, 200);
    const start = performance.now();
    const req = request(base + "/search", {
      method: "POST",
      headers: { ...headers, "accept-encoding": encoding },
    });
    const received = once(req, "response");
    req.end(JSON.stringify(search));
    const [response] = await received;
    assert.equal(response.statusCode, 200);
    const body = await buffer(response);
    assert.equal(response.headers.vary, "Accept-Encoding");
    assert.equal(Number(response.headers["content-length"]), body.length);
    const compressed = encoding === "GZip";
    assert.equal(response.headers["content-encoding"], compressed ? "gzip" : undefined);
    const json = compressed ? gunzipSync(body) : body;
    assert.ok(json.length > 1024);
    assert.equal(JSON.parse(json.toString()).data.length, 1);
    const retry = await rejected(await post(), "egress");
    const elapsed = (performance.now() - start) / 1000;
    assert.ok(retry <= body.length && retry >= body.length - elapsed);
  });
}
