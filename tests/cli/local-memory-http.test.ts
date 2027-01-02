import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { startLocalHttp } from "../helpers/local-memory-http.ts";
import { startObjectServer } from "../helpers/s3-object-server.ts";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { latch } from "../helpers/latch.ts";
import { InFlightEmbeddingRegistry } from "../../src/host/http/embedding-piggyback-batcher.ts";
import { httpHash } from "../../src/host/http/memory-http-protocol.ts";
import { estimateEmbeddingTokens } from "../../src/providers/embedding-model-cards.ts";
import type { EmbeddingClient } from "../../src/providers/embedding-provider.ts";
import {
  ResidentMemoryBudget,
  UnifiedRuntimeScheduler,
  withRuntimePolicy,
} from "../../src/compute/runtime/index.ts";
import {
  LocalBackendPool,
  createLocalMemoryApp,
  createLocalMemoryHttpServer,
} from "../../src/host/http/local-memory-http.ts";
import { createTenantPolicer } from "../../src/host/http/tenant-policer.ts";
import {
  CrossNamespaceBackfillSweeper,
  HttpBackpressureController,
} from "../../src/host/http/http-backpressure.ts";
import { HttpMemoryService } from "../../src/host/http/memory-http-service.ts";
import { MemoryEngine } from "../../src/engine/engine.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";

const apiKey = "fixture-http-key";

function startHttp(configPath: string, sharedConfigPath?: string, environment?: NodeJS.ProcessEnv) {
  return startLocalHttp(configPath, {
    ...process.env,
    NMG_TEST_LOCAL_HTTP_KEY: apiKey,
    NMG_EMBED_PROVIDER: "",
    NMG_EMBED_BASE_URL: "",
    ...(sharedConfigPath ? { NMG_CONFIG_PATH: sharedConfigPath } : {}),
    ...environment,
  });
}

function post(endpoint: string, path: string, body: object, key = apiKey) {
  return fetch(endpoint + path, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
}

for (const storage of ["files", "s3"]) {
  test(`AML images use isolated ${storage} objects and survive restart`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "nmg-http-images-"));
    const s3 = storage === "s3" ? await startObjectServer() : undefined;
    const config = join(dir, "http.json");
    const databasePath = join(dir, "memory.sqlite");
    await writeFile(
      config,
      JSON.stringify({
        databasePath,
        port: 0,
        imageS3: s3 && { endpoint: s3.endpoint, bucket: "nmg-test", region: "us-east-1" },
      }),
    );
    const start = () =>
      startHttp(config, undefined, {
        AWS_ACCESS_KEY_ID: "test",
        AWS_SECRET_ACCESS_KEY: "test",
        AWS_SESSION_TOKEN: "",
      });
    let server = await start();
    t.after(async () => {
      await server.stop();
      await s3?.close();
      removeTempDirectory(dir);
    });
    const bytes = Buffer.concat([Buffer.from("ffd8ff", "hex"), Buffer.alloc(1024 * 1024, 97)]);
    const url = "data:image/jpeg;base64," + bytes.toString("base64");
    const content = [
      { type: "text", text: "Cobalt telescope caption" },
      { type: "image_url", image_url: { url, detail: "high" } },
      { type: "text", text: "after" },
    ];
    const user_id = "eval:run:multimodal:conv-0";
    const input = {
      request_id: user_id + ":chunk-0",
      user_id,
      session_id: "eval:run:sample:0",
      messages: [{ role: "user", timestamp: 1704067200000, content }],
    };
    const add = (body: object) => post(server.endpoint, "/add", body);
    const search = (body: object) =>
      post(server.endpoint, "/search", { user_id, top_k: 1, ...body });
    if (s3) {
      s3.fault.rejectWrites = true;
      assert.equal((await add(input)).status, 500);
      s3.fault.rejectWrites = false;
      assert.deepEqual((await (await search({ query: "Cobalt" })).json()).data, []);
    }
    const first = await add(input);
    assert.equal(first.status, 200, await first.text());
    assert.equal((await add(input)).status, 200);
    assert.equal((await add({ ...input, session_id: "changed" })).status, 409);
    assert.equal((await add({ ...input, user_id: "another-user" })).status, 200);
    await server.stop();
    for (const file of await readdir(dir)) {
      if (/\.sqlite(?:-wal)?$/.test(file)) {
        const data = await readFile(join(dir, file));
        assert.ok(!data.includes(url.slice(0, 100)) && !data.includes(bytes.subarray(0, 128)));
      }
    }
    if (s3) {
      assert.equal(s3.objects.size, 2);
      for (const object of s3.objects.values()) assert.ok(object.body.equals(bytes));
    } else {
      const root = databasePath + ".images";
      const files = await readdir(root, { recursive: true, withFileTypes: true });
      const objects = files.filter((f) => f.isFile());
      assert.equal(objects.length, 2);
      for (const f of objects)
        assert.ok((await readFile(join(f.parentPath, f.name))).equals(bytes));
    }
    server = await start();
    for (const query of [{ query: "Cobalt" }, { queries: ["Cobalt", "telescope"] }]) {
      const response = await search(query);
      assert.equal(response.status, 200);
      const { data, rendered } = await response.json();
      assert.ok(data[0].raw_content === JSON.stringify(content));
      assert.ok(JSON.stringify(data[0].content.slice(-3)) === JSON.stringify(content));
      assert.ok(!rendered?.includes("base64"));
    }
    if (s3) {
      for (const object of s3.objects.values()) object.body[5] = 1;
      assert.equal((await search({ query: "Cobalt" })).status, 500);
    }
  });
}

