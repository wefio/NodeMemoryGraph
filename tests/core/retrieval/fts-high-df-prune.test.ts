import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { openMemoryBackend } from "../../../src/backends/open.ts";
import {
  SqliteMemoryBackend,
  pruneHighDfFtsExpression,
} from "../../../src/backends/sqlite/sqlite-backend.ts";
import { MemoryEngine } from "../../../src/engine/engine.ts";
import { ftsExpression } from "../../../src/engine/operators/search-ranking.ts";

function createFtsDb(rows: readonly string[]): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(
    "CREATE VIRTUAL TABLE nmg_memory_fts USING fts5(statement, tokenize = 'porter unicode61')",
  );
  const insert = db.prepare("INSERT INTO nmg_memory_fts (statement) VALUES (?)");
  for (const row of rows) insert.run(row);
  return db;
}

test("pruneHighDfFtsExpression drops terms with df > 0.5*N (including Porter stems) within 1e-5 BM25", () => {
  const rows: string[] = [];
  for (let i = 0; i < 40; i++) {
    const suffix = i === 3 ? "zephyr" : i === 17 ? "quasar" : `item${i}`;
    rows.push(`route common ${suffix}`);
  }
  const db = createFtsDb(rows);
  try {
    const query = "routes common zephyr";
    const pruned = pruneHighDfFtsExpression(db, query, 10);
    assert.equal(pruned, '"zephyr"');

    const fullExpr = ftsExpression(query);
    const fullTop = db
      .prepare(
        "SELECT rowid, -rank AS score FROM nmg_memory_fts WHERE nmg_memory_fts MATCH ? ORDER BY rank LIMIT 5",
      )
      .all(fullExpr) as Array<{ rowid: number; score: number }>;
    const prunedTop = db
      .prepare(
        "SELECT rowid, -rank AS score FROM nmg_memory_fts WHERE nmg_memory_fts MATCH ? ORDER BY rank LIMIT 5",
      )
      .all(pruned) as Array<{ rowid: number; score: number }>;

    assert.equal(prunedTop[0]!.rowid, fullTop[0]!.rowid);
    assert.ok(
      Math.abs(prunedTop[0]!.score - fullTop[0]!.score) < 1e-5,
      `expected BM25 delta < 1e-5, got ${prunedTop[0]!.score} vs ${fullTop[0]!.score}`,
    );
  } finally {
    db.close();
  }
});

test("pruneHighDfFtsExpression keeps all terms when every query term is high-DF", () => {
  const rows = Array.from({ length: 20 }, (_, i) => `alpha beta filler${i}`);
  const db = createFtsDb(rows);
  try {
    const query = "alpha beta";
    const pruned = pruneHighDfFtsExpression(db, query, 5);
    assert.equal(pruned, ftsExpression(query));
  } finally {
    db.close();
  }
});

test("pruneHighDfFtsExpression invalidates its cache after FTS writes", () => {
  const rows = Array.from({ length: 12 }, (_, i) => (i < 8 ? `shared unique${i}` : `other${i}`));
  const db = createFtsDb(rows);
  try {
    // df("shared") = 8 > 0.5 * 12 (6) -> pruned.
    assert.equal(pruneHighDfFtsExpression(db, "shared unique1", 5), '"unique1"');

    // Insert 12 rows without "shared" so total = 24 and df("shared") = 8 <= 12 -> kept.
    const insert = db.prepare("INSERT INTO nmg_memory_fts (statement) VALUES (?)");
    for (let i = 0; i < 12; i++) insert.run(`fresh${i}`);

    assert.equal(pruneHighDfFtsExpression(db, "shared unique1", 5), '"shared" OR "unique1"');
  } finally {
    db.close();
  }
});

test("pruneHighDfFtsExpression leaves expression untouched when totalRows < minRows", () => {
  const rows = Array.from({ length: 10 }, (_, i) => `route unique${i}`);
  const db = createFtsDb(rows);
  try {
    const query = "route unique1";
    assert.equal(pruneHighDfFtsExpression(db, query, 100), ftsExpression(query));
  } finally {
    db.close();
  }
});

