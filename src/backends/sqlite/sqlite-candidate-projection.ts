import type { DatabaseSync } from "node:sqlite";
import { normalize } from "../../engine/memory-normalization.ts";
import type { CjkBigramPostings } from "../../engine/operators/rerank-types.ts";
import { CJK_RUN_PATTERN } from "../../engine/operators/search-ranking.ts";
import { serializeScope } from "../../engine/scope.ts";
import type { MemoryRecord } from "../../engine/types.ts";
import type { MemoryEntityQuery } from "../backend.ts";
import {
  hydrateMemoriesFromRows,
  MEMORY_SELECT_COLUMNS,
  readLiteProjectionRows,
  readSourceTurnMetadata,
} from "./sqlite-relational.ts";
import { INDEXABLE_MEMORY } from "./sqlite-vec-index.ts";

// Approximate JS row, array and index overhead plus UTF-16 text. Compute once
// at publication, never by walking records on every scheduler admission.
export function estimateCandidateBytes(rows: readonly Record<string, unknown>[]): number {
  let bytes = 0;
  for (const row of rows) {
    bytes +=
      1792 +
      4 * String(row.statement).length +
      2 * (String(row.ext_json).length + String(row.scope).length);
  }
  return bytes;
}

export interface LiveCandidateProjection {
  readonly lite?: true;
  readonly estimatedBytes: number;
  readonly db: DatabaseSync;
  readonly version: number;
  readonly changes: number;
  readonly revision: number;
  readonly records: readonly MemoryRecord[];
  readonly ids: readonly string[];
  readonly rawEventTime: readonly (string | null)[];
  readonly isCanonicalEventTime: Uint8Array;
  readonly rawSessionId: readonly string[];
  readonly rawScope: readonly string[];
  readonly rawStateKey: readonly (string | null)[];
  readonly rawSupersedesId: readonly (string | null)[];
  readonly turns: ReturnType<typeof readSourceTurnMetadata>;
  readonly turnSessionIds: readonly (string | null)[];
  readonly turnOrdinals: Int32Array;
  readonly normalizedStatementList: readonly string[];
  readonly ftsRowidToId: ReadonlyMap<number, string>;
  readonly normalizedStatements: ReadonlyMap<string, string>;
  readonly cjkPostings: CjkBigramPostings;
}

interface ProjectionFilterSpec {
  readonly idSet?: ReadonlySet<string>;
  readonly nodeIdSet?: ReadonlySet<string>;
  readonly nodeId?: string;
  readonly stateKey?: string;
  readonly supersedesId?: string;
  readonly eventTimeFrom?: string;
  readonly eventTimeTo?: string;
  readonly sessionBind: string;
  readonly scopeStr?: string;
  readonly excludeScopeStr?: string;
}

function isCanonicalTimestamp(raw: string): boolean {
  return (
    raw.length === 24 &&
    raw[4] === "-" &&
    raw[7] === "-" &&
    raw[10] === "T" &&
    raw[13] === ":" &&
    raw[16] === ":" &&
    raw[19] === "." &&
    raw[23] === "Z"
  );
}

function rawStrOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function buildIdFilterSet(
  ids: readonly string[] | undefined,
  label: string,
): ReadonlySet<string> | undefined {
  if (!ids) return undefined;
  if (ids.length > 512) throw new Error(`At most 512 ${label} per read`);
  return new Set(ids);
}

function buildFilterSpec(query: Partial<MemoryEntityQuery>): ProjectionFilterSpec {
  return {
    idSet: buildIdFilterSet(query.ids, "entity IDs"),
    nodeIdSet: buildIdFilterSet(query.nodeIds, "node IDs"),
    nodeId: query.nodeId,
    stateKey: query.stateKey,
    supersedesId: query.supersedesId || undefined,
    eventTimeFrom: query.eventTimeFrom || undefined,
    eventTimeTo: query.eventTimeTo || undefined,
    sessionBind: query.sessionId ?? "",
    scopeStr: query.scope !== undefined ? serializeScope(query.scope) : undefined,
    excludeScopeStr:
      query.excludeScope !== undefined ? serializeScope(query.excludeScope) : undefined,
  };
}

