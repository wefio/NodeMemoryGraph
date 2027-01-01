// Run with Node 26 --expose-gc. No live service, model, or user database.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { writeJsonAtomic } from "../../../scripts/lib/fs.ts";
import { mean, percentileNearestRank } from "../../../scripts/lib/stats.ts";
import { seededRandom } from "../../../tests/helpers/boundaries.ts";
import {
  buildFixture,
  compilePager,
  connect,
  measureWrites,
  projection,
  shuffle,
} from "./multitenant-fts5-fixture.mjs";
import { arms, queries, strategy, validate } from "./multitenant-fts5-cursors.mjs";

function integer(value, min, max) {
  const n = Number(value);
  assert.ok(
    Number.isSafeInteger(n) && n >= min && n <= max,
    `expected integer ${min}..${max}, got ${value}`,
  );
  return n;
}

function settings() {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      include: { type: "string" },
      cc: { type: "string", default: process.platform === "win32" ? "gcc" : "cc" },
      layout: { type: "string", default: "both" },
      rows: { type: "string", default: "90000" },
      "big-rows": { type: "string", default: "12473" },
      seed: { type: "string", default: "20261231" },
      rounds: { type: "string", default: "12" },
      "cold-rounds": { type: "string", default: "3" },
      "cache-kib": { type: "string", default: "8000" },
    },
  });
  assert.ok(values.out, "provide --out <result.json>");
  assert.ok(
    ["mixed", "grouped", "both"].includes(values.layout),
    "use --layout mixed|grouped|both",
  );
  assert.ok(global.gc, "run with node --expose-gc");
  const rows = integer(values.rows, 15000, 1000000);
  return {
    rows,
    bigRows: integer(values["big-rows"], 5000, Math.min(Math.floor(rows / 3), 50000)),
    seed: integer(values.seed, 0, 0xffffffff),
    cacheKiB: integer(values["cache-kib"], 32, 1000000),
    rounds: integer(values.rounds, 1, 1000),
    coldRounds: integer(values["cold-rounds"], 1, 1000),
    layouts: values.layout === "both" ? ["mixed", "grouped"] : [values.layout],
    cc: values.cc,
    include: values.include,
    out: resolve(values.out),
  };
}

function sample({ db, pager, policy }, text, mode, expected) {
  if (mode === "evicted") db.exec("PRAGMA shrink_memory");
  db.exec("BEGIN");
  const before = pager();
  const start = performance.now();
  const output = policy.run(db, text);
  const ms = performance.now() - start;
  const after = pager();
  db.exec("COMMIT");
  const misses = after.misses - before.misses;
  const requests = after.hits - before.hits + misses;
  assert.ok(Number.isFinite(ms) && ms > 0 && requests >= misses && misses >= 0);
  assert.equal(output.topIds.length, expected.top);
  assert.equal(output.topIds[0], expected.first);
  assert.deepEqual(output.globalLexicalMoments ?? null, expected.moments);
  return {
    ms,
    requests,
    misses,
    cacheBytes: after.cacheBytes,
    scan: expected.scan,
    matches: expected.matches,
  };
}

function summarize(rows) {
  assert.ok(rows.length > 0);
  const summary = { n: rows.length };
  for (const key of ["ms", "requests", "misses", "scan", "matches", "cacheBytes"]) {
    const values = rows.map((row) => row[key]);
    assert.ok(values.every(Number.isFinite));
    summary[key] = {
      mean: mean(values),
      p50: percentileNearestRank(values, 0.5),
      p95: percentileNearestRank(values, 0.95),
    };
  }
  return summary;
}

function aggregate(samples) {
  const byGroup = {};
  for (const [group, texts] of Object.entries({ all: Object.values(queries).flat(), ...queries })) {
    const data = samples.filter((row) => texts.includes(row.text));
    byGroup[group] = Object.fromEntries(
      arms.map((arm) => [arm, summarize(data.filter((x) => x.arm === arm))]),
    );
  }
  return byGroup;
}

function openReader(options, arm, proj) {
  const policy = strategy(arm, proj);
  return { ...connect(options), policy };
}

function timedPhase(options, proj, checks, readers, mode, rounds) {
  const random = seededRandom(options.seed + 1);
  const samples = [];
  for (let i = 0; i < rounds; ++i) {
    for (const text of shuffle(Object.values(queries).flat(), random)) {
      for (const arm of shuffle([...arms], random)) {
        const fresh = mode === "fresh";
        const reader = fresh ? openReader(options, arm, proj) : readers.get(arm);
        try {
          const result = sample(reader, text, mode, checks[text][arm]);
          samples.push({ round: i, arm, text, ...result });
        } finally {
          if (fresh) reader.db.close();
        }
      }
    }
  }
  assert.equal(samples.length, rounds * arms.length * Object.keys(checks).length);
  return { summary: aggregate(samples), samples };
}

function measure(options, proj, checks) {
  const readers = new Map();
  try {
    for (const arm of arms) readers.set(arm, openReader(options, arm, proj));
    timedPhase(options, proj, checks, readers, "warmup", 2);
    const results = {};
    for (const mode of ["warm", "evicted", "fresh"]) {
      results[mode] = timedPhase(
        options,
        proj,
        checks,
        readers,
        mode,
        mode === "warm" ? options.rounds : options.coldRounds,
      );
      process.stderr.write(`${options.layout} ${mode} completed\n`);
    }
    return results;
  } finally {
    for (const { db } of readers.values()) db.close();
  }
}

function experiment(options) {
  process.stderr.write(`Building ${options.layout} fixture with ${options.rows} rows\n`);
  const fixture = buildFixture(options);
  const proj = projection(options);
  const { db } = connect(options);
  let validation;
  try {
    validation = validate(db, proj);
  } finally {
    db.close();
  }
  global.gc();
  const phases = measure(options, proj, validation.checks);
  // Destructive lexical-only write probe runs last, on the disposable file.
  const writes = measureWrites(options);
  return { fixture, memory: proj.memory, ...validation, phases, writes };
}

function main() {
  const options = settings();
  const dir = mkdtempSync(join(tmpdir(), "nmg-fts5-"));
  try {
    const lib = compilePager(dir, options);
    const report = {
      measuredAt: new Date().toISOString(),
      options,
      node: process.version,
      platform: process.platform,
      cpu: cpus()[0].model,
      revision: execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: import.meta.dirname,
        encoding: "utf8",
      }).trim(),
      queries,
      results: {},
    };
    for (const layout of options.layouts) {
      report.results[layout] = experiment({
        ...options,
        layout,
        lib,
        path: join(dir, layout + ".sqlite"),
      });
    }
    writeJsonAtomic(options.out, report);
    process.stderr.write(`Verified all arms. Results written to ${options.out}\n`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) main();
