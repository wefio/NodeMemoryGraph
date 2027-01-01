import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openMemoryBackend } from "../../src/backends/open.ts";
import { MemoryEngine } from "../../src/engine/engine.ts";
import { CrossNamespaceBackfillSweeper } from "../../src/host/http/http-backpressure.ts";
import { HttpBatchBackfillManager } from "../../src/host/http/http-batch-backfill.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";

const INDEX_ID = "batch-test-index";

test("CrossNamespaceBackfillSweeper pauses draining while refreshing pending namespace totals", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-sweeper-pause-"));
  const dbPath = join(dir, "memory.sqlite");
  const backendA = await openMemoryBackend({ kind: "sqlite", path: dbPath, namespace: "ns:a" });
  const backendB = await openMemoryBackend({ kind: "sqlite", path: dbPath, namespace: "ns:b" });
  t.after(async () => {
    await backendA.close();
    await backendB.close();
    removeTempDirectory(dir);
  });

  await new MemoryEngine(backendA).remember({ statement: "pending alpha one", nodeName: "n" });
  await new MemoryEngine(backendA).remember({ statement: "pending alpha two", nodeName: "n" });
  await new MemoryEngine(backendB).remember({ statement: "pending beta one", nodeName: "n" });

  const drained: string[] = [];
  const sweeper = new CrossNamespaceBackfillSweeper({
    databasePath: dbPath,
    indexId: INDEX_ID,
    intervalMs: 0,
    drainNamespace: async (ns) => {
      drained.push(ns);
    },
  });
  t.after(() => sweeper.close());

  sweeper.setPaused(true);
  const count = await sweeper.sweepOnce();
  assert.equal(count, 0);
  assert.deepEqual(drained, []);
  assert.equal(sweeper.snapshot().paused, true);
  assert.equal(sweeper.snapshot().lastPendingNamespaces, 2);
  assert.equal(sweeper.snapshot().pendingTotalDocs, 3);

  sweeper.setPaused(false);
  const resumed = await sweeper.sweepOnce();
  assert.equal(resumed, 1);
  assert.equal(drained.length, 1);
});

test("HttpBatchBackfillManager pauses sweeper, uploads JSONL, and imports completed vectors per namespace", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-batch-api-"));
  const dbPath = join(dir, "memory.sqlite");
  const backendA = await openMemoryBackend({ kind: "sqlite", path: dbPath, namespace: "ns:a" });
  const backendB = await openMemoryBackend({ kind: "sqlite", path: dbPath, namespace: "ns:b" });
  const backends = new Map([
    ["ns:a", backendA],
    ["ns:b", backendB],
  ]);
  t.after(async () => {
    await backendA.close();
    await backendB.close();
    removeTempDirectory(dir);
  });

  await new MemoryEngine(backendA).remember({ statement: "alpha memory one", nodeName: "n" });
  await new MemoryEngine(backendB).remember({ statement: "beta memory one", nodeName: "n" });

  let paused = false;
  let uploadedJsonl = "";
  let createdBody: Record<string, unknown> | undefined;
  let releasedCredits = 0;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/files") && init?.method === "POST") {
      const form = init.body as FormData;
      assert.equal(form.get("purpose"), "batch");
      uploadedJsonl = await (form.get("file") as Blob).text();
      return Response.json({ id: "file-in-1" });
    }
    if (url.endsWith("/batches") && init?.method === "POST") {
      createdBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return Response.json({ id: "batch-1", status: "validating" });
    }
    if (url.endsWith("/batches/batch-1")) {
      return Response.json({
        id: "batch-1",
        status: "completed",
        output_file_id: "file-out-1",
        request_counts: { completed: 1, failed: 0 },
      });
    }
    if (url.endsWith("/files/file-out-1/content")) {
      const reqLine = JSON.parse(uploadedJsonl.trim()) as {
        custom_id: string;
        body: { input: string[] };
      };
      const outputLine = JSON.stringify({
        custom_id: reqLine.custom_id,
        response: {
          status_code: 200,
          body: {
            data: reqLine.body.input.map((_, index) => ({
              index,
              embedding: [index + 1, 0],
            })),
          },
        },
      });
      return new Response(`${outputLine}\n`, { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const manager = new HttpBatchBackfillManager({
    config: {
      databasePath: dbPath,
      indexId: INDEX_ID,
      baseUrl: "https://mock.invalid/compatible-mode/v1",
      apiKey: "sk-test",
      model: "text-embedding-v4",
      dimensions: 2,
      batchSize: 10,
      pollIntervalMs: 60_000,
      fetchImpl: mockFetch,
    },
    withBackend: async (namespace, fn) => fn(backends.get(namespace)!),
    onVectorsEmbedded: (count) => {
      releasedCredits += count;
    },
    onStartPauseSweeper: () => {
      paused = true;
    },
  });
  t.after(() => manager.close());

  const started = await manager.start();
  assert.equal(started.started, true);
  assert.equal(paused, true);
  assert.equal(started.snapshot.state, "running");
  assert.equal(started.snapshot.docCount, 2);
  assert.equal(started.snapshot.namespaceCount, 2);
  assert.equal(createdBody?.endpoint, "/v1/embeddings");
  assert.equal(createdBody?.input_file_id, "file-in-1");

  const parsedReq = JSON.parse(uploadedJsonl.trim()) as {
    url: string;
    body: { model: string; dimensions: number; input: string[] };
  };
  assert.equal(parsedReq.url, "/v1/embeddings");
  assert.equal(parsedReq.body.model, "text-embedding-v4");
  assert.equal(parsedReq.body.dimensions, 2);
  assert.equal(parsedReq.body.input.length, 2);

  const done = await manager.pollOnce();
  assert.equal(done.state, "completed");
  assert.equal(done.importedDocs, 2);
  assert.equal(releasedCredits, 2);
  assert.deepEqual(backendA.vectorIndex!.stats(INDEX_ID), { indexed: 1, pending: 0 });
  assert.deepEqual(backendB.vectorIndex!.stats(INDEX_ID), { indexed: 1, pending: 0 });
});