test(
  "local HTTP search emits the same admitted IDs in data and rendered under a tight budget",
  { timeout: 30_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "nmg-http-frame-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const config = join(directory, "http.json");
    const shared = join(directory, "nmg.json");
    await writeFile(shared, "{}");
    await writeFile(
      config,
      JSON.stringify({
        port: 0,
        databasePath: "memory.sqlite",
        apiKeyEnv: "NMG_TEST_LOCAL_HTTP_KEY",
        searchMaxCharacters: 630,
        searchPreviewCodePoints: 240,
        sortResultsByTime: true,
      }),
    );
    const active = await startHttp(config, shared);
    try {
      const messages = Array.from({ length: 8 }, (_, index) => ({
        role: "user",
        content: `The moonstone telemetry sample number ${index} contains ${"temperature and pressure readings ".repeat(14)}.`,
        timestamp: Date.UTC(2025, 0, 8 - index),
      }));
      const added = await post(active.endpoint, "/add", {
        user_id: "frame-check",
        session_id: "moonstone",
        request_id: "samples",
        messages,
      });
      assert.equal(added.status, 200);
      assert.equal((await added.json()).added, messages.length);
      const searched = await post(active.endpoint, "/search", {
        user_id: "frame-check",
        query: "moonstone telemetry",
        top_k: 40,
      });
      assert.equal(searched.status, 200);
      const result = (await searched.json()) as {
        data: Array<{
          id: string;
          refKey?: string;
          kind: string;
          density: string;
          eventTime: string;
          preview: string;
        }>;
        rendered: string;
      };
      assert.ok(result.data.length > 1 && result.data.length < messages.length, result.rendered);
      assert.ok(result.data.some(({ density }) => density === "compact"));
      assert.ok(
        result.data.every(
          ({ kind, preview }) => kind === "search_candidate" && result.rendered.includes(preview),
        ),
      );
      assert.ok(result.data.every(({ refKey }) => refKey === undefined));
      assert.doesNotMatch(
        JSON.stringify(result.data),
        /"(?:content|raw_content|score|stored_at|event_time|created_at)":/u,
      );
      assert.ok(result.data.reduce((sum, { preview }) => sum + preview.length, 0) <= 630);
      assert.match(result.rendered, /omitted=\d+$/u);
      assert.deepEqual([...result.rendered.matchAll(/`([^`]+)`/gu)], []);
      const times = result.data.map(({ eventTime }) => Date.parse(eventTime));
      assert.deepEqual(
        times,
        times.toSorted((a, b) => a - b),
      );
    } finally {
      await active.stop();
    }
  },
);

test(
  "local memory HTTP command uses configured SQLite and returns the NMG search rendering",
  { timeout: 30_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "nmg-local-http-"));
    const cleanup = () => removeTempDirectory(dir);
    t.after(cleanup);
    const configPath = join(dir, "http.json");
    const sharedConfigPath = join(dir, "nmg.config.json");
    await writeFile(sharedConfigPath, "{}");
    await writeFile(
      configPath,
      JSON.stringify({
        port: 0,
        databasePath: "memory.sqlite",
        apiKeyEnv: "NMG_TEST_LOCAL_HTTP_KEY",
        defaultTopK: 1,
        maxRequestBytes: 1000,
      }),
    );
    const input = {
      user_id: "alice",
      session_id: "winter-notes",
      request_id: "message-one",
      messages: [
        {
          role: "user",
          content: "The frosted skylark nests in a ceramic lantern.",
          timestamp: 1700000000000,
        },
      ],
    };
    const query = { user_id: "alice", query: "frosted skylark" };
    async function assertStored(endpoint: string) {
      const response = await post(endpoint, "/search", query);
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.data.length, 1);
      assert.match(result.data[0].preview, /ceramic lantern/u);
      assert.match(result.rendered, /ceramic lantern/u);
      assert.match(result.rendered, /^- \[event\]/mu);
      assert.doesNotMatch(result.rendered, /nmg_get/u);
    }
    try {
      const active = await startHttp(configPath, sharedConfigPath);
      try {
        // Requests use the shared config resolved before the listener starts.
        await writeFile(sharedConfigPath, "{broken");
        const panel = await fetch(active.endpoint);
        assert.equal(panel.status, 200);
        assert.match(panel.headers.get("content-type")!, /^text\/html/);
        assert.match(panel.headers.get("content-security-policy")!, /connect-src 'self'/);
        const html = await panel.text();
        assert.ok(!html.includes(apiKey));
        assert.match(html, /src="\/api-panel\.js"/);
        const script = await fetch(active.endpoint + "/api-panel.js");
        assert.equal(script.status, 200);
        assert.match(script.headers.get("content-type")!, /javascript/);
        assert.ok(!(await script.text()).includes(apiKey));
        assert.equal((await fetch(active.endpoint + "/admin")).status, 404);
        const health = await fetch(active.endpoint + "/health", {
          signal: AbortSignal.timeout(5000),
        });
        assert.deepEqual(await health.json(), { status: "ok", storage: "sqlite" });
        assert.equal((await fetch(active.endpoint + "/capacity")).status, 404);
        assert.equal((await post(active.endpoint, "/remember", input)).status, 404);
        assert.equal((await post(active.endpoint, "/add", input, "wrong")).status, 401);
        assert.equal(
          (await post(active.endpoint, "/add", { ...input, padding: "x".repeat(1000) })).status,
          413,
        );
        const chunked: RequestInit & { duplex: "half" } = {
          method: "POST",
          headers: { authorization: `Bearer ${apiKey}` },
          duplex: "half",
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(JSON.stringify({ padding: "x".repeat(1200) })),
              );
              controller.close();
            },
          }),
          signal: AbortSignal.timeout(5000),
        };
        assert.equal((await fetch(active.endpoint + "/add", chunked)).status, 413);
        const mixed = {
          ...input,
          user_id: "saffron-upload",
          request_id: "mixed",
          messages: [
            { role: "user", content: "Saffron grows in the eastern courtyard." },
            { role: "assistant", content: "api_key=fixture-blocked-first" },
            { role: "assistant", content: "The saffron harvest starts in October." },
            { role: "user", content: [{ type: "text", text: "password=fixture-blocked-second" }] },
          ],
        };
        const vaulted = await post(active.endpoint, "/add", mixed);
        assert.equal(vaulted.status, 200);
        const vaultReceipt = await vaulted.json();
        assert.equal(vaultReceipt.added, 4);
        assert.deepEqual(await (await post(active.endpoint, "/add", mixed)).json(), vaultReceipt);
        const saffron = { user_id: mixed.user_id, query: "saffron", top_k: 10 };
        const found = (await (await post(active.endpoint, "/search", saffron)).json())
          .data as Array<{
          preview?: string;
        }>;
        assert.equal(found.filter((row) => /saffron/iu.test(row.preview ?? "")).length, 2);
        assert.doesNotMatch(JSON.stringify(found), /fixture-blocked/u);
        const secretSearch = await (
          await post(active.endpoint, "/search", {
            user_id: mixed.user_id,
            query: "api_key",
            top_k: 10,
          })
        ).json();
        assert.ok(secretSearch.data.length >= 1);
        assert.match(JSON.stringify(secretSearch), /NMG_REF:[a-f0-9]{12}/);
        assert.doesNotMatch(JSON.stringify(secretSearch), /fixture-blocked/u);
        const [added, repeated] = await Promise.all([
          post(active.endpoint, "/add", input),
          post(active.endpoint, "/add", input),
        ]);
        assert.equal(added.status, 200);
        assert.equal(repeated.status, 200);
        const receipt = await added.json();
        assert.equal(receipt.status, "completed");
        assert.equal(receipt.added, 1);
        assert.deepEqual(await repeated.json(), receipt);
        const conflict = await post(active.endpoint, "/add", {
          ...input,
          session_id: "another-session",
        });
        assert.equal(conflict.status, 409);
        assert.equal((await conflict.json()).error.code, "request_id_reused");
        assert.deepEqual(
          (await (await post(active.endpoint, "/search", { ...query, user_id: "bob" })).json())
            .data,
          [],
        );
        const withOptions = await post(active.endpoint, "/search", {
          ...query,
          options: ["ceramic lantern", "stone bench"],
        });
        assert.equal(withOptions.status, 200);
        const optionsBody = await withOptions.json();
        assert.ok(Array.isArray(optionsBody.data) && optionsBody.data.length === 1);
        const withNow = await post(active.endpoint, "/search", {
          ...query,
          now: "2023-11-15T08:00:00+08:00",
        });
        assert.equal(withNow.status, 200);
        assert.equal(
          (await post(active.endpoint, "/search", { ...query, now: "not-a-timestamp" })).status,
          400,
        );
        await assertStored(active.endpoint);
      } finally {
        await active.stop();
      }
      await writeFile(sharedConfigPath, "{}");
      const adminKey = "fixture-admin-key";
      await writeFile(
        configPath,
        JSON.stringify({
          port: 0,
          databasePath: "memory.sqlite",
          apiKeyEnv: "NMG_TEST_LOCAL_HTTP_KEY",
          adminKeyEnv: "NMG_TEST_ADMIN_KEY",
          defaultTopK: 1,
        }),
      );
      const restarted = await startHttp(configPath, sharedConfigPath, {
        NMG_TEST_ADMIN_KEY: adminKey,
      });
      try {
        const base = restarted.endpoint;
        const admin = await fetch(base + "/admin");
        assert.equal(admin.status, 200);
        assert.ok(!(await admin.text()).includes(adminKey));
        const status = (key: string) =>
          fetch(base + "/admin/status", { headers: { authorization: "Bearer " + key } });
        assert.equal((await status(apiKey)).status, 401);
        assert.equal((await fetch(base + "/admin/status")).status, 401);
        assert.equal((await post(base, "/search", query, adminKey)).status, 401);
        await assertStored(base);
        await assertStored(base);
        const response = await status(adminKey);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("cache-control"), "no-store");
        const report = await response.json();
        assert.equal(report.search.completed, 3);
        assert.equal(report.search.errors, 1);
        assert.equal(report.search.active, 0);
        assert.ok(report.search.p95 >= report.search.p50 && report.search.p50 >= 0);
        assert.equal(report.add.p50, null);
        assert.equal(report.pool.hits, 1);
        assert.equal(report.pool.misses, 1);
        assert.ok(report.rss > 0 && report.cache.limit >= 0 && report.scheduler.activeReads === 0);
        assert.equal(typeof report.build, "object");
        assert.ok(report.build.commit === null || /^[0-9a-f]{7,12}$/i.test(report.build.commit));
        assert.ok(
          report.build.builtAt === null ||
            (typeof report.build.builtAt === "string" &&
              !Number.isNaN(Date.parse(report.build.builtAt))),
        );
        const diagnosticsJs = await (await fetch(base + "/admin/diagnostics.js")).text();
        assert.ok(diagnosticsJs.includes(' · commit=" + build.commit'));
        assert.ok(diagnosticsJs.includes(' · 版本 " + build.commit'));
        assert.deepEqual(report.integrations, {
          auth: { mode: "single-key", tenantCount: 0, tenantKeyCount: 0 },
          images: { storage: "local" },
          embedding: {
            enabled: false,
            provider: null,
            model: null,
            batchSize: null,
            effectiveChunkChars: null,
            modelCard: null,
          },
        });
        for (const secret of [apiKey, adminKey, query.user_id, query.query, dir])
          assert.ok(!JSON.stringify(report).includes(secret));
      } finally {
        await restarted.stop();
      }
    } finally {
      cleanup();
    }
  },
);

test("HTTP search reuses query embeddings across cutoffs", { timeout: 30_000 }, async (t) => {
  const query = "ceramic lantern";
  const batches: string[][] = [];
  const provider = createServer(async (request, response) => {
    request.setEncoding("utf8");
    let body = "";
    for await (const part of request) body += String(part);
    const { input } = JSON.parse(body) as { input: string[] };
    batches.push(input);
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        data: input.map((_, index) => ({ index, embedding: [1, 0] })),
      }),
    );
  });
  await new Promise<void>((ready) => provider.listen(0, "127.0.0.1", ready));
  t.after(
    () =>
      new Promise<void>((done, reject) =>
        provider.close((error) => (error ? reject(error) : done())),
      ),
  );
  const address = provider.address();
  assert.ok(address && typeof address === "object");
  const dir = await mkdtemp(join(tmpdir(), "nmg-http-query-cache-"));
  t.after(() => removeTempDirectory(dir));
  const configPath = join(dir, "http.json");
  const sharedConfigPath = join(dir, "nmg.config.json");
  await writeFile(sharedConfigPath, "{}");
  await writeFile(configPath, JSON.stringify({ port: 0, databasePath: "memory.sqlite" }));
  const active = await startHttp(configPath, sharedConfigPath, {
    NMG_EMBED_PROVIDER: "openai",
    NMG_EMBED_API_KEY: "local-fixture",
    NMG_EMBED_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
    NMG_EMBED_QUERY_TEMPLATE: "{text}",
    NMG_EMBED_DOCUMENT_TEMPLATE: "{text}",
    NMG_EMBED_DIMENSIONS: "2",
  });
  try {
    const added = await post(active.endpoint, "/add", {
      user_id: "alice",
      session_id: "lanterns",
      request_id: "lanterns",
      messages: Array.from({ length: 24 }, (_, i) => ({
        role: "user",
        content: `Ceramic lantern inventory entry number ${i + 1}.`,
      })),
    });
    assert.equal(added.status, 200);
    // Async backfill drains in the background; first /search awaits it and embeds docs once.
    const firstSearch = await post(active.endpoint, "/search", {
      user_id: "alice",
      query,
      top_k: 20,
    });
    assert.equal(firstSearch.status, 200);
    assert.equal((await firstSearch.json()).data.length, 20);
    assert.ok(batches.length > 0);
    assert.ok(batches.some((batch) => batch[0] === query));
    const queryBatchesBefore = batches.filter((batch) => batch[0] === query).length;
    assert.equal(queryBatchesBefore, 1);
    const secondSearch = await post(active.endpoint, "/search", {
      user_id: "alice",
      query,
      top_k: 100,
    });
    assert.equal(secondSearch.status, 200);
    assert.equal((await secondSearch.json()).data.length, 24);
    assert.equal(batches.filter((batch) => batch[0] === query).length, queryBatchesBefore);
  } finally {
    await active.stop();
  }
});

test("LocalBackendPool reuses backends per namespace, isolates users, and defers LRU eviction while active", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nmg-local-http-pool-"));
  const pool = new LocalBackendPool(join(dir, "pool.sqlite"), 2);
  t.after(async () => {
    await pool.closeAll();
    removeTempDirectory(dir);
  });

  // Sequential & concurrent calls on the same namespace reuse one backend instance.
  const { backend: first, service: firstService } = await pool.withBackend(
    "http:u1",
    async (backend, service) => ({ backend, service }),
  );
  assert.ok(firstService);
  const second = await pool.withBackend("http:u1", async (backend, service) => {
    assert.equal(service, firstService);
    return backend;
  });
  assert.equal(first, second);
  const [c1, c2] = await Promise.all([
    pool.withBackend("http:u1", async (backend) => {
      await new MemoryEngine(backend).remember({
        statement: "User one secret note",
        nodeName: "U1",
      });
      return backend;
    }),
    pool.withBackend("http:u1", async (backend, service) => {
      assert.equal(service, firstService);
      return backend;
    }),
  ]);
  assert.equal(c1, first);
  assert.equal(c2, first);

  // Distinct namespaces get separate handles and isolated data.
  const { backend: u2Backend, service: u2Service } = await pool.withBackend(
    "http:u2",
    async (backend, service) => {
      const hits = await new MemoryEngine(backend).search("User one secret note");
      assert.equal(hits.results.length, 0);
      return { backend, service };
    },
  );
  assert.notEqual(u2Backend, first);
  assert.notEqual(u2Service, firstService);

  // In-flight LRU eviction keeps active backend usable until its call completes, then closes it.
  let releaseInFlight!: () => void;
  let inFlight!: Promise<void>;
  const inFlightEntered = new Promise<void>((resolveReady) => {
    inFlight = pool.withBackend("http:u2", async (backend) => {
      assert.equal(backend, u2Backend);
      resolveReady();
      await new Promise<void>((done) => {
        releaseInFlight = done;
      });
      // Still open and usable even though evicted from the pool mid-flight.
      const view = await backend.openRead();
      await backend.closeRead(view);
    });
  });
  await inFlightEntered;

  try {
    // Refresh http:u1 so http:u2 is oldest, then open http:u3 to evict http:u2.
    assert.equal(await pool.withBackend("http:u1", async (backend) => backend), first);
    const u3Backend = await pool.withBackend("http:u3", async (backend) => backend);
    assert.notEqual(u3Backend, u2Backend);
    assert.notEqual(u3Backend, first);
  } finally {
    // Finish the evicted in-flight call and wait for its deferred close before reopening.
    releaseInFlight();
    await inFlight;
  }

  // Subsequent acquisition of http:u2 opens a fresh backend handle (evicting u1 as idle oldest).
  const reopenedU2 = await pool.withBackend("http:u2", async (backend, service) => ({
    backend,
    service,
  }));
  assert.notEqual(reopenedU2.backend, u2Backend);
  assert.notEqual(reopenedU2.service, u2Service);
});

test(
  "associativeTail preserves top_k=20 count without duplicates and bridges cross-session hits",
  {
    timeout: 30_000,
  },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "nmg-local-http-tail-"));
    const configPath = join(dir, "http.json");
    await writeFile(
      configPath,
      JSON.stringify({
        port: 0,
        databasePath: "memory.sqlite",
        apiKeyEnv: "NMG_TEST_LOCAL_HTTP_KEY",
        defaultTopK: 20,
        associativeTail: true,
      }),
    );
    try {
      const active = await startHttp(configPath);
      try {
        // Give the bridge anchor a higher query term frequency than the 19 filler turns.
        const s1Messages = [
          {
            role: "user",
            content: "Alice: Cerulean notebook: cerulean mentions kestrel migration routes.",
            timestamp: 1700050000000,
          },
          ...Array.from({ length: 19 }, (_, idx) => ({
            role: "user",
            content: `Alice: Cerulean note ${idx + 1}.`,
            timestamp: 1700000001000 + idx * 1000,
          })),
        ];
        assert.equal(
          (
            await post(active.endpoint, "/add", {
              user_id: "alice",
              session_id: "session-1",
              request_id: "req-s1",
              messages: s1Messages,
            })
          ).status,
          200,
        );
        // Session 2: cross-session bridge target matching "kestrel" and "migration", not "cerulean".
        assert.equal(
          (
            await post(active.endpoint, "/add", {
              user_id: "alice",
              session_id: "session-2",
              request_id: "req-s2",
              messages: [
                {
                  role: "assistant",
                  content: "Bob: Kestrel migration peaks along the coastal ridge in October.",
                  timestamp: 1700100000000,
                },
              ],
            })
          ).status,
          200,
        );

        const response = await post(active.endpoint, "/search", {
          user_id: "alice",
          query: "cerulean",
          top_k: 20,
        });
        assert.equal(response.status, 200);
        const body = (await response.json()) as { data: Array<{ id: string; preview: string }> };
        assert.equal(body.data.length, 20);
        const ids = body.data.map((row) => row.id);
        assert.equal(new Set(ids).size, 20);
        assert.ok(
          body.data.slice(-2).some((row) => row.preview.includes("coastal ridge")),
          `expected cross-session bridge evidence in associative tail: ${JSON.stringify(body.data.map(({ preview }) => preview))}`,
        );
      } finally {
        await active.stop();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("body admission preserves a long literal hit even with a length exponent", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nmg-body-"));
  t.after(() => removeTempDirectory(directory));
  const config = join(directory, "http.json");
  const shared = join(directory, "nmg.json");
  await writeFile(shared, "{}");
  await writeFile(
    config,
    JSON.stringify({
      port: 0,
      databasePath: "memory.sqlite",
      searchBudgetAdmission: "body",
      searchLengthExponent: 1,
      searchMaxCharacters: 256,
      searchPreviewCodePoints: 120,
      focusSearchPreview: true,
    }),
  );
  const active = await startHttp(config, shared);
  try {
    const added = await post(active.endpoint, "/add", {
      user_id: "body",
      session_id: "dev",
      request_id: "long",
      messages: [0, 1, 2].map((i) => ({
        role: "user",
        content: "vendor ".repeat(90) + " tsserver " + i + " loaded project ".repeat(25),
      })),
    });
    assert.equal(added.status, 200);
    const response = await post(active.endpoint, "/search", {
      user_id: "body",
      query: "tsserver",
      top_k: 3,
    });
    assert.equal(response.status, 200);
    const { data, rendered } = (await response.json()) as {
      data: { preview: string }[];
      rendered: string;
    };
    assert.equal(data.length, 2);
    assert.ok(data.reduce((sum, r) => sum + r.preview.length, 0) <= 256);
    assert.ok(rendered.length > 256);
    for (const row of data) {
      assert.match(row.preview, /tsserver/);
      assert.ok(rendered.includes(row.preview));
    }
  } finally {
    await active.stop();
  }
});

test("local HTTP search defaults to session-chronological order and validates presentation_order", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nmg-http-order-"));
  t.after(() => removeTempDirectory(directory));
  const config = join(directory, "http.json");
  const shared = join(directory, "nmg.json");
  await writeFile(shared, "{}");
  await writeFile(
    config,
    JSON.stringify({
      port: 0,
      databasePath: "memory.sqlite",
      apiKeyEnv: "NMG_TEST_LOCAL_HTTP_KEY",
    }),
  );
  const active = await startHttp(config, shared);
  try {
    assert.equal(
      (
        await post(active.endpoint, "/add", {
          user_id: "order-user",
          session_id: "session-alpha",
          request_id: "req-alpha",
          messages: [
            {
              role: "user",
              content: "amber lantern earlier log check",
              timestamp: Date.UTC(2025, 0, 1, 10, 0, 0),
            },
            {
              role: "assistant",
              content: "amber lantern amber lantern priority beacon",
              timestamp: Date.UTC(2025, 0, 2, 10, 0, 0),
            },
          ],
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await post(active.endpoint, "/add", {
          user_id: "order-user",
          session_id: "session-beta",
          request_id: "req-beta",
          messages: [
            {
              role: "user",
              content: "amber lantern secondary archive note with extra background context words",
              timestamp: Date.UTC(2025, 0, 3, 10, 0, 0),
            },
          ],
        })
      ).status,
      200,
    );

    const defaultResponse = await post(active.endpoint, "/search", {
      user_id: "order-user",
      query: "amber lantern",
      top_k: 10,
    });
    assert.equal(defaultResponse.status, 200);
    const defaultBody = (await defaultResponse.json()) as {
      data: Array<{ preview: string; actor?: string; sessionId?: string }>;
      rendered: string;
    };
    assert.equal(defaultBody.data.length, 3);
    assert.equal(defaultBody.data[0]?.sessionId, "session-alpha");
    assert.match(defaultBody.data[0]?.preview ?? "", /earlier log check/);
    assert.equal(defaultBody.data[1]?.sessionId, "session-alpha");
    assert.equal(defaultBody.data[1]?.actor, "assistant");
    assert.match(defaultBody.data[1]?.preview ?? "", /priority beacon/);
    assert.equal(defaultBody.data[2]?.sessionId, "session-beta");
    assert.match(defaultBody.rendered, /Session session-alpha:/);
    assert.match(defaultBody.rendered, /Session session-beta:/);
    assert.match(defaultBody.rendered, /\[assistant\]/);

    const relevanceResponse = await post(active.endpoint, "/search", {
      user_id: "order-user",
      query: "amber lantern",
      top_k: 10,
      presentation_order: "relevance",
    });
    assert.equal(relevanceResponse.status, 200);
    const relevanceBody = (await relevanceResponse.json()) as {
      data: Array<{ preview: string }>;
      rendered: string;
    };
    assert.equal(relevanceBody.data.length, 3);
    assert.match(relevanceBody.data[0]?.preview ?? "", /priority beacon/);
    assert.doesNotMatch(relevanceBody.rendered, /Session session-alpha:/);

    const invalidResponse = await post(active.endpoint, "/search", {
      user_id: "order-user",
      query: "amber lantern",
      presentation_order: "newest",
    });
    assert.equal(invalidResponse.status, 400);
    const invalidBody = (await invalidResponse.json()) as { error?: { code?: string } };
    assert.equal(invalidBody.error?.code, "invalid_request");
  } finally {
    await active.stop();
  }
});

test("HTTP pool pins evicted active projections and shares the scheduler budget", async (t) => {
  const prevStorageMode = process.env.NMG_VECTOR_STORAGE_MODE;
  process.env.NMG_VECTOR_STORAGE_MODE = "fp32";
  const dir = await mkdtemp(join(tmpdir(), "nmg-pool-budget-"));
  const pool = new LocalBackendPool(join(dir, "memory.sqlite"), 1);
  t.after(async () => {
    if (prevStorageMode === undefined) delete process.env.NMG_VECTOR_STORAGE_MODE;
    else process.env.NMG_VECTOR_STORAGE_MODE = prevStorageMode;
    await pool.closeAll();
    removeTempDirectory(dir);
  });
  const budget = new ResidentMemoryBudget(1);
  const scheduler = new UnifiedRuntimeScheduler({ residentMemory: budget });
  await withRuntimePolicy(
    undefined,
    () =>
      pool.withBackend("one", async (backend) => {
        const engine = new MemoryEngine(backend);
        const { memory } = await engine.remember({ statement: "budget signal", nodeName: "one" });
        const vector = Array(128).fill(1);
        await backend.vectorIndex!.save(
          "budget",
          [{ id: memory.id, statement: memory.statement, text: memory.statement }],
          [vector],
        );
        const search = () =>
          engine.search("signal", { limit: 1 }, { mode: "hybrid", indexId: "budget", vector });
        const first = await search();
        assert.equal(first.results.length, 1);
        const hot = budget.snapshot();
        assert.ok(hot.candidates > 0 && hot.vectors >= 512);
        assert.equal(hot.pinned, hot.total);
        await pool.withBackend("two", async () => {
          assert.equal(budget.snapshot().total, hot.total);
        });
        assert.deepEqual((await search()).results, first.results);
      }),
    scheduler,
  );
  assert.equal(budget.snapshot().total, 0);
});

test("HTTP tenantKeysEnv isolates user_id namespaces across tenants while allowing key rotation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nmg-tenant-http-"));
  const configPath = join(dir, "http.json");
  await writeFile(
    configPath,
    JSON.stringify({
      databasePath: "memory.sqlite",
      host: "127.0.0.1",
      port: 0,
      tenantKeysEnv: "NMG_TEST_TENANT_KEYS",
    }),
  );
  const active = await startHttp(configPath, undefined, {
    NMG_TEST_TENANT_KEYS: JSON.stringify({
      "tenant-a": ["key-a-old", "key-a-new"],
      "tenant-b": "key-b-1",
    }),
  });
  t.after(async () => {
    await active.stop();
    removeTempDirectory(dir);
  });

  const addRes = await post(
    active.endpoint,
    "/add",
    {
      user_id: "sample_1",
      session_id: "s1",
      request_id: "r1",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Tenant A prefers green tea every morning." },
            {
              type: "image_url",
              image_url: {
                url:
                  "data:image/jpeg;base64," +
                  Buffer.concat([Buffer.from("ffd8ff", "hex"), Buffer.alloc(16, 97)]).toString(
                    "base64",
                  ),
              },
            },
          ],
        },
      ],
    },
    "key-a-old",
  );
  assert.equal(addRes.status, 200);
  const tenantImageDirs = await readdir(join(dir, "memory.sqlite.images", "tenant-a"));
  assert.equal(tenantImageDirs.length, 1);

  const rotatedSearch = await post(
    active.endpoint,
    "/search",
    { user_id: "sample_1", query: "green tea", top_k: 5 },
    "key-a-new",
  );
  assert.equal(rotatedSearch.status, 200);
  const rotatedBody = (await rotatedSearch.json()) as {
    data: Array<{ content?: Array<{ type: string; image_url?: { url: string } }> }>;
  };
  assert.ok(rotatedBody.data.length >= 1);
  assert.ok(
    rotatedBody.data.some((row) =>
      row.content?.some(
        (part) =>
          part.type === "image_url" && part.image_url?.url.startsWith("data:image/jpeg;base64,"),
      ),
    ),
  );

  const otherTenantSearch = await post(
    active.endpoint,
    "/search",
    { user_id: "sample_1", query: "green tea", top_k: 5 },
    "key-b-1",
  );
  assert.equal(otherTenantSearch.status, 200);
  const otherBody = (await otherTenantSearch.json()) as { data: unknown[] };
  assert.equal(otherBody.data.length, 0);

  const unknownKeySearch = await post(
    active.endpoint,
    "/search",
    { user_id: "sample_1", query: "green tea", top_k: 5 },
    "unknown-key",
  );
  assert.equal(unknownKeySearch.status, 401);
});

test("GET /auth/check verifies credentials without opening a SQLite pool slot", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nmg-auth-check-"));
  const pool = new LocalBackendPool(join(dir, "memory.sqlite"), 8);
  t.after(async () => {
    await pool.closeAll();
    removeTempDirectory(dir);
  });
  const app = createLocalMemoryApp(
    {
      host: "127.0.0.1",
      port: 0,
      databasePath: join(dir, "memory.sqlite"),
      defaultTopK: 10,
      maxRequestBytes: 1024 * 1024,
      tenantKeys: [{ tenantId: "bench-a", key: "tenant-key-1" }],
    },
    pool,
  );
  const okRes = await app.request("/auth/check", {
    headers: { authorization: "Bearer tenant-key-1" },
  });
  assert.equal(okRes.status, 200);
  assert.deepEqual(await okRes.json(), {
    ok: true,
    auth_mode: "multi-tenant",
    tenant_id: "bench-a",
  });
  assert.equal(pool.snapshot().size, 0);
  assert.equal(pool.snapshot().misses, 0);

  const badRes = await app.request("/auth/check", {
    headers: { authorization: "Bearer wrong-key" },
  });
  assert.equal(badRes.status, 401);
  assert.equal(pool.snapshot().size, 0);
});

test("POST /delete removes memories by request_id, memory_ids, or all with tenant isolation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nmg-http-delete-"));
  const pool = new LocalBackendPool(join(dir, "memory.sqlite"), 8);
  t.after(async () => {
    await pool.closeAll();
    removeTempDirectory(dir);
  });
  const app = createLocalMemoryApp(
    {
      host: "127.0.0.1",
      port: 0,
      databasePath: join(dir, "memory.sqlite"),
      defaultTopK: 10,
      maxRequestBytes: 1024 * 1024,
      tenantKeys: [
        { tenantId: "tenant-a", key: "key-a" },
        { tenantId: "tenant-b", key: "key-b" },
      ],
    },
    pool,
  );
  const call = (path: string, body: object, key = "key-a") =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    });

  // 1. Delete by request_id and verify reuse works without 409 conflict.
  const req1 = {
    user_id: "alice",
    session_id: "s1",
    request_id: "temp-write-1",
    messages: [{ role: "user", content: "Temporary secret saffron code 9911." }],
  };
  assert.equal((await call("/add", req1)).status, 200);
  const before = (await (await call("/search", { user_id: "alice", query: "saffron" })).json()) as {
    data: Array<{ id: string }>;
  };
  assert.equal(before.data.length, 1);

  // Another tenant cannot delete tenant-a's request_id.
  const crossDelete = (await (
    await call("/delete", { user_id: "alice", request_id: "temp-write-1" }, "key-b")
  ).json()) as { deleted: number };
  assert.equal(crossDelete.deleted, 0);

  const deleted = (await (
    await call("/delete", { user_id: "alice", request_id: "temp-write-1" })
  ).json()) as { success: boolean; deleted: number; memory_ids: string[] };
  assert.equal(deleted.success, true);
  assert.equal(deleted.deleted, 1);
  assert.deepEqual(deleted.memory_ids, [before.data[0]!.id]);

  const after = (await (await call("/search", { user_id: "alice", query: "saffron" })).json()) as {
    data: unknown[];
  };
  assert.equal(after.data.length, 0);

  // Reusing request_id with different content succeeds because the receipt was cleared.
  assert.equal(
    (
      await call("/add", {
        ...req1,
        messages: [{ role: "user", content: "Updated saffron code 2233." }],
      })
    ).status,
    200,
  );

  // 2. Delete by memory_ids.
  const found = (await (await call("/search", { user_id: "alice", query: "saffron" })).json()) as {
    data: Array<{ id: string }>;
  };
  assert.equal(found.data.length, 1);
  const byId = (await (
    await call("/delete", { user_id: "alice", memory_ids: [found.data[0]!.id] })
  ).json()) as { deleted: number };
  assert.equal(byId.deleted, 1);

  // 3. Delete all for one user leaves another user intact.
  await call("/add", {
    user_id: "alice",
    session_id: "s1",
    request_id: "a1",
    messages: [{ role: "user", content: "Alice cerulean note one." }],
  });
  await call("/add", {
    user_id: "bob",
    session_id: "s1",
    request_id: "b1",
    messages: [{ role: "user", content: "Bob cerulean note two." }],
  });
  const clearAlice = (await (await call("/delete", { user_id: "alice", all: true })).json()) as {
    deleted: number;
  };
  assert.equal(clearAlice.deleted, 1);
  const bobSearch = (await (
    await call("/search", { user_id: "bob", query: "cerulean" })
  ).json()) as { data: unknown[] };
  assert.equal(bobSearch.data.length, 1);

  // Validation rejects ambiguous delete target.
  assert.equal(
    (await call("/delete", { user_id: "alice", request_id: "x", all: true })).status,
    400,
  );
});

test("single-flight async backfill makes /add return immediately and embeds pending docs once", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nmg-single-flight-"));
  let embedDocCalls = 0;
  let embeddedTexts = 0;
  let releaseEmbed!: () => void;
  const embedStarted = new Promise<void>((resolve) => {
    const gate = new Promise<void>((r) => {
      releaseEmbed = r;
    });
    const fakeClient = {
      indexId: "fake-v1",
      providerIdentity: "fake-provider",
      model: "fake-model",
      profile: "plain" as const,
      batchSize: 10,
      async embed(texts: string[]) {
        return texts.map(() => [1, 0, 0, 0]);
      },
      async embedDocuments(texts: string[]) {
        embedDocCalls++;
        embeddedTexts += texts.length;
        resolve();
        await gate;
        return texts.map(() => [1, 0, 0, 0]);
      },
      async embedQueries(texts: string[]) {
        return texts.map(() => [1, 0, 0, 0]);
      },
    };
    const pool = new LocalBackendPool(
      join(dir, "memory.sqlite"),
      4,
      (backend) =>
        new HttpMemoryService(new MemoryEngine(backend), fakeClient, { asyncBackfill: true }),
    );
    t.after(async () => {
      releaseEmbed();
      await pool.closeAll();
      removeTempDirectory(dir);
    });
    const app = createLocalMemoryApp(
      {
        host: "127.0.0.1",
        port: 0,
        databasePath: join(dir, "memory.sqlite"),
        defaultTopK: 5,
        maxRequestBytes: 1024 * 1024,
      },
      pool,
    );
    (t as unknown as { app?: typeof app; pool?: typeof pool }).app = app;
    (t as unknown as { app?: typeof app; pool?: typeof pool }).pool = pool;
  });

  const { app, pool } = t as unknown as {
    app: ReturnType<typeof createLocalMemoryApp>;
    pool: LocalBackendPool;
  };
  const postJson = (path: string, body: object) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  // First /add returns immediately even while fake embedding is blocked on gate.
  const add1 = await postJson("/add", {
    user_id: "u1",
    session_id: "s1",
    request_id: "r1",
    messages: [{ role: "user", content: "Amber compass pointing north." }],
  });
  assert.equal(add1.status, 200);
  await embedStarted;

  // Concurrent second /add returns immediately and joins single-flight loop without a second parallel call.
  const add2 = await postJson("/add", {
    user_id: "u1",
    session_id: "s1",
    request_id: "r2",
    messages: [{ role: "user", content: "Cobalt lantern resting inside." }],
  });
  assert.equal(add2.status, 200);
  assert.equal(embedDocCalls, 1);

  // /search waits on the in-flight single-flight backfill and drains the queued second doc before returning hybrid.
  const searchPromise = postJson("/search", { user_id: "u1", query: "Amber compass", top_k: 5 });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(embedDocCalls, 1);
  releaseEmbed();

  const searchRes = await searchPromise;
  assert.equal(searchRes.status, 200);
  const body = (await searchRes.json()) as { retrieval_mode: string; data: unknown[] };
  assert.equal(body.retrieval_mode, "hybrid");
  assert.equal(body.data.length, 2);
  // Only 2 total documents exist; each was embedded exactly once across two batches.
  assert.equal(embeddedTexts, 2);
  assert.equal(pool.snapshot().pendingVectors, 0);
});

test("LocalBackendPool shares one SQLite hub across 16 namespaces with strict isolation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nmg-shared-hub-"));
  const pool = new LocalBackendPool(join(dir, "memory.sqlite"), 32);
  t.after(async () => {
    await pool.closeAll();
    removeTempDirectory(dir);
  });

  const markers = [
    "amberkite",
    "birchvault",
    "cedarflint",
    "driftplume",
    "emberquill",
    "frostanvil",
    "graniteowl",
    "harbormoss",
    "ivorylatch",
    "jasperloom",
    "kelpbeacon",
    "lindenarch",
    "marblewren",
    "nettlecove",
    "ochrespare",
    "pebblehelm",
  ];
  await Promise.all(
    markers.map((marker, i) =>
      pool.withBackend(`ns-${i}`, async (_backend, service) => {
        await service.rememberBatch(`u-${i}`, "s1", `req-${i}`, [
          { role: "user", content: `Exclusive note ${marker}.`, source_message_id: `m-${i}` },
        ]);
      }),
    ),
  );

  const snap = pool.snapshot();
  // 2Q scan resistance keeps one-shot namespaces capped in probation (<= 4).
  assert.ok(snap.size <= 4, `expected <= 4 probationary entries, got ${snap.size}`);
  assert.equal(snap.protected, 0);
  assert.equal(snap.sharedHub.hubs, 1);
  assert.ok(snap.sharedHub.idleReaders <= 8);

  // Visiting ns-3 twice promotes it to protected, surviving subsequent one-shot scans.
  await pool.withBackend("ns-3", (_b, service) => service.searchSingleClause(markers[3]!, 5));
  const hit = await pool.withBackend("ns-3", (_b, service) =>
    service.searchSingleClause(markers[3]!, 5),
  );
  assert.equal(hit.raw.results.length, 1);
  const miss = await pool.withBackend("ns-3", (_b, service) =>
    service.searchSingleClause(markers[7]!, 5),
  );
  assert.equal(miss.raw.results.length, 0);
  for (let i = 0; i < 8; i++) {
    await pool.withBackend(`scan-${i}`, async () => {});
  }
  const afterScan = pool.snapshot();
  assert.ok(afterScan.protected >= 1);
  assert.ok(afterScan.probation <= 4);

  await pool.closeAll();
  assert.equal(pool.snapshot().sharedHub.hubs, 0);
});

test("LocalBackendPool S3-FIFO promotes round-robin active namespaces via ghost queue and retains high-frequency hot entries", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nmg-s3-fifo-"));
  const pool = new LocalBackendPool(join(dir, "memory.sqlite"), 16);
  t.after(async () => {
    await pool.closeAll();
    removeTempDirectory(dir);
  });

  // Pass 1 populates small (limit 4) and records evicted rr-* keys in ghost.
  for (let i = 0; i < 10; i++) {
    await pool.withBackend(`rr-${i}`, async () => {});
  }
  // Pass 2 hits ghost and promotes evicted rr-* namespaces directly into main (protected).
  for (let i = 0; i < 10; i++) {
    await pool.withBackend(`rr-${i}`, async () => {});
  }
  // Pass 3 hits all 10 active namespaces without a single miss.
  const beforePass3 = pool.snapshot();
  for (let i = 0; i < 10; i++) {
    await pool.withBackend(`rr-${i}`, async () => {});
  }
  const afterPass3 = pool.snapshot();
  assert.equal(afterPass3.hits - beforePass3.hits, 10);
  assert.equal(afterPass3.misses - beforePass3.misses, 0);
  assert.ok(afterPass3.protected >= 6);

  // One-shot scanners stay bounded in small and do not evict promoted rr-* namespaces.
  for (let i = 0; i < 20; i++) {
    await pool.withBackend(`oneshot-${i}`, async () => {});
  }
  const afterScan = pool.snapshot();
  assert.ok(afterScan.protected >= 6);
  assert.ok(afterScan.probation <= 4);

  // Frequency protection when full (maxSize = 6).
  const fullPool = new LocalBackendPool(join(dir, "full.sqlite"), 6);
  try {
    const hotHandle = await fullPool.withBackend("hot-0", async (b) => b);
    for (let i = 0; i < 3; i++) {
      await fullPool.withBackend("hot-0", async () => {});
    }
    for (let i = 1; i <= 6; i++) {
      await fullPool.withBackend(`warm-${i}`, async () => {});
    }
    const afterChurn = await fullPool.withBackend("hot-0", async (b) => b);
    assert.equal(afterChurn, hotHandle);
  } finally {
    await fullPool.closeAll();
  }
});

test("LocalBackendPool evicts idle entries after TTL while keeping hot entries", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nmg-pool-idle-"));
  const pool = new LocalBackendPool(join(dir, "memory.sqlite"), 8, undefined, 80);
  t.after(async () => {
    await pool.closeAll();
    removeTempDirectory(dir);
  });
  await pool.withBackend("cold", async () => "ok");
  await pool.withBackend("hot", async () => "ok");
  assert.equal(pool.snapshot().size, 2);
  assert.equal(pool.snapshot().active, 0);

  const start = Date.now();
  // Before TTL expires, nothing is evicted.
  assert.equal(pool.evictIdle(start + 20), 0);
  assert.equal(pool.snapshot().size, 2);

  // After TTL expires, both idle entries are evicted and counted.
  assert.equal(pool.evictIdle(start + 200), 2);
  assert.equal(pool.snapshot().size, 0);
  assert.equal(pool.snapshot().idleEvictions, 2);
});

test("POST /search supports shortMemoryReferences opt-in and per-request preview overrides", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nmg-http-preview-override-"));
  const pool = new LocalBackendPool(join(dir, "memory.sqlite"), 4);
  t.after(async () => {
    await pool.closeAll();
    removeTempDirectory(dir);
  });
  const app = createLocalMemoryApp(
    {
      host: "127.0.0.1",
      port: 0,
      databasePath: join(dir, "memory.sqlite"),
      defaultTopK: 5,
      maxRequestBytes: 1024 * 1024,
      shortMemoryReferences: true,
    },
    pool,
  );
  const longText = "Quartz baseline " + "detail ".repeat(80) + "FINAL_TOKEN_99.";
  await app.request("/add", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      user_id: "u1",
      session_id: "s1",
      request_id: "r1",
      messages: [{ role: "user", content: longText }],
    }),
  });

  // Default HTTP single-shot budget keeps the full 590-char message (unlike MCP's 240-char clip).
  const full = (await (
    await app.request("/search", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: "u1", query: "Quartz baseline", top_k: 5 }),
    })
  ).json()) as { rendered: string; data: Array<{ refKey?: string; preview: string }> };
  assert.match(full.rendered, /FINAL_TOKEN_99\./u);
  assert.ok(full.data[0]?.refKey?.startsWith("ref:"));
  assert.match(full.rendered, /`ref:/u);

  // Per-request max_characters + preview_code_points override clips cleanly.
  const clipped = (await (
    await app.request("/search", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        user_id: "u1",
        query: "Quartz baseline",
        top_k: 5,
        max_characters: 256,
        preview_code_points: 60,
      }),
    })
  ).json()) as { rendered: string; data: Array<{ preview: string }> };
  assert.ok(clipped.data[0]!.preview.length <= 256);
  assert.doesNotMatch(clipped.rendered, /FINAL_TOKEN_99\./u);
});

