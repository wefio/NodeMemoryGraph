import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { load } from "sqlite-vec";
import { normalizeF32, squaredL2Norm } from "../../compute/vector-kernels.ts";
import type { StoreRow } from "../../engine/operators/search-ranking.ts";
import { encodeVector, scoringVector } from "./legacy/vector-codec.ts";

export const INDEXABLE_MEMORY =
  "m.status <> 'deleted' AND m.storage_state = '' AND m.has_forget = 0";

const PRIMARY = "nmg_memory_vectors";
const CHUNKS = "nmg_memory_vector_chunks";
const AUTHORITATIVE_TABLES = [PRIMARY, CHUNKS] as const;
const MAX_VEC_DIMENSIONS = 8192;

function resolveMmapBytes(explicit?: number): number {
  if (explicit !== undefined) return Math.max(0, Math.floor(explicit));
  const raw = process.env.NMG_SQLITE_MMAP_BYTES?.trim();
  if (!raw) return 0;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

type Index = { model: string; dimensions: number; table: string };
type IndexTarget = { namespace: string; idsJson?: string };
type VecMetric = "cosine" | "l2";

export function openVectorDatabase(
  path: string,
  readOnly = false,
  options?: { mmapBytes?: number },
): DatabaseSync {
  const db = new DatabaseSync(path, { readOnly, allowExtension: true });
  try {
    load(db);
    db.enableLoadExtension(false);
    const mmapBytes = resolveMmapBytes(options?.mmapBytes);
    if (mmapBytes > 0) db.exec(`PRAGMA mmap_size=${mmapBytes}`);
    if (readOnly) db.exec("PRAGMA cache_size=-4000; PRAGMA temp_store=MEMORY;");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function indexName(model: string, dimensions: number, metric: VecMetric = "l2"): string {
  // Including the metric prevents a cosine reader from accepting an L2 table.
  const key = `${model}:${dimensions}`;
  const identity = metric === "cosine" ? key : `${metric}:${key}`;
  return `nmg_vec_idx_${createHash("sha256").update(identity).digest("hex").slice(0, 16)}`;
}

function registryFormat(db: DatabaseSync): "missing" | VecMetric {
  const schema = db
    .prepare(
      `SELECT count(*) AS column_count, count(*) FILTER (WHERE name='distance_metric') AS l2
       FROM pragma_table_info('nmg_vec_indexes')`,
    )
    .get()!;
  if (!schema.column_count) return "missing";
  return schema.l2 ? "l2" : "cosine";
}

export function vectorWrite<T>(db: DatabaseSync, run: () => T): T {
  if (db.isTransaction) return run();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function initializeVecIndexes(db: DatabaseSync): void {
  if (registryFormat(db) === "l2") return;
  vectorWrite(db, () => {
    const format = registryFormat(db);
    if (format === "l2") return;
    if (format === "cosine") {
      db.exec(`ALTER TABLE nmg_vec_indexes ADD COLUMN distance_metric TEXT NOT NULL
        DEFAULT 'l2' CHECK(distance_metric='l2')`);
      rebuildVecIndexes(db, format);
      return;
    }
    db.exec(`CREATE TABLE nmg_vec_indexes (
      model TEXT NOT NULL, dimensions INTEGER NOT NULL, table_name TEXT NOT NULL UNIQUE,
      distance_metric TEXT NOT NULL DEFAULT 'l2' CHECK(distance_metric='l2'),
      PRIMARY KEY(model, dimensions)
    ) WITHOUT ROWID`);
    for (const table of ["nmg_memories", ...AUTHORITATIVE_TABLES]) {
      for (const operation of ["insert", "update", "delete"]) {
        db.exec(`DROP TRIGGER IF EXISTS ${table}_matrix_${operation}`);
      }
    }
    db.exec("DROP TABLE IF EXISTS nmg_vector_generations");
    backfillVecIndexes(db);
  });
}

export function lookupVecIndex(
  db: DatabaseSync,
  model: string,
  dimensions: number,
): string | undefined {
  const expected = indexName(model, dimensions);
  const registered = db
    .prepare("SELECT table_name FROM nmg_vec_indexes WHERE model=? AND dimensions=?")
    .get(model, dimensions);
  if (!registered) return;
  if (registered.table_name !== expected) throw new Error("Invalid SQLite vector index registry");
  return expected;
}

function listIndexes(db: DatabaseSync, metric: VecMetric = "l2"): Index[] {
  return db
    .prepare("SELECT model, dimensions, table_name FROM nmg_vec_indexes")
    .all()
    .map((row) => {
      const model = String(row.model);
      const dimensions = Number(row.dimensions);
      const table = indexName(model, dimensions, metric);
      if (table !== row.table_name) throw new Error("Invalid SQLite vector index registry");
      return { model, dimensions, table };
    });
}

function createVecIndex(db: DatabaseSync, model: string, dimensions: number): void {
  // vec0 v0.1.9 caps float columns at 8192 dimensions. Wider vectors still use
  // the authoritative scorer, including databases created by older releases.
  if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > MAX_VEC_DIMENSIONS) return;
  if (lookupVecIndex(db, model, dimensions)) return;
  const table = indexName(model, dimensions);
  db.exec(`CREATE VIRTUAL TABLE ${table} USING vec0(
    vector_key TEXT PRIMARY KEY,
    namespace TEXT PARTITION KEY, scope TEXT, session_id TEXT, memory_id TEXT,
    embedding float[${dimensions}] distance_metric=l2
  )`);
  db.prepare("INSERT INTO nmg_vec_indexes (model, dimensions, table_name) VALUES (?, ?, ?)").run(
    model,
    dimensions,
    table,
  );
  populateIndex(db, { model, dimensions, table });
}

export function backfillVecIndexes(db: DatabaseSync): void {
  const pairs = db
    .prepare(
      `SELECT DISTINCT model, dimensions FROM ${PRIMARY}
    UNION SELECT DISTINCT model, dimensions FROM ${CHUNKS}`,
    )
    .all();
  for (const row of pairs) createVecIndex(db, String(row.model), Number(row.dimensions));
}

function indexRows(table: string, target?: IndexTarget): string {
  const from = target?.idsJson
    ? `json_each(?) desired CROSS JOIN ${table} v ON v.namespace=? AND v.model=? AND v.id=desired.value`
    : `${table} v`;
  const filter = target?.idsJson
    ? ""
    : target
      ? "v.namespace=? AND v.model=? AND "
      : "v.model=? AND ";
  return `SELECT ${vectorKey(table)} AS vector_key, v.namespace, v.id, v.vector, m.scope, m.session_id
    FROM ${from} CROSS JOIN nmg_memories m ON m.namespace=v.namespace AND m.id=v.id
    WHERE ${filter}v.dimensions=? AND ${INDEXABLE_MEMORY}`;
}

function vectorKey(table: string): string {
  return table === PRIMARY
    ? "json_array(v.namespace, v.id)"
    : "json_array(v.namespace, v.id, v.chunk_index)";
}

function populateIndex(db: DatabaseSync, index: Index, target?: IndexTarget): void {
  const add = db.prepare(`INSERT INTO ${index.table}
    (vector_key, namespace, scope, session_id, memory_id, embedding) VALUES (?, ?, ?, ?, ?, ?)`);
  const bind = [
    ...(target?.idsJson ? [target.idsJson] : []),
    ...(target ? [target.namespace] : []),
    index.model,
    index.dimensions,
  ];
  for (const table of AUTHORITATIVE_TABLES) {
    for (const row of db.prepare(indexRows(table, target)).iterate(...bind) as Iterable<StoreRow>) {
      const vector = scoringVector(row);
      if (vector.length !== index.dimensions) continue;
      const unit = normalizeF32(vector);
      // A zero cosine row can contribute to a record's mean, but cannot admit
      // any positive record. Exact scoring still reads it from the source.
      if (squaredL2Norm(unit) === 0) continue;
      add.run(
        row.vector_key!,
        row.namespace!,
        row.scope!,
        row.session_id!,
        row.id!,
        encodeVector(unit),
      );
    }
  }
}

export function syncSavedVectors(
  db: DatabaseSync,
  namespace: string,
  model: string,
  dimensions: number,
  ids: readonly string[],
): void {
  const indexes = listIndexes(db).filter((index) => index.model === model);
  syncVectors(db, namespace, ids, indexes);
  createVecIndex(db, model, dimensions);
}

export function syncMemoryVectors(db: DatabaseSync, namespace: string, id: string): void {
  const pairs = db
    .prepare(
      `SELECT model, dimensions FROM ${PRIMARY} WHERE namespace=? AND id=?
    UNION SELECT model, dimensions FROM ${CHUNKS} WHERE namespace=? AND id=?`,
    )
    .all(namespace, id, namespace, id);
  const indexes = pairs.flatMap((row) => {
    const model = String(row.model);
    const dimensions = Number(row.dimensions);
    const table = lookupVecIndex(db, model, dimensions);
    return table ? [{ model, dimensions, table }] : [];
  });
  syncVectors(db, namespace, [id], indexes);
}

function syncVectors(
  db: DatabaseSync,
  namespace: string,
  ids: readonly string[],
  indexes: Index[],
): void {
  if (!ids.length || !indexes.length) return;
  const idsJson = JSON.stringify(ids);
  for (const index of indexes) {
    removeIndexRows(db, index, namespace, idsJson);
    populateIndex(db, index, { namespace, idsJson });
  }
}

function removeIndexRows(db: DatabaseSync, index: Index, namespace: string, idsJson: string): void {
  const remove = db.prepare(`DELETE FROM ${index.table} WHERE vector_key=?`);
  for (const table of AUTHORITATIVE_TABLES) {
    const keys = db
      .prepare(
        `SELECT ${vectorKey(table)} AS vector_key
      FROM json_each(?) desired CROSS JOIN ${table} v
        ON v.namespace=? AND v.model=? AND v.id=desired.value`,
      )
      .all(idsJson, namespace, index.model);
    for (const key of keys) remove.run(key.vector_key!);
  }
}

export function syncImportedVectors(db: DatabaseSync, namespace: string): void {
  for (const index of listIndexes(db)) {
    db.prepare(`DELETE FROM ${index.table} WHERE namespace=?`).run(namespace);
    populateIndex(db, index, { namespace });
  }
  backfillVecIndexes(db);
}

export function deleteVecMemory(db: DatabaseSync, namespace: string, id: string): void {
  const idsJson = JSON.stringify([id]);
  for (const index of listIndexes(db)) removeIndexRows(db, index, namespace, idsJson);
}

export function pruneVecOrphans(db: DatabaseSync, namespace: string): void {
  for (const { table, model, dimensions } of listIndexes(db)) {
    const vectorExists = (source: string) => `EXISTS (
      SELECT 1 FROM ${source} v WHERE v.namespace=? AND v.model=? AND v.id=${table}.memory_id
        AND v.dimensions=? AND ${vectorKey(source)}=${table}.vector_key)`;
    db.prepare(
      `DELETE FROM ${table} WHERE namespace=? AND (
      NOT EXISTS (
        SELECT 1 FROM nmg_memories m WHERE m.namespace=? AND m.id=${table}.memory_id AND ${INDEXABLE_MEMORY}
      ) OR NOT (${vectorExists(PRIMARY)} OR ${vectorExists(CHUNKS)})
    )`,
    ).run(namespace, namespace, namespace, model, dimensions, namespace, model, dimensions);
  }
}

export function rebuildVecIndexes(db: DatabaseSync, metric: VecMetric = "l2"): void {
  for (const { table } of listIndexes(db, metric)) db.exec(`DROP TABLE IF EXISTS ${table}`);
  db.exec("DELETE FROM nmg_vec_indexes");
  backfillVecIndexes(db);
}
