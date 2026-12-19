import type { MemoryBackend } from "./backend.ts";

export type MemoryBackendOptions = { kind: "sqlite"; path: string; namespace: string };

export async function openMemoryBackend(options: MemoryBackendOptions): Promise<MemoryBackend> {
  if (options.kind !== "sqlite") throw new Error("Unsupported memory backend");
  const { SqliteMemoryBackend } = await import("./sqlite/sqlite-backend.ts");
  return new SqliteMemoryBackend(options.path, options.namespace);
}
