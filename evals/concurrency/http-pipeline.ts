import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { percentileNearestRank } from "../../scripts/lib/stats.ts";
import type { LocalBackendPool } from "../../src/host/http/local-memory-http.ts";
import type { HttpBackpressureSnapshot } from "../../src/host/http/http-backpressure.ts";
import type { PiggybackSnapshot } from "../../src/host/http/embedding-piggyback-batcher.ts";
import type { QueryCacheSnapshot } from "../../src/providers/embedding-providers/types.ts";
import { httpHash } from "../../src/host/http/memory-http-protocol.ts";
import { estimateEmbeddingTokens } from "../../src/providers/embedding-model-cards.ts";
import { startLocalHttp } from "../../tests/helpers/local-memory-http.ts";
import { removeTempDirectory } from "../../tests/helpers/temp-directory.ts";
import {
  dimensions,
  mockProvider,
  model,
  queryPrefix,
  type Attempt,
} from "./http-embedding-mock.ts";
import { observeSqlite } from "./http-sqlite-observer.ts";

const user = "same-user";
const tenant = (id: number) => `tenant${id}`;
const key = (id: number) => `local-test-${id}`;
const admin = "local-test-admin";

type Status = {
  pool: ReturnType<LocalBackendPool["snapshot"]>;
  cache: { vectors: number };
  backpressure: HttpBackpressureSnapshot;
  piggyback: PiggybackSnapshot;
  queryCache: QueryCacheSnapshot;
};

type Hit = { id: string; preview: string };
type Search = { data: Hit[]; retrieval_mode: string; pending_embeddings: number; rendered: string };

export function latency(samples: number[]) {
  assert.ok(
    samples.length > 0 && samples.every((v) => Number.isFinite(v) && v >= 0),
    "Missing latency samples",
  );
  const rank = (q: number) => Math.round(percentileNearestRank(samples, q));
  return { n: samples.length, p50: rank(0.5), p95: rank(0.95), max: rank(1) };
}

export function document(id: number, label: string, tokens = 40) {
  const prefix = `${tenant(id)} cobalt lantern ${label} `;
  const text = (prefix + "orchard ".repeat(tokens)).slice(0, Math.floor(tokens * 2.2)).trimEnd();
  assert.equal(estimateEmbeddingTokens([text]), tokens);
  return text;
}

function wireStats(attempts: Attempt[]) {
  const ok = attempts.filter((a) => a.status === 200);
  const docs = ok.flatMap((a) => a.docs);
  const mixed = ok.filter((a) => a.query && a.docs.length);
  const cross = ok.filter((a) => new Set(a.docs.map((doc) => doc.split(" ")[0])).size > 1);
  const times = (items: Attempt[]) =>
    items.length ? latency(items.map((a) => a.elapsedMs!)) : null;
  const anchor = (tokens: number) =>
    times(ok.filter((a) => a.docs.length === 10 && a.tokens === tokens && a.factor === 1));
  return {
    attempts: attempts.length,
    ok: ok.length,
    bucket429: attempts.filter((a) => a.cause === "bucket").length,
    injected429: attempts.filter((a) => a.cause === "injected" && a.status === 429).length,
    injected503: attempts.filter((a) => a.status === 503).length,
    doubleRtt: attempts.filter((a) => a.factor === 2).length,
    queryOnlyMs: times(ok.filter((a) => a.query && !a.docs.length && a.factor === 1)),
    short10Ms: anchor(400),
    long10Ms: anchor(5000),
    foregroundBatches: mixed.length,
    maxForegroundDocTokens: Math.max(0, ...mixed.map((a) => a.tokens)),
    crossTenantBatches: cross.length,
    successfulDocInputs: docs.length,
    duplicateDocInputs: docs.length - new Set(docs).size,
  };
}

export class Pipeline {
  readonly calls: Attempt[];
  private readonly endpoint: string;
  private readonly path: string;
  private readonly signal: AbortSignal;
  private readonly live = new Map<string, string>();
  private readonly started = performance.now();
  private readonly adds: number[] = [];
  private readonly reads: number[] = [];
  private readonly deletes: number[] = [];
  private readonly congestion = { none: 0, soft: 0, red: 0 };
  private rejected = 0;
  private lexical = 0;
  private pendingSearches = 0;
  private timeouts = 0;

  constructor(endpoint: string, path: string, calls: Attempt[], signal: AbortSignal) {
    this.endpoint = endpoint;
    this.path = path;
    this.calls = calls;
    this.signal = signal;
  }

