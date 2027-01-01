import type { DatabaseSync } from "node:sqlite";
import { CANONICAL_EVENT_TIME_GLOB } from "../../engine/event-time.ts";
import { normalizeStatement } from "../../engine/memory-normalization.ts";
import { serializeScope } from "../../engine/scope.ts";
import { ftsExpression, surfaceTrigramExpression } from "../../engine/operators/search-ranking.ts";
import { fallbackLexicalMemoryScores } from "./sqlite-lexical-fallback.ts";
import { USER_PROFILE_SCOPE, userProfileMatch } from "../../engine/user-profile.ts";
import type {
  ClaimOutcomeEvent,
  HistoryRecord,
  HistoryRole,
  MemoryActor,
  MemoryClaim,
  MemoryMarker,
  MemoryNode,
  MemoryNodeKind,
  MemoryRecord,
  MemoryRelationRecord,
  MemoryScope,
  MemorySearchResult,
  MemoryStatus,
  MemoryStorageState,
  MemoryType,
  NodeRelation,
  NodeRelationType,
  TesseraRecord,
  TopologyProposal,
} from "../../engine/types.ts";
import {
  sessionScopedEntity,
  type MemoryCommitReceipt,
  type MemoryEntity,
  type MemoryEntityQuery,
  type MemoryLexicalSearchQuery,
  type MemoryOrderedGetQuery,
  type MemoryRelationalProjectionPage,
  type MemoryRelationalProjectionQuery,
  type MemoryRelationalTopologyPage,
  type MemoryUserProfilePage,
  type MemoryUserProfileQuery,
  type RelationalMemoryNeighbor,
} from "../backend.ts";
import { queryBounds } from "../entity-rows.ts";
import { unboundMemoryNode } from "../../engine/model.ts";
import { INDEXABLE_MEMORY } from "./sqlite-vec-index.ts";

const SURFACE_TRIGRAM_WEIGHT = 0.35;

export const MEMORY_SELECT_COLUMNS = `m.id, m.statement, m.memory_type, m.status, m.storage_state,
  m.resolution, m.residence, m.tier, m.importance, m.confidence, m.polarity, m.extract_method,
  m.truth_status, m.evidence_role, m.write_reason, m.write_source, m.state_key, m.predicate_key,
  m.scope, m.session_id, m.source_session_id, m.has_source_session, m.source_actor, m.node_id,
  m.primary_evidence_id, m.supersedes_id, m.event_time, m.created_at, m.valid_from, m.valid_until,
  m.opened_at, m.promoted_at, m.expires_at, m.access_count, m.last_accessed_at, m.ext_json`;

// Scalar fields consumed during eligibility, fusion, reranking and selection.
// Heavy columns (scope, ext_json, evidence lists, provenance) stay on disk until
// the winning IDs are hydrated via hydrateMemoriesByIds.
const LITE_MEMORY_SELECT_COLUMNS = `m.id, m.node_id, m.primary_evidence_id, m.statement,
  m.state_key, m.event_time, m.source_actor, m.predicate_key, m.valid_from, m.valid_until,
  m.status, m.residence, m.expires_at, m.supersedes_id, m.session_id, m.tier, m.created_at,
  m.storage_state, m.has_source_session, m.source_session_id,
  CASE WHEN instr(m.ext_json, '"relatedMemoryIds"') > 0 THEN m.ext_json ELSE NULL END,
  s.session_id, COALESCE(s.ordinal, s.rowid)`;

const EMPTY_SCOPE: MemoryScope = Object.freeze({});
const EMPTY_MARKERS: MemoryMarker[] = Object.freeze([]) as unknown as MemoryMarker[];
const EMPTY_IDS: string[] = Object.freeze([]) as unknown as string[];

const MAX_CACHED_STATEMENTS = 128;
const statementsByConnection = new WeakMap<
  DatabaseSync,
  Map<string, ReturnType<DatabaseSync["prepare"]>>
>();

export function prepareCached(db: DatabaseSync, sql: string): ReturnType<DatabaseSync["prepare"]> {
  let cache = statementsByConnection.get(db);
  if (!cache) {
    cache = new Map();
    statementsByConnection.set(db, cache);
  }
  const existing = cache.get(sql);
  if (existing) return existing;
  if (cache.size >= MAX_CACHED_STATEMENTS) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  const stmt = db.prepare(sql);
  cache.set(sql, stmt);
  return stmt;
}

export interface SqlFilter {
  readonly sql: string;
  readonly bind: (string | number)[];
}

interface HydrateBuckets {
  evidence: Map<string, string[]>;
  markers: Map<string, MemoryMarker[]>;
  related: Map<string, string[]>;
  relations: MemoryRelationRecord[];
}

function strOrNull(value: unknown): string | null {
  return value ? String(value) : null;
}

function parseExtJson(raw: unknown): Record<string, unknown> {
  const str = typeof raw === "string" ? raw : raw ? String(raw) : "";
  return str ? (JSON.parse(str) as Record<string, unknown>) : {};
}

export function loadHydrateBuckets(
  db: DatabaseSync,
  namespace: string,
  memoryIds: readonly string[],
): HydrateBuckets {
  const evidence = new Map<string, string[]>();
  const markers = new Map<string, MemoryMarker[]>();
  const related = new Map<string, string[]>();
  const relations: MemoryRelationRecord[] = [];
  if (!memoryIds.length) return { evidence, markers, related, relations };
  const idsJson = JSON.stringify(memoryIds);

  for (const row of prepareCached(
    db,
    `SELECT e.memory_id, e.source_id
       FROM json_each(?) wanted
       CROSS JOIN nmg_memory_evidence e ON e.namespace = ? AND e.memory_id = wanted.value
       ORDER BY e.memory_id, e.ordinal, e.source_id`,
  ).all(idsJson, namespace)) {
    const id = String(row.memory_id);
    const list = evidence.get(id) ?? [];
    list.push(String(row.source_id));
    evidence.set(id, list);
  }

  for (const row of prepareCached(
    db,
    `SELECT mk.memory_id, mk.kind, mk.attr_json
       FROM json_each(?) wanted
       CROSS JOIN nmg_memory_markers mk ON mk.namespace = ? AND mk.memory_id = wanted.value
       ORDER BY mk.memory_id, mk.ordinal`,
  ).all(idsJson, namespace)) {
    const id = String(row.memory_id);
    const list = markers.get(id) ?? [];
    const attrStr = String(row.attr_json);
    list.push(
      attrStr
        ? { kind: String(row.kind), attributes: JSON.parse(attrStr) as MemoryMarker["attributes"] }
        : { kind: String(row.kind) },
    );
    markers.set(id, list);
  }

  for (const row of prepareCached(
    db,
    `SELECT r.* FROM json_each(?) w
       CROSS JOIN nmg_memory_relations r INDEXED BY nmg_memory_relations_by_source
         ON r.namespace = ? AND r.source_id = w.value AND r.status = 'consolidated'
       UNION
       SELECT r.* FROM json_each(?) w
       CROSS JOIN nmg_memory_relations r INDEXED BY nmg_memory_relations_by_target
         ON r.namespace = ? AND r.target_id = w.value AND r.status = 'consolidated'
       ORDER BY ordinal, created_at, id`,
  ).all(idsJson, namespace, idsJson, namespace)) {
    const rel = mapMemoryRelationRow(row);
    relations.push(rel);
    if (rel.origin === "related") {
      const list = related.get(rel.sourceId) ?? [];
      list.push(rel.targetId);
      related.set(rel.sourceId, list);
    }
  }
  return { evidence, markers, related, relations };
}

function strOrDefault(value: unknown, fallback: string): string {
  return value ? String(value) : fallback;
}

function applyOptionalHydratedFields(
  record: MemoryRecord,
  row: Record<string, unknown>,
  ext: Record<string, unknown>,
): void {
  const storageState = strOrNull(row.storage_state) as Exclude<
    MemoryStorageState,
    "indexed"
  > | null;
  if (storageState) record.storageState = storageState;
  const hasSourceSession = Number(row.has_source_session ?? 0);
  if (hasSourceSession === 1) record.sourceSessionId = String(row.source_session_id);
  else if (hasSourceSession === 2) record.sourceSessionId = null;
  if ("retentionChangedAt" in ext)
    record.retentionChangedAt = ext.retentionChangedAt as string | null;
  if ("quarantineUntil" in ext) record.quarantineUntil = ext.quarantineUntil as string | null;
}

// Snapshot reuse keeps the SQL inputs private. Each read still parses its own
// scope and extension and gets fresh arrays for all bucket-backed fields.
export function snapshotHydrator(
  db: DatabaseSync,
  namespace: string,
  rows: readonly Record<string, unknown>[],
) {
  const buckets = loadHydrateBuckets(
    db,
    namespace,
    rows.map((row) => String(row.id)),
  );
  return () => rows.map((row) => hydrateMemoryFromRow(row, buckets, true));
}