function matchesTimeWindow(
  proj: LiveCandidateProjection,
  i: number,
  from: string | undefined,
  to: string | undefined,
): boolean {
  if (!from && !to) return true;
  if (proj.isCanonicalEventTime[i] !== 1) return false;
  const t = proj.rawEventTime[i];
  if (t === null || t === undefined) return false;
  if (from && t < from) return false;
  if (to && t > to) return false;
  return true;
}

function matchesEntityPredicates(
  proj: LiveCandidateProjection,
  i: number,
  spec: ProjectionFilterSpec,
): boolean {
  const rec = proj.records[i]!;
  if (spec.idSet && !spec.idSet.has(rec.id)) return false;
  if (spec.nodeId !== undefined && rec.nodeId !== spec.nodeId) return false;
  if (spec.nodeIdSet && !spec.nodeIdSet.has(rec.nodeId)) return false;
  if (spec.stateKey !== undefined && proj.rawStateKey[i] !== spec.stateKey) return false;
  return spec.supersedesId === undefined || proj.rawSupersedesId[i] === spec.supersedesId;
}

function matchesScopeAndSession(
  proj: LiveCandidateProjection,
  i: number,
  spec: ProjectionFilterSpec,
): boolean {
  const sess = proj.rawSessionId[i]!;
  if (sess !== "" && sess !== spec.sessionBind) return false;
  if (spec.scopeStr !== undefined && proj.rawScope[i] !== spec.scopeStr) return false;
  return spec.excludeScopeStr === undefined || proj.rawScope[i] !== spec.excludeScopeStr;
}

function matchesProjectionRow(
  proj: LiveCandidateProjection,
  i: number,
  spec: ProjectionFilterSpec,
): boolean {
  return (
    matchesEntityPredicates(proj, i, spec) &&
    matchesScopeAndSession(proj, i, spec) &&
    matchesTimeWindow(proj, i, spec.eventTimeFrom, spec.eventTimeTo)
  );
}

// Freeze once when building the live projection. Scoring borrows these records
// across awaits. Only detached copies may escape as mutable search results.
function freezeProjectedMemory(rec: MemoryRecord): void {
  Object.freeze(rec.scope);
  Object.freeze(rec.evidenceIds);
  Object.freeze(rec.relatedMemoryIds);
  for (const marker of rec.markers) {
    if (marker.attributes) Object.freeze(marker.attributes);
    Object.freeze(marker);
  }
  Object.freeze(rec.markers);
  if (rec.claims) {
    for (const claim of rec.claims) Object.freeze(claim);
    Object.freeze(rec.claims);
  }
  Object.freeze(rec);
}

export function canProjectCandidateQuery(query: Partial<MemoryEntityQuery>): boolean {
  return query.exactText === undefined && !query.consolidatedFrom;
}

function loadFtsRowidMap(db: DatabaseSync, namespace: string): Map<number, string> {
  const ftsRowidToId = new Map<number, string>();
  for (const row of db
    .prepare(
      `SELECT fts_rowid, substr(key, 8) AS id FROM nmg_memory_fts_rows
       WHERE namespace = ? AND key GLOB 'memory:*'`,
    )
    .iterate(namespace) as Iterable<{ fts_rowid: number | bigint; id: string }>) {
    ftsRowidToId.set(Number(row.fts_rowid), String(row.id));
  }
  return ftsRowidToId;
}

function collectRowCjkBigrams(text: string): Set<string> | undefined {
  let seen: Set<string> | undefined;
  for (const match of text.matchAll(CJK_RUN_PATTERN)) {
    const run = match[0];
    if (run.length < 2) continue;
    seen ??= new Set();
    for (let k = 0; k < run.length - 1; k++) seen.add(run.slice(k, k + 2));
  }
  return seen;
}

function buildCjkBigramPostings(
  records: readonly MemoryRecord[],
  normalizedStatements: ReadonlyMap<string, string>,
): CjkBigramPostings {
  const idToProjRow = new Map<string, number>();
  const rawLists = new Map<string, number[]>();
  for (let i = 0; i < records.length; i++) {
    const id = records[i]!.id;
    idToProjRow.set(id, i);
    const grams = collectRowCjkBigrams(normalizedStatements.get(id) ?? "");
    if (!grams) continue;
    for (const gram of grams) {
      const list = rawLists.get(gram);
      if (list) list.push(i);
      else rawLists.set(gram, [i]);
    }
  }
  const postings = new Map<string, Int32Array>();
  for (const [gram, list] of rawLists) postings.set(gram, Int32Array.from(list));
  return { recordCount: records.length, idToProjRow, postings };
}

