import type { DatabaseSync } from "node:sqlite";
import {
  normalizeF32,
  normalizeF32InPlace,
  PackedVectorMatrix,
} from "../../compute/vector-kernels.ts";
import { scoringVector } from "./legacy/vector-codec.ts";
import { indexableMemory, vectorGenerationKey } from "./sqlite-vector-generations.ts";

const MAX_MATRIX_BYTES = 128 * 1024 * 1024;
const MAX_CACHED_BYTES = 256 * 1024 * 1024;
const MAX_CACHED_MATRICES = 64;
const MIN_DIMENSIONS = 128;
const MIN_ROWS = 32;

type Range = { id: string; sessionId: string; start: number; end: number };
type Matrix = {
  packed: PackedVectorMatrix;
  ranges: Map<string, Range>;
  byteLength: number;
};
type Candidate = { id: string; recordScore: number; order: number };
type CacheEntry = {
  owner: Map<string, CacheEntry>;
  key: string;
  matrix?: Matrix;
};
const PRIMARY = "nmg_memory_vectors";
const CHUNKS = "nmg_memory_vector_chunks";
const VECTOR_KEY = "v.namespace=? AND v.model=? AND v.dimensions=?";

// Shared payload budget across namespaces, embedding models, and concurrent read snapshots.
const lru = new Set<CacheEntry>();
let cachedBytes = 0;

function evict(entry: CacheEntry): void {
  cachedBytes -= entry.matrix?.byteLength ?? 0;
  entry.owner.delete(entry.key);
  lru.delete(entry);
}

export class SqliteVectorMatrices {
  readonly #entries = new Map<string, CacheEntry>();