function hydrateMemoryFromRow(
  row: Record<string, unknown>,
  buckets: HydrateBuckets,
  shared = false,
): MemoryRecord {
  const id = String(row.id);
  const scopeStr = String(row.scope);
  const primaryEvidence = String(row.primary_evidence_id);
  const ext = parseExtJson(row.ext_json);
  const record: MemoryRecord = {
    id,
    nodeId: String(row.node_id),
    evidenceId: primaryEvidence,
    evidenceIds: buckets.evidence.get(id) ?? (primaryEvidence ? [primaryEvidence] : []),
    statement: String(row.statement),
    memoryType: String(row.memory_type) as MemoryType,
    stateKey: strOrNull(row.state_key),
    eventTime: strOrNull(row.event_time),
    sourceActor: String(row.source_actor) as MemoryActor,
    truthStatus: strOrDefault(row.truth_status, "asserted") as MemoryRecord["truthStatus"],
    confidence: row.confidence === null ? null : Number(row.confidence),
    polarity: strOrNull(row.polarity) as MemoryRecord["polarity"],
    predicateKey: strOrNull(row.predicate_key),
    extractMethod: strOrNull(row.extract_method) as MemoryRecord["extractMethod"],
    claims: (ext.claims as MemoryClaim[] | undefined) ?? null,
    markers: buckets.markers.get(id) ?? [],
    scope: (scopeStr === "{}" ? {} : JSON.parse(scopeStr)) as MemoryScope,
    validFrom: strOrNull(row.valid_from),
    validUntil: strOrNull(row.valid_until),
    status: String(row.status) as MemoryStatus,
    resolution: String(row.resolution) as MemoryRecord["resolution"],
    openedAt: strOrNull(row.opened_at),
    relatedMemoryIds:
      (ext.relatedMemoryIds as string[] | undefined) ?? buckets.related.get(id) ?? [],
    residence: String(row.residence) as MemoryRecord["residence"],
    promotedAt: strOrNull(row.promoted_at),
    expiresAt: strOrNull(row.expires_at),
    evidenceRole: strOrDefault(row.evidence_role, "support") as MemoryRecord["evidenceRole"],
    supersedesId: strOrNull(row.supersedes_id),
    sessionId: strOrNull(row.session_id),
    tier: Number(row.tier) as MemoryRecord["tier"],
    importance: Number(row.importance),
    accessCount: Number(row.access_count),
    lastAccessedAt: strOrNull(row.last_accessed_at),
    writeReason: strOrDefault(row.write_reason, ""),
    writeSource: strOrDefault(row.write_source, "agent") as MemoryRecord["writeSource"],
    createdAt: String(row.created_at),
  };
  if (shared) {
    record.evidenceIds = record.evidenceIds.slice();
    record.relatedMemoryIds = record.relatedMemoryIds.slice();
    if (record.markers.length) record.markers = structuredClone(record.markers);
  }
  applyOptionalHydratedFields(record, row, ext);
  return record;
}

export function hydrateMemoriesFromRows(
  db: DatabaseSync,
  namespace: string,
  rows: readonly Record<string, unknown>[],
): { memories: MemoryRecord[]; relations: MemoryRelationRecord[] } {
  if (!rows.length) return { memories: [], relations: [] };
  const buckets = loadHydrateBuckets(
    db,
    namespace,
    rows.map((row) => String(row.id)),
  );
  return {
    memories: rows.map((row) => hydrateMemoryFromRow(row, buckets)),
    relations: buckets.relations,
  };
}

function loadNamespaceMarkers(
  db: DatabaseSync,
  namespace: string,
): Map<string, MemoryMarker[]> | undefined {
  let markers: Map<string, MemoryMarker[]> | undefined;
  const stmt = db.prepare(
    `SELECT memory_id, kind, attr_json FROM nmg_memory_markers
     WHERE namespace = ? ORDER BY memory_id, ordinal`,
  );
  stmt.setReturnArrays(true);
  for (const row of stmt.iterate(namespace)) {
    const id = String(row[0]);
    const attrStr = String(row[2]);
    const marker: MemoryMarker = attrStr
      ? { kind: String(row[1]), attributes: JSON.parse(attrStr) as MemoryMarker["attributes"] }
      : { kind: String(row[1]) };
    if (!markers) markers = new Map();
    const list = markers.get(id);
    if (list) list.push(marker);
    else markers.set(id, [marker]);
  }
  return markers;
}

function loadNamespaceRelated(
  db: DatabaseSync,
  namespace: string,
): Map<string, string[]> | undefined {
  let related: Map<string, string[]> | undefined;
  const stmt = db.prepare(
    `SELECT source_id, target_id FROM nmg_memory_relations
     WHERE namespace = ? AND status = 'consolidated' AND origin = 'related'
     ORDER BY ordinal, created_at, id`,
  );
  stmt.setReturnArrays(true);
  for (const row of stmt.iterate(namespace)) {
    const src = String(row[0]);
    const dst = String(row[1]);
    if (!related) related = new Map();
    const list = related.get(src);
    if (list) list.push(dst);
    else related.set(src, [dst]);
  }
  return related;
}

function liteStrOrNull(value: unknown): string | null {
  return value === null || value === undefined || value === "" ? null : String(value);
}

function buildLiteMemoryRecord(
  row: readonly unknown[],
  markers: Map<string, MemoryMarker[]> | undefined,
  related: Map<string, string[]> | undefined,
): MemoryRecord {
  const id = String(row[0]);
  const primaryEvidence = String(row[2]);
  const extRaw = row[20];
  const extRelated =
    extRaw !== null && extRaw !== undefined
      ? ((JSON.parse(String(extRaw)) as Record<string, unknown>).relatedMemoryIds as
          string[] | undefined)
      : undefined;
  const record: MemoryRecord = {
    id,
    nodeId: String(row[1]),
    evidenceId: primaryEvidence,
    evidenceIds: primaryEvidence ? [primaryEvidence] : EMPTY_IDS,
    statement: String(row[3]),
    memoryType: "fact",
    stateKey: liteStrOrNull(row[4]),
    eventTime: liteStrOrNull(row[5]),
    sourceActor: String(row[6]) as MemoryActor,
    truthStatus: "asserted",
    confidence: null,
    polarity: null,
    predicateKey: liteStrOrNull(row[7]),
    extractMethod: null,
    claims: null,
    markers: markers?.get(id) ?? EMPTY_MARKERS,
    scope: EMPTY_SCOPE,
    validFrom: liteStrOrNull(row[8]),
    validUntil: liteStrOrNull(row[9]),
    status: String(row[10]) as MemoryStatus,
    resolution: "resolved",
    openedAt: null,
    relatedMemoryIds: extRelated ?? related?.get(id) ?? EMPTY_IDS,
    residence: String(row[11]) as MemoryRecord["residence"],
    promotedAt: null,
    expiresAt: liteStrOrNull(row[12]),
    evidenceRole: "support",
    supersedesId: liteStrOrNull(row[13]),
    sessionId: liteStrOrNull(row[14]),
    tier: Number(row[15]) as MemoryRecord["tier"],
    importance: 0,
    accessCount: 0,
    lastAccessedAt: null,
    writeReason: "",
    writeSource: "agent",
    createdAt: String(row[16]),
  };
  const storageState = row[17];
  if (storageState)
    record.storageState = String(storageState) as Exclude<MemoryStorageState, "indexed">;
  const hasSourceSession = Number(row[18] ?? 0);
  if (hasSourceSession === 1) record.sourceSessionId = String(row[19]);
  else if (hasSourceSession === 2) record.sourceSessionId = null;
  return record;
}

/**
 * Stream lean ranking-only MemoryRecord shells and turn metadata without
 * reading ext_json/scope/evidence lists or building json_each joins.
 * Winning IDs must be hydrated via hydrateMemoriesByIds before returning.
 */
export function readLiteHybridCandidates(
  db: DatabaseSync,
  namespace: string,
  filter: SqlFilter,
): {
  memories: MemoryRecord[];
  turns: Map<string, { sessionId: string | null; ordinal: number | null }>;
} {
  const markers = loadNamespaceMarkers(db, namespace);
  const related = loadNamespaceRelated(db, namespace);
  const memories: MemoryRecord[] = [];
  const turns = new Map<string, { sessionId: string | null; ordinal: number | null }>();
  const stmt = db.prepare(
    `SELECT ${LITE_MEMORY_SELECT_COLUMNS}
     FROM nmg_memories m
     LEFT JOIN nmg_sources s ON s.namespace = m.namespace AND s.id = m.primary_evidence_id
     WHERE ${filter.sql} AND ${INDEXABLE_MEMORY}
     ORDER BY m.id`,
  );
  stmt.setReturnArrays(true);
  for (const row of stmt.iterate(...filter.bind)) {
    const arr = row as unknown as readonly unknown[];
    const record = buildLiteMemoryRecord(arr, markers, related);
    memories.push(record);
    const srcSession = arr[21];
    const srcOrdinal = arr[22];
    if (record.evidenceId && (srcSession !== null || srcOrdinal !== null)) {
      turns.set(record.evidenceId, {
        sessionId: srcSession ? String(srcSession) : null,
        ordinal: typeof srcOrdinal === "number" && Number.isFinite(srcOrdinal) ? srcOrdinal : null,
      });
    }
  }
  return { memories, turns };
}

/**
 * Stream lean ranking-only rows plus raw filter columns (no JSON.parse of scope/ext)
 * for a namespace-wide TAO lite resident projection. Returns undefined if statement
 * text exceeds maxText.
 */
