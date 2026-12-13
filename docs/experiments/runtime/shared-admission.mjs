/** Isolated process probe for real HTTP, daemon auto recall and ranking placement. */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { NmgService } from "../../../src/host/daemon/service.ts";
import { openMemoryBackend } from "../../../src/backends/open.ts";
import { createLocalMemoryHttpServer } from "../../../src/host/http/local-memory-http.ts";
import { HttpMemoryService } from "../../../src/host/http/memory-http-service.ts";
import { MemoryEngine } from "../../../src/engine/engine.ts";
import { saveEmbeddedDocuments } from "../../../src/backends/vector-backfill.ts";
import {
  resolveEffectiveNmgConfig,
  bindMemoryEngineConfig,
} from "../../../src/scheduler/config/runtime-config.ts";
import {
  getSharedRuntimeScheduler,
  withRuntimePolicy,
} from "../../../src/compute/runtime/scheduler.ts";
import { removeTempDirectory } from "../../../tests/helpers/temp-directory.ts";

import {
  rankCandidatesForSearch,
  createConvergedRerankGraph,
  rerankCandidatesWithGraph,
} from "../../../src/engine/operators/piecewise-rerank.ts";
const scheduler = getSharedRuntimeScheduler();
if (process.argv[2] === "mixed") await mixed();
else if (process.argv[2] === "batch") await batch();
else
  throw new Error("Expected mixed <maxConcurrentReads> or batch <latency|throughput> [maxWorkers]");