  wait(ms: number) {
    return sleep(ms, undefined, { signal: this.signal });
  }

  private async request(path: string, token: string, body?: object) {
    const response = await fetch(this.endpoint + path, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body && JSON.stringify({ user_id: user, ...body }),
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(30_000)]),
      redirect: "error",
    });
    const json = await response.json();
    if (!(path === "/add" && response.status === 429))
      assert.ok(response.ok, `${path} HTTP ${response.status} ${JSON.stringify(json)}`);
    return { response, json };
  }

  async status(): Promise<Status> {
    return (await this.request("/admin/status", admin)).json;
  }

  async add(id: number, label: string, costs: number[]) {
    const messages = costs.map((tokens, i) => ({
      role: "user",
      content: document(id, `${label}-${i}`, tokens),
    }));
    const body = { request_id: label, session_id: "history", messages };
    const start = performance.now();
    for (let retry = 0; retry <= 6; retry++) {
      const { response, json } = await this.request("/add", key(id), body);
      const level = response.headers.get("x-nmg-congestion");
      assert.ok(level === "red" || level === "soft" || level === "none");
      assert.match(response.headers.get("x-nmg-pending") ?? "", /^\d+$/u);
      this.congestion[level]++;
      if (response.status === 429) {
        this.rejected++;
        assert.equal(level, "red");
        assert.equal(json.error.code, "backpressure_limit_exceeded");
        const seconds = Number(response.headers.get("retry-after"));
        assert.ok(Number.isSafeInteger(seconds) && seconds > 0);
        await this.wait(seconds * 1000);
        continue;
      }
      assert.equal(json.added, messages.length);
      if (json.backpressure) this.timeouts++;
      for (const { content } of messages)
        this.live.set(content, `http:${httpHash(tenant(id) + "\0" + user)}`);
      this.adds.push(performance.now() - start);
      return level;
    }
    throw new Error(`Persistent ingress rejection for ${label}`);
  }

  async search(id: number, query: string, top_k = 5) {
    const start = performance.now();
    const result: Search = (await this.request("/search", key(id), { query, top_k })).json;
    const ms = performance.now() - start;
    this.reads.push(ms);
    assert.ok(["lexical", "hybrid"].includes(result.retrieval_mode));
    assert.ok(Number.isInteger(result.pending_embeddings) && result.pending_embeddings >= 0);
    if (result.retrieval_mode === "lexical") this.lexical++;
    if (result.pending_embeddings > 0) this.pendingSearches++;
    assert.ok(result.data.length, `Empty result for ${query}`);
    for (const row of result.data) assert.ok(row.preview.startsWith(tenant(id) + " "), row.preview);
    return { ...result, ms };
  }

  async remove(id: number, label: string, count: number) {
    const start = performance.now();
    const { json } = await this.request("/delete", key(id), { request_id: label });
    this.deletes.push(performance.now() - start);
    assert.equal(json.deleted, count);
    assert.equal(json.memory_ids.length, count);
    const prefix = `${tenant(id)} cobalt lantern ${label}-`;
    const matching = [...this.live.keys()].filter((s) => s.startsWith(prefix));
    assert.equal(matching.length, count);
    for (const text of matching) this.live.delete(text);
    return json.memory_ids as string[];
  }

  // Pool telemetry can miss evicted namespaces. Independently check the whole temporary database.
  private audit() {
    const db = new DatabaseSync(this.path, { readOnly: true });
    try {
      db.exec("BEGIN");
      const rows = db
        .prepare(
          `SELECT m.statement, m.namespace, h.id AS indexed
        FROM nmg_memories m LEFT JOIN nmg_progressive_vectors_hot h
        ON m.namespace=h.namespace AND m.id=h.id
        WHERE m.status <> 'deleted' AND m.storage_state='' AND m.has_forget=0`,
        )
        .all();
      const hot = db.prepare("SELECT count(*) AS n FROM nmg_progressive_vectors_hot").get()!;
      assert.equal(rows.length, this.live.size, "Lost or extra live records");
      const remaining = new Map(this.live);
      for (const row of rows) {
        const text = String(row.statement);
        assert.equal(row.namespace, remaining.get(text), text.slice(0, 60));
        remaining.delete(text);
      }
      const missing = rows.filter((row) => row.indexed === null).length;
      assert.equal(hot.n, rows.length - missing, "Orphan hot vectors");
      return missing;
    } finally {
      db.close();
    }
  }

  async drain() {
    const start = performance.now();
    let quiet = 0;
    while (true) {
      const status = await this.status();
      const idle =
        status.pool.pendingVectors === 0 &&
        !status.backpressure.waiters &&
        this.calls.every((a) => a.elapsedMs !== undefined) &&
        this.audit() === 0;
      quiet = idle ? quiet + 1 : 0;
      if (quiet >= 2) return status;
      assert.ok(performance.now() - start < 90_000, `Drain stalled ${JSON.stringify(status.pool)}`);
      await this.wait(150);
    }
  }

  async report() {
    const { pool, piggyback, backpressure, queryCache, cache } = await this.drain();
    assert.equal(pool.sharedHub.hubs, 1);
    assert.equal(backpressure.rejectedCount, this.rejected);
    assert.equal(backpressure.totalTimeouts, this.timeouts);
    assert.ok(this.adds.length && this.calls.length);
    return {
      elapsedMs: Math.round(performance.now() - this.started),
      live: this.live.size,
      addMs: latency(this.adds),
      searchMs: this.reads.length ? latency(this.reads) : null,
      deleteMs: this.deletes.length ? latency(this.deletes) : null,
      lexical: this.lexical,
      readsWithPending: this.pendingSearches,
      ingress: this.congestion,
      backpressure,
      pool,
      piggyback,
      queryCache,
      residentVectorBytes: cache.vectors,
      upstream: wireStats(this.calls),
    };
  }
}