export function readLiteProjectionRows(
  db: DatabaseSync,
  namespace: string,
  maxText: number,
):
  | {
      records: MemoryRecord[];
      ids: string[];
      rawEventTime: (string | null)[];
      rawSessionId: string[];
      rawScope: string[];
      rawStateKey: (string | null)[];
      rawSupersedesId: (string | null)[];
      turns: Map<string, { sessionId: string | null; ordinal: number | null }>;
      textUnits: number;
    }
  | undefined {
  const markers = loadNamespaceMarkers(db, namespace);
  const related = loadNamespaceRelated(db, namespace);
  const records: MemoryRecord[] = [];
  const ids: string[] = [];
  const rawEventTime: (string | null)[] = [];
  const rawSessionId: string[] = [];
  const rawScope: string[] = [];
  const rawStateKey: (string | null)[] = [];
  const rawSupersedesId: (string | null)[] = [];
  const turns = new Map<string, { sessionId: string | null; ordinal: number | null }>();
  let remaining = maxText;
  let textUnits = 0;
  const stmt = db.prepare(
    `SELECT ${LITE_MEMORY_SELECT_COLUMNS}, m.scope
     FROM nmg_memories m
     LEFT JOIN nmg_sources s ON s.namespace = m.namespace AND s.id = m.primary_evidence_id
     WHERE m.namespace = ? AND ${INDEXABLE_MEMORY}
     ORDER BY m.id`,
  );
  stmt.setReturnArrays(true);
  for (const row of stmt.iterate(namespace)) {
    const arr = row as unknown as readonly unknown[];
    const stmtLen = String(arr[3]).length;
    remaining -= stmtLen;
    if (remaining < 0) return undefined;
    textUnits += stmtLen;
    const record = buildLiteMemoryRecord(arr, markers, related);
    records.push(record);
    ids.push(record.id);
    rawEventTime.push(record.eventTime);
    rawSessionId.push(record.sessionId ?? "");
    rawScope.push(String(arr[23] ?? "{}"));
    rawStateKey.push(record.stateKey);
    rawSupersedesId.push(record.supersedesId);
    const srcSession = arr[21];
    const srcOrdinal = arr[22];
    if (record.evidenceId && (srcSession !== null || srcOrdinal !== null)) {
      turns.set(record.evidenceId, {
        sessionId: srcSession ? String(srcSession) : null,
        ordinal: typeof srcOrdinal === "number" && Number.isFinite(srcOrdinal) ? srcOrdinal : null,
      });
    }
  }
  return {
    records,
    ids,
    rawEventTime,
    rawSessionId,
    rawScope,
    rawStateKey,
    rawSupersedesId,
    turns,
    textUnits,
  };
}

/** Hydrate full MemoryRecords (all columns, scope, markers, evidence lists) for selected IDs. */
export function hydrateMemoriesByIds(
  db: DatabaseSync,
  namespace: string,
  ids: readonly string[],
): MemoryRecord[] {
  if (!ids.length) return [];
  const out: MemoryRecord[] = [];
  for (let offset = 0; offset < ids.length; offset += 512) {
    const chunk = ids.slice(offset, offset + 512);
    const clauses = ["m.namespace = ?"];
    const bind: (string | number)[] = [namespace];
    appendIdListFilter(clauses, bind, "m.id", chunk, "entity IDs");
    const rows = db
      .prepare(`SELECT ${MEMORY_SELECT_COLUMNS} FROM nmg_memories m WHERE ${clauses.join(" AND ")}`)
      .all(...bind);
    out.push(...hydrateMemoriesFromRows(db, namespace, rows).memories);
  }
  return out;
}

function appendIdListFilter(
  clauses: string[],
  bind: (string | number)[],
  column: string,
  ids: readonly string[],
  label: string,
): void {
  if (ids.length > 512) throw new Error(`At most 512 ${label} per read`);
  if (!ids.length) {
    clauses.push("1 = 0");
    return;
  }
  if (ids.length === 1) {
    clauses.push(`${column} = ?`);
    bind.push(ids[0]!);
    return;
  }
  clauses.push(`${column} IN (${ids.map(() => "?").join(",")})`);
  bind.push(...ids);
}

/** Build a parameterized relational SQL WHERE predicate for `nmg_memories` queries. */
export function buildMemoryQueryFilter(
  namespace: string,
  query: Partial<MemoryEntityQuery>,
  alias = "m",
): SqlFilter & { metadataOnly: boolean } {
  const p = alias ? `${alias}.` : "";
  const clauses = [`${p}namespace = ?`];
  const bind: (string | number)[] = [namespace];
  if (query.ids) appendIdListFilter(clauses, bind, `${p}id`, query.ids, "entity IDs");
  if (query.nodeId !== undefined) {
    clauses.push(`${p}node_id = ?`);
    bind.push(query.nodeId);
  }
  if (query.nodeIds) appendIdListFilter(clauses, bind, `${p}node_id`, query.nodeIds, "node IDs");
  if (query.exactText !== undefined) {
    clauses.push(`${p}normalized_name = ?`);
    bind.push(normalizeStatement(query.exactText));
  }
  if (query.stateKey !== undefined) {
    clauses.push(`${p}state_key = ?`);
    bind.push(query.stateKey);
  }
  appendMemoryExtraClauses(clauses, bind, query, p);
  const metadataOnly = clauses.length === 1;
  appendScopeClauses(clauses, bind, query, p);
  return {
    sql: `${clauses.join(" AND ")} AND (${p}session_id = '' OR ${p}session_id = ?)`,
    bind: [...bind, query.sessionId ?? ""],
    metadataOnly,
  };
}

function appendScopeClauses(
  clauses: string[],
  bind: (string | number)[],
  query: Pick<MemoryEntityQuery, "scope" | "excludeScope">,
  prefix: string,
): void {
  if (query.scope !== undefined) {
    clauses.push(`${prefix}scope = ?`);
    bind.push(serializeScope(query.scope));
  }
  if (query.excludeScope !== undefined) {
    clauses.push(`${prefix}scope <> ?`);
    bind.push(serializeScope(query.excludeScope));
  }
}

export function buildVecMetadataFilter(namespace: string, query: MemoryEntityQuery): SqlFilter {
  const clauses = ["namespace = ?"];
  const bind = [namespace];
  if (query.sessionId) {
    clauses.push("session_id IN ('', ?)");
    bind.push(query.sessionId);
  } else {
    clauses.push("session_id = ''");
  }
  appendScopeClauses(clauses, bind, query, "");
  return { sql: clauses.join(" AND "), bind };
}

function appendMemoryExtraClauses(
  clauses: string[],
  bind: (string | number)[],
  query: Omit<MemoryEntityQuery, "kind">,
  p: string,
): void {
  if (query.supersedesId) {
    clauses.push(`${p}supersedes_id = ?`);
    bind.push(query.supersedesId);
  }
  if (query.consolidatedFrom) {
    clauses.push(
      `EXISTS (
        SELECT 1 FROM nmg_memory_markers mk INDEXED BY nmg_memory_markers_by_kind_val
        WHERE mk.namespace = ${p}namespace AND mk.kind = 'consolidated_from_stg'
          AND mk.marker_value = ? AND mk.memory_id = ${p}id
      )`,
    );
    bind.push(query.consolidatedFrom);
  }
  if (query.eventTimeFrom) {
    clauses.push(`${p}event_time >= ?`);
    bind.push(query.eventTimeFrom);
  }
  if (query.eventTimeTo) {
    clauses.push(`${p}event_time <= ?`);
    bind.push(query.eventTimeTo);
  }
  if (query.eventTimeFrom || query.eventTimeTo) {
    clauses.push(`${p}event_time GLOB ?`);
    bind.push(CANONICAL_EVENT_TIME_GLOB);
  }
}

function buildRelationalWhere(
  namespace: string,
  query: MemoryRelationalProjectionQuery,
): SqlFilter {
  const base = buildMemoryQueryFilter(
    namespace,
    {
      scope: query.scope,
      excludeScope: query.excludeScope,
      nodeId: query.nodeId,
      nodeIds: query.nodeIds,
      stateKey: query.stateKey,
      sessionId: query.sessionId,
      eventTimeFrom: query.eventTimeFrom,
      eventTimeTo: query.eventTimeTo,
    },
    "m",
  );
  const clauses = [base.sql];
  const bind = [...base.bind];
  if (query.memoryType !== undefined) {
    clauses.push("m.memory_type = ?");
    bind.push(query.memoryType);
  }
  if (query.memoryTypes?.length) {
    clauses.push(`m.memory_type IN (${query.memoryTypes.map(() => "?").join(",")})`);
    bind.push(...query.memoryTypes);
  }
  if (query.sourceActor !== undefined) {
    clauses.push("m.source_actor = ?");
    bind.push(query.sourceActor);
  }
  if (query.sourceSessionId !== undefined) {
    clauses.push(
      `(m.source_session_id = ? OR m.session_id = ? OR EXISTS (
        SELECT 1 FROM nmg_memory_markers mk
        WHERE mk.namespace=m.namespace AND mk.memory_id=m.id AND mk.kind='aml_session' AND mk.marker_value=?
      ))`,
    );
    bind.push(query.sourceSessionId, query.sourceSessionId, query.sourceSessionId);
  }
  if (query.evidenceId) {
    clauses.push(
      `EXISTS (SELECT 1 FROM nmg_memory_evidence e WHERE e.namespace=m.namespace AND e.source_id=? AND e.memory_id=m.id)`,
    );
    bind.push(query.evidenceId);
  }
  if (query.relationTypes?.length) {
    const placeholders = query.relationTypes.map(() => "?").join(",");
    clauses.push(
      `EXISTS (
        SELECT 1 FROM nmg_memory_relations r
        WHERE r.namespace=m.namespace AND r.status='consolidated'
          AND r.relation_type IN (${placeholders})
          AND (r.source_id=m.id OR r.target_id=m.id)
      )`,
    );
    bind.push(...query.relationTypes);
  }
  appendProjectionVisibility(clauses, bind, query);
  return { sql: clauses.join(" AND "), bind };
}

