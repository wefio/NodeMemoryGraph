import type { DatabaseSync } from "node:sqlite";
import { normalizedDot } from "../../compute/vector.ts";
import { scoringVector } from "./legacy/vector-codec.ts";
import type { SqlFilter } from "./sqlite-relational.ts";

const MAX_MATRIX_BYTES = 32 * 1024 * 1024;
const MAX_CACHED_BYTES = 64 * 1024 * 1024;
const MIN_DIMENSIONS = 128;
const MIN_ROWS = 32;

type Matrix = {
  values: Float32Array;
  norms: Float64Array;
  ranges: Map<string, { start: number; end: number }>;
  idsJson: string;
};

type Entry = {
  db: DatabaseSync;
  version: number;
  indexId: string;
  dimensions: number;
  // Undefined is a first visit. Null marks a snapshot that cannot use the matrix.
  matrix?: Matrix | null;
};

// Share the payload budget between namespaces and databases. Each index owns a slot.
const entries = new Map<symbol, Entry>();
let cachedBytes = 0;

function matrixBytes(matrix?: Matrix | null): number {
  return matrix ? matrix.values.byteLength + matrix.norms.byteLength : 0;
}

export function clearVectorMatrix(slot: symbol): void {
  cachedBytes -= matrixBytes(entries.get(slot)?.matrix);
  entries.delete(slot);
}

export function readVectorMatrix(
  slot: symbol,
  db: DatabaseSync,
  namespace: string,
  indexId: string,
  dimensions: number,
): Matrix | undefined {
  if (dimensions < MIN_DIMENSIONS || dimensions * 4 * MIN_ROWS > MAX_MATRIX_BYTES) return;
  // data_version is connection-local and stays pinned in a SQLite read transaction.
  // In contrast, memory revisions do not cover vector backfills.
  const version = Number(db.prepare("PRAGMA data_version").get()!.data_version);
  const cached = entries.get(slot);
  if (
    cached?.db !== db ||
    cached.version !== version ||
    cached.indexId !== indexId ||
    cached.dimensions !== dimensions
  ) {
    clearVectorMatrix(slot);
    entries.set(slot, { db, version, indexId, dimensions });
    // A one-off read pays only for SQL. Pack vectors on reuse of this snapshot.
    return;
  }
  entries.delete(slot);
  if (cached.matrix === undefined)
    admitMatrix(cached, loadMatrix(db, namespace, indexId, dimensions));
  entries.set(slot, cached);
  return cached.matrix ?? undefined;
}

function admitMatrix(entry: Entry, matrix?: Matrix): void {
  const bytes = matrixBytes(matrix);
  for (const oldest of entries.keys()) {
    if (cachedBytes + bytes <= MAX_CACHED_BYTES) break;
    clearVectorMatrix(oldest);
  }
  entry.matrix = matrix ?? null;
  cachedBytes += bytes;
}

function loadMatrix(
  db: DatabaseSync,
  namespace: string,
  indexId: string,
  dimensions: number,
): Matrix | undefined {
  const where = "WHERE namespace=? AND model=? AND dimensions=?";
  const key = [namespace, indexId, dimensions] as const;
  const count = Number(
    db
      .prepare(
        `SELECT
    (SELECT count(*) FROM nmg_memory_vectors ${where}) +
    (SELECT count(*) FROM nmg_memory_vector_chunks ${where}) AS n`,
      )
      .get(...key, ...key)!.n,
  );
  if (count < MIN_ROWS || count * (dimensions * 4 + 8) > MAX_MATRIX_BYTES) return;

  const values = new Float32Array(count * dimensions);
  const norms = new Float64Array(count);
  const ranges: Matrix["ranges"] = new Map();
  const rows = db
    .prepare(
      `SELECT id, vector, NULL AS position FROM nmg_memory_vectors ${where}
    UNION ALL
    SELECT id, vector, chunk_index AS position FROM nmg_memory_vector_chunks ${where}
    ORDER BY id, position`,
    )
    .iterate(...key, ...key);
  let index = 0;
  for (const { id, vector } of rows) {
    // Keep legacy JSON and malformed payloads on the existing scoring path.
    if (!(vector instanceof Uint8Array) || vector.byteLength !== dimensions * 4) return;
    const row = scoringVector({ vector });
    const norm = squaredNorm(row);
    if (!Number.isFinite(norm)) return;
    const memoryId = String(id);
    const range = ranges.get(memoryId);
    if (range) range.end = index + 1;
    else ranges.set(memoryId, { start: index, end: index + 1 });
    values.set(row, index * dimensions);
    norms[index++] = norm;
  }
  return { values, norms, ranges, idsJson: JSON.stringify([...ranges.keys()]) };
}

function squaredNorm(values: ArrayLike<number>): number {
  let norm = 0;
  for (let column = 0; column < values.length; column++) {
    const value = values[column] ?? 0;
    norm += value * value;
  }
  return norm;
}

export function rankVectorMatrix(
  db: DatabaseSync,
  filter: SqlFilter,
  matrix: Matrix,
  query: readonly number[],
  limit: number,
): { id: string; recordScore: number }[] {
  const eligible = db
    .prepare(
      `SELECT m.id FROM json_each(?) known
      CROSS JOIN nmg_memories m ON m.id=known.value
      WHERE ${filter.sql} ORDER BY m.id`,
    )
    .all(matrix.idsJson, ...filter.bind);
  const queryVector = Array.from(query, (value) => value ?? 0);
  const queryNorm = squaredNorm(queryVector);
  const scores = [];
  for (const row of eligible) {
    const id = String(row.id);
    const range = matrix.ranges.get(id);
    if (!range) continue;
    const recordScore = scoreRecord(matrix, range, queryVector, queryNorm);
    if (recordScore > 0) scores.push({ id, recordScore });
  }
  // Stable sorting preserves SQLite's binary ID order for equal scores.
  return scores.sort((left, right) => right.recordScore - left.recordScore).slice(0, limit);
}

function scoreRecord(
  matrix: Matrix,
  range: { start: number; end: number },
  query: number[],
  queryNorm: number,
): number {
  let max = -Infinity;
  let sum = 0;
  let correction = 0;
  for (let row = range.start; row < range.end; row++) {
    const cosine = scoreRow(matrix, row, query, queryNorm);
    const score = Number.isFinite(cosine) ? cosine : 0;
    max = Math.max(max, score);
    // Stable average for primary + chunks, as in SQLite's floating-point AVG.
    const total = sum + score;
    correction += Math.abs(sum) > Math.abs(score) ? sum - total + score : score - total + sum;
    sum = total;
  }
  return 0.8 * max + 0.2 * ((sum + correction) / (range.end - range.start));
}

function scoreRow(matrix: Matrix, row: number, query: number[], queryNorm: number): number {
  const dimensions = query.length;
  const offset = row * dimensions;
  const values = matrix.values;
  let dot = 0;
  for (let column = 0; column < dimensions; column++) {
    dot += query[column]! * values[offset + column]!;
  }
  return normalizedDot(dot, queryNorm, matrix.norms[row]!);
}
