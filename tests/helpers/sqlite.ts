import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDirectory } from "./temp-directory.ts";
import { DatabaseSync } from "node:sqlite";

/** Observe committed state from a separate handle, independent of the writer's transaction. */
export function rows(path: string, sql: string): Record<string, unknown>[] {
  const reader = new DatabaseSync(path, { readOnly: true });
  try {
    return reader.prepare(sql).all() as Record<string, unknown>[];
  } finally {
    reader.close();
  }
}

export function withDatabaseSync(run: (db: DatabaseSync) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "nmg-schema-"));
  const db = new DatabaseSync(join(directory, "test.sqlite"));
  try {
    run(db);
  } finally {
    db.close();
    removeTempDirectory(directory);
  }
}
