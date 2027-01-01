import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { seededRandom } from "../../../tests/helpers/boundaries.ts";
import { percentileNearestRank } from "../../../scripts/lib/stats.ts";
import { ensureRelationalTables } from "../../../src/backends/sqlite/sqlite-schema.ts";
import {
  createRelationalWriters,
  writeMemoryRow,
} from "../../../src/backends/sqlite/sqlite-relational-writes.ts";
import {
  ensureSqliteTextIndexes,
  writeMemoryTextIndex,
} from "../../../src/backends/sqlite/sqlite-text-index.ts";
import { buildLiveCandidateProjection } from "../../../src/backends/sqlite/sqlite-candidate-projection.ts";
import { readSourceTurnMetadata } from "../../../src/backends/sqlite/sqlite-relational.ts";
import { ftsIndexedText } from "../../../src/engine/operators/search-ranking.ts";

const tenantCount = 50;
const target = 25;
const ns = (i) => `tenant:${String(i).padStart(2, "0")}`;
export const namespace = ns(target);
export const tenantToken = (name) => `ns${Buffer.from(name).toString("hex")}0`;
export const lexical = "nmg_memory_fts";
export const shadow = "tenant_fts";

export function compilePager(dir, { cc, include }) {
  const lib = join(dir, process.platform === "win32" ? "pager.dll" : "pager.so");
  execFileSync(
    cc,
    [
      ...(cc === "zig" ? ["cc"] : []),
      ...(include ? ["-idirafter", include] : []),
      "-shared",
      "-fPIC",
      "-O2",
      "-Wall",
      "-Wextra",
      "-Werror",
      join(import.meta.dirname, "multitenant-fts5-pager.c"),
      "-o",
      lib,
    ],
    { stdio: "inherit" },
  );
  return lib;
}

export function connect({ path, lib, cacheKiB }, readOnly = true) {
  const db = new DatabaseSync(path, { readOnly, allowExtension: true });
  try {
    db.loadExtension(lib);
    db.enableLoadExtension(false);
    if (!readOnly) db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
    db.exec(`PRAGMA temp_store=MEMORY; PRAGMA cache_size=-${cacheKiB}; PRAGMA mmap_size=0;`);
    assert.equal(db.prepare("PRAGMA mmap_size").get().mmap_size, 0);
    const counters = db.prepare(`SELECT bench_pager(7) hits, bench_pager(8) misses,
      bench_pager(1) cacheBytes, bench_pager(9) writes`);
    return { db, pager: () => counters.get() };
  } catch (error) {
    db.close();
    throw error;
  }
}