const DEFAULT_BUDGET_BYTES = 256 * 1024 ** 2;
const BASE_FULL_PROJECTION_ROWS = 100_000;
const BASE_LITE_PROJECTION_ROWS = 500_000;
const BASE_PROJECTION_TEXT_UNITS = 64 * 1024 ** 2;
const MIN_POSITIVE_FULL_ROWS = 1_024;
const MIN_POSITIVE_LITE_ROWS = 4_096;
const MIN_POSITIVE_TEXT_UNITS = 256 * 1024;
const HYDRATE_BATCH = 1024;

export interface CandidateProjectionLimits {
  readonly fullMaxRows: number;
  readonly liteMaxRows: number;
  readonly maxTextUnits: number;
}

export function resolveCandidateProjectionLimits(
  budgetBytes: number = DEFAULT_BUDGET_BYTES,
): CandidateProjectionLimits {
  if (!Number.isFinite(budgetBytes) || budgetBytes <= 0) {
    return { fullMaxRows: 0, liteMaxRows: 0, maxTextUnits: 0 };
  }
  const scale = budgetBytes / DEFAULT_BUDGET_BYTES;
  return {
    fullMaxRows: Math.max(MIN_POSITIVE_FULL_ROWS, Math.floor(BASE_FULL_PROJECTION_ROWS * scale)),
    liteMaxRows: Math.max(MIN_POSITIVE_LITE_ROWS, Math.floor(BASE_LITE_PROJECTION_ROWS * scale)),
    maxTextUnits: Math.max(MIN_POSITIVE_TEXT_UNITS, Math.floor(BASE_PROJECTION_TEXT_UNITS * scale)),
  };
}

function textUnits(row: Record<string, unknown>): number {
  return String(row.statement).length + String(row.ext_json).length;
}
export function fitsSnapshot(
  rows: readonly Record<string, unknown>[],
  limits: CandidateProjectionLimits = resolveCandidateProjectionLimits(),
): boolean {
  if (rows.length > limits.fullMaxRows) return false;
  let remaining = limits.maxTextUnits;
  for (const row of rows) {
    remaining -= textUnits(row);
    if (remaining < 0) return false;
  }
  return true;
}

/**
 * Build a TAO-style lite resident projection for oversized namespaces
 * (100k < N <= 500k, statement text <= 64 MiB). Records hold only ranking
 * scalars and share empty containers; winning IDs are hydrated late via
 * hydrateMemoriesByIds.
 */
function buildProjectionColumnArrays(
  records: readonly MemoryRecord[],
  turns: ReturnType<typeof readSourceTurnMetadata>,
  normalizedStatements: ReadonlyMap<string, string>,
) {
  const n = records.length;
  const turnSessionIds = new Array<string | null>(n);
  const turnOrdinals = new Int32Array(n).fill(-1);
  const normalizedStatementList = new Array<string>(n);
  for (let i = 0; i < n; i++) {
    const rec = records[i]!;
    const meta = turns.get(rec.evidenceId);
    turnSessionIds[i] = meta?.sessionId ?? null;
    if (meta?.ordinal !== null && meta?.ordinal !== undefined) {
      turnOrdinals[i] = meta.ordinal;
    }
    normalizedStatementList[i] = normalizedStatements.get(rec.id) ?? rec.statement;
  }
  return { turnSessionIds, turnOrdinals, normalizedStatementList };
}

