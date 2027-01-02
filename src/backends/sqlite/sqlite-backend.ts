import { measureEvaluation, type EvaluationTrace } from "../../compute/evaluation-timing.ts";
import { currentResidentMemoryLimit } from "../../compute/runtime/scheduler.ts";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { MemoryOperationConflict } from "../backend.ts";
import type {
  HybridCandidateColumns,
  MemoryBackend,
  MemoryCommitOutcome,
  MemoryCommitReceipt,
  MemoryCommitRequest,
  MemoryEntity,
  MemoryEntityQuery,
  MemoryHybridPage,
  MemoryResponseChannels,
  SnapshotResponseExecution,
  MemoryLexicalSearchQuery,
  MemoryOrderedGetQuery,
  MemoryReadView,
  MemoryRelationalProjectionPage,
  MemoryRelationalProjectionQuery,
  MemoryRelationalTopologyPage,
  MemoryUserProfilePage,
  MemoryUserProfileQuery,
  MemoryVectorCandidate,
  MemoryVectorQuery,
  PrecomputedLexicalHits,
  PrecomputedProgressiveLexical,
  RelationalMemoryNeighbor,
  SourceNeighbor,
} from "../backend.ts";
import type { HistoryRecord, MemoryRecord, MemorySearchResult } from "../../engine/types.ts";
import { validateCommit } from "../entity-rows.ts";
import { graphImportRequest } from "../../engine/graph-import.ts";
import { readLegacyClaimRows, readLegacyMemoryRows } from "./legacy/legacy-memory-snapshot.ts";
import { requestHash } from "../../engine/model.ts";
import { ensureLocalDaemonSchema, migrate } from "./legacy/schema.ts";
import { fallbackLexicalMemoryScores } from "./sqlite-lexical-fallback.ts";
import {
  ftsExpression,
  ftsExpressionTerms,
  ftsProximityExpression,
  ftsTermExpressions,
  surfaceTrigramExpression,
} from "../../engine/operators/search-ranking.ts";
import { acquireSharedSqliteHub, type SharedSqliteHub } from "./sqlite-connection-hub.ts";
import {
  deleteSqliteMemories,
  findSqliteMemoryIdsByMarker,
  listAllSqliteMemoryIds,
} from "./sqlite-delete.ts";
import {
  ensureSqliteTextIndexes,
  rebuildSqliteTextIndexes,
  writeMemoryTextIndex,
  writeTesseraTextIndex,
} from "./sqlite-text-index.ts";
import {
  ensureSqliteLeafGroups,
  importLegacySqliteLeaves,
  readSqliteAdjacentSources,
  readSqliteLeafPeers,
} from "./sqlite-leaves.ts";
import {
  buildLiveCandidateProjection,
  canProjectCandidateQuery,
  estimateCandidateBytes,
  fitsSnapshot,
  filterLiveCandidateProjection,
  pickLiveCandidateProjection,
  resolveCandidateProjectionLimits,
  type LiveCandidateProjection,
} from "./sqlite-candidate-projection.ts";
import {
  buildFtsRowidFilter,
  isFtsRowidFilterFresh,
  type FtsRowidFilter,
} from "./sqlite-fts-rowid-map.ts";
import { SqliteMemoryVectors, type SqliteMemoryVectorsOptions } from "./sqlite-vectors.ts";
import { INDEXABLE_MEMORY, openVectorDatabase } from "./sqlite-vec-index.ts";
import { SqliteSecretStore } from "./sqlite-secrets.ts";
import type { ImplicitCfRecordInput } from "../../engine/operators/implicit-cf-graph.ts";
import {
  ensureSqliteImplicitCf,
  readSqliteImplicitCfNeighbors,
  recordSqliteImplicitCf,
} from "./sqlite-implicit-cf.ts";
import {
  ensureSqliteMemoryChains,
  importLegacySqliteChains,
  readSqliteChainProjection,
} from "./sqlite-chains.ts";
import {
  ensureSqliteMemoryAssociations,
  hasLegacyMemoryTables,
  importLegacySqliteAssociations,
  retireLegacyMemoryTables,
} from "./sqlite-legacy-retirement.ts";
import { ensureAuthoritativeRelationalSchema } from "./sqlite-entity-migration.ts";
import { writeRelationalCommit } from "./sqlite-relational-writes.ts";
import {
  buildMemoryQueryFilter,
  MEMORY_SELECT_COLUMNS,
  prepareCached,
  projectRelationalMemories,
  projectRelationalMemoriesWithTopology,
  readRelationalCounts,
  hydrateMemoriesByIds,
  hydrateMemoriesFromRows,
  readLiteHybridCandidates,
  snapshotHydrator,
  readRelationalLexicalMemoryRows,
  readRelationalLexicalSearchPage,
  readRelationalMemoryNeighbors,
  readRelationalOrderedGetPage,
  readRelationalProfileEvidenceLinks,
  readRelationalReceipt,
  readRelationalUserProfile,
  readSourceTurnMetadata,
  scanRelational,
  scanRelationalBatch,
} from "./sqlite-relational.ts";

const LOCAL_MEMORY_TABLE = "nmg_local_memory";
const MAX_IDLE_READERS = 4;
const headRevisionReadByConnection = new WeakMap<
  DatabaseSync,
  ReturnType<DatabaseSync["prepare"]>
>();
const SURFACE_TRIGRAM_WEIGHT = 0.35;
const PROXIMITY_NEAR_WEIGHT = 0.25;
export const LOCAL_MEMORY_NAMESPACE = "local-memory-v1";

function candidateAlignment(
  memories: readonly MemoryRecord[],
  projection?: LiveCandidateProjection,
) {
  if (projection && memories.length === projection.ids.length) {
    return { ids: projection.ids, rows: projection.cjkPostings.idToProjRow };
  }
  return { ids: memories.map(({ id }) => id), rows: undefined };
}

function localNamespace(db: DatabaseSync): string | undefined {
  const exists = db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
    .get(LOCAL_MEMORY_TABLE);
  if (!exists) return undefined;
  return String(
    db.prepare(`SELECT namespace FROM ${LOCAL_MEMORY_TABLE} WHERE id=1`).get()!.namespace,
  );
}

export function activatedLocalMemory(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return localNamespace(db);
  } finally {
    db.close();
  }
}

/** Authoritative relational SQLite memory backend. Legacy schemas are imported once and retired. */
export class SqliteMemoryBackend implements MemoryBackend {
  readonly kind = "sqlite" as const;
  private readonly writer: DatabaseSync;
  private readonly sharedHub?: SharedSqliteHub;
  private readonly readers = new Map<MemoryReadView, DatabaseSync>();
  private readonly idleReaders: DatabaseSync[] = [];
  private closed = false;
  private readonly path: string;
  readonly namespace: string;
  readonly vectorIndex: SqliteMemoryVectors;
  readonly secretStore: SqliteSecretStore;
  private readonly requestScoped: boolean;
  private readonly disableCandidateProjection: boolean;
  private headRevisionWrite?: ReturnType<DatabaseSync["prepare"]>;
  private snapshot?: {
    estimatedBytes: number;
    db: DatabaseSync;
    version: number;
    revision: number;
    filter: string;
    hydrate: ReturnType<typeof snapshotHydrator>;
    turns: ReturnType<typeof readSourceTurnMetadata>;
  };
  private liveCandidates?: LiveCandidateProjection;
  private ftsRowidFilter?: FtsRowidFilter;
  private readonly progressiveLexical = new WeakMap<
    PrecomputedProgressiveLexical,
    PreparedLexicalPass
  >();

  constructor(
    path: string,
    namespace: string,
    requestScoped = false,
    vectorOptions?: SqliteMemoryVectorsOptions,
    sharedConnections = false,
    disableCandidateProjection = false,
  ) {
    this.path = path;
    this.requestScoped = requestScoped;
    this.disableCandidateProjection = disableCandidateProjection;
    this.namespace = namespace;
    if (!namespace.trim()) throw new Error("Memory namespace is required");
    if (path === ":memory:")
      throw new Error("Snapshot reads require a file-backed memory database");
    mkdirSync(dirname(path), { recursive: true });
    this.sharedHub = sharedConnections ? acquireSharedSqliteHub(path) : undefined;
    this.writer = this.sharedHub ? this.sharedHub.writer : openVectorDatabase(path);
    try {
      this.initializeSchema();
      this.vectorIndex = new SqliteMemoryVectors(
        this.writer,
        namespace,
        (view) => this.reader(view),
        undefined,
        vectorOptions,
      );
      this.secretStore = new SqliteSecretStore(this.writer, namespace);
    } catch (error) {
      if (this.sharedHub) this.sharedHub.release();
      else this.writer.close();
      throw error;
    }
  }

