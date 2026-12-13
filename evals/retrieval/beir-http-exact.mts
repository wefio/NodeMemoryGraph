/** Paired, exact HTTP latency check against pre-ingested BEIR store copies (#231). */
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createHash } from "node:crypto";
import { writeJsonAtomic } from "../../scripts/lib/fs.ts";
import { percentileNearestRank } from "../../scripts/lib/stats.ts";
import { SqliteMemoryBackend } from "../../src/backends/sqlite/sqlite-backend.ts";
import { MemoryEngine } from "../../src/engine/engine.ts";
import { OpenAIEmbeddingClient } from "../../src/providers/openai-embedding.ts";
import { NMG_NAMED_RECIPES } from "../../src/scheduler/config/runtime-config.ts";
import { HttpMemoryService } from "../../src/host/http/memory-http-service.ts";
import { httpHash } from "../../src/host/http/memory-http-protocol.ts";
import { createLocalMemoryHttpServer } from "../../src/host/http/local-memory-http.ts";

const {
  values: { database, summary, out, endpoint, sample },
} = parseArgs({
  options: {
    database: { type: "string" },
    summary: { type: "string", multiple: true },
    out: { type: "string" },
    endpoint: { type: "string" },
    sample: { type: "string" },
  },
});
const n = Number(sample);
assert(
  database &&
    existsSync(database) &&
    summary?.length &&
    out &&
    endpoint &&
    Number.isInteger(n) &&
    n > 0,
  "Pass --database <copy> --summary <BEIR summary.json> --out --endpoint --sample",
);
const client = new OpenAIEmbeddingClient({
  baseUrl: endpoint,
  model: "Qwen/Qwen3-Embedding-0.6B",
  profile: "qwen3",
  queryTemplate:
    "Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: {text}",
});
const arms = ["baseline", "bounded", "cached"];
class ProfileEngine extends MemoryEngine {
  timings: Record<string, number> = {};
  counts: Record<string, number> = {};
  override async search(...[text, options, semantic]: Parameters<MemoryEngine["search"]>) {
    const trace = Object.assign(
      (name: string, ms: number) => {
        this.timings[name] = (this.timings[name] ?? 0) + ms;
      },
      {
        count: (key: string, value: number) => {
          this.counts[key] = (this.counts[key] ?? 0) + value;
        },
      },
    );
    return super.search(text, { ...options, evaluationTrace: trace }, semantic);
  }
}
async function measure(path: string, copy: string) {
  const { dataset, dataset_dir: root, user_id: user } = JSON.parse(readFileSync(path, "utf8"));
  const test = new Set(
    readFileSync(join(root, "qrels/test.tsv"), "utf8")
      .trim()
      .split(/\r?\n/)
      .slice(1)
      .map((line) => line.split("\t")[0]),
  );
  const queries = readFileSync(join(root, "queries.jsonl"), "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line))
    .filter((q) => test.has(q._id));
  assert(queries.length === test.size && n < queries.length);
  const namespace = "http:" + httpHash(user);
  const backend = new SqliteMemoryBackend(copy, namespace);
  assert(backend.vectorIndex.has(client.indexId, 1024));
  const engines = arms.map(
    (id) =>
      new ProfileEngine(backend, undefined, {
        searchGraph:
          NMG_NAMED_RECIPES[
            id === "cached" ? "unified-cached-exact-v1" : "unified-search-converged-v1"
          ]!,
        rerankGraph:
          NMG_NAMED_RECIPES[id === "baseline" ? "converged-retrieval-v1" : "converged-bounded-v1"]!,
      }),
  );
  const services = engines.map(
    (engine) => new HttpMemoryService(engine, client, { allowBackfill: false }),
  );
  let active = 0;
  const server = createLocalMemoryHttpServer(
    {
      databasePath: copy,
      host: "127.0.0.1",
      port: 0,
      defaultTopK: 100,
      maxRequestBytes: 65536,
      searchPreviewCodePoints: 0,
      searchMaxCharacters: 1000000,
      preprocessMessages: false,
      sortResultsByTime: false,
    },
    {
      withBackend: async (ns, use) => {
        assert.equal(ns, namespace);
        return use(backend, services[active]!);
      },
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert(address && typeof address !== "string");
    const rows = [];
    for (let i = -1; i < n; i++) {
      const q = queries[i < 0 ? 0 : Math.floor(((i + 0.5) * queries.length) / n)];
      let digest;
      for (let j = 0; j < arms.length; j++) {
        active = (i + 1 + j) % arms.length;
        const engine = engines[active]!;
        engine.timings = {};
        engine.counts = {};
        const start = performance.now();
        const response = await fetch("http://127.0.0.1:" + address.port + "/search", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            user_id: user,
            query: q.text,
            top_k: 100,
            now: "2026-12-12T00:00:00.000Z",
          }),
        });
        const raw = await response.text();
        const elapsed = performance.now() - start;
        assert(response.ok, raw.slice(0, 300));
        const body = JSON.parse(raw);
        assert(body.retrieval_mode === "hybrid" && body.data.length > 0, body.retrieval_mode);
        const hash = createHash("sha256").update(raw).digest("hex");
        digest ??= hash;
        assert.equal(hash, digest, q._id);
        rows.push({
          id: arms[active],
          query: q._id,
          warmup: i < 0,
          elapsed,
          hash,
          phases: engine.timings,
          counts: engine.counts,
          rss: process.memoryUsage.rss(),
        });
        process.stderr.write([dataset, i, arms[active], elapsed.toFixed(1)].join(" ") + "\n");
      }
    }
    return {
      dataset,
      path,
      rows,
      summary: arms.map((id) => {
        const times = rows.filter((row) => !row.warmup && row.id === id).map((row) => row.elapsed);
        return { id, ms: [0.5, 0.95, 0.99].map((p) => percentileNearestRank(times, p)) };
      }),
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await backend.close();
  }
}
const datasets = [];
for (const path of summary) {
  datasets.push(await measure(path, database));
  writeJsonAtomic(out, { at: new Date().toISOString(), model: client.indexId, n, datasets });
}