export function buildLiteCandidateProjection(
  db: DatabaseSync,
  namespace: string,
  revision: number,
  version: number,
  changes: number,
  limits: CandidateProjectionLimits = resolveCandidateProjectionLimits(),
): LiveCandidateProjection | undefined {
  if (limits.liteMaxRows <= 0 || limits.maxTextUnits <= 0) return undefined;
  if (
    db
      .prepare(
        `SELECT 1 FROM nmg_memories m WHERE m.namespace = ? AND ${INDEXABLE_MEMORY}
    LIMIT 1 OFFSET ?`,
      )
      .get(namespace, limits.liteMaxRows)
  )
    return undefined;
  const lite = readLiteProjectionRows(db, namespace, limits.maxTextUnits);
  if (!lite) return undefined;
  const normalizedStatements = new Map<string, string>();
  for (const rec of lite.records) {
    Object.freeze(rec);
    const norm = normalize(rec.statement);
    normalizedStatements.set(rec.id, norm === rec.statement ? rec.statement : norm);
  }
  const isCanonicalEventTime = Uint8Array.from(lite.rawEventTime, (et) =>
    Number(et !== null && isCanonicalTimestamp(et)),
  );
  const ftsRowidToId = loadFtsRowidMap(db, namespace);
  const cjkPostings = buildCjkBigramPostings(lite.records, normalizedStatements);
  const colArrays = buildProjectionColumnArrays(lite.records, lite.turns, normalizedStatements);
  let estimatedBytes =
    lite.records.length * 512 + lite.textUnits * 4 + lite.ids.length * 8 + lite.records.length * 12;
  for (const list of cjkPostings.postings.values()) estimatedBytes += list.byteLength + 128;
  return {
    lite: true,
    estimatedBytes,
    db,
    version,
    changes,
    revision,
    records: lite.records,
    ids: Object.freeze(lite.ids),
    rawEventTime: lite.rawEventTime,
    isCanonicalEventTime,
    rawSessionId: lite.rawSessionId,
    rawScope: lite.rawScope,
    rawStateKey: lite.rawStateKey,
    rawSupersedesId: lite.rawSupersedesId,
    turns: lite.turns,
    ...colArrays,
    ftsRowidToId,
    normalizedStatements,
    cjkPostings,
  };
}

export function buildLiveCandidateProjection(
  db: DatabaseSync,
  namespace: string,
  revision: number,
  version: number,
  changes: number,
  loadTurns: (ids: string[]) => ReturnType<typeof readSourceTurnMetadata>,
  allowLite = true,
  limits: CandidateProjectionLimits = resolveCandidateProjectionLimits(),
): LiveCandidateProjection | undefined {
  if (limits.fullMaxRows <= 0 || limits.maxTextUnits <= 0) {
    return allowLite
      ? buildLiteCandidateProjection(db, namespace, revision, version, changes, limits)
      : undefined;
  }
  // For oversized namespaces, skip full record materialization and build the lite projection directly.
  if (
    db
      .prepare(
        `SELECT 1 FROM nmg_memories m WHERE m.namespace = ? AND ${INDEXABLE_MEMORY}
    LIMIT 1 OFFSET ?`,
      )
      .get(namespace, limits.fullMaxRows)
  ) {
    return allowLite
      ? buildLiteCandidateProjection(db, namespace, revision, version, changes, limits)
      : undefined;
  }
  // Keep only hydrated records and filter columns. The raw SQL rows and
  // evidence buckets for each batch can die before reading the next batch.
  const records: MemoryRecord[] = [];
  const normalizedStatements = new Map<string, string>();
  const ids: string[] = [];
  const rawEventTime: (string | null)[] = [];
  const rawSessionId: string[] = [];
  const rawScope: string[] = [];
  const rawStateKey: (string | null)[] = [];
  const rawSupersedesId: (string | null)[] = [];
  let estimatedBytes = 0;
  let remaining = limits.maxTextUnits;
  const rows: Record<string, unknown>[] = [];
  function flush() {
    const batch = hydrateMemoriesFromRows(db, namespace, rows).memories;
    estimatedBytes += estimateCandidateBytes(rows);
    for (const [i, rec] of batch.entries()) {
      const row = rows[i]!;
      freezeProjectedMemory(rec);
      records.push(rec);
      ids.push(rec.id);
      normalizedStatements.set(rec.id, normalize(rec.statement));
      rawEventTime.push(rawStrOrNull(row.event_time));
      rawSessionId.push(String(row.session_id ?? ""));
      rawScope.push(String(row.scope));
      rawStateKey.push(rawStrOrNull(row.state_key));
      rawSupersedesId.push(rawStrOrNull(row.supersedes_id));
    }
    rows.length = 0;
  }
  const stmt = db.prepare(`SELECT ${MEMORY_SELECT_COLUMNS} FROM nmg_memories m
       WHERE m.namespace = ? AND ${INDEXABLE_MEMORY} ORDER BY m.id`);
  for (const row of stmt.iterate(namespace)) {
    remaining -= textUnits(row);
    if (remaining < 0) {
      return allowLite
        ? buildLiteCandidateProjection(db, namespace, revision, version, changes, limits)
        : undefined;
    }
    rows.push(row);
    if (rows.length === HYDRATE_BATCH) flush();
  }
  if (rows.length) flush();
  const isCanonicalEventTime = Uint8Array.from(rawEventTime, (et) =>
    Number(et !== null && isCanonicalTimestamp(et)),
  );
  const turns = loadTurns(records.map((r) => r.evidenceId));
  const ftsRowidToId = loadFtsRowidMap(db, namespace);
  const cjkPostings = buildCjkBigramPostings(records, normalizedStatements);
  const colArrays = buildProjectionColumnArrays(records, turns, normalizedStatements);
  // IDs share the record strings. Charge the resident array of references.
  estimatedBytes += ids.length * 8 + records.length * 12;
  for (const list of cjkPostings.postings.values()) estimatedBytes += list.byteLength + 128;
  return {
    estimatedBytes,
    db,
    version,
    changes,
    revision,
    records,
    ids: Object.freeze(ids),
    rawEventTime,
    isCanonicalEventTime,
    rawSessionId,
    rawScope,
    rawStateKey,
    rawSupersedesId,
    turns,
    ...colArrays,
    ftsRowidToId,
    normalizedStatements,
    cjkPostings,
  };
}

