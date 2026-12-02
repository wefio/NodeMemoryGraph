import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { MemoryEntityQuery, MemoryReadView } from "../../src/backends/backend.ts";
import { MemoryEngine } from "../../src/core/memory/engine.ts";
import { SqliteMemoryBackend } from "../../src/backends/sqlite/sqlite-backend.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";

function vector(first: number, second: number): number[] {
  const result = new Array<number>(129).fill(0);
  result[0] = first;
  result[128] = second;
  return result;
}

async function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "nmg-vector-matrix-"));
  const path = join(directory, "memory.sqlite");
  const backend = new SqliteMemoryBackend(path, "tenant");
  const engine = new MemoryEngine(backend);
  t.after(async () => {
    await backend.close();
    removeTempDirectory(directory);
  });
  const records = await engine.rememberMany(
    Array.from({ length: 40 }, (_, i) => ({
      statement: `Distinct fixture vector record ${i}`,
      scope: { group: i % 2 === 0 ? "even" : "odd" },
    })),
  );
  const docs = records.map(({ memory }) => ({
    id: memory.id,
    text: memory.statement,
    statement: memory.statement,
  }));
  backend.vectorIndex.save(
    "model",
    docs,
    docs.map((_, i) => vector(i < 2 ? -1 : 1, 1)),
  );
  backend.vectorIndex.save(
    "model",
    [
      { ...docs[0]!, chunkIndex: 0 },
      { ...docs[0]!, chunkIndex: 1 },
    ],
    [vector(1, 0), vector(0, 0)],
  );
  return { path, backend, engine, docs };
}

const semantic = {
  indexId: "model",
  mode: "hybrid" as const,
  vector: vector(1 + 2 ** -32, -0.07),
};
const query: MemoryEntityQuery = { kind: "memory", limit: 20 };

function candidates(backend: SqliteMemoryBackend, view: MemoryReadView, filter = query) {
  return backend.vectorIndex.candidates(view, filter, semantic).map(({ entity, recordScore }) => ({
    id: entity.value.id,
    recordScore,
  }));
}

test("packed vector search keeps chunk scores, eligibility, and SQLite tie order without the warm UDF", async (t) => {
  const { backend } = await setup(t);
  const view = await backend.openRead();
  const scoped = { ...query, scope: { group: "even" }, limit: 9 };
  const expected = candidates(backend, view, scoped);
  assert.equal(expected.length, 9);
  const tied = expected.slice(1).map(({ id }) => id);
  assert.deepEqual(tied, tied.toSorted());

  t.mock.method(DatabaseSync.prototype, "function", () => {
    assert.fail("warm vector scoring registered the SQLite cosine callback");
  });
  assert.deepEqual(candidates(backend, view, scoped), expected);
  await backend.closeRead(view);
  const reopened = await backend.openRead();
  assert.deepEqual(candidates(backend, reopened, scoped), expected);
  await backend.closeRead(reopened);
});

test("a drained vector queue avoids rescans and invalidates on local and external writes", async (t) => {
  const { path, backend, engine } = await setup(t);
  const index = backend.vectorIndex;
  const prepare = DatabaseSync.prototype.prepare;
  const scans = t.mock.method(
    DatabaseSync.prototype,
    "prepare",
    function (this: DatabaseSync, sql: string) {
      return prepare.call(this, sql);
    },
  );
  const pendingScans = () =>
    scans.mock.calls.filter(({ arguments: [sql] }) => sql.includes("pending AS MATERIALIZED"))
      .length;
  assert.deepEqual(index.pending("model", 64), []);
  const initialScans = pendingScans();
  assert.deepEqual(index.pending("model", 20), []);
  assert.equal(pendingScans(), initialScans);
  const local = await engine.remember({ statement: "A new unindexed local memory" });
  const [document] = index.pending("model", 64);
  assert.equal(document?.id, local.memory.id);
  index.save("model", [document!], [vector(1, 0)]);
  assert.deepEqual(index.pending("model", 64), []);
  const other = new SqliteMemoryBackend(path, "tenant");
  try {
    const external = await new MemoryEngine(other).remember({
      statement: "A new unindexed memory from another writer",
    });
    assert.equal(index.pending("model", 64)[0]?.id, external.memory.id);
  } finally {
    await other.close();
  }
});

test("packed vectors follow the read snapshot across an external vector-only write and a purge", async (t) => {
  const { path, backend, engine, docs } = await setup(t);
  const view = await backend.openRead();
  const before = candidates(backend, view);
  assert.deepEqual(candidates(backend, view), before);
  assert.equal(before[0]?.id, docs[0]!.id);

  const writer = new SqliteMemoryBackend(path, "tenant");
  try {
    writer.vectorIndex.save("model", [{ ...docs[0]!, chunkIndex: 0 }], [vector(-1, 0)]);
  } finally {
    await writer.close();
  }
  assert.deepEqual(candidates(backend, view), before);
  const current = await backend.openRead();
  assert.equal(current.revision, view.revision);
  const after = candidates(backend, current);
  assert.ok(!after.some(({ id }) => id === docs[0]!.id));
  assert.deepEqual(candidates(backend, current), after);
  assert.deepEqual(candidates(backend, view), before);
  await backend.closeRead(current);
  await backend.closeRead(view);

  await engine.setStorageState(after[0]!.id, "quarantine");
  const purged = await backend.openRead();
  const visible = candidates(backend, purged);
  assert.ok(!visible.some(({ id }) => id === after[0]!.id));
  assert.deepEqual(candidates(backend, purged), visible);
  await backend.closeRead(purged);
});

test("mixed legacy JSON vectors keep their original precision when the matrix cannot pack them", async (t) => {
  const { path, backend, docs } = await setup(t);
  const db = new DatabaseSync(path);
  try {
    db.prepare("UPDATE nmg_memory_vectors SET vector=? WHERE namespace=? AND model=? AND id=?").run(
      JSON.stringify(vector(1 + 2 ** -31, 1)),
      "tenant",
      "model",
      docs[2]!.id,
    );
  } finally {
    db.close();
  }
  const view = await backend.openRead();
  const filter = { ...query, limit: docs.length };
  const expected = candidates(backend, view, filter);
  const legacy = expected.find(({ id }) => id === docs[2]!.id)!;
  const binary = expected.find(({ id }) => id === docs[3]!.id)!;
  assert.ok(legacy.recordScore > binary.recordScore);
  assert.deepEqual(candidates(backend, view, filter), expected);
  assert.deepEqual(candidates(backend, view, filter), expected);
  await backend.closeRead(view);
});
