import type { DatabaseSync } from "node:sqlite";
import {
  PROGRESSIVE_VECTOR_FORMAT_VERSION,
  ProgressiveBinaryMatrix,
  decodeHotBlob,
  encodeHotBlob,
  encodeProgressiveVector,
  reconstructProgressiveVector,
  type ProgressiveBitWidth,
} from "../../compute/progressive-vectors.ts";
import type {
  ProgressiveHotSnapshot,
  ProgressiveVectorEntry,
  ProgressiveVectorStore,
} from "../backend.ts";
import { INDEXABLE_MEMORY } from "./sqlite-vec-index.ts";

const FETCH_BATCH_SIZE = 500;

function toUint8Copy(blob: unknown): Uint8Array {
  const view = blob instanceof Uint8Array ? blob : new Uint8Array(blob as ArrayBufferLike);
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy;
}

function asBitWidth(value: number): ProgressiveBitWidth {
  if (value === 4 || value === 8) return value;
  throw new RangeError(`Unsupported progressive total_bits: ${value}`);
}

export class SqliteProgressiveVectorStore implements ProgressiveVectorStore {
  readonly #db: DatabaseSync;
  readonly #namespace: string;

  constructor(db: DatabaseSync, namespace: string) {
    this.#db = db;
    this.#namespace = namespace;
    db.exec(`
      CREATE TABLE IF NOT EXISTS nmg_progressive_vectors_hot (
        namespace TEXT NOT NULL,
        model TEXT NOT NULL,
        slot INTEGER NOT NULL,
        id TEXT NOT NULL,
        format_version INTEGER NOT NULL,
        dimensions INTEGER NOT NULL,
        padded_dims INTEGER NOT NULL,
        total_bits INTEGER NOT NULL,
        hot_blob BLOB NOT NULL,
        PRIMARY KEY(namespace, model, slot),
        UNIQUE(namespace, model, id)
      );
      CREATE TABLE IF NOT EXISTS nmg_progressive_vectors_cold (
        namespace TEXT NOT NULL,
        model TEXT NOT NULL,
        slot INTEGER NOT NULL,
        cold_blob BLOB NOT NULL,
        PRIMARY KEY(namespace, model, slot)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS nmg_progressive_vector_chunks (
        namespace TEXT NOT NULL,
        model TEXT NOT NULL,
        id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        dimensions INTEGER NOT NULL,
        padded_dims INTEGER NOT NULL,
        total_bits INTEGER NOT NULL,
        hot_blob BLOB NOT NULL,
        cold_blob BLOB NOT NULL,
        PRIMARY KEY(namespace, model, id, chunk_index)
      ) WITHOUT ROWID;
    `);
  }

