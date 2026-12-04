import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { arch, cpus, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import type { MemoryEntityQuery, MemoryVectorDocument } from "../src/backends/backend.ts";
import { SqliteMemoryBackend } from "../src/backends/sqlite/sqlite-backend.ts";
import { MemoryEngine } from "../src/engine/engine.ts";
import { percentileNearestRank } from "./lib/stats.ts";

const namespace = "matrix-benchmark";
const indexId = "synthetic";

function config() {
  const { values } = parseArgs({
    options: {
      cases: { type: "string", default: "5000x1024,5000x1536,10000x1024" },
      samples: { type: "string", default: "40" },
      limit: { type: "string", default: "20" },
    },
  });
  const samples = Number(values.samples);
  assert.ok(Number.isSafeInteger(samples) && samples >= 20, "Use at least 20 samples");
  const limit = Number(values.limit);
  assert.ok(Number.isSafeInteger(limit) && limit >= 1 && limit <= 512, "Use a limit from 1 to 512");
  const cases = values.cases.split(",").map((shape) => {
    assert.match(shape, /^[1-9]\d*x[1-9]\d*$/);
    const [records, dimensions] = shape.split("x").map(Number) as [number, number];
    assert.ok(records >= 200 && Number.isSafeInteger(records * dimensions));
    return { records, dimensions };
  });
  return { cases, samples, limit };
}

function vectorGenerator(dimensions: number) {
  let seed = 0x0b1d24;
  return () => {
    const vector = new Float32Array(dimensions);
    for (let i = 0; i < dimensions; i++) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      vector[i] = seed / 2 ** 31 - 1;
    }
    return vector;
  };
}

async function seedDatabase(path: string, records: number, next: () => Float32Array) {
  const backend = new SqliteMemoryBackend(path, namespace);
  const engine = new MemoryEngine(backend);
  let chunks = 0;
  try {
    for (let offset = 0; offset < records; offset += 128) {
      const batch = await engine.rememberMany(
        Array.from({ length: Math.min(128, records - offset) }, (_, index) => ({
          statement: `Vector benchmark record ${offset + index} contains a generated observation.`,
          scope: { group: (offset + index) % 10 === 0 ? "sparse" : "other" },
          supersedeScan: false,
        })),
      );
      const docs: MemoryVectorDocument[] = [];
      for (const [
        index,
        {
          memory: { id, statement },
        },
      ] of batch.entries()) {
        const document = { id, statement, text: statement };
        docs.push(document);
        if ((offset + index) % 5 < 2) {
          docs.push({ ...document, chunkIndex: 0 });
          chunks++;
        }
      }
      backend.vectorIndex.save(indexId, docs, docs.map(next));
    }
    assert.deepEqual(backend.vectorIndex.stats(indexId), { indexed: records, pending: 0 });
    return chunks;
  } finally {
    await backend.close();
  }
}

function distribution(samples: readonly number[]) {
  return {
    p50: percentileNearestRank(samples, 0.5),
    p95: percentileNearestRank(samples, 0.95),
  };
}

async function measure(
  backend: SqliteMemoryBackend,
  query: MemoryEntityQuery,
  vector: readonly number[],
) {
  const start = performance.now();
  const view = await backend.openRead();
  let elapsed: number;
  let results;
  try {
    results = backend.vectorIndex.candidates(view, query, { indexId, mode: "hybrid", vector });
  } finally {
    await backend.closeRead(view);
    elapsed = performance.now() - start;
  }
  assert.ok(results.length > 0 && results.length <= limit);
  assert.ok(results.every(({ recordScore }) => Number.isFinite(recordScore) && recordScore > 0));
  return elapsed;
}

const stageNames = ["sqlFilterMs", "sqlFallbackMs", "hydrateSqlMs", "knnMs", "rescoreMs"] as const;
type Stage = (typeof stageNames)[number];

function sqlStage(sql: string): Stage | undefined {
  if (sql.startsWith("SELECT memory_id, distance FROM nmg_vec_idx_")) return "knnMs";
  if (sql.startsWith("SELECT v.id, v.vector FROM json_each")) return "rescoreMs";
  if (sql.includes("raw_scores AS") || sql.startsWith("WITH eligible AS MATERIALIZED"))
    return "sqlFallbackMs";
  if (sql.includes("SELECT m.id FROM") && sql.includes("nmg_memories")) return "sqlFilterMs";
  if (sql.includes("json_each(?) wanted")) return "hydrateSqlMs";
}