test("POST /add enforces credit backpressure soft timeout, hard 429, and sweeper drains cold namespaces", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nmg-http-backpressure-"));
  const dbPath = join(dir, "memory.sqlite");
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  let blockEmbed = true;
  const fakeClient = {
    indexId: "bp-v1",
    providerIdentity: "bp-provider",
    model: "bp-model",
    profile: "plain" as const,
    batchSize: 10,
    async embed(texts: string[]) {
      return texts.map(() => [1, 0]);
    },
    async embedDocuments(texts: string[]) {
      if (blockEmbed) await gate;
      return texts.map(() => [1, 0]);
    },
    async embedQueries(texts: string[]) {
      return texts.map(() => [1, 0]);
    },
  };
  const backpressure = new HttpBackpressureController({
    softGlobalPending: 1,
    softNamespacePending: 1,
    hardGlobalPending: 2,
    acquireTimeoutMs: 40,
    initialBurst: 0,
    maxCredits: 4,
  });
  const pool = new LocalBackendPool(
    dbPath,
    8,
    (backend) =>
      new HttpMemoryService(new MemoryEngine(backend), fakeClient, {
        asyncBackfill: true,
        onVectorsEmbedded: (n) => backpressure.recordEgress(n),
      }),
  );
  const app = createLocalMemoryApp(
    {
      host: "127.0.0.1",
      port: 0,
      databasePath: dbPath,
      defaultTopK: 5,
      maxRequestBytes: 1024 * 1024,
    },
    pool,
    { backpressure },
  );
  t.after(async () => {
    blockEmbed = false;
    releaseGate();
    await pool.closeAll();
    removeTempDirectory(dir);
  });

  const add = (request_id: string, text: string) =>
    app.request("/add", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        user_id: "u1",
        session_id: "s1",
        request_id,
        messages: [{ role: "user", content: text }],
      }),
    });

  // First add proceeds cleanly (pending = 0), then background embed blocks on gate.
  const first = await add("r1", "First pending vector item.");
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("x-nmg-congestion"), "none");
  assert.equal(first.headers.get("x-nmg-pending"), "0");
  assert.equal((await first.json()).backpressure, undefined);

  // Second add hits soft watermark (pending = 1), times out waiting for credit, preserves data.
  const second = await add("r2", "Second pending vector item.");
  assert.equal(second.status, 200);
  assert.equal(second.headers.get("x-nmg-congestion"), "red");
  assert.equal(second.headers.get("x-nmg-pending"), "1");
  assert.equal((await second.json()).backpressure, true);

  // Third add hits hard watermark (pending = 2) and is rejected BEFORE commit with 429 + Retry-After.
  const third = await add("r3", "Should not be stored.");
  assert.equal(third.status, 429);
  assert.equal(third.headers.get("retry-after"), "5");
  assert.equal(third.headers.get("x-nmg-congestion"), "red");
  assert.equal(third.headers.get("x-nmg-pending"), "2");
  assert.equal(pool.snapshot().pendingVectors, 2);

  // Unblock embedding and verify sweeper drains remaining pending vectors & releases credits.
  blockEmbed = false;
  releaseGate();
  await pool.withBackend(`http:${"0"}`, async () => {}); // no-op yield
  const sweeper = new CrossNamespaceBackfillSweeper({
    databasePath: dbPath,
    indexId: fakeClient.indexId,
    intervalMs: 0,
    drainNamespace: (ns) =>
      pool.withBackend(ns, async (_b, service) => {
        await service.scheduleBackfill();
      }),
  });
  // Wait for any in-flight pass started by r1/r2 to settle, then sweep if anything remains.
  while (pool.snapshot().pendingVectors > 0) {
    await sweeper.sweepOnce();
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(await sweeper.sweepOnce(), 0);
  assert.ok(backpressure.snapshot().totalReleased >= 2);
});

