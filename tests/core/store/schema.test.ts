import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { migrate } from "../../../src/backends/sqlite/legacy/schema.ts";

import { withDatabaseSync } from "../../helpers/sqlite.ts";

function tableNames(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
    name: string;
  }>;
  return new Set(rows.map((row) => row.name));
}

test("migrate creates the core graph tables", () => {
  withDatabaseSync((db) => {
    migrate(db);
    const tables = tableNames(db);
    for (const expected of [
      "history_records",
      "memory_nodes",
      "memory_records",
      "memory_resolution_events",
      "claim_posteriors",
      "claim_outcome_events",
      "maintenance_runs",
      "node_relations",
      "memory_embeddings",
      "embedding_index_state",
      "retrieval_traces",
      "task_board_entries",
      "task_run_manifest",
      "task_run_tasks",
      "task_run_facts",
    ]) {
      assert.ok(tables.has(expected), `expected table ${expected}`);
    }
    const relationColumns = new Set(
      (db.prepare("PRAGMA table_info(node_relations)").all() as Array<{ name: string }>).map(
        (row) => row.name,
      ),
    );
    for (const expected of ["strength", "direction", "fan_budget", "activation_rule"]) {
      assert.ok(relationColumns.has(expected), `expected node_relations.${expected}`);
    }
    const memoryColumns = new Set(
      (db.prepare("PRAGMA table_info(memory_records)").all() as Array<{ name: string }>).map(
        (row) => row.name,
      ),
    );
    for (const expected of ["resolution", "opened_at", "related_memory_ids_json"]) {
      assert.ok(memoryColumns.has(expected), `expected memory_records.${expected}`);
    }
    const claimOutcomeColumns = new Set(
      (db.prepare("PRAGMA table_info(claim_outcome_events)").all() as Array<{ name: string }>).map(
        (row) => row.name,
      ),
    );
    assert.ok(claimOutcomeColumns.has("evidence_id"));
    assert.ok(claimOutcomeColumns.has("collection_origin"));
  });
});

test("migrate is idempotent across repeated opens", () => {
  // Migration runs on every store open, so re-running must be a no-op rather
  // than failing on already-created tables or already-added columns.
  withDatabaseSync((db) => {
    migrate(db);
    const before = tableNames(db);
    migrate(db);
    migrate(db);
    assert.deepEqual([...tableNames(db)].sort(), [...before].sort());
  });
});

test("migrate preserves existing rows when re-run", () => {
  withDatabaseSync((db) => {
    migrate(db);
    db.prepare(
      `INSERT INTO history_records (id, role, content, created_at)
       VALUES ('h1', 'user', 'hello', '2026-01-01T00:00:00.000Z')`,
    ).run();

    migrate(db);

    const row = db.prepare("SELECT content FROM history_records WHERE id = 'h1'").get() as
      { content: string } | undefined;
    assert.equal(row?.content, "hello");
  });
});

test("migrate marks pre-provenance claim outcomes as legacy", () => {
  withDatabaseSync((db) => {
    db.exec(`
      CREATE TABLE claim_outcome_events (
        id TEXT PRIMARY KEY,
        semantic_task_id TEXT NOT NULL,
        evidence_id TEXT,
        created_at TEXT NOT NULL
      );
      INSERT INTO claim_outcome_events (id, semantic_task_id, created_at)
      VALUES ('claim-old', 'task-old', '2026-08-01T00:00:00.000Z');
    `);
    migrate(db);
    const row = db
      .prepare("SELECT collection_origin FROM claim_outcome_events WHERE id = 'claim-old'")
      .get() as { collection_origin: string } | undefined;
    assert.equal(row?.collection_origin, "legacy");
  });
});

test("reopening a store repairs event times written before canonicalization", () => {
  const db = new DatabaseSync(":memory:");
  try {
    migrate(db);
    for (const [id, value] of [
      ["legacy-day", "2026-10-13"],
      ["legacy-offset", "2026-09-19T21:31:55+08:00"],
      ["legacy-canonical", "2026-09-19T13:31:55.000Z"],
      ["legacy-garbage", "傍晚"],
      ["legacy-relative", "昨天"],
      ["legacy-yearless", "11月6日"],
    ] as const) {
      db.prepare(
        `INSERT INTO history_records (id, session_id, role, content, created_at)
         VALUES (?, NULL, 'user', 'content', '2026-01-01T00:00:00.000Z')`,
      ).run(`h-${id}`);
      db.prepare(
        `INSERT INTO memory_nodes (id, canonical_name, kind, summary, created_at, updated_at)
         VALUES (?, ?, 'topic', 'summary', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      ).run(`n-${id}`, `node ${id}`);
      db.prepare(
        `INSERT INTO memory_records
           (id, node_id, evidence_id, statement, event_time, valid_from, tier, importance, created_at)
         VALUES (?, ?, ?, 'statement', ?, ?, 1, 0.5, '2026-01-01T00:00:00.000Z')`,
      ).run(id, `n-${id}`, `h-${id}`, value, value);
    }
    migrate(db);
    const read = (id: string) =>
      db
        .prepare("SELECT event_time AS t, valid_from AS v FROM memory_records WHERE id = ?")
        .get(id) as { t: string; v: string };
    assert.equal(read("legacy-day").t, "2026-10-13T00:00:00.000Z");
    assert.equal(read("legacy-offset").t, "2026-09-19T13:31:55.000Z");
    assert.equal(read("legacy-offset").v, "2026-09-19T13:31:55.000Z");
    assert.equal(read("legacy-canonical").t, "2026-09-19T13:31:55.000Z");
    // Unparseable text keeps the author's words: repair never rewrites meaning.
    assert.equal(read("legacy-garbage").t, "傍晚");
    assert.equal(read("legacy-relative").t, "昨天");
    assert.equal(read("legacy-relative").v, "昨天");
    assert.equal(read("legacy-yearless").t, "11月6日");
    // The guard must skip repaired rows, or every open rewrites the whole table.
    const stale = db
      .prepare(
        "SELECT COUNT(*) AS n FROM memory_records WHERE event_time NOT GLOB '????-??-??T??:??:??.???Z'",
      )
      .get() as { n: number };
    assert.equal(stale.n, 3, "unanchored and unparseable values keep their source text");
  } finally {
    db.close();
  }
});