async function launch(root: string, dir: string, baseUrl: string, scenario: string) {
  const config = join(dir, "http.json");
  const shared = join(dir, "nmg.config.json");
  await writeFile(shared, "{}");
  await writeFile(
    config,
    JSON.stringify({
      host: "127.0.0.1",
      port: 0,
      databasePath: "memory.sqlite",
      adminKeyEnv: "TEST_ADMIN",
      tenantKeysEnv: "TEST_KEYS",
      searchBackfillWaitMs: 0,
      asyncVectorBackfill: true,
      ...(scenario === "shock"
        ? { backpressureSoftPending: 32, backpressureHardPending: 105 }
        : {}),
    }),
  );
  // An allowlist keeps inherited credentials, provider overrides and NODE_OPTIONS out of the child.
  const observe = scenario === "cache" || scenario === "fts";
  const server = await startLocalHttp(
    config,
    {
      ...(observe ? { NODE_OPTIONS: observeSqlite } : {}),
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: dir,
      USERPROFILE: dir,
      TMP: dir,
      TEMP: dir,
      TMPDIR: dir,
      TEST_ADMIN: admin,
      TEST_KEYS: JSON.stringify(
        Object.fromEntries(Array.from({ length: 50 }, (_, id) => [tenant(id), key(id)])),
      ),
      NMG_CONFIG_PATH: shared,
      NMG_VECTOR_STORAGE_MODE: "progressive",
      NMG_EMBED_PROVIDER: "openai",
      NMG_EMBED_API_KEY: "local-only",
      NMG_EMBED_BASE_URL: baseUrl,
      NMG_EMBED_MODEL: model,
      NMG_EMBED_PROFILE: "plain",
      NMG_EMBED_QUERY_TEMPLATE: queryPrefix + "{text}",
      NMG_EMBED_DIMENSIONS: String(dimensions),
    },
    root,
    "bin/nmg.mjs",
  );
  return { ...server, observe };
}

export async function exercise(
  root: string,
  scenario: string,
  run: (p: Pipeline) => Promise<object>,
) {
  const dir = await mkdtemp(join(tmpdir(), "nmg-pipeline-"));
  const cancel = new AbortController();
  const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(180_000)]);
  try {
    const mock = await mockProvider(scenario === "shock");
    try {
      const server = await launch(root, dir, mock.baseUrl, scenario);
      try {
        const p = new Pipeline(server.endpoint, join(dir, "memory.sqlite"), mock.attempts, signal);
        const detail = await run(p);
        const summary = await p.report();
        assert.deepEqual(mock.errors, []);
        if (server.observe) assert.match(server.stderr(), /sqlite observer active/u);
        assert.doesNotMatch(server.stderr(), /SQLITE_BUSY|database is locked|ERR_OUT_OF_RANGE/iu);
        return { ...summary, sqliteBusy: server.observe ? 0 : null, detail };
      } catch (error) {
        throw new Error(`${scenario} failed. ${mock.errors.join(" ")}\n${server.stderr()}`, {
          cause: error,
        });
      } finally {
        cancel.abort();
        await server.stop();
      }
    } finally {
      await mock.close();
    }
  } finally {
    removeTempDirectory(dir);
  }
}