test("a retrying namespace does not block the next HTTP sweep", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nmg-sweep-"));
  const databasePath = join(dir, "memory.sqlite");
  const pool = new LocalBackendPool(databasePath, 4);
  const release = latch();
  const visited: string[] = [];
  const sweeper = new CrossNamespaceBackfillSweeper({
    databasePath,
    indexId: "sweep",
    intervalMs: 0,
    drainNamespace: async (ns) => {
      visited.push(ns);
      if (ns === "blocked") await release.promise;
    },
  });
  t.after(async () => {
    release.resolve();
    sweeper.close();
    await pool.closeAll();
    removeTempDirectory(dir);
  });
  for (const namespace of ["blocked", "ready"]) {
    await pool.withBackend(namespace, async (backend) => {
      const engine = new MemoryEngine(backend);
      await engine.remember({ statement: "pending" });
      if (namespace === "blocked") await engine.remember({ statement: "also pending" });
    });
  }
  const first = sweeper.sweepOnce();
  assert.equal(await sweeper.sweepOnce(), 1);
  assert.deepEqual(visited, ["blocked", "ready"]);
  release.resolve();
  assert.equal(await first, 1);
});

for (const prefix of [10, 64, 3]) {
  test(
    `cold HTTP /search stays hybrid with ${prefix} documents in flight`,
    { timeout: 10_000 },
    async (t) => {
      const dir = await mkdtemp(join(tmpdir(), "nmg-search-prefix-"));
      const databasePath = join(dir, "memory.sqlite");
      const started = latch();
      const release = latch();
      const registry = new InFlightEmbeddingRegistry();
      const background: string[][] = [];
      const foreground: string[] = [];
      let credits = 0;
      const vector = () => [1, 0];
      const client: EmbeddingClient = {
        indexId: "cold-prefix",
        model: "stub",
        profile: "plain",
        batchSize: 10,
        embed: async (texts) => texts.map(vector),
        embedQueries: async (texts) => texts.map(vector),
        async embedDocuments(texts) {
          background.push(texts);
          started.resolve();
          await release.promise;
          return texts.map(vector);
        },
        async embedQueryWithDocuments(_query, docs) {
          foreground.push(...docs);
          return { query: vector(), documents: docs.map(vector) };
        },
      };
      const options = {
        asyncBackfill: true,
        searchBackfillWaitMs: 0,
        backfillLimit: 64,
        inFlightRegistry: registry,
        onVectorsEmbedded: (count: number) => {
          credits += count;
        },
      };
      const pool = new LocalBackendPool(
        databasePath,
        2,
        (backend) => new HttpMemoryService(new MemoryEngine(backend), client, options),
      );
      t.after(async () => {
        release.resolve();
        await pool.closeAll();
        removeTempDirectory(dir);
      });
      const app = createLocalMemoryApp(
        {
          host: "127.0.0.1",
          port: 0,
          databasePath,
          defaultTopK: 5,
          maxRequestBytes: 1024 * 1024,
        },
        pool,
      );
      const send = (path: string, body: object) =>
        app.request(path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ user_id: "u", ...body }),
        });
      const count = prefix === 3 ? 3 : 83;
      const messages = Array.from({ length: count }, (_, i) => ({
        role: "user" as const,
        content: `cobalt ${i}`,
      }));
      const namespace = `http:${httpHash("u")}`;
      // A separate owner can already hold a wider page in the shared registry.
      const drain =
        prefix === 64
          ? pool.withBackend(namespace, async (backend) => {
              const engine = new MemoryEngine(backend);
              await engine.rememberMany(
                messages.map(({ content }) => ({ statement: content })),
                "bulk",
              );
              await new HttpMemoryService(
                engine,
                { ...client, batchSize: 64 },
                options,
              ).scheduleBackfill();
            })
          : undefined;
      if (!drain) {
        const write = await send("/add", { session_id: "s", request_id: "r", messages });
        assert.equal(write.status, 200);
      }
      await started.promise;
      if (prefix === 3) void sleep(80).then(release.resolve);
      const start = performance.now();
      const response = await send("/search", { query: "cobalt", top_k: 5 });
      const result = (await response.json()) as { retrieval_mode: string };
      const elapsed = performance.now() - start;
      release.resolve();
      await drain;
      await pool.withBackend(namespace, async (_backend, service) => service.scheduleBackfill());
      t.diagnostic(
        `prefix=${prefix}, mode=${result.retrieval_mode}, elapsed=${elapsed.toFixed(1)}ms`,
      );
      assert.equal(response.status, 200);
      assert.equal(result.retrieval_mode, "hybrid");
      assert.ok(elapsed < 400, `cold request took ${elapsed} ms`);
      assert.equal(background[0]!.length, prefix);
      assert.equal(foreground.length, prefix === 3 ? 0 : 9);
      assert.ok(estimateEmbeddingTokens(foreground) <= 600);
      const inputs = [...background.flat(), ...foreground];
      assert.equal(inputs.length - new Set(inputs).size, 0);
      assert.equal(inputs.length, count);
      assert.equal(credits, count);
      assert.equal(pool.snapshot().pendingVectors, 0);
    },
  );
}