  upsertChunksBatch(
    model: string,
    entries: readonly { id: string; chunkIndex: number; vector: Float32Array }[],
    totalBits: ProgressiveBitWidth = 8,
  ): number {
    if (entries.length === 0) return 0;
    const db = this.#db;
    const upsert = db.prepare(`
      INSERT INTO nmg_progressive_vector_chunks
        (namespace, model, id, chunk_index, dimensions, padded_dims, total_bits, hot_blob, cold_blob)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(namespace, model, id, chunk_index) DO UPDATE SET
        dimensions=excluded.dimensions,
        padded_dims=excluded.padded_dims,
        total_bits=excluded.total_bits,
        hot_blob=excluded.hot_blob,
        cold_blob=excluded.cold_blob
    `);
    const ownsTx = !db.isTransaction;
    if (ownsTx) db.exec("BEGIN");
    try {
      for (const entry of entries) {
        const { hot, cold } = encodeProgressiveVector(entry.vector, totalBits);
        upsert.run(
          this.#namespace,
          model,
          entry.id,
          entry.chunkIndex,
          hot.dimensions,
          hot.paddedDims,
          cold.totalBits,
          encodeHotBlob(hot),
          cold.planes,
        );
      }
      if (ownsTx) db.exec("COMMIT");
    } catch (error) {
      if (ownsTx && db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
    return entries.length;
  }

  reconstructChunksForIds(
    model: string,
    ids: readonly string[],
    db: DatabaseSync = this.#db,
  ): Map<string, Float32Array[]> {
    const out = new Map<string, Float32Array[]>();
    if (ids.length === 0) return out;
    const hasAny = db
      .prepare("SELECT 1 FROM nmg_progressive_vector_chunks WHERE namespace=? AND model=? LIMIT 1")
      .get(this.#namespace, model);
    if (!hasAny) return out;
    const unique = [...new Set(ids)];
    for (let start = 0; start < unique.length; start += FETCH_BATCH_SIZE) {
      const batch = unique.slice(start, start + FETCH_BATCH_SIZE);
      const placeholders = batch.map(() => "?").join(",");
      const rows = db
        .prepare(
          `SELECT id, dimensions, padded_dims, total_bits, hot_blob, cold_blob
           FROM nmg_progressive_vector_chunks
           WHERE namespace=? AND model=? AND id IN (${placeholders})
           ORDER BY id, chunk_index`,
        )
        .all(this.#namespace, model, ...batch) as Array<{
        id: string;
        dimensions: number;
        padded_dims: number;
        total_bits: number;
        hot_blob: Uint8Array;
        cold_blob: Uint8Array;
      }>;
      for (const row of rows) {
        const hot = decodeHotBlob(
          toUint8Copy(row.hot_blob),
          Number(row.dimensions),
          Number(row.padded_dims),
        );
        const vec = reconstructProgressiveVector(hot, {
          totalBits: asBitWidth(Number(row.total_bits)),
          paddedDims: Number(row.padded_dims),
          planes: toUint8Copy(row.cold_blob),
        });
        const id = String(row.id);
        const list = out.get(id);
        if (list) list.push(vec);
        else out.set(id, [vec]);
      }
    }
    return out;
  }

  upsertBatch(
    model: string,
    entries: readonly ProgressiveVectorEntry[],
    totalBits: ProgressiveBitWidth = 8,
  ): number {
    if (entries.length === 0) return 0;
    const db = this.#db;
    const findSlot = db.prepare(
      "SELECT slot FROM nmg_progressive_vectors_hot WHERE namespace=? AND model=? AND id=?",
    );
    const maxSlotRow = db
      .prepare(
        "SELECT COALESCE(MAX(slot), -1) AS max_slot FROM nmg_progressive_vectors_hot WHERE namespace=? AND model=?",
      )
      .get(this.#namespace, model) as { max_slot: number };
    let nextSlot = Number(maxSlotRow.max_slot) + 1;

    const upsertHot = db.prepare(`
      INSERT INTO nmg_progressive_vectors_hot
        (namespace, model, slot, id, format_version, dimensions, padded_dims, total_bits, hot_blob)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(namespace, model, slot) DO UPDATE SET
        format_version=excluded.format_version,
        dimensions=excluded.dimensions,
        padded_dims=excluded.padded_dims,
        total_bits=excluded.total_bits,
        hot_blob=excluded.hot_blob
    `);
    const upsertCold = db.prepare(`
      INSERT INTO nmg_progressive_vectors_cold (namespace, model, slot, cold_blob)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(namespace, model, slot) DO UPDATE SET
        cold_blob=excluded.cold_blob
    `);

    const ownsTx = !db.isTransaction;
    if (ownsTx) db.exec("BEGIN");
    try {
      for (const entry of entries) {
        const existing = findSlot.get(this.#namespace, model, entry.id) as
          { slot: number } | undefined;
        const slot = existing ? Number(existing.slot) : nextSlot++;
        const { hot, cold } = encodeProgressiveVector(entry.vector, totalBits);
        const hotBlob = encodeHotBlob(hot);
        upsertHot.run(
          this.#namespace,
          model,
          slot,
          entry.id,
          PROGRESSIVE_VECTOR_FORMAT_VERSION,
          hot.dimensions,
          hot.paddedDims,
          cold.totalBits,
          hotBlob,
        );
        upsertCold.run(this.#namespace, model, slot, cold.planes);
      }
      if (ownsTx) db.exec("COMMIT");
    } catch (error) {
      if (ownsTx && db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
    return entries.length;
  }

  deleteIds(model: string, ids: readonly string[]): number {
    if (ids.length === 0) return 0;
    const db = this.#db;
    const findSlot = db.prepare(
      "SELECT slot FROM nmg_progressive_vectors_hot WHERE namespace=? AND model=? AND id=?",
    );
    const delHot = db.prepare(
      "DELETE FROM nmg_progressive_vectors_hot WHERE namespace=? AND model=? AND slot=?",
    );
    const delCold = db.prepare(
      "DELETE FROM nmg_progressive_vectors_cold WHERE namespace=? AND model=? AND slot=?",
    );
    const delChunks = db.prepare(
      "DELETE FROM nmg_progressive_vector_chunks WHERE namespace=? AND model=? AND id=?",
    );
    let removed = 0;
    const ownsTx = !db.isTransaction;
    if (ownsTx) db.exec("BEGIN");
    try {
      for (const id of ids) {
        delChunks.run(this.#namespace, model, id);
        const row = findSlot.get(this.#namespace, model, id) as { slot: number } | undefined;
        if (!row) continue;
        const slot = Number(row.slot);
        delCold.run(this.#namespace, model, slot);
        delHot.run(this.#namespace, model, slot);
        removed += 1;
      }
      if (ownsTx) db.exec("COMMIT");
    } catch (error) {
      if (ownsTx && db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
    return removed;
  }

  count(model: string, db: DatabaseSync = this.#db): number {
    const row = db
      .prepare(
        "SELECT COUNT(*) AS n FROM nmg_progressive_vectors_hot WHERE namespace=? AND model=?",
      )
      .get(this.#namespace, model) as { n: number };
    return Number(row.n);
  }

  dimensionsForModel(model: string): number | undefined {
    const row = this.#db
      .prepare(
        "SELECT dimensions FROM nmg_progressive_vectors_hot WHERE namespace=? AND model=? LIMIT 1",
      )
      .get(this.#namespace, model) as { dimensions: number } | undefined;
    return row ? Number(row.dimensions) : undefined;
  }

  deleteMemoryAllModels(memoryId: string): number {
    const db = this.#db;
    const rows = db
      .prepare("SELECT model, slot FROM nmg_progressive_vectors_hot WHERE namespace=? AND id=?")
      .all(this.#namespace, memoryId) as Array<{ model: string; slot: number }>;
    const delCold = db.prepare(
      "DELETE FROM nmg_progressive_vectors_cold WHERE namespace=? AND model=? AND slot=?",
    );
    const delHot = db.prepare(
      "DELETE FROM nmg_progressive_vectors_hot WHERE namespace=? AND model=? AND slot=?",
    );
    const delChunks = db.prepare(
      "DELETE FROM nmg_progressive_vector_chunks WHERE namespace=? AND id=?",
    );
    const ownsTx = !db.isTransaction;
    if (ownsTx) db.exec("BEGIN");
    try {
      delChunks.run(this.#namespace, memoryId);
      for (const row of rows) {
        const slot = Number(row.slot);
        delCold.run(this.#namespace, row.model, slot);
        delHot.run(this.#namespace, row.model, slot);
      }
      if (ownsTx) db.exec("COMMIT");
    } catch (error) {
      if (ownsTx && db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
    return rows.length;
  }

  pruneOrphans(): number {
    const db = this.#db;
    const ownsTx = !db.isTransaction;
    if (ownsTx) db.exec("BEGIN");
    try {
      const removedHot = Number(
        db
          .prepare(
            `DELETE FROM nmg_progressive_vectors_hot AS v
             WHERE v.namespace=? AND NOT EXISTS (
               SELECT 1 FROM nmg_memories m
               WHERE m.namespace=v.namespace AND m.id=v.id AND ${INDEXABLE_MEMORY}
             )`,
          )
          .run(this.#namespace).changes,
      );
      db.prepare(
        `DELETE FROM nmg_progressive_vectors_cold AS c
         WHERE c.namespace=? AND NOT EXISTS (
           SELECT 1 FROM nmg_progressive_vectors_hot h
           WHERE h.namespace=c.namespace AND h.model=c.model AND h.slot=c.slot
         )`,
      ).run(this.#namespace);
      db.prepare(
        `DELETE FROM nmg_progressive_vector_chunks AS v
         WHERE v.namespace=? AND NOT EXISTS (
           SELECT 1 FROM nmg_memories m
           WHERE m.namespace=v.namespace AND m.id=v.id AND ${INDEXABLE_MEMORY}
         )`,
      ).run(this.#namespace);
      if (ownsTx) db.exec("COMMIT");
      return removedHot;
    } catch (error) {
      if (ownsTx && db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }

  loadHotMatrix(
    model: string,
    maxBytes = Infinity,
    db: DatabaseSync = this.#db,
    shared = false,
  ): ProgressiveHotSnapshot | null {
    const rows = db
      .prepare(
        `SELECT slot, id, format_version, dimensions, padded_dims, total_bits, hot_blob
         FROM nmg_progressive_vectors_hot
         WHERE namespace=? AND model=?
         ORDER BY slot ASC`,
      )
      .all(this.#namespace, model) as Array<{
      slot: number;
      id: string;
      format_version: number;
      dimensions: number;
      padded_dims: number;
      total_bits: number;
      hot_blob: Uint8Array;
    }>;
    if (rows.length === 0) return null;
    const first = rows[0]!;
    if (Number(first.format_version) !== PROGRESSIVE_VECTOR_FORMAT_VERSION) {
      throw new Error(`Unsupported progressive vector format version: ${first.format_version}`);
    }
    const dimensions = Number(first.dimensions);
    const paddedDims = Number(first.padded_dims);
    const totalBits = asBitWidth(Number(first.total_bits));
    const ids: string[] = new Array(rows.length);
    const slots = new Int32Array(rows.length);
    const slotToRow = new Map<number, number>();
    const blobs: Uint8Array[] = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      const slot = Number(r.slot);
      ids[i] = String(r.id);
      slots[i] = slot;
      slotToRow.set(slot, i);
      blobs[i] = toUint8Copy(r.hot_blob);
    }
    const matrix = ProgressiveBinaryMatrix.fromHotBlobs(
      blobs,
      dimensions,
      paddedDims,
      slots,
      maxBytes,
      shared,
    );
    return { model, matrix, ids, slots, slotToRow, dimensions, paddedDims, totalBits };
  }

  fetchColdPatches(
    model: string,
    slots: ArrayLike<number>,
    db: DatabaseSync = this.#db,
  ): Map<number, Uint8Array> {
    const out = new Map<number, Uint8Array>();
    const unique: number[] = [];
    const seen = new Set<number>();
    for (let i = 0; i < slots.length; i++) {
      const slot = Number(slots[i]);
      if (!seen.has(slot)) {
        seen.add(slot);
        unique.push(slot);
      }
    }
    for (let start = 0; start < unique.length; start += FETCH_BATCH_SIZE) {
      const batch = unique.slice(start, start + FETCH_BATCH_SIZE);
      const placeholders = batch.map(() => "?").join(",");
      const rows = db
        .prepare(
          `SELECT slot, cold_blob FROM nmg_progressive_vectors_cold
           WHERE namespace=? AND model=? AND slot IN (${placeholders})`,
        )
        .all(this.#namespace, model, ...batch) as Array<{ slot: number; cold_blob: Uint8Array }>;
      for (const r of rows) out.set(Number(r.slot), toUint8Copy(r.cold_blob));
    }
    return out;
  }

  reconstructSlots(
    model: string,
    snapshot: ProgressiveHotSnapshot,
    slots: ArrayLike<number>,
    db: DatabaseSync = this.#db,
  ): Map<number, Float32Array> {
    const patches = this.fetchColdPatches(model, slots, db);
    const out = new Map<number, Float32Array>();
    for (const [slot, planes] of patches) {
      const row = snapshot.slotToRow.get(slot);
      if (row === undefined) continue;
      const hot = snapshot.matrix.hotCodeAt(row);
      out.set(
        slot,
        reconstructProgressiveVector(hot, {
          totalBits: snapshot.totalBits,
          paddedDims: snapshot.paddedDims,
          planes,
        }),
      );
    }
    return out;
  }
}
