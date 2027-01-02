import type { DatabaseSync } from "node:sqlite";

/** Row cap matching progressive retrieval's bounded tenant footprint. */
export const MAX_FTS_ROWID_MAP_ROWS = 50_000;
/** Maximum rowid span (`hi - lo + 1`) eligible for a dense byte membership mask. */
export const MAX_FTS_MASK_SPAN = 2_000_000;

/**
 * Lightweight namespace-scoped FTS5 rowid map + optional dense byte membership mask
 * used by multi-tenant single-pass lexical scans without materializing memory text.
 */
export interface FtsRowidFilter {
  readonly db: DatabaseSync;
  readonly version: number;
  readonly changes: number;
  readonly revision: number;
  readonly ftsRowidToId: ReadonlyMap<number, string>;
  readonly idToFtsRowid: ReadonlyMap<string, number>;
  readonly lo: number;
  readonly hi: number;
  readonly mask: Uint8Array | null;
  readonly estimatedBytes: number;
}

export function isFtsRowidFilterFresh(
  cur: FtsRowidFilter | undefined,
  db: DatabaseSync,
  revision: number,
  version: number,
  changes: number,
): cur is FtsRowidFilter {
  return Boolean(
    cur &&
    cur.db === db &&
    cur.version === version &&
    cur.changes === changes &&
    cur.revision === revision,
  );
}

/**
 * Build a namespace FTS5 rowid range/mask filter for the current SQLite snapshot.
 * Returns `undefined` when empty, oversized, sparse beyond MAX_FTS_MASK_SPAN, or containing unsafe rowids.
 */
export function buildFtsRowidFilter(
  db: DatabaseSync,
  namespace: string,
  revision: number,
  version: number,
  changes: number,
): FtsRowidFilter | undefined {
  const ftsRowidToId = new Map<number, string>();
  const idToFtsRowid = new Map<string, number>();
  let lo = Infinity;
  let hi = -Infinity;
  const rows = db
    .prepare(
      `SELECT fts_rowid, substr(key, 8) AS id FROM nmg_memory_fts_rows
       WHERE namespace = ? AND key GLOB 'memory:*'`,
    )
    .iterate(namespace) as Iterable<{ fts_rowid: number | bigint; id: string }>;
  for (const row of rows) {
    const rowid = Number(row.fts_rowid);
    if (!Number.isSafeInteger(rowid) || rowid < 1) return undefined;
    const id = String(row.id);
    ftsRowidToId.set(rowid, id);
    idToFtsRowid.set(id, rowid);
    if (ftsRowidToId.size > MAX_FTS_ROWID_MAP_ROWS) return undefined;
    if (rowid < lo) lo = rowid;
    if (rowid > hi) hi = rowid;
  }
  if (ftsRowidToId.size === 0) return undefined;
  const span = hi - lo + 1;
  if (!Number.isSafeInteger(span) || span > MAX_FTS_MASK_SPAN) return undefined;
  let mask: Uint8Array | null = null;
  if (span !== ftsRowidToId.size) {
    mask = new Uint8Array(span);
    for (const rowid of ftsRowidToId.keys()) mask[rowid - lo] = 1;
  }
  return {
    db,
    version,
    changes,
    revision,
    ftsRowidToId,
    idToFtsRowid,
    lo,
    hi,
    mask,
    estimatedBytes: ftsRowidToId.size * 144 + (mask ? mask.byteLength : 0),
  };
}