test("HTTP /search respects bounded searchBackfillWaitMs and reports pending_embeddings", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nmg-search-wait-"));
  let releaseEmbed!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseEmbed = resolve;
  });
  let embedStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    embedStarted = resolve;
  });
  const fakeClient = {
    indexId: "fake-wait-v1",
    providerIdentity: "fake-provider",
    model: "fake-model",
    profile: "plain" as const,
    batchSize: 10,
    async embed(texts: string[]) {
      return texts.map(() => [1, 0, 0, 0]);
    },
    async embedDocuments(texts: string[]) {
      embedStarted();
      await gate;
      return texts.map(() => [1, 0, 0, 0]);
    },
    async embedQueries(texts: string[]) {
      return texts.map(() => [1, 0, 0, 0]);
    },
  };
  const pool = new LocalBackendPool(
    join(dir, "memory.sqlite"),
    4,
    (backend) =>
      new HttpMemoryService(new MemoryEngine(backend), fakeClient, {
        asyncBackfill: true,
        searchBackfillWaitMs: 30,
      }),
  );
  const app = createLocalMemoryApp(
    {
      host: "127.0.0.1",
      port: 0,
      databasePath: join(dir, "memory.sqlite"),
      defaultTopK: 5,
      maxRequestBytes: 1024 * 1024,
    },
    pool,
  );
  t.after(async () => {
    releaseEmbed();
    await pool.closeAll();
    removeTempDirectory(dir);
  });

  const addRes = await app.request("/add", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      user_id: "u1",
      session_id: "s1",
      request_id: "r1",
      messages: [{ role: "user", content: "Quartz sundial marks noon." }],
    }),
  });
  assert.equal(addRes.status, 200);
  await started;

  const t0 = Date.now();
  const earlyRes = await app.request("/search", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ user_id: "u1", query: "Quartz sundial", top_k: 5 }),
  });
  const elapsedMs = Date.now() - t0;
  assert.equal(earlyRes.status, 200);
  assert.ok(elapsedMs < 200, `expected bounded wait < 200ms, got ${elapsedMs}ms`);
  const earlyBody = (await earlyRes.json()) as {
    retrieval_mode: string;
    pending_embeddings: number;
    data: unknown[];
  };
  assert.equal(earlyBody.retrieval_mode, "lexical");
  assert.equal(earlyBody.pending_embeddings, 1);
  assert.equal(earlyBody.data.length, 1);

  releaseEmbed();
  await pool.withBackend(`http:${"0"}`, async () => {});
  const finalRes = await app.request("/search", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ user_id: "u1", query: "Quartz sundial", top_k: 5 }),
  });
  assert.equal(finalRes.status, 200);
  const finalBody = (await finalRes.json()) as {
    retrieval_mode: string;
    pending_embeddings: number;
    data: unknown[];
  };
  assert.equal(finalBody.retrieval_mode, "hybrid");
  assert.equal(finalBody.pending_embeddings, 0);
  assert.equal(finalBody.data.length, 1);

  // searchBackfillWaitMs: 0 proceeds immediately without waiting.
  const immediatePool = new LocalBackendPool(
    join(dir, "immediate.sqlite"),
    2,
    (backend) =>
      new HttpMemoryService(new MemoryEngine(backend), fakeClient, {
        asyncBackfill: true,
        searchBackfillWaitMs: 0,
      }),
  );
  const immediateApp = createLocalMemoryApp(
    {
      host: "127.0.0.1",
      port: 0,
      databasePath: join(dir, "immediate.sqlite"),
      defaultTopK: 5,
      maxRequestBytes: 1024 * 1024,
    },
    immediatePool,
  );
  try {
    await immediateApp.request("/add", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        user_id: "u2",
        session_id: "s1",
        request_id: "r-zero",
        messages: [{ role: "user", content: "Velvet lantern glows softly." }],
      }),
    });
    const zeroRes = await immediateApp.request("/search", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: "u2", query: "Velvet lantern", top_k: 5 }),
    });
    assert.equal(zeroRes.status, 200);
    const zeroBody = (await zeroRes.json()) as { pending_embeddings: number };
    assert.equal(typeof zeroBody.pending_embeddings, "number");
  } finally {
    await immediatePool.closeAll();
  }
});

