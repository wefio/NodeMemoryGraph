import type { DatabaseSync } from "node:sqlite";
import type { MemorySecretRecord, MemorySecretStore } from "../backend.ts";

/** Dedicated SQLite secret table; values stay out of main memory rows and in-memory caches. */
export class SqliteSecretStore implements MemorySecretStore {
  private readonly db: DatabaseSync;
  private readonly namespace: string;

  constructor(db: DatabaseSync, namespace: string) {
    this.db = db;
    this.namespace = namespace;
  }

  save(records: readonly MemorySecretRecord[]): void {
    if (!records.length) return;
    const stmt = this.db.prepare(
      `INSERT OR REPLACE INTO nmg_memory_secrets
        (namespace, id, memory_id, kind, value, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const record of records) {
      stmt.run(
        this.namespace,
        record.id,
        record.memoryId,
        record.kind,
        record.value,
        record.createdAt,
      );
    }
  }

  get(ids: readonly string[]): Map<string, string> {
    const out = new Map<string, string>();
    const unique = [...new Set(ids.filter(Boolean))];
    if (!unique.length) return out;
    const placeholders = unique.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT id, value FROM nmg_memory_secrets WHERE namespace = ? AND id IN (${placeholders})`,
      )
      .all(this.namespace, ...unique);
    for (const row of rows) {
      out.set(String(row.id), String(row.value));
    }
    return out;
  }

  deleteByMemoryIds(memoryIds: readonly string[]): void {
    const unique = [...new Set(memoryIds.filter(Boolean))];
    if (!unique.length) return;
    const placeholders = unique.map(() => "?").join(", ");
    this.db
      .prepare(
        `DELETE FROM nmg_memory_secrets WHERE namespace = ? AND memory_id IN (${placeholders})`,
      )
      .run(this.namespace, ...unique);
  }
}
