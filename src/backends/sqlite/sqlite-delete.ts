import type { DatabaseSync } from "node:sqlite";
import { deleteMemoryTextIndex } from "./sqlite-text-index.ts";

const SAFE_ATTR_KEY = /^[A-Za-z0-9_]+$/u;
const INDEXED_MARKER_ATTRS = new Set([
  "tesseraId",
  "sourceMemoryId",
  "trigger",
  "term",
  "value",
  "session_id",
]);

function existingTables(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
    name: string;
  }>;
  return new Set(rows.map((row) => row.name));
}

export function findSqliteMemoryIdsByMarker(
  db: DatabaseSync,
  namespace: string,
  kind: string,
  attrKey: string,
  attrValue: string,
): string[] {
  if (!SAFE_ATTR_KEY.test(attrKey)) {
    throw new Error(`Invalid marker attribute key: ${attrKey}`);
  }
  const indexClause = INDEXED_MARKER_ATTRS.has(attrKey) ? " AND marker_value=?" : "";
  const sql =
    `SELECT DISTINCT memory_id FROM nmg_memory_markers` +
    ` WHERE namespace=? AND kind=?${indexClause}` +
    ` AND attr_json != '' AND json_valid(attr_json)` +
    ` AND json_extract(attr_json, ?) = ?`;
  const params = INDEXED_MARKER_ATTRS.has(attrKey)
    ? [namespace, kind, attrValue, `$.${attrKey}`, attrValue]
    : [namespace, kind, `$.${attrKey}`, attrValue];
  const rows = db.prepare(sql).all(...params) as Array<{ memory_id: string }>;
  return rows.map((row) => String(row.memory_id));
}

export function listAllSqliteMemoryIds(db: DatabaseSync, namespace: string): string[] {
  const rows = db
    .prepare("SELECT id FROM nmg_memories WHERE namespace=? ORDER BY rowid")
    .all(namespace) as Array<{ id: string }>;
  return rows.map((row) => String(row.id));
}

function collectExistingMemoriesAndSources(
  db: DatabaseSync,
  namespace: string,
  ids: readonly string[],
): { deletedIds: string[]; sourceIds: string[]; evidenceContents: string[] } {
  const selectMemory = db.prepare("SELECT id FROM nmg_memories WHERE namespace=? AND id=?");
  const selectSources = db.prepare(
    `SELECT s.id AS source_id, s.content AS content
     FROM nmg_memory_evidence e
     JOIN nmg_sources s ON s.namespace = e.namespace AND s.id = e.source_id
     WHERE e.namespace=? AND e.memory_id=?`,
  );
  const deletedIds: string[] = [];
  const sourceIdSet = new Set<string>();
  const evidenceContents: string[] = [];
  for (const id of ids) {
    if (!selectMemory.get(namespace, id)) continue;
    deletedIds.push(id);
    const sources = selectSources.all(namespace, id) as Array<{
      source_id: string;
      content: string;
    }>;
    for (const source of sources) {
      sourceIdSet.add(String(source.source_id));
      evidenceContents.push(String(source.content));
    }
  }
  return { deletedIds, sourceIds: [...sourceIdSet], evidenceContents };
}

function deleteDependentRows(
  db: DatabaseSync,
  tables: Set<string>,
  namespace: string,
  id: string,
): void {
  db.prepare("DELETE FROM nmg_memory_markers WHERE namespace=? AND memory_id=?").run(namespace, id);
  db.prepare("DELETE FROM nmg_memory_evidence WHERE namespace=? AND memory_id=?").run(
    namespace,
    id,
  );
  db.prepare(
    "DELETE FROM nmg_memory_relations WHERE namespace=? AND (source_id=? OR target_id=?)",
  ).run(namespace, id, id);
  const singleColumnDeletes: Array<[string, string]> = [
    ["nmg_memory_leaf_members", "memory_id"],
    ["nmg_memory_chain_members", "memory_id"],
    ["nmg_write_events", "memory_id"],
    ["nmg_claim_posteriors", "memory_id"],
    ["nmg_claim_outcomes", "memory_id"],
    ["nmg_resolution_events", "memory_id"],
    ["nmg_memory_secrets", "memory_id"],
  ];
  for (const [table, column] of singleColumnDeletes) {
    if (tables.has(table)) {
      db.prepare(`DELETE FROM ${table} WHERE namespace=? AND ${column}=?`).run(namespace, id);
    }
  }
  if (tables.has("nmg_memory_chain_edges")) {
    db.prepare(
      "DELETE FROM nmg_memory_chain_edges WHERE namespace=? AND (source_memory_id=? OR target_memory_id=?)",
    ).run(namespace, id, id);
  }
}

function deleteOrphanSources(
  db: DatabaseSync,
  namespace: string,
  sourceIds: readonly string[],
): void {
  const stillReferenced = db.prepare(
    "SELECT 1 FROM nmg_memory_evidence WHERE namespace=? AND source_id=? LIMIT 1",
  );
  const deleteSource = db.prepare("DELETE FROM nmg_sources WHERE namespace=? AND id=?");
  for (const sourceId of sourceIds) {
    if (!stillReferenced.get(namespace, sourceId)) {
      deleteSource.run(namespace, sourceId);
    }
  }
}

/**
 * Physically remove memories, their derived text/vector indexes, dependent rows,
 * orphaned sources, and optional operation receipts inside an active transaction.
 */
export function deleteSqliteMemories(
  db: DatabaseSync,
  namespace: string,
  ids: readonly string[],
  options: {
    readonly operationIds?: readonly string[];
    readonly onMemoryDeleted: (memoryId: string) => void;
  },
): { deletedIds: string[]; evidenceContents: string[] } {
  const uniqueIds = [...new Set(ids.filter((id) => id.length > 0))];
  const { deletedIds, sourceIds, evidenceContents } =
    uniqueIds.length > 0
      ? collectExistingMemoriesAndSources(db, namespace, uniqueIds)
      : { deletedIds: [], sourceIds: [], evidenceContents: [] };
  const tables = existingTables(db);
  const deleteMemory = db.prepare("DELETE FROM nmg_memories WHERE namespace=? AND id=?");
  for (const id of deletedIds) {
    deleteMemoryTextIndex(db, namespace, id);
    options.onMemoryDeleted(id);
    deleteDependentRows(db, tables, namespace, id);
    deleteMemory.run(namespace, id);
  }
  if (sourceIds.length > 0) {
    deleteOrphanSources(db, namespace, sourceIds);
  }
  const operationIds = [...new Set((options.operationIds ?? []).filter((op) => op.length > 0))];
  if (operationIds.length > 0) {
    const deleteReceipt = db.prepare(
      "DELETE FROM nmg_receipts WHERE namespace=? AND operation_id=?",
    );
    for (const operationId of operationIds) {
      deleteReceipt.run(namespace, operationId);
    }
  }
  return { deletedIds, evidenceContents };
}
