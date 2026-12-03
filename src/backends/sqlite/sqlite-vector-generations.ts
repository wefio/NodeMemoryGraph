import type { DatabaseSync } from "node:sqlite";

export function indexableMemory(alias: string): string {
  return `${alias}.status <> 'deleted' AND ${alias}.storage_state = '' AND ${alias}.has_forget = 0`;
}

const TABLE = "nmg_vector_generations";
const GENERATION_KEY = "namespace, scope, model";

/** Track the authoritative inputs in SQLite so all writers and read snapshots see the same stamp. */
export function ensureVectorGenerations(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (
    namespace TEXT NOT NULL, scope TEXT NOT NULL, model TEXT NOT NULL,
    generation INTEGER NOT NULL, PRIMARY KEY(${GENERATION_KEY})
  ) WITHOUT ROWID;`);
  installGenerationTriggers(db, "nmg_memories", true);
  installGenerationTriggers(db, "nmg_memory_vectors", false);
  installGenerationTriggers(db, "nmg_memory_vector_chunks", false);
}

function installGenerationTriggers(db: DatabaseSync, table: string, memory: boolean): void {
  const keyChanged = memory
    ? "old.namespace <> new.namespace"
    : "old.namespace <> new.namespace OR old.model <> new.model";
  const memoryChanged = `${keyChanged} OR old.id <> new.id OR old.session_id <> new.session_id
    OR (${indexableMemory("old")}) <> (${indexableMemory("new")})`;
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS ${table}_matrix_insert AFTER INSERT ON ${table}
    BEGIN ${bumpGeneration("new", memory)} END;
    CREATE TRIGGER IF NOT EXISTS ${table}_matrix_delete AFTER DELETE ON ${table}
    BEGIN ${bumpGeneration("old", memory)} END;
    CREATE TRIGGER IF NOT EXISTS ${table}_matrix_update AFTER UPDATE ON ${table}
    ${memory ? `WHEN ${memoryChanged}` : ""}
    BEGIN
      ${bumpGeneration("old", memory, keyChanged)}
      ${bumpGeneration("new", memory)}
    END;`);
}

function bumpGeneration(row: "old" | "new", memory: boolean, condition = "1"): string {
  // A REPLACE can change the dimensions of an existing model row without a
  // delete trigger on the writer connection. A model-wide stamp covers both.
  const index = memory ? "'memory', ''" : `'vectors', ${row}.model`;
  return `INSERT INTO ${TABLE}
    SELECT ${row}.namespace, ${index}, 1 WHERE ${condition}
    ON CONFLICT(${GENERATION_KEY}) DO UPDATE SET generation = generation + 1;`;
}

export function vectorGenerationKey(
  db: DatabaseSync,
  namespace: string,
  indexId: string,
  dimensions: number,
): string {
  const generation = db
    .prepare(
      `SELECT
    (SELECT generation FROM ${TABLE} WHERE namespace=? AND scope='memory' AND model='') AS memory,
    (SELECT generation FROM ${TABLE} WHERE namespace=? AND scope='vectors' AND model=?) AS vectors`,
    )
    .get(namespace, namespace, indexId)!;
  return JSON.stringify([namespace, indexId, dimensions, generation.memory, generation.vectors]);
}
