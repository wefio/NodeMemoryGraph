import { DatabaseSync } from "node:sqlite";
import type {
  MemoryBackend,
  MemoryVectorDocument,
  MemoryVectorIndex,
} from "../../backends/backend.ts";
import { saveEmbeddedDocuments } from "../../backends/vector-backfill.ts";
import { estimateEmbeddingTokens } from "../../providers/embedding-model-cards.ts";
import type { EmbeddingClient } from "../../providers/embedding-provider.ts";
import { resolveEmbedChunkChars } from "../../providers/text-chunking.ts";
import { memoryEmbeddingText } from "../../engine/operators/search-ranking.ts";

export interface PiggybackDoc {
  readonly namespace: string;
  readonly doc: MemoryVectorDocument;
}

export interface DrrCandidate {
  readonly namespace: string;
  readonly pending: number;
  readonly avgChars?: number;
}

/** Token-based Deficit Round Robin scheduler so heavy-document tenants cannot starve light ones. */
export class DrrNamespaceScheduler {
  private readonly quantumTokens: number;
  private readonly deficits = new Map<string, number>();

  constructor(quantumTokens = 2048) {
    this.quantumTokens = Math.max(64, Math.floor(quantumTokens));
  }

  selectNext(candidates: readonly DrrCandidate[]): string | undefined {
    const active = candidates.filter((c) => c.pending > 0);
    if (active.length === 0) {
      this.deficits.clear();
      return undefined;
    }
    const activeSet = new Set(active.map((c) => c.namespace));
    for (const ns of this.deficits.keys()) {
      if (!activeSet.has(ns)) this.deficits.delete(ns);
    }
    const cap = this.quantumTokens * 4;
    for (const candidate of active) {
      const next = Math.min(
        cap,
        (this.deficits.get(candidate.namespace) ?? 0) + this.quantumTokens,
      );
      this.deficits.set(candidate.namespace, next);
    }
    active.sort((a, b) => {
      const diff = (this.deficits.get(b.namespace) ?? 0) - (this.deficits.get(a.namespace) ?? 0);
      if (diff !== 0) return diff;
      const charsDiff = (a.avgChars ?? 0) - (b.avgChars ?? 0);
      return charsDiff !== 0 ? charsDiff : b.pending - a.pending;
    });
    return active[0]!.namespace;
  }

  charge(namespace: string, tokens: number): void {
    const cost = Math.max(1, Math.floor(tokens));
    const current = this.deficits.get(namespace) ?? 0;
    this.deficits.set(namespace, current - cost);
  }
}

export interface PiggybackPlanOptions {
  readonly batchSize: number;
  readonly maxPaddingChars?: number;
  readonly maxBatchTokens?: number;
}

/**
 * Knapsack-style piggyback packer: keeps primary urgent docs, then fills unused batch slots
 * with shortest cold docs that do not exceed the batch's existing padding ceiling or token budget.
 */
export function planPiggybackBatch(
  primary: readonly PiggybackDoc[],
  candidates: readonly PiggybackDoc[],
  options: PiggybackPlanOptions,
): { batch: PiggybackDoc[]; piggybackedCount: number } {
  const batchSize = Math.max(1, Math.floor(options.batchSize));
  if (primary.length >= batchSize || candidates.length === 0) {
    return { batch: primary.slice(0, batchSize), piggybackedCount: 0 };
  }
  const primaryMax = primary.reduce((max, item) => Math.max(max, item.doc.text.length), 0);
  const paddingCeiling = Math.max(options.maxPaddingChars ?? 256, primaryMax);
  const maxBatchTokens = Math.max(1, Math.floor(options.maxBatchTokens ?? 8192));
  const batch = [...primary];
  let usedTokens = estimateEmbeddingTokens(batch.map((item) => item.doc.text));

  const sorted = candidates
    .filter((item) => item.doc.text.length <= paddingCeiling)
    .toSorted((a, b) => a.doc.text.length - b.doc.text.length);

  for (const candidate of sorted) {
    if (batch.length >= batchSize) break;
    const cost = estimateEmbeddingTokens([candidate.doc.text]);
    if (usedTokens + cost > maxBatchTokens) continue;
    batch.push(candidate);
    usedTokens += cost;
  }
  return { batch, piggybackedCount: batch.length - primary.length };
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1").get(name),
  );
}

