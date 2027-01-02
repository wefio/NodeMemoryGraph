import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { startLocalHttp } from "../../tests/helpers/local-memory-http.ts";
import { removeTempDirectory } from "../../tests/helpers/temp-directory.ts";
import { respondAt } from "./http-embedding-mock.ts";
import { latency } from "./http-pipeline.ts";

const bytesPerSecond = 625_000;
const durationMs = 10_000;
const query = { user_id: "probe", query: "cobalt orchard", top_k: 100 };
const limits = { maxInFlightRequests: 2, egressBytesPerSecond: 600_000, egressBurstBytes: 190_000 };

function post(endpoint: string, path: string, body: string) {
  return fetch(endpoint + path, {
    method: "POST",
    headers: { "accept-encoding": "identity", "content-type": "application/json" },
    body,
    signal: AbortSignal.timeout(20_000),
  });
}

// All clients, including 503s, share one clock. Schedule just one chunk per
// response at a time so simultaneous transfers can interleave on the link.
async function throttledProxy(origin: string) {
  let available = 0;
  const server = createServer(async (request, response) => {
    try {
      const upstream = await post(origin, "/search", await text(request));
      const body = new Uint8Array(await upstream.arrayBuffer());
      const retry = upstream.headers.get("retry-after");
      response.writeHead(upstream.status, {
        "content-length": body.length,
        ...(retry ? { "retry-after": retry } : {}),
      });
      for (let offset = 0; offset < body.length; offset += 4096) {
        const chunk = body.subarray(offset, offset + 4096);
        available = Math.max(available, performance.now()) + (chunk.length * 1000) / bytesPerSecond;
        await respondAt(available);
        response.write(chunk);
      }
      response.end();
    } catch (error) {
      response.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

async function sample(endpoint: string, concurrency: number, expectedBytes: number) {
  const success: number[] = [];
  const refused: number[] = [];
  const shed = { inflight: 0, egress: 0 };
  const start = performance.now();
  const deadline = start + durationMs;
  async function lane() {
    while (performance.now() < deadline) {
      const sent = performance.now();
      const response = await post(endpoint, "/search", JSON.stringify(query));
      const bytes = await response.arrayBuffer();
      const elapsed = performance.now() - sent;
      const result = JSON.parse(Buffer.from(bytes).toString());
      if (response.status === 200) {
        assert.equal(result.data.length, query.top_k);
        assert.equal(bytes.byteLength, expectedBytes);
        success.push(elapsed);
      } else {
        assert.equal(response.status, 503);
        assert.equal(result.error.code, "service_overloaded");
        const reason: unknown = result.error.reason;
        assert.ok(reason === "inflight" || reason === "egress");
        shed[reason]++;
        const seconds = Number(response.headers.get("retry-after"));
        assert.ok(Number.isSafeInteger(seconds) && seconds > 0);
        refused.push(elapsed);
        const wait = Math.min(seconds * 1000, deadline - performance.now());
        if (wait > 0) await sleep(wait);
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, lane));
  const elapsedMs = performance.now() - start;
  assert.ok(success.length >= 20, `Insufficient full search pages for a P95 (${success.length})`);
  assert.ok(success.length * expectedBytes <= bytesPerSecond * (elapsedMs / 1000));
  return {
    concurrency,
    elapsedMs: Math.round(elapsedMs),
    successMs: latency(success),
    refusedMs: refused.length ? latency(refused) : null,
    shed,
    goodputMbps: Number(((success.length * expectedBytes * 8) / elapsedMs / 1000).toFixed(2)),
  };
}

async function warm(endpoint: string) {
  const messages = Array.from({ length: query.top_k }, (_, i) => ({
    role: "user",
    content: `cobalt orchard row ${i} ` + "lantern ".repeat(48),
  }));
  const seed = await post(
    endpoint,
    "/add",
    JSON.stringify({
      user_id: query.user_id,
      session_id: "history",
      request_id: "seed",
      messages,
    }),
  );
  assert.equal(seed.status, 200);
  assert.equal((await seed.json()).added, messages.length);
  const page = await post(endpoint, "/search", JSON.stringify(query));
  assert.equal(page.status, 200);
  const bytes = await page.arrayBuffer();
  assert.equal(JSON.parse(Buffer.from(bytes).toString()).data.length, query.top_k);
  return bytes.byteLength;
}

async function run(root: string, dir: string, enabled: boolean, revision: string) {
  const config = join(dir, "http.json");
  const shared = join(dir, "nmg.config.json");
  await writeFile(shared, "{}");
  await writeFile(
    config,
    JSON.stringify({
      databasePath: "memory.sqlite",
      port: 0,
      adminKeyEnv: "TEST_ADMIN",
      searchPreviewCodePoints: 0,
      searchMaxCharacters: 100_000,
      ...(enabled ? limits : {}),
    }),
  );
  const origin = await startLocalHttp(
    config,
    {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: dir,
      USERPROFILE: dir,
      NMG_CONFIG_PATH: shared,
      TEST_ADMIN: "local-only",
    },
    root,
    "bin/nmg.mjs",
  );
  try {
    const pageBytes = await warm(origin.endpoint);
    const proxy = await throttledProxy(origin.endpoint);
    try {
      const totals = { inflight: 0, egress: 0 };
      for (const concurrency of [1, 4, 8]) {
        await sleep(1000);
        const measured = await sample(proxy.endpoint, concurrency, pageBytes);
        const response = await fetch(origin.endpoint + "/admin/status", {
          headers: { authorization: "Bearer local-only" },
        });
        assert.equal(response.status, 200);
        const { shed } = await response.json();
        totals.inflight += measured.shed.inflight;
        totals.egress += measured.shed.egress;
        if (enabled) assert.deepEqual(shed, totals);
        else assert.equal(measured.refusedMs, null);
        console.log(
          JSON.stringify({
            scenario: "egress",
            revision,
            at: new Date().toISOString(),
            node: process.version,
            input: "loopback/lexical/identity",
            bytesPerSecond,
            pageBytes,
            topK: query.top_k,
            limits: enabled ? limits : null,
            ...measured,
          }),
        );
      }
      if (enabled) assert.ok(totals.egress > 0);
      return pageBytes;
    } finally {
      await proxy.close();
    }
  } finally {
    await origin.stop();
  }
}

export async function measureEgress(root: string, revision: string) {
  async function arm(enabled: boolean) {
    const dir = await mkdtemp(join(tmpdir(), "nmg-egress-"));
    try {
      return await run(root, dir, enabled, revision);
    } finally {
      removeTempDirectory(dir);
    }
  }
  assert.equal(await arm(false), await arm(true));
}