function canonicalUtcInstant(raw: string): string | null {
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function utcTimestampColumnSql(column: string): string {
  return `CASE WHEN ${column} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z' THEN ${column} ELSE strftime('%Y-%m-%dT%H:%M:%fZ', ${column}) END`;
}

function appendTimestampBound(
  clauses: string[],
  bind: (string | number)[],
  column: string,
  op: ">" | "<=",
  nowUtc: string | null,
): void {
  if (!nowUtc) {
    clauses.push(`${column} = ''`);
    return;
  }
  clauses.push(`(${column} = '' OR ${utcTimestampColumnSql(column)} ${op} ?)`);
  bind.push(nowUtc);
}

function appendVisibilityClauses(
  clauses: string[],
  bind: (string | number)[],
  options: {
    readonly maxTier?: number;
    readonly includeRetained?: boolean;
    readonly includeHistorical?: boolean;
    readonly statuses?: readonly MemoryStatus[];
    readonly now: string;
  },
): void {
  if (options.maxTier !== undefined && options.maxTier < 3) {
    clauses.push("m.tier <= ?");
    bind.push(options.maxTier);
  }
  if (!options.includeRetained) clauses.push("m.storage_state = ''");
  clauses.push("m.has_forget = 0");
  const nowUtc = canonicalUtcInstant(options.now);
  appendTimestampBound(clauses, bind, "m.expires_at", ">", nowUtc);
  if (options.statuses?.length) {
    clauses.push(`m.status IN (${options.statuses.map(() => "?").join(",")})`);
    bind.push(...options.statuses);
    return;
  }
  if (options.includeHistorical) {
    clauses.push("m.status <> 'deleted'");
    return;
  }
  clauses.push("m.status = 'active'");
  appendTimestampBound(clauses, bind, "m.valid_from", "<=", nowUtc);
  appendTimestampBound(clauses, bind, "m.valid_until", ">", nowUtc);
}

function appendProjectionVisibility(
  clauses: string[],
  bind: (string | number)[],
  query: MemoryRelationalProjectionQuery,
): void {
  appendVisibilityClauses(clauses, bind, {
    maxTier: query.maxTier,
    includeHistorical: query.includeHistorical,
    statuses: query.statuses,
    now: query.now,
  });
}

function buildTextFilterClause(namespace: string, text: string | undefined): SqlFilter | null {
  if (!text?.trim()) return null;
  const lexical = ftsExpression(text);
  const surface = surfaceTrigramExpression(text);
  if (!lexical && !surface) return { sql: "1 = 0", bind: [] };
  if (lexical && surface) {
    return {
      sql: `EXISTS (
        SELECT 1 FROM nmg_memory_fts_rows r
        WHERE r.namespace = ? AND r.key = 'memory:' || m.id AND (
          r.fts_rowid IN (SELECT rowid FROM nmg_memory_fts WHERE nmg_memory_fts MATCH ?)
          OR r.fts_rowid IN (SELECT rowid FROM nmg_memory_surface_fts WHERE nmg_memory_surface_fts MATCH ?)
        )
      )`,
      bind: [namespace, lexical, surface],
    };
  }
  const table = lexical ? "nmg_memory_fts" : "nmg_memory_surface_fts";
  return {
    sql: `EXISTS (
      SELECT 1 FROM nmg_memory_fts_rows r
      WHERE r.namespace = ? AND r.key = 'memory:' || m.id
        AND r.fts_rowid IN (SELECT rowid FROM ${table} WHERE ${table} MATCH ?)
    )`,
    bind: [namespace, lexical || surface],
  };
}

/** Indexed relational memory projection with pagination and zero entity-table dependency. */
export function projectRelationalMemories(
  db: DatabaseSync,
  namespace: string,
  query: MemoryRelationalProjectionQuery,
): MemoryRelationalProjectionPage {
  const filter = buildRelationalWhere(namespace, query);
  const textFilter = buildTextFilterClause(namespace, query.text);
  const where = textFilter ? `${filter.sql} AND ${textFilter.sql}` : filter.sql;
  const bind = textFilter ? [...filter.bind, ...textFilter.bind] : filter.bind;

  const orderBy =
    query.eventTimeFrom || query.eventTimeTo
      ? "m.event_time DESC, m.id ASC"
      : "m.sort_time DESC, m.id ASC";
  const rawRows = db
    .prepare(
      `SELECT ${MEMORY_SELECT_COLUMNS}
       FROM nmg_memories m
       WHERE ${where}
       ORDER BY ${orderBy}
       LIMIT ? OFFSET ?`,
    )
    .all(...bind, query.limit + 1, query.offset) as Array<Record<string, unknown>>;

  const hasMore = rawRows.length > query.limit;
  const pageRows = hasMore ? rawRows.slice(0, query.limit) : rawRows;
  if (!pageRows.length) return { memories: [], relations: [], hasMore: false };

  const { memories, relations } = hydrateMemoriesFromRows(db, namespace, pageRows);
  return { memories, relations, hasMore };
}

function loadNodesByIds(
  db: DatabaseSync,
  namespace: string,
  memories: readonly MemoryRecord[],
): Map<string, MemoryNode> {
  const nodeIds = [...new Set(memories.map((m) => m.nodeId).filter(Boolean))];
  const nodesById = new Map<string, MemoryNode>();
  if (!nodeIds.length) return nodesById;
  const rows = db
    .prepare(
      `SELECT n.* FROM json_each(?) w
       CROSS JOIN nmg_nodes n ON n.namespace = ? AND n.id = w.value`,
    )
    .all(JSON.stringify(nodeIds), namespace) as Array<Record<string, unknown>>;
  for (const row of rows) {
    const mapped = mapNodeRow(row);
    nodesById.set(mapped.id, mapped);
  }
  return nodesById;
}

function loadHistoriesByIds(
  db: DatabaseSync,
  namespace: string,
  memories: readonly MemoryRecord[],
): Map<string, { history: HistoryRecord; index: number }> {
  const ids = [...new Set(memories.flatMap((m) => m.evidenceIds))];
  const histories: HistoryRecord[] = [];
  for (let offset = 0; offset < ids.length; offset += 512) {
    const batch = ids.slice(offset, offset + 512);
    const rows = db
      .prepare(
        `SELECT rowid AS write_seq, * FROM nmg_sources
         WHERE namespace = ? AND id IN (SELECT value FROM json_each(?))
         ORDER BY id`,
      )
      .all(namespace, JSON.stringify(batch)) as Array<Record<string, unknown>>;
    for (const row of rows) histories.push(mapHistoryRow(row));
  }
  return new Map(histories.map((history, index) => [history.id, { history, index }]));
}

function hydrateSearchResultsFromRows(
  db: DatabaseSync,
  namespace: string,
  rows: readonly Record<string, unknown>[],
  options: { readonly includeNode?: boolean; readonly nodeName?: string },
): MemorySearchResult[] {
  if (!rows.length) return [];
  const { memories } = hydrateMemoriesFromRows(db, namespace, rows);
  const nodesById = loadNodesByIds(db, namespace, memories);
  const selected: Array<{ memory: MemoryRecord; node: MemoryNode; score: number }> = [];
  for (let i = 0; i < memories.length; i += 1) {
    const memory = memories[i]!;
    const node = memory.nodeId
      ? nodesById.get(memory.nodeId)
      : unboundMemoryNode(memory.residence, memory.createdAt);
    if (!node) throw new Error("Broken memory references");
    if (options.nodeName && node.canonicalName !== options.nodeName) continue;
    const score = 1 / (selected.length + 1);
    selected.push({ memory, node, score });
  }
  if (!selected.length) return [];
  const byHistoryId = loadHistoriesByIds(
    db,
    namespace,
    selected.map((item) => item.memory),
  );
  return selected.map(({ memory, node, score }) => {
    const evidenceRecords = [...new Set(memory.evidenceIds)]
      .flatMap((id) => byHistoryId.get(id) ?? [])
      .sort((left, right) => left.index - right.index)
      .map(({ history }) => history);
    const evidence = byHistoryId.get(memory.evidenceId)?.history;
    if (!evidence || !memory.evidenceIds.includes(evidence.id)) {
      throw new Error("Broken memory references");
    }
    return {
      memory,
      node,
      evidence,
      evidenceRecords,
      lexicalScore: score,
      vectorScore: 0,
      routeScore: 0,
      combinedScore: score,
      recallReason: "lexical_match",
    };
  });
}

/** Single-snapshot SQLite projection + node/edge topology pushdown preserving per-node edge multiplicity. */
export function projectRelationalMemoriesWithTopology(
  db: DatabaseSync,
  namespace: string,
  query: MemoryRelationalProjectionQuery & { includeExplicitEdges?: boolean },
): MemoryRelationalTopologyPage {
  const page = projectRelationalMemories(db, namespace, query);
  const nodesById = loadNodesByIds(db, namespace, page.memories);
  const nodes = [...nodesById.values()];
  if (query.includeExplicitEdges === false || !nodes.length) {
    return { ...page, nodes, explicitRelations: [] };
  }
  const nodeIdsJson = JSON.stringify([...nodesById.keys()]);
  const edgeRows = db
    .prepare(
      `WITH wanted AS (
         SELECT CAST(w.key AS INTEGER) AS slot, w.value AS node_id
         FROM json_each(?) w
       ),
       incident AS (
         SELECT w.slot, r.*
         FROM wanted w
         CROSS JOIN nmg_memory_relations r INDEXED BY nmg_memory_relations_edge_source
           ON r.namespace = ? AND r.origin = 'node_edge' AND r.source_id = w.node_id
         UNION ALL
         SELECT w.slot, r.*
         FROM wanted w
         CROSS JOIN nmg_memory_relations r INDEXED BY nmg_memory_relations_edge_target
           ON r.namespace = ? AND r.origin = 'node_edge' AND r.target_id = w.node_id AND r.source_id <> w.node_id
       ),
       ranked AS (
         SELECT *, ROW_NUMBER() OVER (PARTITION BY slot ORDER BY id ASC) AS rn
         FROM incident
       )
       SELECT * FROM ranked WHERE rn <= 128 ORDER BY slot ASC, id ASC`,
    )
    .all(nodeIdsJson, namespace, namespace) as Array<Record<string, unknown>>;
  return {
    ...page,
    nodes,
    explicitRelations: edgeRows.map(mapEdgeRow),
  };
}

/** Single-pass SQLite pushdown for user-profile scope filtering, trigger ranking, and top-k hydrating. */
export function readRelationalUserProfile(
  db: DatabaseSync,
  namespace: string,
  query: MemoryUserProfileQuery,
): MemoryUserProfilePage {
  const base = buildMemoryQueryFilter(
    namespace,
    {
      scope: USER_PROFILE_SCOPE,
      excludeScope: query.excludeScope,
      nodeIds: query.nodeIds,
      eventTimeFrom: query.eventTimeFrom,
      eventTimeTo: query.eventTimeTo,
      sessionId: query.sessionId,
    },
    "m",
  );
  const clauses = [
    base.sql,
    "m.residence = 'ltg'",
    "m.source_actor = 'user'",
    "m.truth_status IN ('asserted', 'verified')",
    "m.memory_type IN ('preference', 'constraint')",
    `NOT EXISTS (
      SELECT 1 FROM nmg_memory_markers mk
      WHERE mk.namespace = m.namespace AND mk.memory_id = m.id
        AND mk.kind IN ('sensitive', 'external_source')
    )`,
  ];
  const bind: (string | number)[] = [...base.bind];
  if (query.sourceActor) {
    clauses.push("m.source_actor = ?");
    bind.push(query.sourceActor);
  }
  if (!query.list) {
    clauses.push(
      `EXISTS (
        SELECT 1 FROM nmg_memory_markers mk
        WHERE mk.namespace = m.namespace AND mk.memory_id = m.id AND mk.kind = 'recall_trigger'
      )`,
    );
  }
  appendVisibilityClauses(clauses, bind, { maxTier: query.maxTier, now: query.now });

  const rows = db
    .prepare(
      `SELECT ${MEMORY_SELECT_COLUMNS}
       FROM nmg_memories m
       WHERE ${clauses.join(" AND ")}
       ORDER BY m.id ASC`,
    )
    .all(...bind) as Array<Record<string, unknown>>;
  if (!rows.length) return { results: [], profileItems: [] };

  const { memories } = hydrateMemoriesFromRows(db, namespace, rows);
  const scored: Array<{ memory: MemoryRecord; row: Record<string, unknown>; score: number }> = [];
  for (let i = 0; i < memories.length; i += 1) {
    const memory = memories[i]!;
    const score = query.list ? 1 : userProfileMatch(query.text, memory);
    if (score) scored.push({ memory, row: rows[i]!, score });
  }
  scored.sort((left, right) => right.score - left.score);

  const profileItems = query.list
    ? scored.map(({ memory }) => ({
        memoryId: memory.id,
        memoryType: memory.memoryType,
        statement: memory.statement,
        evidenceIds: memory.evidenceIds,
      }))
    : [];
  const topRows = scored.slice(0, query.limit).map((entry) => entry.row);
  return {
    results: hydrateSearchResultsFromRows(db, namespace, topRows, { nodeName: query.nodeName }),
    profileItems,
  };
}

/** Single-SQL semi-join resolving active user-profile links for a batch of evidence IDs. */
export function readRelationalProfileEvidenceLinks(
  db: DatabaseSync,
  namespace: string,
  evidenceIds: readonly string[],
  now: string,
): Map<string, string[]> {
  const result = new Map<string, string[]>();
  if (!evidenceIds.length) return result;
  const clauses = [
    "m.scope = ?",
    "m.session_id = ''",
    "m.residence = 'ltg'",
    "m.source_actor = 'user'",
    "m.truth_status IN ('asserted', 'verified')",
    "m.memory_type IN ('preference', 'constraint')",
    `NOT EXISTS (
      SELECT 1 FROM nmg_memory_markers mk
      WHERE mk.namespace = m.namespace AND mk.memory_id = m.id
        AND mk.kind IN ('sensitive', 'external_source')
    )`,
  ];
  const bind: (string | number)[] = [serializeScope(USER_PROFILE_SCOPE)];
  appendVisibilityClauses(clauses, bind, { now });

  const rows = db
    .prepare(
      `SELECT DISTINCT e.source_id AS evidence_id, m.id AS memory_id
       FROM json_each(?) w
       CROSS JOIN nmg_memory_evidence e ON e.namespace = ? AND e.source_id = w.value
       CROSS JOIN nmg_memories m ON m.namespace = e.namespace AND m.id = e.memory_id
       WHERE ${clauses.join(" AND ")}
       ORDER BY m.id ASC`,
    )
    .all(JSON.stringify(evidenceIds), namespace, ...bind) as Array<{
    evidence_id: string;
    memory_id: string;
  }>;

  for (const row of rows) {
    const eid = String(row.evidence_id);
    const list = result.get(eid) ?? [];
    list.push(String(row.memory_id));
    result.set(eid, list);
  }
  return result;
}

function readFallbackLexicalSearchRows(
  db: DatabaseSync,
  namespace: string,
  query: MemoryLexicalSearchQuery,
  filter: ReturnType<typeof buildMemoryQueryFilter>,
  visClauses: readonly string[],
  visBind: readonly (string | number)[],
  limit: number,
  offset: number,
): Array<Record<string, unknown>> {
  if (!query.text) return [];
  const rescued = fallbackLexicalMemoryScores(
    db,
    namespace,
    query.text,
    undefined,
    Math.max(limit, 64),
  );
  if (!rescued.size) return [];
  const ids = [...rescued.keys()];
  const placeholders = ids.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT ${MEMORY_SELECT_COLUMNS}
       FROM nmg_memories m
       WHERE ${filter.sql} AND m.id IN (${placeholders}) AND ${visClauses.join(" AND ")}`,
    )
    .all(...filter.bind, ...ids, ...visBind) as Array<Record<string, unknown>>;
  rows.sort((a, b) => (rescued.get(String(b.id)) ?? 0) - (rescued.get(String(a.id)) ?? 0));
  return rows.slice(offset, offset + limit);
}

/** Indexed FTS5 + visibility + limit pushdown for lexical recall (hydrates only surviving limit rows). */
export function readRelationalLexicalSearchPage(
  db: DatabaseSync,
  namespace: string,
  query: MemoryLexicalSearchQuery,
): MemorySearchResult[] {
  const { limit, offset } = queryBounds(query.baseQuery);
  const fts = resolveTextFtsJoin(namespace, "memory", query.text);
  const filter = buildMemoryQueryFilter(namespace, query.baseQuery, "m");
  const visClauses: string[] = [];
  const visBind: (string | number)[] = [];
  if (query.sourceActor !== undefined) {
    visClauses.push("m.source_actor = ?");
    visBind.push(query.sourceActor);
  }
  if (query.nodeName) {
    visClauses.push(
      `EXISTS (
        SELECT 1 FROM nmg_nodes n
        WHERE n.namespace = m.namespace AND n.id = m.node_id AND n.canonical_name = ?
      )`,
    );
    visBind.push(query.nodeName);
  }
  appendVisibilityClauses(visClauses, visBind, {
    maxTier: query.maxTier,
    includeHistorical: query.includeHistorical,
    now: query.now,
  });

  const pageLimit = Math.min(limit, query.limit);
  if (fts.emptyFts) {
    const rescued = readFallbackLexicalSearchRows(
      db,
      namespace,
      query,
      filter,
      visClauses,
      visBind,
      pageLimit,
      offset,
    );
    return hydrateSearchResultsFromRows(db, namespace, rescued, {});
  }

  const from = fts.fromSql
    ? `${fts.fromSql} CROSS JOIN nmg_memories m ON m.namespace = ? AND m.id = fts_id`
    : "nmg_memories m";
  const allBind = [
    ...(fts.fromSql ? [...fts.bind, namespace] : []),
    ...filter.bind,
    ...visBind,
    pageLimit,
    offset,
  ];
  const order = fts.fromSql ? "fts_rank, m.rowid DESC, m.id" : "m.id";
  const rows = db
    .prepare(
      `SELECT ${MEMORY_SELECT_COLUMNS}
       FROM ${from}
       WHERE ${filter.sql} AND ${visClauses.join(" AND ")}
       ORDER BY ${order}
       LIMIT ? OFFSET ?`,
    )
    .all(...allBind) as Array<Record<string, unknown>>;
  if (!rows.length && query.text) {
    const rescued = readFallbackLexicalSearchRows(
      db,
      namespace,
      query,
      filter,
      visClauses,
      visBind,
      pageLimit,
      offset,
    );
    return hydrateSearchResultsFromRows(db, namespace, rescued, {});
  }
  return hydrateSearchResultsFromRows(db, namespace, rows, {});
}

/** Single-snapshot SQL pushdown for ordered batch get with visibility filters and caller ID order. */
export function readRelationalOrderedGetPage(
  db: DatabaseSync,
  namespace: string,
  query: MemoryOrderedGetQuery,
): MemorySearchResult[] {
  if (!query.ids.length) return [];
  const filter = buildMemoryQueryFilter(
    namespace,
    {
      ids: query.ids,
      scope: query.scope,
      sessionId: query.sessionId,
      eventTimeFrom: query.eventTimeFrom,
      eventTimeTo: query.eventTimeTo,
      limit: 512,
    },
    "m",
  );
  const clauses = [filter.sql];
  const bind: (string | number)[] = [...filter.bind];
  if (query.sourceActor !== undefined) {
    clauses.push("m.source_actor = ?");
    bind.push(query.sourceActor);
  }
  appendVisibilityClauses(clauses, bind, {
    maxTier: query.maxTier,
    includeRetained: true,
    includeHistorical: query.includeHistorical,
    now: query.now,
  });
  const rows = db
    .prepare(
      `SELECT ${MEMORY_SELECT_COLUMNS}
       FROM nmg_memories m
       WHERE ${clauses.join(" AND ")}
       ORDER BY m.id ASC LIMIT 512`,
    )
    .all(...bind) as Array<Record<string, unknown>>;
  const hydrated = hydrateSearchResultsFromRows(db, namespace, rows, {});
  const order = new Map(query.ids.map((id, idx) => [id, idx]));
  hydrated.sort((left, right) => order.get(left.memory.id)! - order.get(right.memory.id)!);
  return hydrated;
}

function appendUniqueNeighbor(
  seen: Set<string>,
  out: RelationalMemoryNeighbor[],
  entity: Extract<MemoryEntity, { kind: "memory" }>,
  reason: RelationalMemoryNeighbor["reason"],
): void {
  if (seen.has(entity.value.id)) return;
  seen.add(entity.value.id);
  out.push({ entity, reason });
}

/** Discover node-free relational neighbors (memory relations, stateKey peers, same event day). */
export function readRelationalMemoryNeighbors(
  db: DatabaseSync,
  namespace: string,
  anchor: MemoryRecord,
  query: MemoryEntityQuery,
): RelationalMemoryNeighbor[] {
  const limit = query.limit ?? 8;
  const scopeStr = serializeScope(query.scope ?? anchor.scope);
  const sessionId = query.sessionId ?? "";
  const out: RelationalMemoryNeighbor[] = [];
  const seen = new Set<string>([anchor.id]);

  const relIds = db
    .prepare(
      `SELECT CASE WHEN source_id = ? THEN target_id ELSE source_id END AS neighbor_id
       FROM nmg_memory_relations
       WHERE namespace = ? AND status = 'consolidated'
         AND ((source_id = ? AND target_kind = 'memory') OR (target_id = ? AND source_kind = 'memory'))
       ORDER BY weight DESC, id ASC LIMIT ?`,
    )
    .all(anchor.id, namespace, anchor.id, anchor.id, limit)
    .map((row) => String(row.neighbor_id));

  const readMemoriesByIds = (ids: readonly string[]) => {
    if (!ids.length) return [];
    const rows = db
      .prepare(
        `SELECT ${MEMORY_SELECT_COLUMNS}
         FROM nmg_memories m
         WHERE m.namespace = ? AND m.id IN (SELECT value FROM json_each(?))
           AND m.scope = ? AND (m.session_id = '' OR m.session_id = ?)
           AND m.status <> 'deleted' AND m.storage_state = '' AND m.has_forget = 0`,
      )
      .all(namespace, JSON.stringify(ids), scopeStr, sessionId) as Array<Record<string, unknown>>;
    return hydrateMemoriesFromRows(db, namespace, rows).memories;
  };

  for (const memory of readMemoriesByIds(relIds)) {
    appendUniqueNeighbor(seen, out, { kind: "memory", value: memory }, "memory_relation");
  }

  if (out.length < limit && anchor.stateKey) {
    const stateIds = db
      .prepare(
        `SELECT id FROM nmg_memories
         WHERE namespace = ? AND scope = ? AND state_key = ? AND id <> ?
           AND (session_id = '' OR session_id = ?) AND status <> 'deleted'
           AND storage_state = '' AND has_forget = 0
         ORDER BY sort_time DESC, id ASC LIMIT ?`,
      )
      .all(namespace, scopeStr, anchor.stateKey, anchor.id, sessionId, limit)
      .map((row) => String(row.id));
    for (const memory of readMemoriesByIds(stateIds)) {
      appendUniqueNeighbor(seen, out, { kind: "memory", value: memory }, "same_state");
    }
  }

  const dayPrefix = (anchor.eventTime ?? "").slice(0, 10);
  if (out.length < limit && /^\d{4}-\d{2}-\d{2}$/u.test(dayPrefix)) {
    const dayIds = db
      .prepare(
        `SELECT id FROM nmg_memories
         WHERE namespace = ? AND scope = ? AND event_time >= ? AND event_time < ? AND id <> ?
           AND (session_id = '' OR session_id = ?) AND status <> 'deleted'
           AND storage_state = '' AND has_forget = 0
         ORDER BY event_time ASC, id ASC LIMIT ?`,
      )
      .all(namespace, scopeStr, `${dayPrefix}T`, `${dayPrefix}\uffff`, anchor.id, sessionId, limit)
      .map((row) => String(row.id));
    for (const memory of readMemoriesByIds(dayIds)) {
      appendUniqueNeighbor(seen, out, { kind: "memory", value: memory }, "same_event_day");
    }
  }

  return out.slice(0, limit);
}

/** Read canonical session IDs and numeric turn ordinals for a batch of source evidence IDs. */
export function readSourceTurnMetadata(
  db: DatabaseSync,
  namespace: string,
  sourceIds: readonly string[],
): Map<string, { sessionId: string | null; ordinal: number | null }> {
  const result = new Map<string, { sessionId: string | null; ordinal: number | null }>();
  if (!sourceIds.length) return result;
  const rows = db
    .prepare(
      `SELECT s.id, s.session_id, COALESCE(s.ordinal, s.rowid) AS ordinal
       FROM json_each(?) j
       CROSS JOIN nmg_sources s ON s.namespace = ? AND s.id = j.value`,
    )
    .all(JSON.stringify(sourceIds), namespace) as Array<{
    id: string;
    session_id: string | null;
    ordinal: number | null;
  }>;
  for (const row of rows) {
    result.set(String(row.id), {
      sessionId: row.session_id ? String(row.session_id) : null,
      ordinal: typeof row.ordinal === "number" && Number.isFinite(row.ordinal) ? row.ordinal : null,
    });
  }
  return result;
}

/** Read committed operation receipt from `nmg_receipts`. */
export function readRelationalReceipt(
  db: DatabaseSync,
  namespace: string,
  operationId: string,
): MemoryCommitReceipt | null {
  const row = prepareCached(
    db,
    `SELECT operation_id, request_hash, revision, result_ids_json, has_result, result_json
       FROM nmg_receipts WHERE namespace=? AND operation_id=?`,
  ).get(namespace, operationId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    operationId: String(row.operation_id),
    requestHash: String(row.request_hash),
    revision: Number(row.revision),
    resultIds: JSON.parse(String(row.result_ids_json)) as string[],
    ...(Number(row.has_result) === 1 ? { result: JSON.parse(String(row.result_json)) } : {}),
  };
}

/** Read authoritative memory and explicit node counts for a namespace. */
export function readRelationalCounts(
  db: DatabaseSync,
  namespace: string,
): { memories: number; nodes: number } {
  const memRow = prepareCached(db, "SELECT count(*) AS n FROM nmg_memories WHERE namespace=?").get(
    namespace,
  );
  const nodeRow = prepareCached(db, "SELECT count(*) AS n FROM nmg_nodes WHERE namespace=?").get(
    namespace,
  );
  return { memories: Number(memRow?.n ?? 0), nodes: Number(nodeRow?.n ?? 0) };
}

interface FtsSourceSpec {
  readonly prefixLen: number;
  readonly lexicalTable: string;
  readonly surfaceTable: string;
}

function resolveFtsSpec(kind: "memory" | "tessera"): FtsSourceSpec {
  return kind === "memory"
    ? { prefixLen: 8, lexicalTable: "nmg_memory_fts", surfaceTable: "nmg_memory_surface_fts" }
    : {
        prefixLen: 9,
        lexicalTable: "nmg_memory_tessera_fts",
        surfaceTable: "nmg_memory_tessera_surface_fts",
      };
}

function ftsSubquerySql(
  namespace: string,
  kind: "memory" | "tessera",
  table: string,
  expression: string,
): { fromSql: string; bind: (string | number)[] } {
  const { prefixLen } = resolveFtsSpec(kind);
  return {
    fromSql: `(SELECT substr(r.key, ${prefixLen}) AS fts_id, f.rank AS fts_rank FROM ${table} f
      CROSS JOIN nmg_memory_fts_rows r ON r.fts_rowid = f.rowid
      WHERE r.namespace = ? AND r.key GLOB '${kind}:*' AND ${table} MATCH ?)`,
    bind: [namespace, expression],
  };
}

function resolveTextFtsJoin(
  namespace: string,
  kind: "memory" | "tessera",
  text: string | undefined,
  scoredExpression?: string,
  scoredTable?: string,
): { fromSql?: string; bind: (string | number)[]; emptyFts: boolean } {
  const spec = resolveFtsSpec(kind);
  if (scoredExpression !== undefined) {
    if (!scoredExpression) return { bind: [], emptyFts: true };
    const sub = ftsSubquerySql(namespace, kind, scoredTable ?? spec.lexicalTable, scoredExpression);
    return { fromSql: sub.fromSql, bind: sub.bind, emptyFts: false };
  }
  if (!text) return { bind: [], emptyFts: false };
  const lexicalExpr = ftsExpression(text);
  const surfaceExpr = surfaceTrigramExpression(text);
  if (!lexicalExpr && !surfaceExpr) return { bind: [], emptyFts: true };
  if (lexicalExpr && surfaceExpr) {
    return {
      fromSql: `(SELECT substr(r.key, ${spec.prefixLen}) AS fts_id, SUM(matched.fts_rank) AS fts_rank FROM (
          SELECT f.rowid AS fts_rowid, f.rank AS fts_rank FROM ${spec.lexicalTable} f WHERE ${spec.lexicalTable} MATCH ?
          UNION ALL
          SELECT s.rowid AS fts_rowid, s.rank * ${SURFACE_TRIGRAM_WEIGHT} AS fts_rank FROM ${spec.surfaceTable} s WHERE ${spec.surfaceTable} MATCH ?
        ) matched
        CROSS JOIN nmg_memory_fts_rows r ON r.fts_rowid = matched.fts_rowid
        WHERE r.namespace = ? AND r.key GLOB '${kind}:*'
        GROUP BY r.key)`,
      bind: [lexicalExpr, surfaceExpr, namespace],
      emptyFts: false,
    };
  }
  const [table, expr] = lexicalExpr
    ? [spec.lexicalTable, lexicalExpr]
    : [spec.surfaceTable, surfaceExpr];
  const sub = ftsSubquerySql(namespace, kind, table, expr);
  return { fromSql: sub.fromSql, bind: sub.bind, emptyFts: false };
}

/** Read FTS-scored rows so the caller can unite lexical channels before loading full records. */
export function readRelationalLexicalMemoryRows(
  db: DatabaseSync,
  namespace: string,
  query: MemoryEntityQuery,
  expression: string,
  table?: string,
): Array<Record<string, unknown>> {
  const { limit, offset } = queryBounds(query);
  const fts = resolveTextFtsJoin(namespace, "memory", undefined, expression, table);
  if (fts.emptyFts || !fts.fromSql) return [];
  const filter = buildMemoryQueryFilter(namespace, query, "m");
  return db
    .prepare(
      `SELECT ${MEMORY_SELECT_COLUMNS}, -fts_rank AS bm25
       FROM ${fts.fromSql}
       CROSS JOIN nmg_memories m ON m.namespace = ? AND m.id = fts_id
       WHERE ${filter.sql}
       ORDER BY fts_rank, m.rowid DESC, m.id
       LIMIT ? OFFSET ?`,
    )
    .all(...fts.bind, namespace, ...filter.bind, limit, offset) as Array<Record<string, unknown>>;
}

function mapHistoryRow(row: Record<string, unknown>): HistoryRecord {
  return {
    id: String(row.id),
    sessionId: row.session_id === null ? null : String(row.session_id),
    sourceMessageId: row.source_message_id === null ? null : String(row.source_message_id),
    role: String(row.role) as HistoryRole,
    content: String(row.content),
    sourceRef: row.source_ref === null ? null : String(row.source_ref),
    createdAt: String(row.created_at),
    ...(typeof row.write_seq === "number" && Number.isFinite(row.write_seq) && row.write_seq > 0
      ? { writeSequence: row.write_seq }
      : {}),
  };
}

function mapNodeRow(row: Record<string, unknown>): MemoryNode {
  return {
    id: String(row.id),
    canonicalName: String(row.canonical_name),
    kind: String(row.kind) as MemoryNodeKind,
    summary: String(row.summary),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    status: String(row.status) as MemoryNode["status"],
    residence: String(row.residence) as MemoryNode["residence"],
    ...(row.unbound === null || row.unbound === undefined ? {} : { unbound: Boolean(row.unbound) }),
  };
}

function mapEdgeRow(row: Record<string, unknown>): NodeRelation {
  const ext = parseExtJson(row.ext_json);
  const createdAt = String(row.created_at);
  return {
    id: String(row.id),
    sourceNodeId: String(row.source_id),
    targetNodeId: String(row.target_id),
    type: String(row.relation_type) as NodeRelationType,
    evidenceIds: (ext.evidenceIds as string[] | undefined) ?? [],
    residence: "ltg",
    status: String(row.status) as NodeRelation["status"],
    stability: Number(ext.stability ?? 1),
    strength: Number(row.weight),
    direction: String(row.direction) as NodeRelation["direction"],
    fanBudget: Boolean(ext.fanBudget ?? true),
    activationRule: (ext.activationRule ?? "conductive") as NodeRelation["activationRule"],
    consolidationSource: (ext.consolidationSource ??
      "explicit") as NodeRelation["consolidationSource"],
    consolidatedAt: String(ext.consolidatedAt ?? createdAt),
    createdAt,
  };
}

function parseFollowUpStats(raw: unknown): MemoryRelationRecord["followUp"] | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const stats = raw as Record<string, unknown>;
  if (
    typeof stats.hits !== "number" ||
    typeof stats.trials !== "number" ||
    typeof stats.lastSeenAt !== "string"
  ) {
    return undefined;
  }
  return {
    hits: stats.hits,
    trials: stats.trials,
    lastSeenAt: stats.lastSeenAt,
    ...(typeof stats.lastHitSessionId === "string"
      ? { lastHitSessionId: stats.lastHitSessionId }
      : {}),
    ...(typeof stats.lastTrialSessionId === "string"
      ? { lastTrialSessionId: stats.lastTrialSessionId }
      : {}),
    ...(typeof stats.suppressed === "boolean" ? { suppressed: stats.suppressed } : {}),
  };
}

function mapMemoryRelationRow(row: Record<string, unknown>): MemoryRelationRecord {
  const ext = parseExtJson(row.ext_json);
  const followUp = parseFollowUpStats(ext.followUp);
  return {
    id: String(row.id),
    sourceId: String(row.source_id),
    targetId: String(row.target_id),
    sourceKind: String(row.source_kind) as "memory" | "node",
    targetKind: String(row.target_kind) as "memory" | "node",
    relationType: String(row.relation_type) as NodeRelationType,
    weight: Number(row.weight),
    status: String(row.status) as "consolidated" | "demoted",
    direction: String(row.direction) as "both" | "source->target" | "target->source",
    origin: String(row.origin) as MemoryRelationRecord["origin"],
    createdAt: String(row.created_at),
    ...(followUp ? { followUp } : {}),
  };
}

function mapTesseraRow(row: Record<string, unknown>): TesseraRecord {
  return {
    id: String(row.id),
    path: String(row.path),
    snippet: String(row.snippet),
    label: String(row.label),
    ...(row.kind === null ? {} : { kind: String(row.kind) }),
    ...(row.memory_id === null ? {} : { memoryId: String(row.memory_id) }),
    createdAt: String(row.created_at),
    ...(row.file_simhash === null ? {} : { fileSimhash: String(row.file_simhash) }),
  };
}

function appendSimpleTableFilters(
  clauses: string[],
  bind: (string | number)[],
  query: MemoryEntityQuery,
  alias: string,
): void {
  const p = alias ? `${alias}.` : "";
  if (query.ids) appendIdListFilter(clauses, bind, `${p}id`, query.ids, "entity IDs");
  if (sessionScopedEntity(query.kind)) {
    clauses.push(`(${p}session_id IS NULL OR ${p}session_id = ?)`);
    bind.push(query.sessionId ?? "");
  }
}

function buildSqlPlanForKind(
  namespace: string,
  query: MemoryEntityQuery,
): { sql: string; bind: (string | number)[] } {
  const { limit, offset } = queryBounds(query);
  if (query.kind === "memory") {
    const fts = resolveTextFtsJoin(namespace, "memory", query.text);
    if (fts.emptyFts) {
      return {
        sql: `SELECT ${MEMORY_SELECT_COLUMNS} FROM nmg_memories m WHERE 1 = 0 LIMIT ? OFFSET ?`,
        bind: [limit, offset],
      };
    }
    const filter = buildMemoryQueryFilter(namespace, query, "m");
    const from = fts.fromSql
      ? `${fts.fromSql} CROSS JOIN nmg_memories m ON m.namespace = ? AND m.id = fts_id`
      : "nmg_memories m";
    const bind = fts.fromSql ? [...fts.bind, namespace, ...filter.bind] : filter.bind;
    const order = fts.fromSql ? "fts_rank, m.rowid DESC, m.id" : "m.id";
    return {
      sql: `SELECT ${MEMORY_SELECT_COLUMNS} FROM ${from} WHERE ${filter.sql} ORDER BY ${order} LIMIT ? OFFSET ?`,
      bind: [...bind, limit, offset],
    };
  }
  return buildAuxSqlPlan(namespace, query, limit, offset);
}

interface AuxPlanSpec {
  readonly selectSql: string;
  readonly fixedClause?: string;
  readonly applyFilter?: (
    query: MemoryEntityQuery,
    clauses: string[],
    bind: (string | number)[],
  ) => void;
}

const AUX_PLAN_SPECS: Partial<Record<MemoryEntity["kind"], AuxPlanSpec>> = {
  history: {
    selectSql: "SELECT rowid AS write_seq, * FROM nmg_sources",
    applyFilter: (q, c, b) => {
      if (q.sourceMessageId !== undefined) {
        c.push("source_message_id = ?");
        b.push(q.sourceMessageId);
      }
    },
  },
  node: {
    selectSql: "SELECT * FROM nmg_nodes",
    applyFilter: (q, c, b) => {
      if (q.nodeName !== undefined) {
        c.push("normalized_name = ?");
        b.push(q.nodeName.trim().toLocaleLowerCase("en-US"));
      }
    },
  },
  memoryRelation: {
    selectSql: "SELECT * FROM nmg_memory_relations",
    fixedClause: "origin <> 'node_edge'",
  },
  stateAlias: {
    selectSql: "SELECT * FROM nmg_state_aliases",
    applyFilter: (q, c, b) => {
      if (q.scope !== undefined) {
        c.push("scope = ?");
        b.push(serializeScope(q.scope));
      }
    },
  },
  writeEvent: { selectSql: "SELECT * FROM nmg_write_events" },
  relationProposal: { selectSql: "SELECT payload_json FROM nmg_relation_proposals" },
  claimPosterior: {
    selectSql: "SELECT * FROM nmg_claim_posteriors",
    applyFilter: (q, c, b) => {
      if (q.claimMemoryId) {
        c.push("memory_id = ?");
        b.push(q.claimMemoryId);
      }
    },
  },
  claimOutcome: { selectSql: "SELECT * FROM nmg_claim_outcomes" },
  resolutionEvent: { selectSql: "SELECT * FROM nmg_resolution_events" },
};

function buildAuxSqlPlan(
  namespace: string,
  query: MemoryEntityQuery,
  limit: number,
  offset: number,
): { sql: string; bind: (string | number)[] } {
  if (query.kind === "edge") return buildEdgeSqlPlan(namespace, query, limit, offset);
  if (query.kind === "tessera") return buildTesseraSqlPlan(namespace, query, limit, offset);
  const spec = AUX_PLAN_SPECS[query.kind];
  if (!spec) throw new Error(`Unsupported entity kind: ${query.kind}`);
  const clauses = ["namespace = ?"];
  const bind: (string | number)[] = [namespace];
  appendSimpleTableFilters(clauses, bind, query, "");
  if (spec.fixedClause) clauses.push(spec.fixedClause);
  spec.applyFilter?.(query, clauses, bind);
  return {
    sql: `${spec.selectSql} WHERE ${clauses.join(" AND ")} ORDER BY id LIMIT ? OFFSET ?`,
    bind: [...bind, limit, offset],
  };
}

function buildEdgeSqlPlan(
  namespace: string,
  query: MemoryEntityQuery,
  limit: number,
  offset: number,
): { sql: string; bind: (string | number)[] } {
  if (query.connectedTo !== undefined) {
    const clauses = ["namespace = ?", "origin = 'node_edge'"];
    const bind: (string | number)[] = [namespace];
    const useEndpointIdx = !query.ids;
    if (query.ids) appendIdListFilter(clauses, bind, "id", query.ids, "entity IDs");
    const where = clauses.join(" AND ");
    const node = query.connectedTo;
    const srcIdx = useEndpointIdx ? " INDEXED BY nmg_memory_relations_edge_source" : "";
    const tgtIdx = useEndpointIdx ? " INDEXED BY nmg_memory_relations_edge_target" : "";
    return {
      sql: `SELECT * FROM (
        SELECT * FROM nmg_memory_relations${srcIdx} WHERE ${where} AND source_id = ?
        UNION ALL
        SELECT * FROM nmg_memory_relations${tgtIdx} WHERE ${where} AND target_id = ? AND source_id <> ?
        ORDER BY id LIMIT ? OFFSET ?
      )`,
      bind: [...bind, node, ...bind, node, node, limit, offset],
    };
  }
  const clauses = ["namespace = ?", "origin = 'node_edge'"];
  const bind: (string | number)[] = [namespace];
  appendSimpleTableFilters(clauses, bind, query, "");
  return {
    sql: `SELECT * FROM nmg_memory_relations WHERE ${clauses.join(" AND ")} ORDER BY id LIMIT ? OFFSET ?`,
    bind: [...bind, limit, offset],
  };
}

function buildTesseraSqlPlan(
  namespace: string,
  query: MemoryEntityQuery,
  limit: number,
  offset: number,
): { sql: string; bind: (string | number)[] } {
  const fts = resolveTextFtsJoin(namespace, "tessera", query.text);
  if (fts.emptyFts) {
    return {
      sql: "SELECT * FROM nmg_tesserae t WHERE 1 = 0 LIMIT ? OFFSET ?",
      bind: [limit, offset],
    };
  }
  const clauses = ["t.namespace = ?"];
  const bind: (string | number)[] = [namespace];
  if (query.ids) appendIdListFilter(clauses, bind, "t.id", query.ids, "entity IDs");
  const from = fts.fromSql
    ? `${fts.fromSql} CROSS JOIN nmg_tesserae t ON t.namespace = ? AND t.id = fts_id`
    : "nmg_tesserae t";
  const allBind = fts.fromSql ? [...fts.bind, namespace, ...bind] : bind;
  const order = fts.fromSql ? "fts_rank, t.rowid DESC, t.id" : "t.id";
  return {
    sql: `SELECT t.* FROM ${from} WHERE ${clauses.join(" AND ")} ORDER BY ${order} LIMIT ? OFFSET ?`,
    bind: [...allBind, limit, offset],
  };
}

function nullableStr(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

const AUX_ROW_DECODERS: Record<
  Exclude<MemoryEntity["kind"], "memory">,
  (row: Record<string, unknown>) => MemoryEntity
> = {
  history: (row) => ({ kind: "history", value: mapHistoryRow(row) }),
  node: (row) => ({ kind: "node", value: mapNodeRow(row) }),
  edge: (row) => ({ kind: "edge", value: mapEdgeRow(row) }),
  memoryRelation: (row) => ({ kind: "memoryRelation", value: mapMemoryRelationRow(row) }),
  tessera: (row) => ({ kind: "tessera", value: mapTesseraRow(row) }),
  stateAlias: (row) => ({
    kind: "stateAlias",
    value: {
      id: String(row.id),
      aliasKey: String(row.alias_key),
      canonicalKey: String(row.canonical_key),
      scope: JSON.parse(String(row.scope)) as MemoryScope,
      createdAt: String(row.created_at),
    },
  }),
  writeEvent: (row) => ({
    kind: "writeEvent",
    value: {
      id: String(row.id),
      memoryId: nullableStr(row.memory_id),
      historyId: nullableStr(row.history_id),
      sessionId: nullableStr(row.session_id),
      decision: String(row.decision) as "accepted" | "rejected",
      policyReason: String(row.policy_reason),
      writeReason: String(row.write_reason),
      writeSource: String(row.write_source) as MemoryRecord["writeSource"],
      memoryType: String(row.memory_type) as MemoryType,
      requestedResidence: String(row.requested_residence) as MemoryRecord["residence"],
      createdAt: String(row.created_at),
    },
  }),
  relationProposal: (row) => ({
    kind: "relationProposal",
    value: JSON.parse(String(row.payload_json)) as TopologyProposal & { sessionId: string | null },
  }),
  claimPosterior: (row) => ({
    kind: "claimPosterior",
    value: {
      id: String(row.id),
      sessionId: nullableStr(row.session_id),
      posterior: {
        memoryId: String(row.memory_id),
        claimIndex: Number(row.claim_index),
        claimText: String(row.claim_text),
        priorConfidence: Number(row.prior_confidence),
        alpha: Number(row.alpha),
        beta: Number(row.beta),
        mean: Number(row.mean),
        conservativeLowerBound: Number(row.conservative_lower_bound),
        independentVoteCount: Number(row.independent_vote_count),
        updatedAt: String(row.updated_at),
      },
    },
  }),
  claimOutcome: (row) => ({
    kind: "claimOutcome",
    value: {
      id: String(row.id),
      memoryId: String(row.memory_id),
      claimIndex: Number(row.claim_index),
      semanticTaskId: String(row.semantic_task_id),
      sessionId: nullableStr(row.session_id),
      outcome: String(row.outcome) as ClaimOutcomeEvent["outcome"],
      source: String(row.source) as ClaimOutcomeEvent["source"],
      sourceLineage: String(row.source_lineage),
      evidenceId: nullableStr(row.evidence_id),
      collectionOrigin: String(row.collection_origin) as ClaimOutcomeEvent["collectionOrigin"],
      weight: Number(row.weight),
      activeGraphId: nullableStr(row.active_graph_id),
      createdAt: String(row.created_at),
    },
  }),
  resolutionEvent: (row) => ({
    kind: "resolutionEvent",
    value: {
      id: String(row.id),
      memoryId: String(row.memory_id),
      fromResolution: String(row.from_resolution) as MemoryRecord["resolution"],
      toResolution: String(row.to_resolution) as MemoryRecord["resolution"],
      openedAt: nullableStr(row.opened_at),
      relatedMemoryIds: JSON.parse(String(row.related_ids_json)) as string[],
      reason: nullableStr(row.reason),
      sessionId: nullableStr(row.session_id),
      createdAt: String(row.created_at),
    },
  }),
};

function decodeAuxRow(
  kind: Exclude<MemoryEntity["kind"], "memory">,
  row: Record<string, unknown>,
): MemoryEntity {
  return AUX_ROW_DECODERS[kind](row);
}

/** Query authoritative relational tables for any `MemoryEntityQuery`. */
export function scanRelational(
  db: DatabaseSync,
  namespace: string,
  query: MemoryEntityQuery,
): MemoryEntity[] {
  const plan = buildSqlPlanForKind(namespace, query);
  const rows = prepareCached(db, plan.sql).all(...plan.bind) as Array<Record<string, unknown>>;
  if (!rows.length) return [];
  if (query.kind === "memory") {
    return hydrateMemoriesFromRows(db, namespace, rows).memories.map((value) => ({
      kind: "memory",
      value,
    }));
  }
  const kind = query.kind;
  return rows.map((row) => decodeAuxRow(kind, row));
}

/** Execute batched entity scans grouped by entity kind inside a single read snapshot. */
export function scanRelationalBatch(
  db: DatabaseSync,
  namespace: string,
  queries: readonly MemoryEntityQuery[],
): MemoryEntity[][] {
  const results: MemoryEntity[][] = queries.map(() => []);
  const byKind = new Map<MemoryEntity["kind"], Array<{ slot: number; query: MemoryEntityQuery }>>();
  queries.forEach((query, slot) => {
    const group = byKind.get(query.kind) ?? [];
    group.push({ slot, query });
    byKind.set(query.kind, group);
  });

  for (const [kind, entries] of byKind) {
    for (let offset = 0; offset < entries.length; offset += 32) {
      const batch = entries.slice(offset, offset + 32);
      const plans = batch.map(({ query }) => buildSqlPlanForKind(namespace, query));
      const sql = plans
        .map((plan, i) => `SELECT ${batch[i]!.slot} AS slot, * FROM (${plan.sql})`)
        .join(" UNION ALL ");
      const rows = db.prepare(sql).all(...plans.flatMap((plan) => plan.bind)) as Array<
        Record<string, unknown>
      >;
      if (kind === "memory") {
        const { memories } = hydrateMemoriesFromRows(db, namespace, rows);
        memories.forEach((value, i) =>
          results[Number(rows[i]!.slot)]!.push({ kind: "memory", value }),
        );
      } else {
        for (const row of rows) results[Number(row.slot)]!.push(decodeAuxRow(kind, row));
      }
    }
  }
  return results;
}