function queryShortOtherPendingDocs(
  databasePath: string,
  indexId: string,
  excludeNamespace: string,
  limit: number,
): PiggybackDoc[] {
  if (limit <= 0) return [];
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(databasePath, { readOnly: true });
    const hasProgressive = hasTable(db, "nmg_progressive_vectors_hot");
    const missingProgressive = hasProgressive
      ? "AND NOT EXISTS (SELECT 1 FROM nmg_progressive_vectors_hot p WHERE p.namespace = m.namespace AND p.model = ? AND p.id = m.id)"
      : "";
    const sql = `SELECT m.namespace AS namespace, m.id AS id, m.statement AS statement
      FROM nmg_memories m
      WHERE m.namespace <> ?
        AND m.status <> 'deleted' AND m.storage_state = '' AND m.has_forget = 0
        AND NOT EXISTS (
          SELECT 1 FROM nmg_memory_vectors v
          WHERE v.namespace = m.namespace AND v.model = ? AND v.id = m.id
        )
        ${missingProgressive}
      ORDER BY length(m.statement) ASC
      LIMIT ?`;
    const params = hasProgressive
      ? [excludeNamespace, indexId, indexId, limit]
      : [excludeNamespace, indexId, limit];
    const rows = db.prepare(sql).all(...params) as Array<{
      namespace: string;
      id: string;
      statement: string;
    }>;
    // Leave records requiring additional windows to their owning vector index.
    const window = resolveEmbedChunkChars();
    return rows
      .filter((row) => !window || row.statement.length <= window)
      .map((row) => {
        const statement = String(row.statement);
        return {
          namespace: String(row.namespace),
          doc: { id: String(row.id), statement, text: memoryEmbeddingText(statement) },
        };
      });
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

export interface PiggybackSnapshot {
  readonly totalPiggybacked: number;
  readonly batchesAugmented: number;
}

/** A pending limit and an egress credit both count records, even with extra vector windows. */
export function groupEmbeddingDocuments(docs: readonly MemoryVectorDocument[]) {
  const records = new Map<string, MemoryVectorDocument[]>();
  for (const doc of docs) {
    const group = records.get(doc.id);
    if (group) group.push(doc);
    else records.set(doc.id, [doc]);
  }
  return records;
}

type NamespaceClaims = {
  ids: Set<string>;
  waiters: Set<() => void>;
};

/** Shared by query seeds, namespace drains and cross-namespace batches. */
export class InFlightEmbeddingRegistry {
  private readonly inFlight = new Map<string, NamespaceClaims>();
  private readonly quarantined = new Map<string, Set<string>>();

  get busy(): boolean {
    return this.inFlight.size > 0;
  }

  get activeDocuments(): number {
    let total = 0;
    for (const active of this.inFlight.values()) total += active.ids.size;
    return total;
  }

  has(namespace: string, docId: string): boolean {
    return this.inFlight.get(namespace)?.ids.has(docId) ?? false;
  }

  unavailable(namespace: string, docId: string): boolean {
    return this.has(namespace, docId) || Boolean(this.quarantined.get(namespace)?.has(docId));
  }

  unavailableCount(namespace: string): number {
    return (
      (this.inFlight.get(namespace)?.ids.size ?? 0) + (this.quarantined.get(namespace)?.size ?? 0)
    );
  }

  quarantine(namespace: string, id: string): void {
    const skipped = this.quarantined.get(namespace) ?? new Set<string>();
    skipped.add(id);
    this.quarantined.set(namespace, skipped);
  }

  clearQuarantine(namespace: string): void {
    this.quarantined.delete(namespace);
  }

  claim(namespace: string, docs: readonly MemoryVectorDocument[]): MemoryVectorDocument[] {
    // Filter against a single snapshot so siblings of the same id travel together.
    const claimed = docs.filter((doc) => !this.unavailable(namespace, doc.id));
    if (!claimed.length) return [];
    const active = this.inFlight.get(namespace) ?? {
      ids: new Set<string>(),
      waiters: new Set<() => void>(),
    };
    for (const doc of claimed) active.ids.add(doc.id);
    this.inFlight.set(namespace, active);
    return claimed;
  }

  /** Subscribe synchronously to the next completion, including an owner in another service. */
  nextRelease(namespace: string, signal: AbortSignal): Promise<void> | undefined {
    const active = this.inFlight.get(namespace);
    if (!active || signal.aborted) return;
    return new Promise<void>((resolve) => {
      const done = () => {
        active.waiters.delete(done);
        signal.removeEventListener("abort", done);
        resolve();
      };
      active.waiters.add(done);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  release(namespace: string, docs: readonly MemoryVectorDocument[]): void {
    const active = this.inFlight.get(namespace);
    if (!active) return;
    const before = active.ids.size;
    for (const doc of docs) active.ids.delete(doc.id);
    if (active.ids.size === before) return;
    if (!active.ids.size) this.inFlight.delete(namespace);
    for (const done of active.waiters) done();
  }
}

/**
 * Shares spare embedding batch slots across namespaces without relaxing isolation:
 * vectors are computed in one transport request, then written strictly into each owning namespace.
 */
export class PiggybackBackfillCoordinator {
  private readonly databasePath: string;
  private readonly client: EmbeddingClient;
  private readonly withBackend: <T>(
    namespace: string,
    fn: (backend: MemoryBackend) => Promise<T>,
  ) => Promise<T>;
  private readonly onVectorsEmbedded?: (count: number) => void;
  private readonly inFlightRegistry?: InFlightEmbeddingRegistry;
  private totalPiggybacked = 0;
  private batchesAugmented = 0;

  constructor(options: {
    databasePath: string;
    client: EmbeddingClient;
    withBackend: <T>(namespace: string, fn: (backend: MemoryBackend) => Promise<T>) => Promise<T>;
    onVectorsEmbedded?: (count: number) => void;
    inFlightRegistry?: InFlightEmbeddingRegistry;
  }) {
    this.databasePath = options.databasePath;
    this.client = options.client;
    this.withBackend = options.withBackend;
    this.onVectorsEmbedded = options.onVectorsEmbedded;
    this.inFlightRegistry = options.inFlightRegistry;
  }

  private claimExtras(namespace: string, docs: readonly MemoryVectorDocument[]): PiggybackDoc[] {
    const batchSize = Math.max(1, this.client.batchSize ?? 10);
    if (docs.length >= batchSize) return [];
    const registry = this.inFlightRegistry;
    const candidates = queryShortOtherPendingDocs(
      this.databasePath,
      this.client.indexId,
      namespace,
      (batchSize - docs.length) * 2 + (registry?.activeDocuments ?? 0),
    ).filter((item) => !registry?.unavailable(item.namespace, item.doc.id));
    const primary = docs.map((doc) => ({ namespace, doc }));
    const { batch } = planPiggybackBatch(primary, candidates, { batchSize });
    return batch
      .slice(primary.length)
      .filter((item) => !registry || registry.claim(item.namespace, [item.doc]).length > 0);
  }

  async embedBatch(
    primaryNamespace: string,
    primaryVectorIndex: MemoryVectorIndex,
    primaryDocs: readonly MemoryVectorDocument[],
    signal: AbortSignal,
  ): Promise<void> {
    if (primaryDocs.length === 0) return;
    const extras = this.claimExtras(primaryNamespace, primaryDocs);
    if (!extras.length) {
      await saveEmbeddedDocuments(primaryVectorIndex, this.client, primaryDocs, signal);
      this.onVectorsEmbedded?.(groupEmbeddingDocuments(primaryDocs).size);
      return;
    }
    try {
      await this.executeCombinedBatch(primaryVectorIndex, primaryDocs, extras, signal);
      this.totalPiggybacked += extras.length;
      this.batchesAugmented += 1;
    } finally {
      for (const item of extras) this.inFlightRegistry?.release(item.namespace, [item.doc]);
    }
  }

  private async executeCombinedBatch(
    primaryVectorIndex: MemoryVectorIndex,
    primaryDocs: readonly MemoryVectorDocument[],
    extras: readonly PiggybackDoc[],
    signal: AbortSignal,
  ): Promise<void> {
    const texts = [
      ...new Set([...primaryDocs.map((doc) => doc.text), ...extras.map(({ doc }) => doc.text)]),
    ];
    const vectors = await (this.client.embedDocumentsForStorage?.(texts, { signal }) ??
      this.client.embedDocuments(texts, { signal }));
    signal.throwIfAborted();
    if (vectors.length !== texts.length) throw new Error("Invalid document vector batch");
    const byText = new Map(texts.map((text, index) => [text, vectors[index]!]));

    primaryVectorIndex.save(
      this.client.indexId,
      primaryDocs,
      primaryDocs.map((doc) => byText.get(doc.text)!),
    );
    this.onVectorsEmbedded?.(groupEmbeddingDocuments(primaryDocs).size);

    const byNamespace = new Map<string, MemoryVectorDocument[]>();
    for (const item of extras) {
      const list = byNamespace.get(item.namespace) ?? [];
      list.push(item.doc);
      byNamespace.set(item.namespace, list);
    }
    for (const [namespace, docs] of byNamespace) {
      await this.withBackend(namespace, async (backend) => {
        if (!backend.vectorIndex) return;
        backend.vectorIndex.save(
          this.client.indexId,
          docs,
          docs.map((doc) => byText.get(doc.text)!),
        );
        this.onVectorsEmbedded?.(docs.length);
      }).catch(() => {
        // Best-effort for piggybacked namespaces; primary write already succeeded.
      });
    }
  }

  snapshot(): PiggybackSnapshot {
    return {
      totalPiggybacked: this.totalPiggybacked,
      batchesAugmented: this.batchesAugmented,
    };
  }
}
