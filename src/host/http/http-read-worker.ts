import { parentPort, workerData } from "node:worker_threads";
import { SqliteMemoryBackend } from "../../backends/sqlite/sqlite-backend.ts";
import type { MemoryVectorQuery } from "../../backends/backend.ts";
import type { SharedVectorReadState } from "../../backends/sqlite/sqlite-vectors.ts";
import { UnifiedRuntimeScheduler } from "../../compute/runtime/scheduler.ts";
import { SchedulingDomain } from "../../compute/runtime/worker-pool.ts";
import { MemoryEngine } from "../../engine/engine.ts";
import type { MemoryQueryOptions } from "../../engine/hydration.ts";

export interface ReadWorkerInit {
  readonly databasePath: string;
  readonly disableCandidateProjection: boolean;
  readonly maxCachedNamespaces: number;
}

export interface ReadWorkerSearchMessage {
  readonly id: number;
  readonly namespace: string;
  readonly text: string;
  readonly options: MemoryQueryOptions;
  readonly semantic?: MemoryVectorQuery;
  readonly sharedState?: SharedVectorReadState;
}

export interface ReadWorkerCloseMessage {
  readonly close: true;
}

type ReadWorkerRequest = ReadWorkerSearchMessage | ReadWorkerCloseMessage;

interface CachedNamespace {
  readonly backend: SqliteMemoryBackend;
  readonly engine: MemoryEngine;
}

const init = workerData as ReadWorkerInit;
const maxCached = Math.max(1, Math.floor(init.maxCachedNamespaces || 64));
// Zero nested worker pools: each read worker owns the full search pipeline on its core.
const inlineScheduler = new UnifiedRuntimeScheduler({
  domain: new SchedulingDomain("read-worker-inline", []),
});
const cache = new Map<string, CachedNamespace>();

function getOrOpenNamespace(namespace: string): CachedNamespace {
  const existing = cache.get(namespace);
  if (existing) {
    cache.delete(namespace);
    cache.set(namespace, existing);
    return existing;
  }
  if (cache.size >= maxCached) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      const oldest = cache.get(oldestKey);
      cache.delete(oldestKey);
      if (oldest) void oldest.backend.close();
    }
  }
  const backend = new SqliteMemoryBackend(
    init.databasePath,
    namespace,
    false,
    { sharedVectors: true },
    false,
    init.disableCandidateProjection,
  );
  const engine = new MemoryEngine(backend, undefined, { scheduler: inlineScheduler });
  const entry = { backend, engine };
  cache.set(namespace, entry);
  return entry;
}

async function handleSearch(msg: ReadWorkerSearchMessage): Promise<void> {
  try {
    const { backend, engine } = getOrOpenNamespace(msg.namespace);
    if (msg.sharedState) backend.vectorIndex.attachSharedReadState(msg.sharedState);
    const value = await engine.search(msg.text, msg.options, msg.semantic);
    parentPort!.postMessage({ id: msg.id, ok: true, value });
  } catch (error) {
    parentPort!.postMessage({
      id: msg.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function handleClose(): Promise<void> {
  const entries = [...cache.values()];
  cache.clear();
  for (const entry of entries) await entry.backend.close();
  await inlineScheduler.close();
  parentPort!.postMessage({ closed: true });
}

if (parentPort) {
  const port = parentPort;
  port.on("message", (msg: ReadWorkerRequest) => {
    if ("close" in msg) {
      void handleClose();
      return;
    }
    void handleSearch(msg);
  });
  port.postMessage({ ready: true });
}
