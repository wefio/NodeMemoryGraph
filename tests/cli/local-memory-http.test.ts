import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { LocalBackendPool } from "../../src/host/http/local-memory-http.ts";
import { MemoryEngine } from "../../src/engine/engine.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";

const cli = resolve(import.meta.dirname, "../../src/cli/main.ts");
const apiKey = "fixture-http-key";

async function startHttp(
  configPath: string,
  sharedConfigPath?: string,
  environment?: NodeJS.ProcessEnv,
) {
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", cli, "http", "--config", configPath],
    {
      env: {
        ...process.env,
        NMG_TEST_LOCAL_HTTP_KEY: apiKey,
        ...(sharedConfigPath ? { NMG_CONFIG_PATH: sharedConfigPath } : {}),
        ...environment,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const exited = once(child, "exit");
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (data: string) => (errors += data));
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
  try {
    const [line] = await Promise.race([
      once(child.stdout, "data", { signal: AbortSignal.timeout(10_000) }),
      exited.then(() => {
        throw new Error(`HTTP listener exited before startup: ${errors}`);
      }),
    ]);
    const endpoint = /NMG HTTP listening at (http:\/\/127\.0\.0\.1:\d+)/u.exec(String(line))?.[1];
    assert.ok(endpoint, String(line));
    return { endpoint, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

function post(endpoint: string, path: string, body: object, key = apiKey) {
  return fetch(endpoint + path, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
}

test(
  "local memory HTTP command uses configured SQLite and returns the NMG search rendering",
  { timeout: 30_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "nmg-local-http-"));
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
      assert.match(result.data[0].content, /ceramic lantern/u);
      assert.match(result.rendered, /ceramic lantern/u);
      assert.match(result.rendered, /^- \[event\]/mu);
      assert.doesNotMatch(result.rendered, /nmg_get/u);
    }
    try {
      const active = await startHttp(configPath, sharedConfigPath);
      try {
        // Requests use the shared config resolved before the listener starts.
        await writeFile(sharedConfigPath, "{broken");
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
        const refused = await post(active.endpoint, "/add", mixed);
        assert.equal(refused.status, 422);
        const error = (await refused.json()).error;
        assert.equal(error.code, "memory_write_rejected");
        assert.deepEqual(error.rejected_indices, [1, 3]);
        assert.doesNotMatch(JSON.stringify(error), /fixture-blocked/u);
        const saffron = { user_id: mixed.user_id, query: "saffron", top_k: 10 };
        assert.deepEqual((await (await post(active.endpoint, "/search", saffron)).json()).data, []);
        const retry = {
          ...mixed,
          request_id: "mixed:retry",
          messages: mixed.messages.filter((_, i) => !error.rejected_indices.includes(i)),
        };
        const retried = await post(active.endpoint, "/add", retry);
        assert.equal(retried.status, 200);
        const retryReceipt = await retried.json();
        assert.equal(retryReceipt.added, 2);
        assert.deepEqual(await (await post(active.endpoint, "/add", retry)).json(), retryReceipt);
        const found = (await (await post(active.endpoint, "/search", saffron)).json()).data;
        assert.equal(found.length, 2);
        assert.doesNotMatch(JSON.stringify(found), /fixture-blocked/u);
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
      const restarted = await startHttp(configPath, sharedConfigPath);
      try {
        await assertStored(restarted.endpoint);
      } finally {
        await restarted.stop();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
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
    assert.ok(batches.length > 0);
    const addBatches = batches.length;
    for (const [top_k, expected] of [
      [20, 20],
      [100, 24],
    ]) {
      const result = await post(active.endpoint, "/search", { user_id: "alice", query, top_k });
      assert.equal(result.status, 200);
      assert.equal((await result.json()).data.length, expected);
    }
    assert.deepEqual(batches.slice(addBatches), [[query]]);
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
        const body = (await response.json()) as { data: Array<{ id: string; content: string }> };
        assert.equal(body.data.length, 20);
        const ids = body.data.map((row) => row.id);
        assert.equal(new Set(ids).size, 20);
        assert.ok(
          body.data.slice(-2).some((row) => row.content.includes("coastal ridge")),
          "expected cross-session bridge evidence in associative tail",
        );
      } finally {
        await active.stop();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