  private initializeSchema(): void {
    if (!this.sharedHub || !this.sharedHub.schemaInitialized) {
      this.writer
        .exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;
        PRAGMA wal_autocheckpoint=1000; PRAGMA cache_size=-8000;
        PRAGMA journal_size_limit=67108864; PRAGMA temp_store=MEMORY;`);
      ensureAuthoritativeRelationalSchema(this.writer, this.namespace);
      ensureSqliteTextIndexes(this.writer);
      ensureSqliteLeafGroups(this.writer);
      ensureSqliteMemoryChains(this.writer);
      ensureSqliteMemoryAssociations(this.writer);
      ensureSqliteImplicitCf(this.writer);
      if (this.sharedHub) this.sharedHub.schemaInitialized = true;
    }
    this.writer.prepare("INSERT OR IGNORE INTO nmg_memory_head VALUES (?, 0)").run(this.namespace);
  }

  cfNeighbors(view: MemoryReadView, seedIds: readonly string[], limit?: number) {
    return readSqliteImplicitCfNeighbors(this.reader(view), this.namespace, seedIds, limit);
  }

  recordCoActivation(input: Omit<ImplicitCfRecordInput, "namespace">): void {
    this.assertOpen();
    recordSqliteImplicitCf(this.writer, { ...input, namespace: this.namespace });
  }

  async counts(view: MemoryReadView): Promise<{ memories: number; nodes: number }> {
    return readRelationalCounts(this.reader(view), this.namespace);
  }

  async openRead(): Promise<MemoryReadView> {
    this.assertOpen();
    if (this.requestScoped) {
      const revision = this.revision(this.writer);
      const view = Object.freeze({ revision });
      this.readers.set(view, this.writer);
      return view;
    }
    const db = this.sharedHub
      ? this.sharedHub.acquireReader()
      : (this.idleReaders.pop() ?? openVectorDatabase(this.path, true));
    try {
      db.exec("PRAGMA query_only=ON; BEGIN");
      const revision = this.revision(db);
      const view = Object.freeze({ revision });
      this.readers.set(view, db);
      return view;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure on an unusable reader connection.
      }
      db.close();
      throw error;
    }
  }

  async scan(view: MemoryReadView, query: MemoryEntityQuery): Promise<MemoryEntity[]> {
    return scanRelational(this.reader(view), this.namespace, query);
  }

  scanIndexableMemories(
    view: MemoryReadView,
    query: MemoryEntityQuery,
  ): Extract<MemoryEntity, { kind: "memory" }>[] {
    const db = this.reader(view);
    if (!(db === this.writer && db.isTransaction !== false) && canScanIndexableProjection(query)) {
      const proj = this.ensureLiveCandidates(db, view, undefined);
      if (proj) {
        const offset = query.offset ?? 0;
        const limit = query.limit ?? 100;
        return filterLiveCandidateProjection(proj, query, offset, limit).map((record) => ({
          kind: "memory",
          value: structuredClone(record),
        }));
      }
    }
    const totalLimit = query.limit ?? 100;
    const startOffset = query.offset ?? 0;
    if (totalLimit <= 512) {
      return scanRelational(db, this.namespace, query).filter(
        (entity): entity is Extract<MemoryEntity, { kind: "memory" }> => entity.kind === "memory",
      );
    }
    const results: Extract<MemoryEntity, { kind: "memory" }>[] = [];
    for (let pulled = 0; pulled < totalLimit; pulled += 512) {
      const pageLimit = Math.min(512, totalLimit - pulled);
      const page = scanRelational(db, this.namespace, {
        ...query,
        offset: startOffset + pulled,
        limit: pageLimit,
      });
      for (const entity of page) {
        if (entity.kind === "memory") results.push(entity);
      }
      if (page.length < pageLimit) break;
    }
    return results;
  }

  adjacentSources(
    view: MemoryReadView,
    source: HistoryRecord,
    query: MemoryEntityQuery,
  ): SourceNeighbor[] {
    return readSqliteAdjacentSources(this.reader(view), this.namespace, source, query);
  }

  projectMemories(
    view: MemoryReadView,
    query: MemoryRelationalProjectionQuery,
  ): MemoryRelationalProjectionPage {
    return projectRelationalMemories(this.reader(view), this.namespace, query);
  }

  projectMemoriesWithTopology(
    view: MemoryReadView,
    query: MemoryRelationalProjectionQuery & { includeExplicitEdges?: boolean },
  ): MemoryRelationalTopologyPage {
    return projectRelationalMemoriesWithTopology(this.reader(view), this.namespace, query);
  }

  queryUserProfile(view: MemoryReadView, query: MemoryUserProfileQuery): MemoryUserProfilePage {
    return readRelationalUserProfile(this.reader(view), this.namespace, query);
  }

  profileEvidenceLinks(
    view: MemoryReadView,
    evidenceIds: readonly string[],
    now: string,
  ): Map<string, string[]> {
    return readRelationalProfileEvidenceLinks(this.reader(view), this.namespace, evidenceIds, now);
  }

  lexicalSearchPage(view: MemoryReadView, query: MemoryLexicalSearchQuery): MemorySearchResult[] {
    return readRelationalLexicalSearchPage(this.reader(view), this.namespace, query);
  }

  orderedGetPage(view: MemoryReadView, query: MemoryOrderedGetQuery): MemorySearchResult[] {
    return readRelationalOrderedGetPage(this.reader(view), this.namespace, query);
  }

  relationalNeighbors(
    view: MemoryReadView,
    anchor: MemoryRecord,
    query: MemoryEntityQuery,
  ): RelationalMemoryNeighbor[] {
    return readRelationalMemoryNeighbors(this.reader(view), this.namespace, anchor, query);
  }

  precomputeHybridLexical(
    view: MemoryReadView,
    query: MemoryEntityQuery & { text: string },
  ): PrecomputedLexicalHits {
    const expression = ftsExpression(query.text);
    const surfaceExpr = surfaceTrigramExpression(query.text);
    const db = this.reader(view);
    const hits = collectHybridLexicalHits(
      db,
      this.namespace,
      query,
      expression,
      surfaceExpr,
      new Map(),
    );
    return { revision: view.revision, key: hybridLexicalCacheKey(query), hits };
  }

  precomputeProgressiveLexical(
    view: MemoryReadView,
    query: MemoryEntityQuery & { text: string },
  ): PrecomputedProgressiveLexical | undefined {
    if (!this.vectorIndex.supportsProgressive) return undefined;
    const db = this.reader(view);
    const filter = buildMemoryQueryFilter(this.namespace, query, "m");
    const cap = this.vectorIndex.getProgressiveCoarseK();
    const key = progressiveLexicalKey(db, query.text, filter);
    const handle = Object.freeze({ revision: view.revision });
    if (isUnfilteredLexicalQuery(query, filter)) {
      // Vector winners are unknown until embedding completes. Keep primary scores
      // by SQLite rowid, including matches outside the lexical heap.
      const byRowid = new Map<number, number>();
      const lexical = readProgressiveLexicalSinglePass(
        db,
        this.namespace,
        query.text,
        cap,
        [],
        this.ensureFtsRowidFilter(db, view),
        byRowid,
      );
      this.progressiveLexical.set(handle, { key, lexical, byRowid });
    } else {
      const lexical = readFilteredLexicalScores(db, this.namespace, filter, query.text, cap);
      this.progressiveLexical.set(handle, { key, lexical });
    }
    return handle;
  }

  private preparedLexicalPass(
    db: DatabaseSync,
    view: MemoryReadView,
    text: string,
    filter: ReturnType<typeof buildMemoryQueryFilter>,
    handle?: PrecomputedProgressiveLexical,
  ): PreparedLexicalPass | undefined {
    if (handle?.revision !== view.revision) return undefined;
    const pass = this.progressiveLexical.get(handle);
    return pass && pass.key === progressiveLexicalKey(db, text, filter) ? pass : undefined;
  }

  hybridCandidates(
    view: MemoryReadView,
    query: MemoryEntityQuery & { text: string },
    semantic: MemoryVectorQuery,
  ): MemoryHybridPage {
    const vector = this.vectorIndex.candidates(view, query, semantic);
    const vectorById = new Map(vector.map((candidate) => [candidate.entity.value.id, candidate]));
    const expression = ftsExpression(query.text);
    const surfaceExpr = surfaceTrigramExpression(query.text);
    const db = this.reader(view);
    const precomputed =
      semantic.precomputedLexical?.revision === view.revision &&
      semantic.precomputedLexical.key === hybridLexicalCacheKey(query)
        ? semantic.precomputedLexical.hits
        : undefined;
    const lexicalById =
      precomputed ??
      collectHybridLexicalHits(db, this.namespace, query, expression, surfaceExpr, vectorById);
    const lexical = [...lexicalById.values()].sort(
      (left, right) =>
        right.bm25 - left.bm25 ||
        (left.entity.value.id < right.entity.value.id
          ? -1
          : Number(left.entity.value.id > right.entity.value.id)),
    );
    const lexicalIds = lexical.map(({ entity }) => entity.value.id);
    const lexicalSet = new Set(lexicalIds);
    const extraVector = this.vectorIndex.scoresFor(
      view,
      lexicalIds.filter((id) => !vectorById.has(id)),
      semantic,
    );
    const extraLexical =
      expression || surfaceExpr
        ? readCrossBm25(
            db,
            this.namespace,
            expression,
            surfaceExpr,
            [...vectorById.keys()].filter((id) => !lexicalSet.has(id)),
            undefined,
            "",
            query.text,
          )
        : new Map<string, number>();
    const candidates = [
      ...lexical.map(({ entity, bm25 }) => ({
        entity,
        bm25,
        recordScore:
          vectorById.get(entity.value.id)?.recordScore ?? extraVector.get(entity.value.id) ?? 0,
      })),
      ...vector
        .filter(({ entity }) => !lexicalSet.has(entity.value.id))
        .map((candidate) => ({
          ...candidate,
          bm25: extraLexical.get(candidate.entity.value.id) ?? 0,
        })),
    ];
    return {
      vectorIds: [...vectorById.keys()],
      lexicalIds,
      candidates: withSourceTurnMetadata(db, this.namespace, candidates),
    };
  }

  private buildHybridCandidates(
    db: DatabaseSync,
    memories: MemoryRecord[],
    lexical: Pick<ReadonlyMap<string, number>, "get"> | undefined,
    vector: Pick<ReadonlyMap<string, number>, "get" | "has"> | undefined,
    matched: Map<string, readonly string[]> | undefined,
    matchOnly: boolean,
    turns: Map<string, { sessionId: string | null; ordinal: number | null }> | undefined,
  ) {
    const bySource =
      turns ??
      sourceTurns(
        db,
        this.namespace,
        memories.map((row) => row.evidenceId),
      );
    return memories.map((value) => {
      const row: MemoryHybridPage["candidates"][number] = {
        entity: { kind: "memory", value },
        bm25: lexical?.get(value.id) ?? 0,
        recordScore: vector?.get(value.id) ?? 0,
      };
      if (matched) row.matchedTerms = matched.get(value.id) ?? [];
      if (matchOnly) row.vectorObserved = vector?.has(value.id) ?? false;
      const meta = bySource.get(value.evidenceId);
      if (meta) {
        row.sourceSessionId = meta.sessionId;
        row.turnOrdinal = meta.ordinal;
      }
      return row;
    });
  }

  private resolveHybridChannels(
    db: Parameters<typeof readCrossBm25>[0],
    queryText: string,
    ids: readonly string[],
    channels: MemoryResponseChannels,
    termPostings: SnapshotResponseExecution["termPostings"],
    trace: SnapshotResponseExecution["trace"],
    projection?: LiveCandidateProjection,
  ): {
    readonly matchOnly: boolean;
    readonly matched?: ReturnType<typeof readSnapshotTermMatches>;
    readonly lexical?: ReturnType<typeof readCrossBm25>;
  } {
    const matchOnly = channels === "match" || channels === "match-dense";
    const matched =
      matchOnly && termPostings
        ? measureEvaluation(trace, "sqliteTermPostings", () =>
            readSnapshotTermMatches(db, this.namespace, queryText, ids, projection),
          )
        : undefined;
    const lexical =
      channels === "embedding" || matchOnly
        ? undefined
        : measureEvaluation(trace, "sqliteBm25Responses", () =>
            readCrossBm25(
              db,
              this.namespace,
              ftsExpression(queryText),
              surfaceTrigramExpression(queryText),
              ids,
              projection,
              ftsProximityExpression(queryText),
              queryText,
            ),
          );
    return { matchOnly, matched, lexical };
  }

  private resolveHybridVectorScores(
    view: MemoryReadView,
    filter: ReturnType<typeof buildMemoryQueryFilter>,
    ids: readonly string[],
    semantic: MemoryVectorQuery | undefined,
    channels: MemoryResponseChannels,
    vectorRead: SnapshotResponseExecution["vectorRead"],
    retainPrimaryVectors: SnapshotResponseExecution["retainPrimaryVectors"],
    trace: SnapshotResponseExecution["trace"],
  ): {
    readonly primaryVectors?: Map<string, Float32Array>;
    readonly scores?: Map<string, number>;
    readonly vectorSoa?: import("../../compute/segmented-vector-soa.ts").SegmentedVectorSoa;
  } {
    const primaryVectors =
      retainPrimaryVectors && vectorRead !== "eligible-scan"
        ? new Map<string, Float32Array>()
        : undefined;
    if (!semantic || channels === "bm25" || channels === "match") {
      return { primaryVectors };
    }
    const resolved = measureEvaluation(trace, "sqliteVectorResponses", () => {
      if (vectorRead === "eligible-scan") {
        return { scores: this.vectorIndex.scoreEligibleSnapshot(view, filter, semantic) };
      }
      if (vectorRead === "cached-exact") {
        return {
          scores: this.vectorIndex.cachedSnapshotScores(
            view,
            ids,
            semantic,
            trace?.count,
            primaryVectors,
          ),
        };
      }
      return this.vectorIndex.scoresWithSoa(view, ids, semantic, primaryVectors, trace);
    });
    return { primaryVectors, ...resolved };
  }

  private lookupSnapshot(
    db: DatabaseSync,
    view: MemoryReadView,
    filter: ReturnType<typeof buildMemoryQueryFilter>,
    vectorRead: SnapshotResponseExecution["vectorRead"],
  ) {
    const reusable = vectorRead === "cached-exact" && db !== this.writer && db.isTransaction;
    const version = reusable
      ? Number(db.prepare("PRAGMA data_version").get()!.data_version)
      : undefined;
    const key = reusable ? JSON.stringify([filter.sql, filter.bind]) : "";
    const cached = this.snapshot;
    const hit =
      cached?.db === db &&
      cached.version === version &&
      cached.revision === view.revision &&
      cached.filter === key
        ? cached
        : undefined;
    if (reusable && !hit) this.snapshot = undefined;
    return { hit, key, version };
  }

  private ensureFtsRowidFilter(db: DatabaseSync, view: MemoryReadView): FtsRowidFilter | undefined {
    if (db === this.writer && db.isTransaction !== false) return undefined;
    const version = Number(db.prepare("PRAGMA data_version").get()!.data_version);
    const changes = Number(db.prepare("SELECT total_changes() AS n").get()!.n);
    if (isFtsRowidFilterFresh(this.ftsRowidFilter, db, view.revision, version, changes)) {
      return this.ftsRowidFilter;
    }
    const built = buildFtsRowidFilter(db, this.namespace, view.revision, version, changes);
    this.ftsRowidFilter = built;
    return built;
  }

  private ensureLiveCandidates(
    db: DatabaseSync,
    view: MemoryReadView,
    trace: SnapshotResponseExecution["trace"],
  ): LiveCandidateProjection | undefined {
    if (this.disableCandidateProjection) return undefined;
    const cur = this.liveCandidates;
    if (db !== this.writer) {
      if (cur && cur.revision === view.revision) return cur;
    }
    const version = Number(db.prepare("PRAGMA data_version").get()!.data_version);
    const changes = Number(db.prepare("SELECT total_changes() AS n").get()!.n);
    if (
      cur &&
      cur.db === db &&
      cur.version === version &&
      cur.changes === changes &&
      cur.revision === view.revision
    ) {
      return cur;
    }
    const limits = resolveCandidateProjectionLimits(currentResidentMemoryLimit());
    const built = measureEvaluation(trace, "sqliteCandidateRows", () =>
      buildLiveCandidateProjection(
        db,
        this.namespace,
        view.revision,
        version,
        changes,
        (evidenceIds) => sourceTurns(db, this.namespace, evidenceIds),
        true,
        limits,
      ),
    );
    this.liveCandidates = built;
    return built;
  }

  private readProjectedOrLiteRecords(
    db: DatabaseSync,
    view: MemoryReadView,
    filter: ReturnType<typeof buildMemoryQueryFilter>,
    query: Partial<MemoryEntityQuery>,
    { vectorRead, trace, borrowFrozenRecords }: SnapshotResponseExecution,
  ) {
    if (
      vectorRead === "cached-exact" ||
      (db === this.writer && db.isTransaction !== false) ||
      !canProjectCandidateQuery(query)
    ) {
      return undefined;
    }
    const proj = this.ensureLiveCandidates(db, view, trace);
    if (proj) {
      if (proj.lite && !borrowFrozenRecords) return undefined;
      const memories = measureEvaluation(trace, "sqliteCandidateRows", () => {
        const records = filterLiveCandidateProjection(proj, query);
        return borrowFrozenRecords ? records : records.map((record) => structuredClone(record));
      });
      trace?.count?.("readCandidateRows", memories.length);
      return { memories, turns: proj.turns, projection: proj, lite: Boolean(proj.lite) };
    }
    const limits = resolveCandidateProjectionLimits(currentResidentMemoryLimit());
    if (!borrowFrozenRecords || limits.liteMaxRows <= 0 || limits.maxTextUnits <= 0) {
      return undefined;
    }
    const result = measureEvaluation(trace, "sqliteCandidateRows", () =>
      readLiteHybridCandidates(db, this.namespace, filter),
    );
    trace?.count?.("readCandidateRows", result.memories.length);
    return { memories: result.memories, turns: result.turns, projection: undefined, lite: true };
  }

  private snapshotRecords(
    db: DatabaseSync,
    view: MemoryReadView,
    filter: ReturnType<typeof buildMemoryQueryFilter>,
    query: Partial<MemoryEntityQuery>,
    execution: SnapshotResponseExecution,
  ) {
    const projected = this.readProjectedOrLiteRecords(db, view, filter, query, execution);
    if (projected) return projected;
    const { vectorRead, trace } = execution;
    const { hit, key, version } = this.lookupSnapshot(db, view, filter, vectorRead);
    const rows = hit
      ? []
      : measureEvaluation(trace, "sqliteCandidateRows", () =>
          db
            .prepare(
              `SELECT ${MEMORY_SELECT_COLUMNS} FROM nmg_memories m
          WHERE ${filter.sql} AND ${INDEXABLE_MEMORY} ORDER BY m.id`,
            )
            .all(...filter.bind),
        );
    let snapshot = hit;
    const memories = measureEvaluation(trace, "sqliteRecordHydration", () => {
      if (hit) return hit.hydrate();
      if (version !== undefined && fitsSnapshot(rows)) {
        const hydrate = snapshotHydrator(db, this.namespace, rows);
        const records = hydrate();
        const turns = sourceTurns(
          db,
          this.namespace,
          records.map((r) => r.evidenceId),
        );
        snapshot = this.snapshot = {
          estimatedBytes: estimateCandidateBytes(rows),
          db,
          version,
          revision: view.revision,
          filter: key,
          hydrate,
          turns,
        };
        return records;
      }
      return hydrateMemoriesFromRows(db, this.namespace, rows).memories;
    });
    trace?.count?.(hit ? "cachedCandidateRows" : "readCandidateRows", memories.length);
    return {
      memories,
      turns: snapshot?.turns,
      projection: undefined,
      lite: false,
    };
  }

  allHybridCandidates(
    view: MemoryReadView,
    query: MemoryEntityQuery & { text: string },
    semantic?: MemoryVectorQuery,
    channels: MemoryResponseChannels = "hybrid",
    execution: SnapshotResponseExecution = {},
  ): MemoryHybridPage {
    return this.buildAllHybridCandidatesSync(view, query, semantic, channels, execution);
  }

  private tryProgressiveHybridPage(
    view: MemoryReadView,
    query: MemoryEntityQuery & { text: string },
    semantic: MemoryVectorQuery | undefined,
    channels: MemoryResponseChannels,
    execution: SnapshotResponseExecution,
  ): MemoryHybridPage | undefined {
    const { vectorRead, trace } = execution;
    if (
      !semantic ||
      channels === "bm25" ||
      channels === "match" ||
      channels === "match-dense" ||
      vectorRead === "eligible-scan" ||
      vectorRead === "cached-exact" ||
      !this.vectorIndex.canScoreProgressive(view, semantic.indexId)
    ) {
      return undefined;
    }
    const db = this.reader(view);
    const filter = buildMemoryQueryFilter(this.namespace, query, "m");
    const screened = this.runProgressiveLexicalAndScreen(db, view, query, filter, semantic, trace);
    if (!screened) return undefined;
    const { lexical, screen } = screened;
    const wantedIds = unionIdLists(screen.candidateIds, lexical.topIds);
    const bm25Scores = resolveProgressiveBm25Scores(
      db,
      this.namespace,
      query.text,
      wantedIds,
      lexical,
      trace,
    );
    const projected = this.tryProgressiveProjection(
      db,
      view,
      query,
      screen.totalRows,
      wantedIds,
      execution,
    );
    return this.assembleProgressiveHybridPage(
      db,
      filter,
      wantedIds,
      lexical,
      screen,
      bm25Scores,
      projected,
      trace,
    );
  }

  private runProgressiveLexicalAndScreen(
    db: DatabaseSync,
    view: MemoryReadView,
    query: MemoryEntityQuery & { text: string },
    filter: ReturnType<typeof buildMemoryQueryFilter>,
    semantic: MemoryVectorQuery,
    trace?: EvaluationTrace,
  ) {
    const { vectorIndex, namespace } = this;
    const cap = vectorIndex.getProgressiveCoarseK();
    const prepared = this.preparedLexicalPass(
      db,
      view,
      query.text,
      filter,
      semantic.precomputedProgressiveLexical,
    );
    if (isUnfilteredLexicalQuery(query, filter)) {
      const stage = measureEvaluation(trace, "sqliteVectorResponses", () =>
        vectorIndex.screenProgressiveTopSlots(view, semantic, cap),
      );
      if (!stage) return null;
      const lexical = measureEvaluation(trace, "sqliteBm25Responses", () =>
        prepared
          ? restorePrimaryScores(db, namespace, prepared, stage.topCandidateIds)
          : readProgressiveLexicalSinglePass(
              db,
              namespace,
              query.text,
              cap,
              stage.topCandidateIds,
              this.ensureFtsRowidFilter(db, view),
            ),
      );
      const screen = measureEvaluation(trace, "sqliteVectorResponses", () =>
        vectorIndex.finalizeProgressiveScreen(view, semantic, stage, lexical.topIds),
      );
      return screen ? { lexical, screen } : null;
    }
    const allowedIds = loadAllowedMemoryIds(db, filter);
    const lexical =
      prepared?.lexical ??
      measureEvaluation(trace, "sqliteBm25Responses", () =>
        readFilteredLexicalScores(db, namespace, filter, query.text, cap),
      );
    const screen = measureEvaluation(trace, "sqliteVectorResponses", () =>
      vectorIndex.coarseScreenProgressive(view, semantic, lexical.topIds, cap, allowedIds),
    );
    return screen ? { lexical, screen } : null;
  }

  private assembleProgressiveHybridPage(
    db: DatabaseSync,
    filter: ReturnType<typeof buildMemoryQueryFilter>,
    wantedIds: readonly string[],
    lexical: ProgressiveLexicalResult,
    screen: import("./sqlite-vectors.ts").ProgressiveCoarseScreenResult,
    bm25Scores: Map<string, number>,
    projected: ReturnType<SqliteMemoryBackend["tryProgressiveProjection"]>,
    trace?: EvaluationTrace,
  ): MemoryHybridPage {
    const memories =
      projected?.memories ??
      measureEvaluation(trace, "sqliteCandidateRows", () =>
        loadFilteredMemoriesByIds(db, this.namespace, filter, wantedIds),
      );
    trace?.count?.("readCandidateRows", memories.length);
    const turns =
      projected?.turns ??
      sourceTurns(
        db,
        this.namespace,
        memories.map((row) => row.evidenceId),
      );
    const shortlisted = screen.shortlisted || Boolean(lexical.globalLexicalMoments);
    const page: MemoryHybridPage = {
      exhaustive: true,
      ...(shortlisted ? { shortlisted: true as const } : {}),
      globalVectorMoments: screen.globalVectorMoments,
      globalLexicalMoments: lexical.globalLexicalMoments,
      primaryVectors: screen.primaryVectors,
      vectorIds: screen.candidateIds,
      lexicalIds: lexical.topIds,
      candidates: measureEvaluation(trace, "sqliteTurnMetadata", () =>
        this.buildHybridCandidates(
          db,
          memories,
          bm25Scores,
          screen.scores,
          undefined,
          false,
          turns,
        ),
      ),
    };
    attachHiddenHandle(page, "vectorSoa", screen.vectorSoa);
    attachHiddenHandle(page, "whiteningSoa", screen.whiteningSoa);
    if (projected) {
      attachHiddenHandle(page, "normalizedStatements", projected.normalizedStatements);
      attachHiddenHandle(page, "cjkPostings", projected.cjkPostings);
    }
    return page;
  }

  private tryProgressiveProjection(
    db: DatabaseSync,
    view: MemoryReadView,
    query: MemoryEntityQuery,
    totalRows: number,
    wantedIds: readonly string[],
    { trace, borrowFrozenRecords }: SnapshotResponseExecution,
  ) {
    if (
      totalRows > PROGRESSIVE_PROJECTION_MAX_ROWS ||
      !canProjectCandidateQuery(query) ||
      (db === this.writer && db.isTransaction !== false)
    ) {
      return undefined;
    }
    const proj = this.ensureLiveCandidates(db, view, trace);
    if (!proj || (proj.lite && !borrowFrozenRecords)) return undefined;
    const memories = pickProjectedMemories(proj, query, wantedIds, Boolean(borrowFrozenRecords));
    return {
      memories,
      turns: proj.turns,
      normalizedStatements: proj.normalizedStatements,
      cjkPostings: proj.cjkPostings,
    };
  }

  async allHybridCandidatesAsync(
    view: MemoryReadView,
    query: MemoryEntityQuery & { text: string },
    semantic?: MemoryVectorQuery,
    channels: MemoryResponseChannels = "hybrid",
    execution: SnapshotResponseExecution = {},
  ): Promise<MemoryHybridPage> {
    const progressive = this.tryProgressiveHybridPage(view, query, semantic, channels, execution);
    if (progressive) return progressive;
    const { vectorRead, termPostings, trace, retainPrimaryVectors } = execution;
    const useDataFusion =
      semantic &&
      channels !== "bm25" &&
      channels !== "match" &&
      vectorRead !== "eligible-scan" &&
      vectorRead !== "cached-exact" &&
      this.vectorIndex.canScoreWithDataFusion(view, semantic, retainPrimaryVectors);
    if (!useDataFusion) {
      return this.allHybridCandidates(view, query, semantic, channels, execution);
    }
    const db = this.reader(view);
    const filter = buildMemoryQueryFilter(this.namespace, query, "m");
    const { memories, turns, projection, lite } = this.snapshotRecords(
      db,
      view,
      filter,
      query,
      execution,
    );
    const { ids, rows } = candidateAlignment(memories, projection);
    const { matchOnly, matched, lexical } = this.resolveHybridChannels(
      db,
      query.text,
      ids,
      channels,
      termPostings,
      trace,
      projection,
    );
    const res = await this.vectorIndex.scoresWithDataFusionAsync(
      view,
      ids,
      semantic,
      undefined,
      trace,
      rows,
    );
    const page = attachHybridPageColumns(
      {
        exhaustive: true,
        ...(matchOnly ? { independentMatch: true as const } : {}),
        vectorIds: [],
        lexicalIds: [],
        candidates: [],
      },
      matchOnly,
      matched,
      projection,
      ids,
      lexical,
      res,
      () =>
        measureEvaluation(trace, "sqliteTurnMetadata", () =>
          this.buildHybridCandidates(db, memories, lexical, res.scores, matched, matchOnly, turns),
        ),
    );
    attachHiddenHandle(page, "vectorSoa", res.vectorSoa);
    attachHiddenHandle(page, "whiteScores", res.whiteScores);
    attachHiddenHandle(page, "datafusionVectors", res.datafusionVectors);
    attachHiddenHandle(page, "normalizedStatements", projection?.normalizedStatements);
    attachHiddenHandle(page, "cjkPostings", projection?.cjkPostings);
    if (lite) {
      attachHiddenHandle(page, "hydrateSelectedMemories", (selectedIds: readonly string[]) =>
        hydrateMemoriesByIds(db, this.namespace, selectedIds),
      );
    }
    return page;
  }

  private buildAllHybridCandidatesSync(
    view: MemoryReadView,
    query: MemoryEntityQuery & { text: string },
    semantic?: MemoryVectorQuery,
    channels: MemoryResponseChannels = "hybrid",
    execution: SnapshotResponseExecution = {},
  ): MemoryHybridPage {
    const progressive = this.tryProgressiveHybridPage(view, query, semantic, channels, execution);
    if (progressive) return progressive;
    const { vectorRead, termPostings, trace, retainPrimaryVectors } = execution;
    const db = this.reader(view);
    const filter = buildMemoryQueryFilter(this.namespace, query, "m");
    const { memories, turns, projection, lite } = this.snapshotRecords(
      db,
      view,
      filter,
      query,
      execution,
    );
    const { ids } = candidateAlignment(memories, projection);
    const { matchOnly, matched, lexical } = this.resolveHybridChannels(
      db,
      query.text,
      ids,
      channels,
      termPostings,
      trace,
      projection,
    );
    const {
      primaryVectors,
      scores: vector,
      vectorSoa,
    } = this.resolveHybridVectorScores(
      view,
      filter,
      ids,
      semantic,
      channels,
      vectorRead,
      retainPrimaryVectors,
      trace,
    );
    const page: MemoryHybridPage = {
      exhaustive: true,
      ...(primaryVectors ? { primaryVectors } : {}),
      ...(matchOnly ? { independentMatch: true as const } : {}),
      vectorIds: [],
      lexicalIds: [],
      candidates: measureEvaluation(trace, "sqliteTurnMetadata", () =>
        this.buildHybridCandidates(db, memories, lexical, vector, matched, matchOnly, turns),
      ),
    };
    attachHiddenHandle(page, "vectorSoa", vectorSoa);
    attachHiddenHandle(page, "normalizedStatements", projection?.normalizedStatements);
    attachHiddenHandle(page, "cjkPostings", projection?.cjkPostings);
    if (lite) {
      attachHiddenHandle(page, "hydrateSelectedMemories", (selectedIds: readonly string[]) =>
        hydrateMemoriesByIds(db, this.namespace, selectedIds),
      );
    }
    return page;
  }

  async scanBatch(
    view: MemoryReadView,
    queries: readonly MemoryEntityQuery[],
  ): Promise<MemoryEntity[][]> {
    return scanRelationalBatch(this.reader(view), this.namespace, queries);
  }

  async receipt(view: MemoryReadView, operationId: string): Promise<MemoryCommitReceipt | null> {
    return readRelationalReceipt(this.reader(view), this.namespace, operationId);
  }

  chainProjection(view: MemoryReadView, ids: readonly string[], sessionId?: string) {
    return readSqliteChainProjection(this.reader(view), this.namespace, ids, sessionId);
  }

  async leafPeers(
    view: MemoryReadView,
    seedIds: readonly string[],
    excluded: readonly string[],
    query: MemoryEntityQuery,
  ): Promise<MemoryEntity[]> {
    return readSqliteLeafPeers(this.reader(view), this.namespace, seedIds, excluded, query);
  }

  /** Rebuild the derived text and vector indexes from authoritative relational tables. */
  rebuildDerivedIndexes(): void {
    this.assertOpen();
    rebuildSqliteTextIndexes(this.writer);
    this.vectorIndex.rebuildDerivedIndex();
    this.liveCandidates = undefined;
    this.ftsRowidFilter = undefined;
  }

  async closeRead(view: MemoryReadView): Promise<void> {
    const db = this.readers.get(view);
    if (!db) return;
    this.readers.delete(view);
    if (db === this.writer) return;
    try {
      db.exec("ROLLBACK");
      this.vectorIndex.finishRead(db);
    } catch {
      db.close();
      return;
    }
    if (this.sharedHub) {
      this.sharedHub.releaseReader(db);
    } else if (!this.closed && this.idleReaders.length < MAX_IDLE_READERS) {
      this.idleReaders.push(db);
    } else {
      db.close();
    }
  }

  async commit(request: MemoryCommitRequest): Promise<MemoryCommitOutcome> {
    validateCommit(request);
    return this.publish(request);
  }

  /** Install a trusted legacy graph on an empty namespace, including existing evidence citations. */
  async installLegacySnapshot(entities: readonly MemoryEntity[]): Promise<MemoryCommitReceipt> {
    const request = graphImportRequest(entities, true);
    validateCommit(request, entities.length);
    const outcome = this.publish(request);
    if (outcome.status === "conflict") throw new Error("Graph import requires an empty namespace");
    return outcome.receipt;
  }

  /** Legacy schema can only be retired after a backup of the locked source has been verified. */
  activateLocal(assertLegacyBackup?: () => void): void {
    this.activate(assertLegacyBackup);
  }

  /** The object store retains its immutable source image until its manifest publishes. */
  activateSnapshot(): void {
    if (!this.requestScoped) throw new Error("Snapshot activation requires request-scoped SQLite");
    this.activate(() => {});
  }

  private activate(assertLegacyBackup?: () => void): void {
    this.transaction(() => {
      const current = localNamespace(this.writer);
      if (current ? current !== this.namespace : this.revision(this.writer) !== 0)
        throw new Error("Local activation requires an unused namespace");
      if (hasLegacyMemoryTables(this.writer)) {
        if (!assertLegacyBackup) throw new Error("Local memory migration requires a SQLite backup");
        assertLegacyBackup();
        if (!current) this.installLocalLegacyGraph();
        this.vectorIndex.importLegacy();
        importLegacySqliteLeaves(this.writer, this.namespace);
        this.importLegacyClaims();
        importLegacySqliteChains(this.writer, this.namespace);
        importLegacySqliteAssociations(this.writer, this.namespace);
        retireLegacyMemoryTables(this.writer);
      } else if (!current && !this.requestScoped) {
        ensureLocalDaemonSchema(this.writer);
      }
      if (!current) this.markLocal();
    });
  }

  private installLocalLegacyGraph(): void {
    migrate(this.writer);
    const entities = readLegacyMemoryRows(this.writer, true);
    if (entities.length) {
      const request = graphImportRequest(entities, true);
      validateCommit(request, entities.length);
      this.write(request);
    }
  }

  private markLocal(): void {
    this.writer.exec(`CREATE TABLE ${LOCAL_MEMORY_TABLE} (
        id INTEGER PRIMARY KEY CHECK(id=1), namespace TEXT NOT NULL)`);
    this.writer.prepare(`INSERT INTO ${LOCAL_MEMORY_TABLE} VALUES (1, ?)`).run(this.namespace);
  }

  private importLegacyClaims(): void {
    const operationId = "migration:legacy-sqlite-claims:v1";
    if (readRelationalReceipt(this.writer, this.namespace, operationId)) return;
    const entities = readLegacyClaimRows(this.writer);
    this.write({
      operationId,
      requestHash: requestHash(entities),
      expectedRevision: this.revision(this.writer),
      changes: { upsert: entities },
      resultIds: [],
    });
  }

  private publish(request: MemoryCommitRequest): MemoryCommitOutcome {
    return this.transaction(() => this.write(request));
  }

  private transaction<T>(run: () => T): T {
    this.assertOpen();
    this.writer.exec("BEGIN IMMEDIATE");
    try {
      const outcome = run();
      this.writer.exec("COMMIT");
      return outcome;
    } catch (error) {
      this.writer.exec("ROLLBACK");
      throw error;
    }
  }

  private write(request: MemoryCommitRequest): MemoryCommitOutcome {
    const previous = readRelationalReceipt(this.writer, this.namespace, request.operationId);
    if (previous) {
      if (previous.requestHash !== request.requestHash)
        throw new MemoryOperationConflict(request.operationId);
      return { status: "replayed", receipt: previous };
    }
    const revision = this.revision(this.writer);
    if (revision !== request.expectedRevision) return { status: "conflict", revision };
    const receipt: MemoryCommitReceipt = {
      operationId: request.operationId,
      requestHash: request.requestHash,
      revision: revision + 1,
      resultIds: [...request.resultIds],
      ...(request.result === undefined ? {} : { result: request.result }),
    };
    writeRelationalCommit(this.writer, this.namespace, request, receipt, {
      onMemoryText: (memory) => writeMemoryTextIndex(this.writer, this.namespace, memory),
      onMemoryPurged: (memoryId) => this.vectorIndex.deleteForMemory(memoryId),
      onMemoryMetadataChanged: (memoryId) => this.vectorIndex.syncMemoryMetadata(memoryId),
      onTesseraText: (tessera) => writeTesseraTextIndex(this.writer, this.namespace, tessera),
    });
    (this.headRevisionWrite ??= this.writer.prepare(
      "UPDATE nmg_memory_head SET revision=? WHERE namespace=?",
    )).run(receipt.revision, this.namespace);
    return { status: "committed", receipt };
  }

  async findMemoryIdsByMarker(kind: string, attrKey: string, attrValue: string): Promise<string[]> {
    this.assertOpen();
    return findSqliteMemoryIdsByMarker(this.writer, this.namespace, kind, attrKey, attrValue);
  }

  async listAllMemoryIds(): Promise<string[]> {
    this.assertOpen();
    return listAllSqliteMemoryIds(this.writer, this.namespace);
  }

  async deleteMemories(
    ids: readonly string[],
    options: { readonly operationIds?: readonly string[] } = {},
  ): Promise<{ deletedIds: string[]; evidenceContents: string[] }> {
    const result = this.transaction(() => {
      const outcome = deleteSqliteMemories(this.writer, this.namespace, ids, {
        operationIds: options.operationIds,
        onMemoryDeleted: (memoryId) => this.vectorIndex.deleteForMemory(memoryId),
      });
      if (outcome.deletedIds.length > 0) {
        const nextRevision = this.revision(this.writer) + 1;
        (this.headRevisionWrite ??= this.writer.prepare(
          "UPDATE nmg_memory_head SET revision=? WHERE namespace=?",
        )).run(nextRevision, this.namespace);
      }
      return outcome;
    });
    if (result.deletedIds.length > 0) {
      this.snapshot = undefined;
      this.liveCandidates = undefined;
      this.ftsRowidFilter = undefined;
    }
    return result;
  }

  get sharedScanRows() {
    return this.requestScoped ? undefined : (this.liveCandidates?.records.length ?? 0);
  }

  get residentCache(): import("../../compute/runtime/resident-memory.ts").ResidentCache {
    return this;
  }

  residentBytes() {
    const candidates =
      (this.liveCandidates?.estimatedBytes ?? 0) +
      (this.ftsRowidFilter?.estimatedBytes ?? 0) +
      (this.snapshot?.estimatedBytes ?? 0);
    return { ...this.vectorIndex.residentBytes(), candidates };
  }

  releaseResident(tier: "packing" | "candidates" | "vectors"): void {
    if (tier === "packing") this.vectorIndex.releasePacking();
    else if (tier === "candidates") {
      this.snapshot = undefined;
      this.liveCandidates = undefined;
      this.ftsRowidFilter = undefined;
    } else this.vectorIndex.clearSnapshot();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    for (const view of [...this.readers.keys()]) await this.closeRead(view);
    while (this.idleReaders.length > 0) this.idleReaders.pop()?.close();
    if (this.sharedHub) this.sharedHub.release();
    else this.writer.close();
    this.closed = true;
    this.snapshot = undefined;
    this.liveCandidates = undefined;
    this.ftsRowidFilter = undefined;
    this.vectorIndex.clearSnapshot();
  }

  private revision(db: DatabaseSync): number {
    let stmt = headRevisionReadByConnection.get(db);
    if (!stmt) {
      stmt = db.prepare("SELECT revision FROM nmg_memory_head WHERE namespace=?");
      headRevisionReadByConnection.set(db, stmt);
    }
    return Number(stmt.get(this.namespace)!.revision);
  }

  private reader(view: MemoryReadView): DatabaseSync {
    this.assertOpen();
    const db = this.readers.get(view);
    if (!db) throw new Error("Memory read view is closed or belongs to another backend");
    return db;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Memory backend is closed");
  }
}

function hybridLexicalCacheKey(query: MemoryEntityQuery & { text: string }): string {
  return requestHash({
    text: query.text,
    scope: query.scope,
    excludeScope: query.excludeScope,
    sessionId: query.sessionId,
    nodeId: query.nodeId,
    nodeIds: query.nodeIds,
    nodeName: query.nodeName,
    stateKey: query.stateKey,
    exactText: query.exactText,
    sourceMessageId: query.sourceMessageId,
    supersedesId: query.supersedesId,
    claimMemoryId: query.claimMemoryId,
    consolidatedFrom: query.consolidatedFrom,
    eventTimeFrom: query.eventTimeFrom,
    eventTimeTo: query.eventTimeTo,
    connectedTo: query.connectedTo,
    limit: query.limit ?? 100,
    offset: query.offset ?? 0,
  });
}

function collectHybridLexicalHits(
  db: DatabaseSync,
  namespace: string,
  query: MemoryEntityQuery,
  expression: string,
  surfaceExpr: string,
  vectorById: ReadonlyMap<string, MemoryVectorCandidate>,
): Map<string, { entity: Extract<MemoryEntity, { kind: "memory" }>; bm25: number }> {
  const rowsById = new Map<string, Record<string, unknown>>();
  if (expression) {
    for (const row of readRelationalLexicalMemoryRows(db, namespace, query, expression)) {
      rowsById.set(String(row.id), row);
    }
  }
  if (surfaceExpr) {
    for (const row of readRelationalLexicalMemoryRows(
      db,
      namespace,
      query,
      surfaceExpr,
      "nmg_memory_surface_fts",
    )) {
      const bm25 = Number(row.bm25) * SURFACE_TRIGRAM_WEIGHT;
      const id = String(row.id);
      const existing = rowsById.get(id);
      if (existing) existing.bm25 = Number(existing.bm25) + bm25;
      else rowsById.set(id, { ...row, bm25 });
    }
  }
  if (!rowsById.size && query.text) {
    const rescued = fallbackLexicalMemoryScores(
      db,
      namespace,
      query.text,
      undefined,
      query.limit ?? 64,
    );
    if (rescued.size) {
      const ids = [...rescued.keys()];
      const filter = buildMemoryQueryFilter(
        namespace,
        { ...query, ids, text: undefined, limit: ids.length },
        "m",
      );
      const rescuedRows = db
        .prepare(`SELECT ${MEMORY_SELECT_COLUMNS} FROM nmg_memories m WHERE ${filter.sql}`)
        .all(...filter.bind) as Array<Record<string, unknown>>;
      for (const row of rescuedRows) {
        const id = String(row.id);
        rowsById.set(id, { ...row, bm25: rescued.get(id) ?? 0 });
      }
    }
  }
  const { memories } = hydrateMemoriesFromRows(
    db,
    namespace,
    [...rowsById].flatMap(([id, row]) => (vectorById.has(id) ? [] : [row])),
  );
  const memoryById = new Map(memories.map((memory) => [memory.id, memory]));
  return new Map(
    [...rowsById].map(([id, row]) => [
      id,
      {
        entity: vectorById.get(id)?.entity ?? { kind: "memory", value: memoryById.get(id)! },
        bm25: Number(row.bm25),
      },
    ]),
  );
}

function eligibleIds(ids: readonly string[], projection?: LiveCandidateProjection) {
  // The posting index includes every record, including rows with no CJK terms.
  return ids === projection?.ids ? projection.cjkPostings.idToProjRow : new Set(ids);
}

function readSnapshotTermMatches(
  db: DatabaseSync,
  namespace: string,
  text: string,
  ids: readonly string[],
  projection?: LiveCandidateProjection,
) {
  const matches = new Map<string, string[]>();
  if (!ids.length) return matches;
  const eligible = eligibleIds(ids, projection);
  const postings = db.prepare(
    `SELECT substr(r.key, 8) AS id FROM nmg_memory_fts
     CROSS JOIN nmg_memory_fts_rows r ON r.namespace=? AND r.fts_rowid=nmg_memory_fts.rowid
     WHERE nmg_memory_fts MATCH ? AND r.key GLOB 'memory:*'`,
  );
  for (const { term, expression } of ftsTermExpressions(text)) {
    for (const { id: value } of postings.iterate(namespace, expression)) {
      const id = String(value);
      if (!eligible.has(id)) continue;
      const terms = matches.get(id);
      if (terms) terms.push(term);
      else matches.set(id, [term]);
    }
  }
  return matches;
}

function attachHiddenHandle<T extends object>(target: T, key: PropertyKey, value: unknown): void {
  if (value !== undefined) {
    Object.defineProperty(target, key, { value, enumerable: false, configurable: true });
  }
}

function attachHybridPageColumns(
  page: MemoryHybridPage,
  matchOnly: boolean,
  matched: unknown,
  projection: LiveCandidateProjection | undefined,
  ids: readonly string[],
  lexical: ReturnType<typeof readCrossBm25> | undefined,
  res: { readonly rawScores?: Float64Array; readonly alignedSlots?: Int32Array },
  buildCandidates: () => MemoryHybridPage["candidates"],
): MemoryHybridPage {
  const canColumnar =
    !matchOnly &&
    !matched &&
    projection &&
    ids === projection.ids &&
    res.rawScores !== undefined &&
    res.alignedSlots !== undefined;
  if (!canColumnar) {
    page.candidates = buildCandidates();
    return page;
  }
  let cached: MemoryHybridPage["candidates"] | undefined;
  Object.defineProperty(page, "candidates", {
    enumerable: true,
    configurable: true,
    get: () => (cached ??= buildCandidates()),
  });
  const bm25 =
    lexical && "values" in lexical && lexical.values instanceof Float64Array
      ? lexical.values
      : undefined;
  const columns: HybridCandidateColumns = {
    memories: projection.records,
    ...(bm25 ? { bm25 } : {}),
    vectorRaw: res.rawScores,
    vectorSlots: res.alignedSlots,
    sourceSessionId: projection.turnSessionIds,
    turnOrdinal: projection.turnOrdinals,
    normalizedStatements: projection.normalizedStatementList,
  };
  attachHiddenHandle(page, "columns", columns);
  return page;
}

function canScanIndexableProjection(query: MemoryEntityQuery): boolean {
  return (
    query.kind === "memory" &&
    !query.text &&
    canProjectCandidateQuery(query) &&
    query.nodeName === undefined &&
    query.sourceMessageId === undefined &&
    query.claimMemoryId === undefined &&
    query.connectedTo === undefined
  );
}

function accumulateProjectedBm25(
  db: DatabaseSync,
  table: string,
  expr: string,
  weight: number,
  ftsRowidToId: ReadonlyMap<number, string>,
  add: (id: string, score: number) => void,
): void {
  if (!expr) return;
  const statement = db.prepare(`SELECT rowid, -rank FROM ${table} WHERE ${table} MATCH ?`);
  statement.setReturnArrays(true);
  for (const row of statement.iterate(expr)) {
    const id = ftsRowidToId.get(Number(row[0]));
    if (id !== undefined) add(id, Number(row[1]) * weight);
  }
}

function projectedBm25(ids: readonly string[], projection: LiveCandidateProjection) {
  if (ids === projection.ids) {
    const rows = projection.cjkPostings.idToProjRow;
    const scores = new Float64Array(ids.length);
    return {
      values: scores,
      add(id: string, score: number) {
        const row = rows.get(id);
        if (row !== undefined) scores[row]! += score;
      },
      get(id: string) {
        const row = rows.get(id);
        return row === undefined ? undefined : scores[row];
      },
    };
  }
  const eligible = new Set(ids);
  const scores = new Map<string, number>();
  return {
    add(id: string, score: number) {
      if (eligible.has(id)) scores.set(id, (scores.get(id) ?? 0) + score);
    },
    get: (id: string) => scores.get(id),
  };
}

function readCrossBm25Small(
  db: DatabaseSync,
  namespace: string,
  expression: string,
  surfaceExpr: string,
  ids: readonly string[],
  scores: Map<string, number>,
  proximityExpr = "",
): Map<string, number> {
  const wanted = new Map(
    db
      .prepare(
        `SELECT r.fts_rowid, wanted.value AS id
      FROM json_each(?) wanted CROSS JOIN nmg_memory_fts_rows r
        ON r.namespace=? AND r.key='memory:' || wanted.value`,
      )
      .all(JSON.stringify(ids), namespace)
      .map((row) => [row.fts_rowid, String(row.id)]),
  );
  if (!wanted.size) return scores;
  const rowids = JSON.stringify([...wanted.keys()]);
  const accumulate = (table: string, expr: string, weight: number): void => {
    if (!expr) return;
    // Keep one MATCH cursor per table. Plain rowid IN restarts MATCH per rowid.
    for (const row of db
      .prepare(
        `SELECT rowid, -rank AS score FROM ${table}
         WHERE ${table} MATCH ?
           AND +rowid IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`,
      )
      .iterate(expr, rowids)) {
      const id = wanted.get(row.rowid);
      if (id !== undefined) scores.set(id, (scores.get(id) ?? 0) + Number(row.score) * weight);
    }
  };
  accumulate("nmg_memory_fts", expression, 1);
  accumulate("nmg_memory_surface_fts", surfaceExpr, SURFACE_TRIGRAM_WEIGHT);
  accumulate("nmg_memory_fts", proximityExpr, PROXIMITY_NEAR_WEIGHT);
  return scores;
}

function readCrossBm25Large(
  db: DatabaseSync,
  namespace: string,
  expression: string,
  surfaceExpr: string,
  ids: readonly string[],
  scores: Map<string, number>,
  proximityExpr = "",
): Map<string, number> {
  const eligible = new Set(ids);
  const accumulate = (table: string, expr: string, weight: number): void => {
    if (!expr) return;
    // Drive from FTS5 MATCH into the covering rowid index (avoid json_each).
    const stmt = db.prepare(
      `SELECT substr(r.key, 8), -f.rank
       FROM ${table} f
       CROSS JOIN nmg_memory_fts_rows r
         ON r.namespace = ? AND r.fts_rowid = f.rowid AND r.key GLOB 'memory:*'
       WHERE ${table} MATCH ?`,
    );
    stmt.setReturnArrays(true);
    for (const row of stmt.iterate(namespace, expr)) {
      const id = String(row[0]);
      if (eligible.has(id)) scores.set(id, (scores.get(id) ?? 0) + Number(row[1]) * weight);
    }
  };
  accumulate("nmg_memory_fts", expression, 1);
  accumulate("nmg_memory_surface_fts", surfaceExpr, SURFACE_TRIGRAM_WEIGHT);
  accumulate("nmg_memory_fts", proximityExpr, PROXIMITY_NEAR_WEIGHT);
  return scores;
}

const PROGRESSIVE_PROJECTION_MAX_ROWS = 50_000;

function pickProjectedMemories(
  proj: LiveCandidateProjection,
  query: Partial<MemoryEntityQuery>,
  wantedIds: readonly string[],
  borrowFrozen: boolean,
): MemoryRecord[] {
  return pickLiveCandidateProjection(proj, query, wantedIds, borrowFrozen);
}

type FtsMemoryTable = "nmg_memory_fts" | "nmg_memory_surface_fts";

interface ProgressiveLexicalResult {
  readonly scores: Map<string, number>;
  readonly topIds: string[];
  readonly primaryTable?: FtsMemoryTable;
  readonly globalLexicalMoments?: import("../../compute/progressive-vectors.ts").ProgressiveMoments;
}

interface PreparedLexicalPass {
  readonly key: string;
  readonly lexical: ProgressiveLexicalResult;
  readonly byRowid?: ReadonlyMap<number, number>;
}

function progressiveLexicalKey(
  db: DatabaseSync,
  text: string,
  filter: ReturnType<typeof buildMemoryQueryFilter>,
): string {
  // FTS5 document frequency spans namespaces. Their heads only advance on
  // memory writes, so publishing piggybacked vectors leaves this stamp intact.
  const stamp = prepareCached(db, "SELECT sum(revision) AS revision FROM nmg_memory_head").get()!;
  return JSON.stringify([text, filter.sql, filter.bind, stamp.revision]);
}

function restorePrimaryScores(
  db: DatabaseSync,
  namespace: string,
  prepared: PreparedLexicalPass,
  vectorIds: readonly string[],
): ProgressiveLexicalResult {
  const { lexical, byRowid } = prepared;
  // The supplementary surface and NEAR scans add into this map in place.
  const scores = new Map(lexical.scores);
  if (byRowid?.size) {
    for (const [rowid, id] of resolveFtsRowidsForIds(db, namespace, vectorIds)) {
      const score = byRowid.get(rowid);
      if (score !== undefined) scores.set(id, score);
    }
  }
  return { ...lexical, scores };
}

function isSingleNamespaceMemoryFts(db: DatabaseSync, namespace: string): boolean {
  const foreign = db
    .prepare(
      "SELECT 1 FROM nmg_memory_fts_rows WHERE namespace != ? AND key GLOB 'memory:*' LIMIT 1",
    )
    .get(namespace);
  return foreign === undefined;
}

function resolveFtsRowidsForIds(
  db: DatabaseSync,
  namespace: string,
  ids: readonly string[],
): Map<number, string> {
  const map = new Map<number, string>();
  if (ids.length === 0) return map;
  const stmt = db.prepare(
    `SELECT r.fts_rowid, wanted.value
     FROM json_each(?) wanted
     CROSS JOIN nmg_memory_fts_rows r
       ON r.namespace = ? AND r.key = 'memory:' || wanted.value`,
  );
  stmt.setReturnArrays(true);
  for (const row of stmt.all(JSON.stringify(ids), namespace) as unknown as unknown[][]) {
    map.set(Number(row[0]), String(row[1]));
  }
  return map;
}

function mapFtsRowidsToIds(
  db: DatabaseSync,
  namespace: string,
  rowids: readonly number[],
): Map<number, string> {
  const map = new Map<number, string>();
  if (rowids.length === 0) return map;
  const stmt = db.prepare(
    `SELECT r.fts_rowid, substr(r.key, 8)
     FROM json_each(?) wanted
     CROSS JOIN nmg_memory_fts_rows r
       ON r.namespace = ? AND r.fts_rowid = CAST(wanted.value AS INTEGER) AND r.key GLOB 'memory:*'`,
  );
  stmt.setReturnArrays(true);
  for (const row of stmt.all(JSON.stringify(rowids), namespace) as unknown as unknown[][]) {
    map.set(Number(row[0]), String(row[1]));
  }
  return map;
}

function pushTopFtsHeap(
  heapScore: Float64Array,
  heapRowid: Float64Array,
  heapLen: number,
  cap: number,
  score: number,
  rowid: number,
): number {
  if (cap <= 0) return 0;
  if (heapLen < cap) {
    let i = heapLen;
    heapScore[i] = score;
    heapRowid[i] = rowid;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (heapScore[parent]! <= heapScore[i]!) break;
      const ts = heapScore[parent]!;
      heapScore[parent] = heapScore[i]!;
      heapScore[i] = ts;
      const tr = heapRowid[parent]!;
      heapRowid[parent] = heapRowid[i]!;
      heapRowid[i] = tr;
      i = parent;
    }
    return heapLen + 1;
  }
  if (score <= heapScore[0]!) return heapLen;
  heapScore[0] = score;
  heapRowid[0] = rowid;
  let i = 0;
  while (true) {
    const left = (i << 1) + 1;
    const right = left + 1;
    let smallest = i;
    if (left < cap && heapScore[left]! < heapScore[smallest]!) smallest = left;
    if (right < cap && heapScore[right]! < heapScore[smallest]!) smallest = right;
    if (smallest === i) break;
    const ts = heapScore[i]!;
    heapScore[i] = heapScore[smallest]!;
    heapScore[smallest] = ts;
    const tr = heapRowid[i]!;
    heapRowid[i] = heapRowid[smallest]!;
    heapRowid[smallest] = tr;
    i = smallest;
  }
  return heapLen;
}

function finalizeSinglePassTopIds(
  db: DatabaseSync,
  namespace: string,
  heapRowid: Float64Array,
  heapScore: Float64Array,
  heapLen: number,
  weight: number,
  scores: Map<string, number>,
  preloadedRowidToId?: ReadonlyMap<number, string>,
): string[] {
  if (heapLen === 0) return [];
  let rowidToId: ReadonlyMap<number, string>;
  if (preloadedRowidToId) {
    rowidToId = preloadedRowidToId;
  } else {
    const rowids = new Array<number>(heapLen);
    for (let i = 0; i < heapLen; i++) rowids[i] = heapRowid[i]!;
    rowidToId = mapFtsRowidsToIds(db, namespace, rowids);
  }
  const items: { id: string; score: number }[] = [];
  for (let i = 0; i < heapLen; i++) {
    const id = rowidToId.get(heapRowid[i]!);
    if (id === undefined) continue;
    const weighted = heapScore[i]! * weight;
    scores.set(id, weighted);
    items.push({ id, score: weighted });
  }
  items.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : Number(a.id > b.id)));
  const seen = new Set<string>();
  const topIds: string[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    topIds.push(item.id);
  }
  return topIds;
}

const PROGRESSIVE_FTS_PRUNE_MIN_ROWS = 5_000;
const PROGRESSIVE_FTS_DF_CACHE_MAX = 4_096;

interface FtsHighDfCache {
  version: number;
  changes: number;
  totalRows: number;
  highDf: Map<string, boolean>;
}

const ftsHighDfCaches = new WeakMap<DatabaseSync, FtsHighDfCache>();

function getFtsHighDfCache(db: DatabaseSync): FtsHighDfCache {
  const version = Number(db.prepare("PRAGMA data_version").get()!.data_version);
  const changes = Number(db.prepare("SELECT total_changes() AS n").get()!.n);
  const cached = ftsHighDfCaches.get(db);
  if (cached && cached.version === version && cached.changes === changes) return cached;
  const totalRows = Number(db.prepare("SELECT COUNT(*) AS n FROM nmg_memory_fts").get()!.n);
  const next: FtsHighDfCache = { version, changes, totalRows, highDf: new Map() };
  ftsHighDfCaches.set(db, next);
  return next;
}

function isHighDfFtsTerm(db: DatabaseSync, cache: FtsHighDfCache, quotedTerm: string): boolean {
  const hit = cache.highDf.get(quotedTerm);
  if (hit !== undefined) return hit;
  const offset = Math.floor(cache.totalRows * 0.5);
  const row = db
    .prepare("SELECT 1 FROM nmg_memory_fts WHERE nmg_memory_fts MATCH ? LIMIT 1 OFFSET ?")
    .get(quotedTerm, offset);
  const high = row !== undefined;
  if (cache.highDf.size >= PROGRESSIVE_FTS_DF_CACHE_MAX) cache.highDf.clear();
  cache.highDf.set(quotedTerm, high);
  return high;
}

/**
 * Drop FTS5 OR terms whose document frequency exceeds 0.5 * N, where SQLite's
 * RSJ-IDF clamps to 1e-6. Uses MATCH with the table's own tokenizer so Porter
 * stemming matches exactly, and keeps all terms when every term is high-DF.
 */
export function pruneHighDfFtsExpression(
  db: DatabaseSync,
  queryText: string,
  minRows = PROGRESSIVE_FTS_PRUNE_MIN_ROWS,
): string {
  const terms = ftsExpressionTerms(queryText);
  if (terms.length <= 1) return terms[0] ?? "";
  const cache = getFtsHighDfCache(db);
  if (cache.totalRows < minRows) return terms.join(" OR ");
  const informative = terms.filter((term) => !isHighDfFtsTerm(db, cache, term));
  return (informative.length > 0 ? informative : terms).join(" OR ");
}

const arrayStatementCache = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

function cachedArrayStatement(db: DatabaseSync, sql: string): StatementSync {
  let bySql = arrayStatementCache.get(db);
  if (!bySql) {
    bySql = new Map();
    arrayStatementCache.set(db, bySql);
  }
  let stmt = bySql.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    stmt.setReturnArrays(true);
    bySql.set(sql, stmt);
  }
  return stmt;
}

const noopRecordExtra = () => {};

function buildExtraRowidLookup(
  vectorCandidateIds: readonly string[],
  idToFtsRowid: ReadonlyMap<string, number>,
): Map<number, string> {
  const out = new Map<number, string>();
  for (let i = 0; i < vectorCandidateIds.length; i++) {
    const id = vectorCandidateIds[i]!;
    const rowid = idToFtsRowid.get(id);
    if (rowid !== undefined) out.set(rowid, id);
  }
  return out;
}

function openMaskedLexicalCursor(
  db: DatabaseSync,
  primaryTable: FtsMemoryTable,
  primaryExpr: string,
  vectorCandidateIds: readonly string[],
  ftsFilter: FtsRowidFilter,
): {
  iter: IterableIterator<unknown[]>;
  recordExtra: (
    row: unknown[],
    rowid: number,
    weightedScore: number,
    scores: Map<string, number>,
  ) => void;
} {
  const sql =
    ftsFilter.mask === null
      ? `SELECT rowid, -rank FROM ${primaryTable} WHERE ${primaryTable} MATCH ? AND rowid BETWEEN ? AND ?`
      : `SELECT rowid, -rank FROM ${primaryTable} WHERE ${primaryTable} MATCH ? AND rowid BETWEEN ? AND ? AND substr(?, rowid - ? + 1, 1) = x'01'`;
  const stmt = cachedArrayStatement(db, sql);
  const iter = (
    ftsFilter.mask === null
      ? stmt.iterate(primaryExpr, ftsFilter.lo, ftsFilter.hi)
      : stmt.iterate(primaryExpr, ftsFilter.lo, ftsFilter.hi, ftsFilter.mask, ftsFilter.lo)
  ) as IterableIterator<unknown[]>;
  const extraRowidToId = buildExtraRowidLookup(vectorCandidateIds, ftsFilter.idToFtsRowid);
  return {
    iter,
    recordExtra:
      extraRowidToId.size === 0
        ? noopRecordExtra
        : (_row, rowid, weightedScore, scores) => {
            const id = extraRowidToId.get(rowid);
            if (id !== undefined) scores.set(id, weightedScore);
          },
  };
}

function openSinglePassLexicalCursor(
  db: DatabaseSync,
  namespace: string,
  primaryTable: FtsMemoryTable,
  primaryExpr: string,
  vectorCandidateIds: readonly string[],
  ftsFilter?: FtsRowidFilter,
): {
  iter: IterableIterator<unknown[]>;
  recordExtra: (
    row: unknown[],
    rowid: number,
    weightedScore: number,
    scores: Map<string, number>,
  ) => void;
} {
  if (isSingleNamespaceMemoryFts(db, namespace)) {
    const extraRowidToId = resolveFtsRowidsForIds(db, namespace, vectorCandidateIds);
    const stmt = db.prepare(
      `SELECT rowid, -rank FROM ${primaryTable} WHERE ${primaryTable} MATCH ?`,
    );
    stmt.setReturnArrays(true);
    return {
      iter: stmt.iterate(primaryExpr) as IterableIterator<unknown[]>,
      recordExtra: (_row, rowid, weightedScore, scores) => {
        const extraId = extraRowidToId.get(rowid);
        if (extraId !== undefined) scores.set(extraId, weightedScore);
      },
    };
  }
  if (ftsFilter) {
    return openMaskedLexicalCursor(db, primaryTable, primaryExpr, vectorCandidateIds, ftsFilter);
  }
  const extraIdSet = new Set(vectorCandidateIds);
  const stmt = db.prepare(
    `SELECT f.rowid, -f.rank, substr(r.key, 8)
     FROM ${primaryTable} f
     CROSS JOIN nmg_memory_fts_rows r
       ON r.namespace = ? AND r.fts_rowid = f.rowid AND r.key GLOB 'memory:*'
     WHERE ${primaryTable} MATCH ?`,
  );
  stmt.setReturnArrays(true);
  return {
    iter: stmt.iterate(namespace, primaryExpr) as IterableIterator<unknown[]>,
    recordExtra: (row, _rowid, weightedScore, scores) => {
      const id = String(row[2]);
      if (extraIdSet.has(id)) scores.set(id, weightedScore);
    },
  };
}

function readProgressiveLexicalSinglePass(
  db: DatabaseSync,
  namespace: string,
  queryText: string,
  maxLexicalIds: number,
  vectorCandidateIds: readonly string[],
  ftsFilter?: FtsRowidFilter,
  byRowid?: Map<number, number>,
): ProgressiveLexicalResult {
  const expression = pruneHighDfFtsExpression(db, queryText);
  const surfaceExpr = surfaceTrigramExpression(queryText);
  const primaryTable: FtsMemoryTable = expression ? "nmg_memory_fts" : "nmg_memory_surface_fts";
  const primaryExpr = expression || surfaceExpr;
  const scores = new Map<string, number>();
  if (!primaryExpr) return { topIds: [], scores, primaryTable };
  const weight = expression ? 1 : SURFACE_TRIGRAM_WEIGHT;
  const cap = Math.max(0, maxLexicalIds);
  const heapScore = new Float64Array(cap);
  const heapRowid = new Float64Array(cap);
  let heapLen = 0;
  let totalMatched = 0;
  let positiveCount = 0;
  let mean = 0;
  let m2 = 0;
  const { iter, recordExtra } = openSinglePassLexicalCursor(
    db,
    namespace,
    primaryTable,
    primaryExpr,
    vectorCandidateIds,
    ftsFilter,
  );
  for (const row of iter) {
    const rowid = Number(row[0]);
    const rawScore = Number(row[1]);
    totalMatched += 1;
    if (rawScore > 0) {
      positiveCount += 1;
      const delta = rawScore - mean;
      mean += delta / positiveCount;
      m2 += delta * (rawScore - mean);
    }
    if (byRowid) byRowid.set(rowid, rawScore * weight);
    else recordExtra(row, rowid, rawScore * weight, scores);
    heapLen = pushTopFtsHeap(heapScore, heapRowid, heapLen, cap, rawScore, rowid);
  }
  const topIds = finalizeSinglePassTopIds(
    db,
    namespace,
    heapRowid,
    heapScore,
    heapLen,
    weight,
    scores,
    ftsFilter?.ftsRowidToId,
  );
  const globalLexicalMoments =
    totalMatched > cap && positiveCount > 0
      ? { count: positiveCount, mean: mean * weight, m2: m2 * weight * weight }
      : undefined;
  return { topIds, scores, primaryTable, globalLexicalMoments };
}

function scoreShortlistSupplementaryBm25(
  db: DatabaseSync,
  namespace: string,
  queryText: string,
  ids: readonly string[],
  baseScores: Map<string, number>,
  skipPrimaryTable: FtsMemoryTable,
): Map<string, number> {
  if (ids.length === 0) return baseScores;
  const expression = skipPrimaryTable === "nmg_memory_fts" ? "" : ftsExpression(queryText);
  const surfaceExpr =
    skipPrimaryTable === "nmg_memory_surface_fts" ? "" : surfaceTrigramExpression(queryText);
  const proximityExpr = ftsProximityExpression(queryText);
  if (!expression && !surfaceExpr && !proximityExpr) return baseScores;
  return readCrossBm25Small(db, namespace, expression, surfaceExpr, ids, baseScores, proximityExpr);
}

function resolveProgressiveBm25Scores(
  db: DatabaseSync,
  namespace: string,
  queryText: string,
  wantedIds: readonly string[],
  lexical: ProgressiveLexicalResult,
  trace?: EvaluationTrace,
): Map<string, number> {
  if (lexical.primaryTable) {
    return measureEvaluation(trace, "sqliteBm25Responses", () =>
      scoreShortlistSupplementaryBm25(
        db,
        namespace,
        queryText,
        wantedIds,
        lexical.scores,
        lexical.primaryTable!,
      ),
    );
  }
  return lexical.scores;
}

function isUnfilteredLexicalQuery(
  query: Partial<MemoryEntityQuery>,
  filter: ReturnType<typeof buildMemoryQueryFilter>,
): boolean {
  return (
    filter.metadataOnly &&
    query.scope === undefined &&
    query.excludeScope === undefined &&
    !query.sessionId
  );
}

function positiveScoreMoments(
  scores: ReadonlyMap<string, number>,
): import("../../compute/progressive-vectors.ts").ProgressiveMoments {
  let count = 0;
  let mean = 0;
  let m2 = 0;
  for (const value of scores.values()) {
    if (!(value > 0)) continue;
    count += 1;
    const delta = value - mean;
    mean += delta / count;
    m2 += delta * (value - mean);
  }
  return { count, mean, m2 };
}

function selectTopLexicalIds(scores: ReadonlyMap<string, number>, limit: number): string[] {
  const cap = Math.max(0, limit);
  if (cap === 0 || scores.size === 0) return [];
  if (scores.size <= cap) return [...scores.keys()];
  const entries = [...scores.entries()];
  entries.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : Number(a[0] > b[0])));
  const topIds = new Array<string>(cap);
  for (let i = 0; i < cap; i++) topIds[i] = entries[i]![0];
  return topIds;
}

function readFilteredLexicalScores(
  db: DatabaseSync,
  namespace: string,
  filter: ReturnType<typeof buildMemoryQueryFilter>,
  queryText: string,
  maxLexicalIds: number,
): ProgressiveLexicalResult {
  const scores = new Map<string, number>();
  const expression = ftsExpression(queryText);
  const surfaceExpr = surfaceTrigramExpression(queryText);
  const proximityExpr = ftsProximityExpression(queryText);
  if (!expression && !surfaceExpr && !proximityExpr) return { scores, topIds: [] };
  const accumulate = (table: string, expr: string, weight: number): void => {
    if (!expr) return;
    const stmt = db.prepare(
      `SELECT m.id, -f.rank
       FROM ${table} f
       CROSS JOIN nmg_memory_fts_rows r
         ON r.namespace = ? AND r.fts_rowid = f.rowid AND r.key GLOB 'memory:*'
       CROSS JOIN nmg_memories m
         ON m.namespace = ? AND m.id = substr(r.key, 8)
       WHERE ${table} MATCH ? AND ${filter.sql} AND ${INDEXABLE_MEMORY}`,
    );
    stmt.setReturnArrays(true);
    for (const row of stmt.iterate(namespace, namespace, expr, ...filter.bind)) {
      const id = String(row[0]);
      scores.set(id, (scores.get(id) ?? 0) + Number(row[1]) * weight);
    }
  };
  accumulate("nmg_memory_fts", expression, 1);
  accumulate("nmg_memory_surface_fts", surfaceExpr, SURFACE_TRIGRAM_WEIGHT);
  accumulate("nmg_memory_fts", proximityExpr, PROXIMITY_NEAR_WEIGHT);
  const topIds = selectTopLexicalIds(scores, maxLexicalIds);
  const globalLexicalMoments =
    scores.size > maxLexicalIds ? positiveScoreMoments(scores) : undefined;
  return { scores, topIds, globalLexicalMoments };
}

function loadAllowedMemoryIds(
  db: DatabaseSync,
  filter: ReturnType<typeof buildMemoryQueryFilter>,
): ReadonlySet<string> {
  return new Set(
    db
      .prepare(`SELECT m.id FROM nmg_memories m WHERE ${filter.sql} AND ${INDEXABLE_MEMORY}`)
      .all(...filter.bind)
      .map((row) => String(row.id)),
  );
}

function unionIdLists(first: readonly string[], second: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of first) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  for (const id of second) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function loadFilteredMemoriesByIds(
  db: DatabaseSync,
  namespace: string,
  filter: ReturnType<typeof buildMemoryQueryFilter>,
  ids: readonly string[],
): MemoryRecord[] {
  if (ids.length === 0) return [];
  const rows = prepareCached(
    db,
    `SELECT ${MEMORY_SELECT_COLUMNS}
     FROM json_each(?) wanted
     CROSS JOIN nmg_memories m ON m.id = wanted.value
     WHERE ${filter.sql} AND ${INDEXABLE_MEMORY}
     ORDER BY m.id ASC`,
  ).all(JSON.stringify(ids), ...filter.bind) as Record<string, unknown>[];
  return hydrateMemoriesFromRows(db, namespace, rows).memories;
}

function readProjectedCrossBm25(
  db: DatabaseSync,
  namespace: string,
  expression: string,
  surfaceExpr: string,
  ids: readonly string[],
  projection: LiveCandidateProjection,
  proximityExpr: string,
  rawText: string,
) {
  const { ftsRowidToId } = projection;
  const projected = projectedBm25(ids, projection);
  let hasHit = false;
  const add = (id: string, score: number) => {
    hasHit = true;
    projected.add(id, score);
  };
  if (expression || surfaceExpr) {
    accumulateProjectedBm25(db, "nmg_memory_fts", expression, 1, ftsRowidToId, add);
    accumulateProjectedBm25(
      db,
      "nmg_memory_surface_fts",
      surfaceExpr,
      SURFACE_TRIGRAM_WEIGHT,
      ftsRowidToId,
      add,
    );
    accumulateProjectedBm25(
      db,
      "nmg_memory_fts",
      proximityExpr,
      PROXIMITY_NEAR_WEIGHT,
      ftsRowidToId,
      add,
    );
  }
  if (!hasHit && rawText) {
    const eligible = ids === projection.ids ? projection.cjkPostings.idToProjRow : new Set(ids);
    for (const [id, score] of fallbackLexicalMemoryScores(db, namespace, rawText, eligible)) {
      projected.add(id, score);
    }
  }
  return projected;
}

function readCrossBm25(
  db: DatabaseSync,
  namespace: string,
  expression: string,
  surfaceExpr: string,
  ids: readonly string[],
  projection?: LiveCandidateProjection,
  proximityExpr = "",
  rawText = "",
) {
  const scores = new Map<string, number>();
  if (!ids.length) return scores;
  if (projection) {
    return readProjectedCrossBm25(
      db,
      namespace,
      expression,
      surfaceExpr,
      ids,
      projection,
      proximityExpr,
      rawText,
    );
  }
  if (expression || surfaceExpr) {
    if (ids.length <= 512) {
      readCrossBm25Small(db, namespace, expression, surfaceExpr, ids, scores, proximityExpr);
    } else {
      readCrossBm25Large(db, namespace, expression, surfaceExpr, ids, scores, proximityExpr);
    }
  }
  if (!scores.size && rawText) {
    for (const [id, score] of fallbackLexicalMemoryScores(db, namespace, rawText, new Set(ids))) {
      scores.set(id, score);
    }
  }
  return scores;
}

function sourceTurns(db: DatabaseSync, namespace: string, ids: string[]) {
  return readSourceTurnMetadata(db, namespace, [...new Set(ids.filter(Boolean))]);
}

function withSourceTurnMetadata(
  db: DatabaseSync,
  namespace: string,
  candidates: Array<MemoryVectorCandidate & { bm25: number }>,
  bySource = sourceTurns(
    db,
    namespace,
    candidates.map(({ entity }) => entity.value.evidenceId),
  ),
): MemoryHybridPage["candidates"] {
  return candidates.map((item) => {
    const meta = bySource.get(item.entity.value.evidenceId);
    return meta ? { ...item, sourceSessionId: meta.sessionId, turnOrdinal: meta.ordinal } : item;
  });
}