export function filterLiveCandidateProjection(
  proj: LiveCandidateProjection,
  query: Partial<MemoryEntityQuery>,
  offset = 0,
  limit = Infinity,
): MemoryRecord[] {
  const spec = buildFilterSpec(query);
  const out: MemoryRecord[] = [];
  for (let i = 0; i < proj.records.length && out.length < limit; i++) {
    if (!matchesProjectionRow(proj, i, spec)) continue;
    if (offset > 0) {
      offset--;
      continue;
    }
    out.push(proj.records[i]!);
  }
  return out;
}

function gatherSparseProjectionRows(
  proj: LiveCandidateProjection,
  idToProjRow: ReadonlyMap<string, number>,
  wanted: ReadonlySet<string>,
  spec: ProjectionFilterSpec,
  borrowFrozen: boolean,
): MemoryRecord[] | undefined {
  const { records } = proj;
  const rows = new Uint32Array(wanted.size);
  let count = 0;
  for (const id of wanted) {
    const row = idToProjRow.get(id);
    if (row === undefined) continue;
    if (row < 0 || row >= records.length || records[row]!.id !== id) return undefined;
    if (matchesProjectionRow(proj, row, spec)) rows[count++] = row;
  }
  const matched = rows.subarray(0, count);
  if (count > 1) matched.sort();
  const picked: MemoryRecord[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const rec = records[matched[i]!]!;
    picked[i] = borrowFrozen ? rec : structuredClone(rec);
  }
  return picked;
}

function scanFilteredProjectionRows(
  proj: LiveCandidateProjection,
  wanted: ReadonlySet<string>,
  spec: ProjectionFilterSpec,
  borrowFrozen: boolean,
): MemoryRecord[] {
  const { records } = proj;
  const picked: MemoryRecord[] = [];
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!;
    if (!wanted.has(rec.id) || !matchesProjectionRow(proj, i, spec)) continue;
    picked.push(borrowFrozen ? rec : structuredClone(rec));
  }
  return picked;
}

/** Pick wanted rows matching `query` in physical projection order without intermediate arrays. */
export function pickLiveCandidateProjection(
  proj: LiveCandidateProjection,
  query: Partial<MemoryEntityQuery>,
  wantedIds: readonly string[],
  borrowFrozen: boolean,
): MemoryRecord[] {
  if (wantedIds.length === 0) return [];
  const spec = buildFilterSpec(query);
  const wanted = new Set(wantedIds);
  const idToProjRow = proj.cjkPostings?.idToProjRow;
  if (idToProjRow && wanted.size <= proj.records.length / 4) {
    const gathered = gatherSparseProjectionRows(proj, idToProjRow, wanted, spec, borrowFrozen);
    if (gathered) return gathered;
  }
  return scanFilteredProjectionRows(proj, wanted, spec, borrowFrozen);
}
