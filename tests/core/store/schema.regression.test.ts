import assert from "node:assert/strict";
import test from "node:test";
import { migrate } from "../../../src/backends/sqlite/legacy/schema.ts";
import { withDatabaseSync } from "../../helpers/sqlite.ts";

test("migrate adds session, disclosure, and attribution columns to legacy retrieval traces", () => {
  // Regression: session_id was added to CREATE TABLE with session isolation
  // (P0) but not to ensureRetrievalTraceColumns, so databases created before
  // that change never received the column and every traced search failed with
  // "table retrieval_traces has no column named session_id".
  withDatabaseSync((db) => {
    db.exec("CREATE TABLE retrieval_traces (id TEXT PRIMARY KEY, created_at TEXT)");
    migrate(db);
    // Exercise the write that used to fail on an upgraded database.
    db.prepare("INSERT INTO retrieval_traces (id, session_id) VALUES (?, ?)").run(
      "trace",
      "session",
    );
    const columns = new Set(
      (db.prepare("PRAGMA table_info(retrieval_traces)").all() as Array<{ name: string }>).map(
        (row) => row.name,
      ),
    );
    assert.ok(columns.has("session_id"), "expected retrieval_traces.session_id after migrate");
    assert.ok(
      columns.has("disclosed_memory_ids_json"),
      "expected retrieval_traces.disclosed_memory_ids_json after migrate",
    );
    assert.ok(
      columns.has("attributed_memory_ids_json"),
      "expected retrieval_traces.attributed_memory_ids_json after migrate",
    );
  });
});
