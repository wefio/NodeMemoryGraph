import type { MemoryBackend } from "./backend.ts";
import type { SqliteMemoryVectorsOptions } from "./sqlite/sqlite-vectors.ts";

export type MemoryBackendOptions = {
  kind: "sqlite";
  path: string;
  namespace: string;
  vectorOptions?: SqliteMemoryVectorsOptions;
  sharedConnections?: boolean;
  /** Skip building full JS-heap LiveCandidateProjection (progressive search still uses FtsRowidFilter). */
  disableCandidateProjection?: boolean;
};

export async function openMemoryBackend(options: MemoryBackendOptions): Promise<MemoryBackend> {
  if (options.kind !== "sqlite") throw new Error("Unsupported memory backend");
  const { SqliteMemoryBackend } = await import("./sqlite/sqlite-backend.ts");
  return new SqliteMemoryBackend(
    options.path,
    options.namespace,
    false,
    options.vectorOptions,
    options.sharedConnections === true,
    options.disableCandidateProjection === true,
  );
}
