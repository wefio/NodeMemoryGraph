import type { DatabaseSync } from "node:sqlite";
import {
  CF_MAX_NEIGHBORS_PER_ITEM,
  CF_MAX_SESSIONS,
  readImplicitCfNeighbors,
  recordImplicitCf,
  type CfItemRow,
  type CfOutgoingRow,
  type CfPairState,
  type ImplicitCfNeighbor,
  type ImplicitCfRecordInput,
  type ImplicitCfStorage,
} from "../../engine/operators/implicit-cf-graph.ts";

const CF_OUTGOING_SELECT = `SELECT p.*, COALESCE(s.session_count, 1) AS source_count,
  COALESCE(t.session_count, 1) AS target_count`;
const CF_OUTGOING_COUNTS = `
  LEFT JOIN nmg_associative_cf_items s ON s.namespace=p.namespace AND s.memory_id=p.source_id
  LEFT JOIN nmg_associative_cf_items t ON t.namespace=p.namespace AND t.memory_id=p.target_id`;

/** Auxiliary, non-factual CF tables: never joined into memories or relations. */
export function ensureSqliteImplicitCf(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS nmg_associative_cf_items (
    namespace TEXT NOT NULL, memory_id TEXT NOT NULL, session_count INTEGER NOT NULL,
    last_session_key TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY(namespace, memory_id));
  CREATE TABLE IF NOT EXISTS nmg_associative_cf_pairs (
    namespace TEXT NOT NULL, source_id TEXT NOT NULL, target_id TEXT NOT NULL,
    co_count INTEGER NOT NULL, pos_credit REAL NOT NULL, neg_penalty REAL NOT NULL,
    co_session TEXT NOT NULL, pos_session TEXT NOT NULL, neg_session TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(namespace, source_id, target_id));
  CREATE INDEX IF NOT EXISTS idx_nmg_cf_pairs_source
    ON nmg_associative_cf_pairs(namespace, source_id);
  CREATE TABLE IF NOT EXISTS nmg_associative_cf_baskets (
    namespace TEXT NOT NULL, session_id TEXT NOT NULL, memory_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(namespace, session_id, memory_id));
  CREATE INDEX IF NOT EXISTS idx_nmg_cf_baskets_session
    ON nmg_associative_cf_baskets(namespace, session_id, created_at);`);
}

class SqliteCfStorage implements ImplicitCfStorage {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  basket(namespace: string, sessionId: string): string[] {
    return this.db
      .prepare(
        `SELECT memory_id FROM nmg_associative_cf_baskets
         WHERE namespace=? AND session_id=? ORDER BY created_at, memory_id`,
      )
      .all(namespace, sessionId)
      .map((row) => String(row.memory_id));
  }

  addToBasket(namespace: string, sessionId: string, memoryId: string, now: string): void {
    this.db
      .prepare(`INSERT OR IGNORE INTO nmg_associative_cf_baskets VALUES (?, ?, ?, ?)`)
      .run(namespace, sessionId, memoryId, now);
  }

  item(namespace: string, memoryId: string): CfItemRow | undefined {
    const row = this.db
      .prepare(
        `SELECT session_count, last_session_key FROM nmg_associative_cf_items
         WHERE namespace=? AND memory_id=?`,
      )
      .get(namespace, memoryId);
    return row
      ? { sessionCount: Number(row.session_count), lastSession: String(row.last_session_key) }
      : undefined;
  }

  putItem(namespace: string, memoryId: string, row: CfItemRow, now: string): void {
    this.db
      .prepare(`INSERT OR REPLACE INTO nmg_associative_cf_items VALUES (?, ?, ?, ?, ?)`)
      .run(namespace, memoryId, row.sessionCount, row.lastSession, now);
  }

  pair(namespace: string, sourceId: string, targetId: string): CfPairState | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM nmg_associative_cf_pairs WHERE namespace=? AND source_id=? AND target_id=?`,
      )
      .get(namespace, sourceId, targetId);
    return row ? pairFromRow(row) : undefined;
  }

  putPair(namespace: string, sourceId: string, targetId: string, s: CfPairState): void {
    this.db
      .prepare(`INSERT OR REPLACE INTO nmg_associative_cf_pairs VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(
        namespace,
        sourceId,
        targetId,
        s.coCount,
        s.posCredit,
        s.negPenalty,
        s.coSession,
        s.posSession,
        s.negSession,
        s.updatedAt,
      );
  }

  outgoing(namespace: string, sourceId: string): CfOutgoingRow[] {
    const rows = this.db
      .prepare(
        `${CF_OUTGOING_SELECT}
         FROM nmg_associative_cf_pairs p
         ${CF_OUTGOING_COUNTS}
         WHERE p.namespace=? AND p.source_id=?`,
      )
      .all(namespace, sourceId);
    return rows.map(outgoingFromRow);
  }

  outgoingBatch(namespace: string, sourceIds: readonly string[]): Map<string, CfOutgoingRow[]> {
    const rows = this.db
      .prepare(
        `${CF_OUTGOING_SELECT}
         FROM json_each(?) seeds
         CROSS JOIN nmg_associative_cf_pairs p ON p.namespace=? AND p.source_id=seeds.value
         ${CF_OUTGOING_COUNTS}`,
      )
      .all(JSON.stringify(sourceIds), namespace);
    const bySource = new Map<string, CfOutgoingRow[]>();
    for (const row of rows) {
      const source = String(row.source_id);
      const outgoing = outgoingFromRow(row);
      const group = bySource.get(source);
      if (group) group.push(outgoing);
      else bySource.set(source, [outgoing]);
    }
    return bySource;
  }

  deletePair(namespace: string, sourceId: string, targetId: string): void {
    this.db
      .prepare(
        `DELETE FROM nmg_associative_cf_pairs WHERE namespace=? AND source_id=? AND target_id=?`,
      )
      .run(namespace, sourceId, targetId);
  }
}

function outgoingFromRow(row: Record<string, unknown>): CfOutgoingRow {
  return {
    targetId: String(row.target_id),
    state: pairFromRow(row),
    sourceCount: Number(row.source_count),
    targetCount: Number(row.target_count),
  };
}

function pairFromRow(row: Record<string, unknown>): CfPairState {
  return {
    coCount: Number(row.co_count),
    posCredit: Number(row.pos_credit),
    negPenalty: Number(row.neg_penalty),
    coSession: String(row.co_session),
    posSession: String(row.pos_session),
    negSession: String(row.neg_session),
    updatedAt: String(row.updated_at),
  };
}

function pruneOldBaskets(db: DatabaseSync, namespace: string): void {
  db.prepare(
    `DELETE FROM nmg_associative_cf_baskets WHERE namespace=? AND session_id NOT IN (
       SELECT session_id FROM nmg_associative_cf_baskets WHERE namespace=?
       GROUP BY session_id ORDER BY MAX(created_at) DESC LIMIT ?)`,
  ).run(namespace, namespace, CF_MAX_SESSIONS);
}

/** Atomically record one behavioral signal on the writer connection. */
export function recordSqliteImplicitCf(db: DatabaseSync, input: ImplicitCfRecordInput): void {
  db.exec("SAVEPOINT nmg_cf_write");
  try {
    recordImplicitCf(new SqliteCfStorage(db), input);
    pruneOldBaskets(db, input.namespace);
    db.exec("RELEASE nmg_cf_write");
  } catch (error) {
    db.exec("ROLLBACK TO nmg_cf_write; RELEASE nmg_cf_write");
    throw error;
  }
}

export function readSqliteImplicitCfNeighbors(
  db: DatabaseSync,
  namespace: string,
  seedIds: readonly string[],
  limit = CF_MAX_NEIGHBORS_PER_ITEM,
): ImplicitCfNeighbor[] {
  return readImplicitCfNeighbors(new SqliteCfStorage(db), namespace, seedIds, limit);
}
