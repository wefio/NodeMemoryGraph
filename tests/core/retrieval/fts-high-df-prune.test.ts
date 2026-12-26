import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { pruneHighDfFtsExpression } from "../../../src/backends/sqlite/sqlite-backend.ts";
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