export function shuffle(items, random) {
  for (let i = items.length - 1; i > 0; --i) {
    const j = Math.floor(random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

function statement(random, big, id) {
  const coin = (p) => random() < p;
  const pick = (n) => Math.floor(random() * n);
  return [
    coin(big ? 0.78 : 0.19) && "assistant",
    coin(big ? 0.72 : 0.15) && "user",
    coin(big ? 0.75 : 0.12) && "助手",
    coin(0.66) && "shared",
    coin(0.24) && "deploy",
    coin(0.08) && "update",
    coin(0.05) && "route",
    coin(0.03) && "预算",
    coin(0.01) && "backlog",
    !big && id % 7 === 0 && "foreignonly",
    `project${pick(120)} ticket${pick(800)} thread${pick(3000)}`,
    "review notes",
    "discussion ".repeat(pick(15)).trim(),
    `turn${id}`,
  ]
    .filter(Boolean)
    .join(" ");
}

function corpus({ rows, bigRows, seed, layout }) {
  const random = seededRandom(seed);
  const docs = [];
  let small = 0;
  for (let t = 0; t < tenantCount; ++t) {
    const n = t === target ? bigRows : Math.floor((rows - bigRows + small++) / (tenantCount - 1));
    for (let i = 0; i < n; ++i) {
      // Reuse IDs across namespaces to catch filters keyed by id alone.
      docs.push({
        ns: ns(t),
        id: `mem-${String(i).padStart(12, "0")}`,
        text: statement(random, t === target, i),
      });
    }
  }
  assert.equal(docs.length, rows);
  return layout === "mixed" ? shuffle(docs, random) : docs;
}

function populate(db, options) {
  ensureRelationalTables(db);
  ensureSqliteTextIndexes(db);
  const writers = createRelationalWriters(db);
  const docs = corpus(options);
  const common = {
    nodeId: "node",
    evidenceId: "",
    evidenceIds: [],
    markers: [],
    relatedMemoryIds: [],
    scope: {},
    memoryType: "fact",
    status: "active",
    resolution: "unresolved",
    residence: "ltg",
    tier: 2,
    importance: 0.5,
    claims: null,
    confidence: null,
    polarity: null,
    extractMethod: null,
    truthStatus: "asserted",
    evidenceRole: "support",
    writeReason: "",
    writeSource: "agent",
    sourceActor: "user",
    accessCount: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    eventTime: null,
  };
  db.exec("BEGIN IMMEDIATE");
  for (const doc of docs) {
    const memory = { ...common, id: doc.id, statement: doc.text };
    writeMemoryRow(writers, doc.ns, memory);
    writeMemoryTextIndex(db, doc.ns, memory);
  }
  db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
  const count = db.prepare("SELECT count(DISTINCT namespace) n FROM nmg_memories").get();
  assert.equal(count.n, tenantCount);
}

function insertLexical(db, table) {
  const tagged = table === shadow;
  const sql = tagged
    ? `INSERT INTO ${shadow}(rowid,text,triggers,dates,tenant) VALUES(?,?,'','',?)`
    : `INSERT INTO ${lexical}(rowid,text,triggers,dates) VALUES(?,?,'','')`;
  const stmt = db.prepare(sql);
  if (tagged) return (row) => stmt.run(row.fts_rowid, row.text, tenantToken(row.namespace));
  return (row) => stmt.run(row.fts_rowid, row.text);
}

// All fixture rows are live and have no markers or event dates. Real migration
// also needs the production purge, trigger and date transforms.
function backfill({ db, pager }, rows) {
  const start = performance.now();
  const before = pager();
  db.exec(`BEGIN IMMEDIATE;
    CREATE VIRTUAL TABLE ${shadow} USING fts5(text,triggers,dates,tenant,
      content='',contentless_delete=1,tokenize='porter unicode61');
    INSERT INTO ${shadow}(${shadow},rank) VALUES('rank','bm25(1.0, 1.5, 1.0, 0.0)');`);
  const write = insertLexical(db, shadow);
  const source = db.prepare(`SELECT m.namespace, r.fts_rowid, m.statement FROM nmg_memories m
    JOIN nmg_memory_fts_rows r ON r.namespace=m.namespace AND r.key='memory:'||m.id
    ORDER BY r.fts_rowid`);
  for (const row of source.iterate()) write({ ...row, text: ftsIndexedText(row.statement) });
  db.exec("COMMIT");
  const ms = performance.now() - start;
  const after = pager();
  for (const table of [lexical, shadow]) {
    assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n, rows);
    db.exec(`INSERT INTO ${table}(${table}) VALUES('integrity-check')`);
  }
  return { ms, writes: after.writes - before.writes, misses: after.misses - before.misses };
}

function bytes(db, table) {
  const { size } = db
    .prepare(
      `SELECT SUM(pgsize) size FROM dbstat WHERE name GLOB ?
    AND name NOT GLOB 'nmg_memory_fts_rows*'`,
    )
    .get(`${table}_*`);
  assert.ok(size > 0);
  return size;
}

// Exercise legacy SQL against the fourth indexed column. Roll back before
// starting the insert batches. The fixture will never be read by a search again.
function legacyWriter(db) {
  db.exec("BEGIN");
  try {
    db.prepare(`INSERT INTO ${shadow}(text,triggers,dates) VALUES(?,'','')`).run("legacytoken");
    const hits = db.prepare(`SELECT count(*) n FROM ${shadow} WHERE ${shadow} MATCH ?`);
    const unscoped = hits.get("legacytoken").n;
    const scoped = hits.get(`tenant:"${tenantToken(namespace)}" AND text:legacytoken`).n;
    assert.equal(unscoped, 1);
    assert.equal(scoped, 0);
    assert.throws(
      () =>
        db.prepare(`UPDATE ${shadow} SET text=?,triggers='',dates='' WHERE rowid=1`).run("changed"),
      /cannot UPDATE a subset of columns/i,
    );
    return { unscoped, scoped, partialUpdateRejected: true };
  } finally {
    db.exec("ROLLBACK");
  }
}

// Paired, pretokenized-input batches. Neither schema pays for the common
// relational / surface writes here. Discard all these inserts after measuring.
function writeProbe({ db, pager }, options) {
  const batches = 24;
  const batchRows = 500;
  const observations = {};
  const random = seededRandom(options.seed + 2);
  const writers = new Map();
  for (const table of [lexical, shadow]) {
    writers.set(table, insertLexical(db, table));
    observations[table] = [];
  }
  db.exec("PRAGMA wal_autocheckpoint=0");
  for (let i = 0; i < batches; i++) {
    const rows = Array.from({ length: batchRows }, (_, j) => ({
      namespace: ns(j % tenantCount),
      fts_rowid: options.rows + i * batchRows + j + 1,
      text: ftsIndexedText(statement(random, j % tenantCount === target, j)),
    }));
    const order = [lexical, shadow];
    for (const table of i % 2 ? order.reverse() : order) {
      const write = writers.get(table);
      const before = pager();
      const start = performance.now();
      db.exec("BEGIN IMMEDIATE");
      for (const row of rows) write(row);
      db.exec("COMMIT");
      const ms = performance.now() - start;
      const writes = pager().writes - before.writes;
      observations[table].push({ ms, writes });
    }
  }
  const summary = {};
  for (const [table, samples] of Object.entries(observations)) {
    const times = samples.map((s) => s.ms);
    summary[table] = {
      p50: percentileNearestRank(times, 0.5),
      p95: percentileNearestRank(times, 0.95),
      totalMs: times.reduce((a, b) => a + b),
      writes: samples.reduce((a, b) => a + b.writes, 0),
    };
  }
  return { batches, batchRows, summary, observations };
}

export function buildFixture(options) {
  const writer = connect(options, false);
  const { db } = writer;
  try {
    populate(db, options);
    const migration = backfill(writer, options.rows);
    const indexBytes = { current: bytes(db, lexical), tagged: bytes(db, shadow) };
    const sqlite = db.prepare("SELECT sqlite_version() version").get().version;
    const pageSize = db.prepare("PRAGMA page_size").get().page_size;
    return { tenantCount, sqlite, pageSize, indexBytes, migration };
  } finally {
    db.close();
  }
}

export function measureWrites(options) {
  const writer = connect(options, false);
  try {
    const compatibility = legacyWriter(writer.db);
    return { compatibility, ...writeProbe(writer, options) };
  } finally {
    writer.db.close();
  }
}

function heap() {
  global.gc();
  return process.memoryUsage().heapUsed;
}

export function projection(options) {
  const { db, pager } = connect(options);
  try {
    db.exec("BEGIN");
    const before = heap();
    const pages = pager();
    const start = performance.now();
    const proj = buildLiveCandidateProjection(
      db,
      namespace,
      0,
      0,
      0,
      (ids) => readSourceTurnMetadata(db, namespace, ids),
      false,
    );
    const buildMs = performance.now() - start;
    const heapDelta = heap() - before;
    assert.equal(proj.records.length, options.bigRows);
    const map = proj.ftsRowidToId;
    assert.equal(map.size, options.bigRows);
    const maskStart = performance.now();
    const lo = Math.min(...map.keys());
    const hi = Math.max(...map.keys());
    const span = hi - lo + 1;
    const mask = Buffer.alloc(span === map.size ? 0 : span);
    if (mask.length) {
      for (const rowid of map.keys()) mask[rowid - lo] = 1;
    }
    const maskMs = performance.now() - maskStart;
    const memory = {
      buildMs,
      heapDelta,
      estimatedBytes: proj.estimatedBytes,
      entries: map.size,
      misses: pager().misses - pages.misses,
      lo,
      hi,
      maskBytes: mask.length,
      maskMs,
    };
    return { map, mask, lo, hi, memory, vectorIds: proj.ids.slice(0, 500) };
  } finally {
    db.close();
  }
}
