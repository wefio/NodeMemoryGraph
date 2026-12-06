import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";

import type { MemoryEntityQuery } from "../../../src/backends/backend.ts";
import {
  buildMemoryQueryFilter,
  hydrateMemoriesFromRows,
  MEMORY_SELECT_COLUMNS,
} from "../../../src/backends/sqlite/sqlite-relational.ts";
import { INDEXABLE_MEMORY } from "../../../src/backends/sqlite/sqlite-vec-index.ts";

export type Coarse = { vector: number; term: number; trigram: number };

export const fullScores = new Map<string, Coarse>();

/** Only installed into the disposable, pinned capture backend. */
export function fullCorpusInput(
  db: DatabaseSync,
  namespace: string,
  query: MemoryEntityQuery,
  expression: string,
  surfaceExpression: string,
  surfaceWeight: number,
  vectorScores: (ids: string[]) => Map<string, number>,
) {
  const filter = buildMemoryQueryFilter(namespace, query, "m");
  const rows = db
    .prepare(
      `SELECT ${MEMORY_SELECT_COLUMNS} FROM nmg_memories m
       WHERE ${filter.sql} AND ${INDEXABLE_MEMORY} ORDER BY m.id`,
    )
    .all(...filter.bind);
  const memories = hydrateMemoriesFromRows(db, namespace, rows).memories;
  const vectors = vectorScores(memories.map(({ id }) => id));
  const terms = allMatches(db, namespace, "nmg_memory_fts", expression);
  const trigrams = allMatches(db, namespace, "nmg_memory_surface_fts", surfaceExpression);
  fullScores.clear();
  return memories.map((value) => {
    const vector = vectors.get(value.id) ?? 0;
    const term = terms.get(value.id) ?? 0;
    const trigram = (trigrams.get(value.id) ?? 0) * surfaceWeight;
    fullScores.set(value.id, { vector, term, trigram });
    return {
      entity: { kind: "memory" as const, value },
      bm25: term + trigram,
      recordScore: vector,
    };
  });
}

function allMatches(
  db: DatabaseSync,
  namespace: string,
  table: "nmg_memory_fts" | "nmg_memory_surface_fts",
  expression: string,
) {
  if (!expression) return new Map<string, number>();
  const rows = db
    .prepare(
      `SELECT substr(r.key, 8) AS id, -f.rank AS score
       FROM ${table} f CROSS JOIN nmg_memory_fts_rows r ON r.fts_rowid = f.rowid
       WHERE ${table} MATCH ? AND r.namespace = ? AND r.key GLOB 'memory:*'`,
    )
    .all(expression, namespace);
  return new Map(rows.map((row) => [String(row.id), Number(row.score)]));
}

type CorpusCandidate = Readonly<{ id: string; combinedScore: number }>;
type Calibrate = (values: readonly number[]) => (value: number) => number;

/** Allocate the centered fused lexical term proportionally to raw lexical mass. */
export function coarseComponents(pool: readonly CorpusCandidate[], calibrate: Calibrate) {
  const raw = pool.map(({ id }) => {
    const score = fullScores.get(id);
    assert(score);
    return score;
  });
  const vectorEvidence = calibrate(raw.map(({ vector }) => vector));
  const lexicalEvidence = calibrate(raw.map(({ term, trigram }) => term + trigram));
  return raw.map(({ vector, term, trigram }, i) => {
    const combined = term + trigram;
    const semantic = vectorEvidence(vector) * (combined > 0 ? Math.SQRT2 * 0.75 : 1);
    const lexical = combined > 0 ? Math.SQRT2 * 0.25 * lexicalEvidence(combined) : 0;
    const wordShare = combined > 0 ? term / combined : 0;
    const parts = [semantic, lexical * wordShare, lexical * (1 - wordShare)];
    assert(Math.abs(parts.reduce((sum, value) => sum + value, 0) - pool[i]!.combinedScore) < 1e-10);
    return parts;
  });
}