async function mixed() {
  const runtime = {
    maxConcurrentReads: Number(process.argv[3]),
    objective: "latency",
    maxWorkers: 2,
  };
  assert(
    Number.isInteger(runtime.maxConcurrentReads) &&
      runtime.maxConcurrentReads >= 0 &&
      runtime.maxConcurrentReads <= 1024,
  );
  const dir = mkdtempSync(join(tmpdir(), "nmg-scheduler-"));
  writeFileSync(join(dir, "nmg.config.json"), JSON.stringify({ runtime }));
  const config = resolveEffectiveNmgConfig({ dataDir: dir, environment: {} });
  assert.equal(config.runtime.maxConcurrentReads, runtime.maxConcurrentReads);
  const daemon = new NmgService({
    dataDirectory: dir,
    environment: {},
    memoryBackend: { kind: "sqlite", namespace: "plugin", local: true },
  });
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(dir, "http.sqlite"),
    namespace: "http-only",
  });
  const engine = new MemoryEngine(backend, undefined, bindMemoryEngineConfig(config));
  const http = new HttpMemoryService(engine, undefined, {
    allowBackfill: false,
    capabilities: config,
  });
  const server = createLocalMemoryHttpServer(
    {
      host: "127.0.0.1",
      port: 0,
      databasePath: "",
      defaultTopK: 5,
      maxRequestBytes: 65536,
      searchMaxCharacters: 4096,
    },
    { withBackend: async (_, run) => run(backend, http) },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const endpoint = "http://127.0.0.1:" + server.address().port + "/search";

  let active = 0,
    peak = 0,
    workers = 0,
    reads = 0;
  for (const leaf of scheduler.domain.leaves()) {
    const exec = leaf.execute.bind(leaf);
    leaf.execute = (...args) => {
      workers++;
      return exec(...args);
    };
  }
  const orig = scheduler.runRead.bind(scheduler);
  scheduler.runRead = (run, cb) =>
    orig(async () => {
      reads++;
      peak = Math.max(peak, ++active);
      try {
        return await run();
      } finally {
        active--;
      }
    }, cb);
  try {
    for (let i = 0; i < 24; i++) {
      await engine.remember({
        statement: "WebAtlas migration storage database " + i + " region number " + i * 13,
      });
      await daemon.invoke("remember", {
        statement: "PluginAtlas migration storage database " + i + " region number " + i * 11,
        nodeName: "Projects",
      });
    }
    const web = async () => {
      const r = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_id: "one", query: "WebAtlas migration", top_k: 5 }),
      });
      const t = await r.text();
      assert.equal(r.status, 200, t);
      assert.match(t, /WebAtlas/);
      assert.doesNotMatch(t, /PluginAtlas/);
    };
    const plugin = async (i) => {
      const r = await daemon.invoke("search", {
        query: "PluginAtlas migration",
        limit: 5,
        autoRecall: true,
        sessionId: "plugin-" + i,
      });
      const t = JSON.stringify(r);
      assert.match(t, /PluginAtlas/);
      assert.doesNotMatch(t, /WebAtlas/);
    };
    await Promise.all([web(), plugin("warm")]);
    peak = workers = reads = 0;
    const times = { web: [], plugin: [], write: [], backfill: [] };
    async function measure(k, fn) {
      const t = performance.now();
      await fn();
      times[k].push(performance.now() - t);
    }
    const start = performance.now();
    let rows = 0;
    for (let i = 0; i < 16; i++) {
      const writer = () => engine.remember({ statement: "Unrelated journal entry " + i });
      const backfill = () =>
        engine.withRuntime(() =>
          scheduler.runTask(
            async (signal) => {
              const docs = backend.vectorIndex.pending("mock", 2);
              if (docs.length) {
                await saveEmbeddedDocuments(
                  backend.vectorIndex,
                  { indexId: "mock", embedDocuments: async (texts) => texts.map(() => [1, 0]) },
                  docs,
                  signal,
                );
                rows += docs.length;
              }
            },
            { priority: "background", effect: "write" },
          ),
        );
      await Promise.all([
        measure("web", web),
        measure("web", web),
        measure("plugin", () => plugin(i * 2)),
        measure("plugin", () => plugin(i * 2 + 1)),
        measure("write", writer),
        measure("backfill", backfill),
      ]);
    }
    assert.equal(rows, 32);
    if (runtime.maxConcurrentReads) assert(peak > 0 && peak <= runtime.maxConcurrentReads);
    const ms = performance.now() - start;
    for (const [k, v] of Object.entries(times)) {
      v.sort((a, b) => a - b);
      times[k] = [0.5, 0.95, 0.99].map((p) => +v[Math.ceil(v.length * p) - 1].toFixed(2));
    }
    process.stdout.write(
      JSON.stringify({
        runtime,
        rounds: 16,
        ms,
        rows,
        peak,
        workers,
        reads,
        times,
        rss: process.resourceUsage().maxRSS,
      }) + "\n",
    );
  } finally {
    server.close();
    await once(server, "close");
    await daemon.close();
    await backend.close();
    await scheduler.close();
    removeTempDirectory(dir);
  }
}
async function batch() {
  const graph = createConvergedRerankGraph({
    id: "converged-columns-v1",
    execution: "bounded",
    columnar: true,
  });

  const n = 2048;
  const candidates = Array.from({ length: n }, (_, i) => ({
    id: String(i),
    nodeId: String(i),
    statement: "Database migration storage " + i,
    combinedScore: i % 13,
    bm25: i % 17,
    vectorScore: i % 5,
    sessionId: "s",
    turnOrdinal: i,
    eventTime: null,
  }));
  const count = {};
  const trace = Object.assign(() => {}, {
    count: (k, v) => {
      count[k] = (count[k] ?? 0) + v;
    },
  });
  const expected = rerankCandidatesWithGraph(
    candidates,
    "Database",
    graph,
    undefined,
    undefined,
    20,
  );
  const runtime = resolveEffectiveNmgConfig({
    l1: { runtime: { objective: process.argv[3], maxWorkers: Number(process.argv[4] ?? 2) } },
  }).runtime;
  const times = [];
  for (let i = 0; i < 9; i++) {
    const t = performance.now();
    const r = await withRuntimePolicy(runtime, () =>
      Promise.all(
        Array.from({ length: 8 }, () =>
          rankCandidatesForSearch(candidates, "Database", graph, trace, undefined, 20),
        ),
      ),
    );
    times.push(performance.now() - t);
    for (const a of r) assert.deepEqual(a, expected);
  }
  process.stdout.write(
    JSON.stringify({
      runtime,
      n,
      batch: 8,
      ms: times,
      peakKiB: process.resourceUsage().maxRSS,
      workerNodes: count["ranking.workerNodes"] ?? 0,
    }) + "\n",
  );
  await scheduler.close();
}
