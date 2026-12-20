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

export function buildLiveCandidateProjection(
  db: DatabaseSync,
  namespace: string,
  revision: number,
  version: number,
  changes: number,
  loadTurns: (ids: string[]) => ReturnType<typeof readSourceTurnMetadata>,
  fitsRows: (rows: readonly Record<string, unknown>[]) => boolean,
): LiveCandidateProjection | undefined {
  const rows = db
    .prepare(
      `SELECT ${MEMORY_SELECT_COLUMNS} FROM nmg_memories m
       WHERE m.namespace = ? AND ${INDEXABLE_MEMORY} ORDER BY m.id`,
    )
    .all(namespace) as Record<string, unknown>[];
  if (!fitsRows(rows)) return undefined;
  const records = hydrateMemoriesFromRows(db, namespace, rows).memories;
  const turns = loadTurns(records.map((r) => r.evidenceId));
  const ftsRowidToId = loadFtsRowidMap(db, namespace);
  const normalizedStatements = new Map<string, string>();
  const ids = new Array<string>(records.length);
  const rawEventTime = new Array<string | null>(rows.length);
  const isCanonicalEventTime = new Uint8Array(rows.length);
  const rawSessionId = new Array<string>(rows.length);
  const rawScope = new Array<string>(rows.length);
  const rawStateKey = new Array<string | null>(rows.length);
  const rawSupersedesId = new Array<string | null>(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const rec = records[i]!;
    ids[i] = rec.id;
    freezeProjectedMemory(rec);
    normalizedStatements.set(rec.id, normalize(rec.statement));
    const et = rawStrOrNull(row.event_time);
    rawEventTime[i] = et;
    if (et !== null && isCanonicalTimestamp(et)) isCanonicalEventTime[i] = 1;
    rawSessionId[i] = String(row.session_id ?? "");
    rawScope[i] = String(row.scope);
    rawStateKey[i] = rawStrOrNull(row.state_key);
    rawSupersedesId[i] = rawStrOrNull(row.supersedes_id);
  }
  const cjkPostings = buildCjkBigramPostings(records, normalizedStatements);
  // IDs share the record strings. Charge the resident array of references.
  let estimatedBytes = estimateCandidateBytes(rows) + ids.length * 8;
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
