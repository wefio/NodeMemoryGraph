import type { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { openVectorDatabase } from "./sqlite-vec-index.ts";

export const MAX_SHARED_IDLE_READERS = 8;

const hubs = new Map<string, SharedSqliteHub>();

export interface SharedSqliteHubStats {
  readonly hubs: number;
  readonly refs: number;
  readonly idleReaders: number;
}

/** Shared writer + bounded read-only connection pool for one SQLite WAL file. */
export class SharedSqliteHub {
  readonly path: string;
  readonly writer: DatabaseSync;
  schemaInitialized = false;
  refCount = 0;
  private readonly idleReaders: DatabaseSync[] = [];
  private closed = false;

  constructor(path: string) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
    this.writer = openVectorDatabase(path, false);
    this.writer.exec(
      `PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;
       PRAGMA wal_autocheckpoint=1000; PRAGMA cache_size=-4000;
       PRAGMA journal_size_limit=67108864; PRAGMA temp_store=MEMORY;`,
    );
  }

  acquireReader(): DatabaseSync {
    if (this.closed) throw new Error("Shared SQLite hub is closed");
    return this.idleReaders.pop() ?? openVectorDatabase(this.path, true);
  }

  releaseReader(db: DatabaseSync): void {
    if (!this.closed && this.idleReaders.length < MAX_SHARED_IDLE_READERS) {
      this.idleReaders.push(db);
    } else {
      db.close();
    }
  }

  get idleReaderCount(): number {
    return this.idleReaders.length;
  }

  release(): void {
    this.refCount -= 1;
    if (this.refCount > 0 || this.closed) return;
    this.closed = true;
    hubs.delete(this.path);
    while (this.idleReaders.length > 0) this.idleReaders.pop()?.close();
    this.writer.close();
  }
}

export function acquireSharedSqliteHub(path: string): SharedSqliteHub {
  const key = resolve(path);
  let hub = hubs.get(key);
  if (!hub) {
    hub = new SharedSqliteHub(key);
    hubs.set(key, hub);
  }
  hub.refCount += 1;
  return hub;
}

export function sharedSqliteHubStats(path?: string): SharedSqliteHubStats {
  if (path !== undefined) {
    const hub = hubs.get(resolve(path));
    return hub
      ? { hubs: 1, refs: hub.refCount, idleReaders: hub.idleReaderCount }
      : { hubs: 0, refs: 0, idleReaders: 0 };
  }
  let refs = 0;
  let idleReaders = 0;
  for (const hub of hubs.values()) {
    refs += hub.refCount;
    idleReaders += hub.idleReaderCount;
  }
  return { hubs: hubs.size, refs, idleReaders };
}