async function measureStages(
  backend: SqliteMemoryBackend,
  query: MemoryEntityQuery,
  vectors: readonly number[][],
) {
  const prepare = DatabaseSync.prototype.prepare;
  let stages: Record<Stage, number>;
  DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string) {
    const stage = sqlStage(sql);
    const start = performance.now();
    const statement = prepare.call(this, sql);
    if (!stage) return statement;
    stages[stage] += performance.now() - start;
    const all = statement.all.bind(statement);
    statement.all = (...args: Parameters<typeof all>) => {
      const start = performance.now();
      const rows = all(...args);
      stages[stage] += performance.now() - start;
      return rows;
    };
    const iterate = statement.iterate.bind(statement);
    Reflect.set(statement, "iterate", function* (...args: Parameters<typeof iterate>) {
      const start = performance.now();
      yield* Reflect.apply(iterate, statement, args);
      stages[stage] += performance.now() - start;
    });
    return statement;
  };
  try {
    const samples = [];
    for (const vector of vectors) {
      stages = { sqlFilterMs: 0, sqlFallbackMs: 0, hydrateSqlMs: 0, knnMs: 0, rescoreMs: 0 };
      const total = await measure(backend, query, vector);
      const accounted = stageNames.reduce((sum, name) => sum + stages[name], 0);
      samples.push({ ...stages, otherMs: total - accounted });
    }
    return Object.fromEntries(
      [...stageNames, "otherMs" as const].map((name) => [
        name,
        distribution(samples.map((sample) => sample[name])),
      ]),
    );
  } finally {
    DatabaseSync.prototype.prepare = prepare;
  }
}

async function measureSeries(
  backend: SqliteMemoryBackend,
  query: MemoryEntityQuery,
  vectors: readonly number[][],
) {
  const times = [];
  for (const vector of vectors) times.push(await measure(backend, query, vector));
  return distribution(times);
}

async function writeRecord(
  backend: SqliteMemoryBackend,
  next: () => Float32Array,
  ordinal: number,
) {
  const {
    memory: { id, statement },
  } = await new MemoryEngine(backend).remember({
    statement: `Vector benchmark incremental record ${ordinal}.`,
    supersedeScan: false,
  });
  backend.vectorIndex.save(indexId, [{ id, statement, text: statement }], [next()]);
}

async function measureMixed(
  backend: SqliteMemoryBackend,
  vectors: readonly number[][],
  next: () => Float32Array,
) {
  const iterations = Math.min(vectors.length, 12);
  const start = performance.now();
  for (let i = 0; i < iterations; i++) {
    await writeRecord(backend, next, i + 1);
    await measure(backend, sharedQuery, vectors[i]!);
  }
  return { pairs: iterations, pairsPerSecond: (iterations * 1000) / (performance.now() - start) };
}

async function measureCase(path: string, records: number, dimensions: number, samples: number) {
  const next = vectorGenerator(dimensions);
  const chunks = await seedDatabase(path, records, next);
  const vectors = Array.from({ length: samples }, () => Array.from(next()));
  globalThis.gc?.();
  const beforeReads = process.memoryUsage.rss();
  const cold = [];
  for (const vector of vectors.slice(0, 5)) {
    const backend = new SqliteMemoryBackend(path, namespace);
    try {
      cold.push(await measure(backend, sharedQuery, vector));
    } finally {
      await backend.close();
    }
  }
  const backend = new SqliteMemoryBackend(path, namespace);
  try {
    await measureSeries(backend, sharedQuery, vectors.slice(0, 8));
    await measureSeries(backend, filteredQuery, vectors.slice(0, 8));
    const warm = await measureSeries(backend, sharedQuery, vectors);
    const filtered = await measureSeries(backend, filteredQuery, vectors);
    const sharedStages = await measureStages(backend, sharedQuery, vectors);
    const filteredStages = await measureStages(backend, filteredQuery, vectors);
    globalThis.gc?.();
    const afterWarm = process.memoryUsage.rss();
    await writeRecord(backend, next, 0);
    const afterWrite = [
      await measure(backend, sharedQuery, vectors[0]!),
      await measure(backend, sharedQuery, vectors[1]!),
    ];
    const mixed = await measureMixed(backend, vectors, next);
    globalThis.gc?.();
    return {
      records,
      dimensions,
      chunks,
      samples,
      coldSamples: cold.length,
      cold: distribution(cold),
      warm,
      filtered,
      afterWrite,
      mixed,
      rssBytes: { beforeReads, afterWarm, afterMixed: process.memoryUsage.rss() },
      sharedStages,
      filteredStages,
    };
  } finally {
    await backend.close();
  }
}

const { cases, samples, limit } = config();
const sharedQuery: MemoryEntityQuery = { kind: "memory", limit };
const filteredQuery = { ...sharedQuery, scope: { group: "sparse" } };
const directory = mkdtempSync(join(tmpdir(), "nmg-vector-bench-"));
try {
  console.log(
    JSON.stringify({
      measuredAt: new Date().toISOString(),
      node: process.version,
      platform: platform(),
      arch: arch(),
      cpu: cpus()[0]?.model,
      limit,
      units: "ms",
    }),
  );
  for (const [index, { records, dimensions }] of cases.entries()) {
    console.log(
      JSON.stringify(
        await measureCase(join(directory, `${index}.sqlite`), records, dimensions, samples),
      ),
    );
  }
} finally {
  rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
}