  clear(): void {
    for (const entry of this.#entries.values()) evict(entry);
  }

  read(
    db: DatabaseSync,
    namespace: string,
    indexId: string,
    dimensions: number,
  ): Matrix | undefined {
    if (dimensions < MIN_DIMENSIONS || dimensions * 4 * MIN_ROWS > MAX_MATRIX_BYTES) return;
    const key = vectorGenerationKey(db, namespace, indexId, dimensions);
    const entry = this.#entries.get(key);
    if (entry) {
      lru.delete(entry);
      lru.add(entry);
      return entry.matrix;
    }
    const matrix = loadMatrix(db, namespace, indexId, dimensions);
    const bytes = matrix?.byteLength ?? 0;
    for (const oldest of lru) {
      if (lru.size < MAX_CACHED_MATRICES && cachedBytes + bytes <= MAX_CACHED_BYTES) break;
      evict(oldest);
    }
    const next = { owner: this.#entries, key, matrix };
    lru.add(next);
    this.#entries.set(key, next);
    cachedBytes += bytes;
    return matrix;
  }
}

function indexedRows(table: string): string {
  return `FROM ${table} v CROSS JOIN nmg_memories m ON m.namespace=v.namespace AND m.id=v.id
    WHERE ${VECTOR_KEY} AND ${indexableMemory("m")}`;
}

function countRows(
  db: DatabaseSync,
  key: readonly (string | number)[],
  primary: string,
  chunks: string,
): number {
  return Number(
    db
      .prepare(`SELECT (SELECT count(*) ${primary}) + (SELECT count(*) ${chunks}) AS n`)
      .get(...key)!.n,
  );
}

function loadMatrix(db: DatabaseSync, namespace: string, indexId: string, dimensions: number) {
  const primary = indexedRows(PRIMARY);
  const chunks = indexedRows(CHUNKS);
  const key = [namespace, indexId, dimensions, namespace, indexId, dimensions] as const;
  const rowBytes = dimensions * 4 + 8;
  // Count only vectors for the upper bound. Pay for the memory join when it
  // can make a snapshot that was over budget fit.
  let count = countRows(
    db,
    key,
    `FROM ${PRIMARY} v WHERE ${VECTOR_KEY}`,
    `FROM ${CHUNKS} v WHERE ${VECTOR_KEY}`,
  );
  if (count * rowBytes > MAX_MATRIX_BYTES) count = countRows(db, key, primary, chunks);
  if (count < MIN_ROWS || count * rowBytes > MAX_MATRIX_BYTES) return;
  const rows = db
    .prepare(
      `
    SELECT v.id AS id, v.vector, m.session_id, -1 AS position ${primary}
    UNION ALL
    SELECT v.id, v.vector, m.session_id, v.chunk_index AS position ${chunks}
    ORDER BY id, position`,
    )
    .iterate(...key);
  return packMatrix(rows, count, dimensions);
}

function packMatrix(
  rows: Iterable<Record<string, unknown>>,
  count: number,
  dimensions: number,
): Matrix | undefined {
  const values = new Float32Array(count * dimensions);
  const ranges = new Map<string, Range>();
  let index = 0;
  let rangeBytes = 0;
  for (const { id, vector, session_id } of rows) {
    // Preserve the original precision and handling of legacy and malformed payloads in SQL.
    if (!(vector instanceof Uint8Array) || vector.byteLength !== dimensions * 4) return;
    const valuesRow = values.subarray(index * dimensions, (index + 1) * dimensions);
    valuesRow.set(scoringVector({ vector }));
    if (!Number.isFinite(normalizeF32InPlace(valuesRow))) return;
    const memoryId = String(id);
    const range = ranges.get(memoryId);
    if (range) range.end = index + 1;
    else {
      const sessionId = String(session_id);
      ranges.set(memoryId, { id: memoryId, sessionId, start: index, end: index + 1 });
      rangeBytes += 96 + (memoryId.length + sessionId.length) * 2;
    }
    index++;
  }
  if (index < MIN_ROWS) return;
  const eligible = index === count ? values : values.slice(0, index * dimensions);
  const remainingBytes = MAX_MATRIX_BYTES - rangeBytes;
  if (eligible.byteLength + index * 8 > remainingBytes) return;
  const packed = PackedVectorMatrix.fromNormalizedRows(eligible, index, dimensions, remainingBytes);
  return { packed, ranges, byteLength: packed.byteLength + rangeBytes };
}

export function rankVectorMatrix(
  matrix: Matrix,
  query: readonly number[],
  limit: number,
  sessionId: string,
  eligibleIds?: Iterable<string>,
): { id: string; recordScore: number }[] {
  const vector = normalizeF32(query);
  const best = new VectorTopK(limit);
  if (eligibleIds) {
    scoreFiltered(matrix, vector, sessionId, eligibleIds, best);
  } else {
    const scores = new Float64Array(matrix.packed.rows);
    matrix.packed.scoreAll(vector, scores);
    for (const range of matrix.ranges.values()) {
      if (visibleInSession(range, sessionId)) best.offer(range, scores, range.start);
    }
  }
  return best.results();
}

function visibleInSession(range: Range, sessionId: string): boolean {
  return range.sessionId === "" || range.sessionId === sessionId;
}

function scoreFiltered(
  matrix: Matrix,
  query: Float32Array,
  sessionId: string,
  eligibleIds: Iterable<string>,
  best: VectorTopK,
): void {
  const ranges: Range[] = [];
  let count = 0;
  for (const id of eligibleIds) {
    const range = matrix.ranges.get(id);
    if (!range || !visibleInSession(range, sessionId)) continue;
    ranges.push(range);
    count += range.end - range.start;
  }
  const rows = new Int32Array(count);
  const scores = new Float64Array(count);
  let offset = 0;
  for (const range of ranges) {
    for (let row = range.start; row < range.end; row++) rows[offset++] = row;
  }
  matrix.packed.scoreSubset(query, rows, scores);
  offset = 0;
  for (const range of ranges) {
    best.offer(range, scores, offset);
    offset += range.end - range.start;
  }
}

function scoreRecord(scores: Float64Array, start: number, count: number): number {
  let max = -Infinity;
  let sum = 0;
  let correction = 0;
  for (let row = start; row < start + count; row++) {
    const score = Math.max(-1, Math.min(1, scores[row]!));
    max = Math.max(max, score);
    const total = sum + score;
    correction += Math.abs(sum) > Math.abs(score) ? sum - total + score : score - total + sum;
    sum = total;
  }
  return 0.8 * max + 0.2 * ((sum + correction) / count);
}

function compare(left: Candidate, right: Candidate): number {
  // Range offsets follow SQLite's binary ID order, including non-ASCII IDs.
  return right.recordScore - left.recordScore || left.order - right.order;
}

class VectorTopK {
  readonly #limit: number;
  readonly #heap: Candidate[] = [];

  constructor(limit: number) {
    this.#limit = limit;
  }

  offer(range: Range, scores: Float64Array, start: number): void {
    const recordScore = scoreRecord(scores, start, range.end - range.start);
    if (!(recordScore > 0)) return;
    const candidate = { id: range.id, recordScore, order: range.start };
    const heap = this.#heap;
    if (heap.length < this.#limit) {
      let child = heap.length;
      while (child > 0) {
        const parent = (child - 1) >>> 1;
        if (compare(candidate, heap[parent]!) <= 0) break;
        heap[child] = heap[parent]!;
        child = parent;
      }
      heap[child] = candidate;
    } else if (compare(candidate, heap[0]!) < 0) {
      this.#replaceWorst(candidate);
    }
  }

  #replaceWorst(candidate: Candidate): void {
    const heap = this.#heap;
    let parent = 0;
    let child = 1;
    while (child < heap.length) {
      if (child + 1 < heap.length && compare(heap[child + 1]!, heap[child]!) > 0) child++;
      if (compare(candidate, heap[child]!) >= 0) break;
      heap[parent] = heap[child]!;
      parent = child;
      child = parent * 2 + 1;
    }
    heap[parent] = candidate;
  }

  results(): { id: string; recordScore: number }[] {
    return this.#heap.sort(compare).map(({ id, recordScore }) => ({ id, recordScore }));
  }
}
