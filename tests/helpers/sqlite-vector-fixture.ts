import type { TestContext } from "node:test";
import type { MemoryVectorDocument } from "../../src/backends/backend.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteMemoryBackend } from "../../src/backends/sqlite/sqlite-backend.ts";
import { MemoryEngine } from "../../src/engine/engine.ts";
import type { MemoryRecord } from "../../src/engine/types.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";

export const model = "test-embedding";
export const namespace = "shared-vector-fixtures";
export const semantic = { indexId: model, mode: "hybrid", vector: [1, 0] } as const;
export function setup(t: TestContext, requestScoped = false) {
  const directory = mkdtempSync(join(tmpdir(), "nmg-sqlite-vec-"));
  const path = join(directory, "memory.sqlite");
  const backend = new SqliteMemoryBackend(path, namespace, requestScoped, { storageMode: "fp32" });
  const engine = new MemoryEngine(backend);
  t.after(async () => {
    await backend.close();
    removeTempDirectory(directory);
  });
  return { path, backend, engine };
}

export function doc(memory: MemoryRecord, chunkIndex?: number): MemoryVectorDocument {
  return { id: memory.id, statement: memory.statement, text: memory.statement, chunkIndex };
}