test("HTTP routes enforce tenantPolicer rate and token budgets before commit and expose /admin/status", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nmg-http-tenant-policer-"));
  const dbPath = join(dir, "memory.sqlite");
  const pool = new LocalBackendPool(dbPath, 4);
  const adminKey = "fixture-admin-key";
  let nowMs = 1_700_000_000_000;
  const tenantPolicer = createTenantPolicer(
    {
      tenantRpm: 3,
      tenantBurst: 3,
      embeddingTokensPerWindow: 20,
      embeddingWindowMs: 60_000,
    },
    () => nowMs,
  )!;
  const server = createLocalMemoryHttpServer(
    {
      host: "127.0.0.1",
      port: 0,
      databasePath: dbPath,
      defaultTopK: 5,
      maxRequestBytes: 1024 * 1024,
      adminKey,
      tenantKeys: [
        { tenantId: "tenant-a", key: "key-a" },
        { tenantId: "tenant-b", key: "key-b" },
      ],
    },
    pool,
    { tenantPolicer },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    server.close();
    await once(server, "close");
    await pool.closeAll();
    removeTempDirectory(dir);
  });

  const post = (path: string, key: string, body: object) =>
    fetch(base + path, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });

  // 1. Tenant A stores one small message (4 chars -> 1 token).
  const aAdd1 = await post("/add", "key-a", {
    user_id: "u1",
    session_id: "s1",
    request_id: "r1",
    messages: [{ role: "user", content: "kept" }],
  });
  assert.equal(aAdd1.status, 200);

  // 2. Tenant A exceeds rolling embedding token budget (100 chars -> 25 > 20 tokens).
  const aTooLarge = await post("/add", "key-a", {
    user_id: "u1",
    session_id: "s1",
    request_id: "r-big",
    messages: [{ role: "user", content: "x".repeat(100) }],
  });
  assert.equal(aTooLarge.status, 429);
  assert.ok(Number(aTooLarge.headers.get("retry-after")) >= 1);
  assert.equal((await aTooLarge.json()).error.code, "embedding_request_too_large");

  // 3. Tenant A spends remaining 2 request credits with /search (4 chars -> 1 token) and /delete (0 tokens).
  const aSearch = await post("/search", "key-a", { user_id: "u1", query: "kept", top_k: 5 });
  assert.equal(aSearch.status, 200);
  const aSearchBody = (await aSearch.json()) as { data: unknown[] };
  assert.equal(aSearchBody.data.length, 1);

  const aDelete = await post("/delete", "key-a", { user_id: "u1", request_id: "r-missing" });
  assert.equal(aDelete.status, 200);

  // 4. Tenant A's 4th request hits tenant_rate_limit_exceeded before commit.
  const aRateLimited = await post("/add", "key-a", {
    user_id: "u1",
    session_id: "s1",
    request_id: "r-blocked",
    messages: [{ role: "user", content: "nope" }],
  });
  assert.equal(aRateLimited.status, 429);
  assert.ok(Number(aRateLimited.headers.get("retry-after")) >= 1);
  assert.equal((await aRateLimited.json()).error.code, "tenant_rate_limit_exceeded");

  // 5. Tenant B is completely unaffected by Tenant A's exhaustion.
  const bAdd = await post("/add", "key-b", {
    user_id: "u1",
    session_id: "s1",
    request_id: "r1",
    messages: [{ role: "user", content: "ok-b" }],
  });
  assert.equal(bAdd.status, 200);

  // 6. Snapshot and /admin/status expose detached counters.
  const snap = tenantPolicer.snapshot();
  assert.equal(snap.allowedCount, 4);
  assert.equal(snap.rejectedCount, 2);
  assert.deepEqual(snap.rejectedByCode, {
    embedding_request_too_large: 1,
    tenant_rate_limit_exceeded: 1,
  });

  const statusRes = await fetch(base + "/admin/status", {
    headers: { authorization: `Bearer ${adminKey}` },
  });
  assert.equal(statusRes.status, 200);
  const statusBody = (await statusRes.json()) as {
    tenantPolicer: ReturnType<typeof tenantPolicer.snapshot>;
  };
  assert.equal(statusBody.tenantPolicer.allowedCount, 4);
  assert.equal(statusBody.tenantPolicer.rejectedCount, 2);

  // 7. After refilling, verify neither rejected /add was committed to Tenant A's store.
  nowMs += 60_000;
  const verifyA = await post("/search", "key-a", { user_id: "u1", query: "nope", top_k: 10 });
  assert.equal(verifyA.status, 200);
  const verifyABody = (await verifyA.json()) as { data: unknown[] };
  assert.equal(verifyABody.data.length, 0);
});