test("multi-namespace progressive hybrid search isolates tenants and preserves caches across sibling writes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-multi-ns-fts-"));
  const dbPath = join(dir, "memory.sqlite");
  const backendA = (await openMemoryBackend({
    kind: "sqlite",
    path: dbPath,
    namespace: "tenant:alpha",
    sharedConnections: true,
    vectorOptions: { storageMode: "progressive" },
  })) as SqliteMemoryBackend;
  const backendB = (await openMemoryBackend({
    kind: "sqlite",
    path: dbPath,
    namespace: "tenant:beta",
    sharedConnections: true,
    vectorOptions: { storageMode: "progressive" },
  })) as SqliteMemoryBackend;
  t.after(async () => {
    await backendA.close();
    await backendB.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const engineA = new MemoryEngine(backendA);
  const engineB = new MemoryEngine(backendB);
  await engineA.rememberMany([
    {
      statement: "amberkite telescope measures solstice azimuth accurately",
      memoryType: "fact",
      sourceActor: "user",
      tier: 2,
      residence: "ltg",
    },
    {
      statement: "cedarflint notebook records winter barometer readings",
      memoryType: "fact",
      sourceActor: "user",
      tier: 2,
      residence: "ltg",
    },
  ]);
  await engineB.rememberMany([
    {
      statement: "amberkite submarine dives beneath polar shelves",
      memoryType: "fact",
      sourceActor: "user",
      tier: 2,
      residence: "ltg",
    },
  ]);

  const docsA = backendA.vectorIndex.pending("test-prog-v1", 10);
  backendA.vectorIndex.save(
    "test-prog-v1",
    docsA,
    docsA.map((d) => (d.statement.includes("amberkite") ? [1, 0, 0, 0] : [0, 1, 0, 0])),
  );
  const docsB = backendB.vectorIndex.pending("test-prog-v1", 10);
  backendB.vectorIndex.save(
    "test-prog-v1",
    docsB,
    docsB.map(() => [1, 0, 0, 0]),
  );

  // First read warms liveCandidates and progressiveHotCache for tenant:alpha.
  const view1 = await backendA.openRead();
  try {
    const page1 = await backendA.allHybridCandidatesAsync(
      view1,
      { kind: "memory", text: "amberkite telescope", limit: 5 },
      { indexId: "test-prog-v1", vector: [1, 0, 0, 0], mode: "hybrid" },
    );
    assert.ok(page1.candidates.length >= 1);
    assert.ok(page1.candidates.every((c) => !c.entity.value.statement.includes("submarine")));
  } finally {
    await backendA.closeRead(view1);
  }
  const liveBefore = (backendA as unknown as { liveCandidates?: object }).liveCandidates;
  const hotBefore = (backendA.vectorIndex as unknown as { progressiveHotCache?: object })
    .progressiveHotCache;
  assert.ok(liveBefore);
  assert.ok(hotBefore);

  // Writing to sibling tenant:beta must NOT invalidate tenant:alpha's caches.
  await engineB.rememberMany([
    {
      statement: "birchvault lantern illuminates subterranean cavern",
      memoryType: "fact",
      sourceActor: "user",
      tier: 2,
      residence: "ltg",
    },
  ]);
  const extraB = backendB.vectorIndex.pending("test-prog-v1", 10);
  backendB.vectorIndex.save(
    "test-prog-v1",
    extraB,
    extraB.map(() => [0, 0, 1, 0]),
  );

  // Second read on tenant:alpha reuses both caches across SharedSqliteHub readers.
  const view2 = await backendA.openRead();
  try {
    const page2 = await backendA.allHybridCandidatesAsync(
      view2,
      { kind: "memory", text: "amberkite telescope", limit: 5 },
      { indexId: "test-prog-v1", vector: [1, 0, 0, 0], mode: "hybrid" },
    );
    assert.ok(
      page2.candidates.some((c) => c.entity.value.statement.includes("amberkite telescope")),
    );
    assert.ok(page2.candidates.every((c) => !c.entity.value.statement.includes("birchvault")));
    assert.ok(page2.candidates.every((c) => !c.entity.value.statement.includes("submarine")));
  } finally {
    await backendA.closeRead(view2);
  }
  assert.equal((backendA as unknown as { liveCandidates?: object }).liveCandidates, liveBefore);
  assert.equal(
    (backendA.vectorIndex as unknown as { progressiveHotCache?: object }).progressiveHotCache,
    hotBefore,
  );
});
