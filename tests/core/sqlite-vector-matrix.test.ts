import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { MemoryEntityQuery, MemoryReadView } from "../../src/backends/backend.ts";
import { MemoryEngine } from "../../src/engine/engine.ts";
import { SqliteMemoryBackend } from "../../src/backends/sqlite/sqlite-backend.ts";
import { buildMemoryQueryFilter } from "../../src/backends/sqlite/sqlite-relational.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";

function vector(first: number, second: number): number[] {
  const result = new Array<number>(129).fill(0);
  result[0] = first;
  result[128] = second;
  return result;
}

async function setup(t: TestContext, requestScoped = false) {
  const directory = mkdtempSync(join(tmpdir(), "nmg-vector-matrix-"));
  const path = join(directory, "memory.sqlite");
  const backend = new SqliteMemoryBackend(path, "tenant", requestScoped);
  const engine = new MemoryEngine(backend);
  t.after(async () => {
    await backend.close();
    removeTempDirectory(directory);
  });
  const records = await engine.rememberMany(
    Array.from({ length: 40 }, (_, i) => ({
      statement: `Distinct fixture vector record ${i}`,
      scope: { group: i % 2 === 0 ? "even" : "odd" },
      ...(i >= 35 ? { sessionId: i >= 38 ? "hidden-session" : "visible-session" } : {}),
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

test("first vector search packs immediately and matches SQL for chunks, sessions, filters and ties", async (t) => {
  const { backend, path, docs } = await setup(t, true);
  const view = await backend.openRead();
  const reference = new DatabaseSync(path, { readOnly: true });
  const original = DatabaseSync.prototype.function;
  t.mock.method(
    DatabaseSync.prototype,
    "function",
    function (this: DatabaseSync, ...args: Parameters<typeof original>) {
      assert.equal(this, reference, "matrix lookup registered the SQLite cosine callback");
      return Reflect.apply(original, this, args);
    },
  );
  try {
    for (const filter of [
      { ...query, limit: 40 },
      { ...query, limit: 40, sessionId: "visible-session" },
      { ...query, scope: { group: "even" }, limit: 9 },
      {
        ...query,
        ids: [docs[0]!.id, docs[2]!.id, docs[35]!.id, docs[39]!.id],
        sessionId: "visible-session",
      },
      { ...query, exactText: "Distinct fixture vector record 19" },
    ]) {
      const expected = backend.vectorIndex["sqlCandidateRows"](
        reference,
        buildMemoryQueryFilter("tenant", filter),
        semantic,
        filter.limit!,
      );
      const actual = candidates(backend, view, filter);
      assert.deepEqual(
        actual.map(({ id }) => id),
        expected.map(({ id }) => id),
      );
      assert.ok(
        actual.every(
          ({ recordScore }, i) => Math.abs(recordScore - Number(expected[i]!.recordScore)) <= 1e-5,
        ),
      );
    }
  } finally {
    reference.close();
    await backend.closeRead(view);
  }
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

test("matrix generations isolate namespaces and models and refresh on backfill and withdrawal", async (t) => {
  const { path, backend, engine, docs } = await setup(t);
  const stable = await currentCandidates(backend);
  const prepare = DatabaseSync.prototype.prepare;
  const statements = t.mock.method(
    DatabaseSync.prototype,
    "prepare",
    function (this: DatabaseSync, sql: string) {
      return prepare.call(this, sql);
    },
  );
  const matrixReads = () =>
    statements.mock.calls.filter(({ arguments: [sql] }) => sql.includes("AS position")).length;

  const other = new SqliteMemoryBackend(path, "other");
  try {
    const {
      memory: { id, statement },
    } = await new MemoryEngine(other).remember({
      statement: "Only the other namespace changes",
    });
    other.vectorIndex.save("model", [{ id, text: statement, statement }], [vector(1, 0)]);
  } finally {
    await other.close();
  }
  backend.vectorIndex.save("other-model", [docs[0]!], [vector(1, 0)]);
  assert.deepEqual(await currentCandidates(backend), stable);
  assert.equal(matrixReads(), 0);
  assert.ok(
    statements.mock.calls.every(
      ({ arguments: [sql] }) =>
        !sql.includes("SELECT m.id FROM") && !sql.includes("json_each(?) known"),
    ),
  );

  const { memory: added } = await engine.remember({
    statement: "A locally backfilled vector winner",
  });
  assert.deepEqual(await currentCandidates(backend), stable);
  backend.vectorIndex.save(
    "model",
    [{ id: added.id, statement: added.statement, text: added.statement }],
    [vector(1, -0.07)],
  );
  assert.equal((await currentCandidates(backend))[0]?.id, added.id);
  await engine.withdraw(added.id);
  assert.deepEqual(await currentCandidates(backend), stable);
});

async function currentCandidates(backend: SqliteMemoryBackend) {
  const view = await backend.openRead();
  try {
    return candidates(backend, view);
  } finally {
    await backend.closeRead(view);
  }
}

test("a request-scoped writer cannot cache a rolled-back generation", async (t) => {
  const { backend, docs } = await setup(t, true);
  const writer = backend["writer"];
  const view = await backend.openRead();
  const update = writer.prepare(
    "UPDATE nmg_memory_vector_chunks SET vector=? WHERE namespace='tenant' AND model='model' AND id=? AND chunk_index=0",
  );
  const anchor = docs[0]!.id;
  try {
    assert.equal(candidates(backend, view)[0]?.id, anchor);
    writer.exec("BEGIN IMMEDIATE");
    try {
      update.run(new Float32Array(vector(-1, 0)), anchor);
      assert.ok(candidates(backend, view).every(({ id }) => id !== anchor));
    } finally {
      writer.exec("ROLLBACK");
    }
    update.run(new Float32Array(vector(1, 0)), anchor);
    assert.equal(candidates(backend, view)[0]?.id, anchor);
  } finally {
    await backend.closeRead(view);
  }
});

test("direct replacement with different dimensions invalidates the old matrix", async (t) => {
  const { path, backend, docs } = await setup(t);
  const anchor = docs[0]!.id;
  assert.equal((await currentCandidates(backend))[0]?.id, anchor);
  const external = new DatabaseSync(path);
  try {
    external
      .prepare(
        "INSERT OR REPLACE INTO nmg_memory_vector_chunks VALUES ('tenant','model',?,0,128,?)",
      )
      .run(anchor, new Float32Array(128));
  } finally {
    external.close();
  }
  assert.ok((await currentCandidates(backend)).every(({ id }) => id !== anchor));
});

test("direct SQLite vector corruption falls back without hiding unaffected candidates", async (t) => {
  const { path, backend, docs } = await setup(t);
  assert.ok((await currentCandidates(backend)).some(({ id }) => id === docs[0]!.id));
  const db = new DatabaseSync(path);
  try {
    const update = db.prepare(
      "UPDATE nmg_memory_vectors SET vector=? WHERE namespace='tenant' AND model='model' AND id=?",
    );
    const invalid = new Float32Array(129).fill(NaN);
    update.run(new Uint8Array(invalid.buffer), docs[2]!.id);
    update.run(new Uint8Array(5), docs[3]!.id);
  } finally {
    db.close();
  }
  const found = await currentCandidates(backend);
  assert.equal(found.length, query.limit);
  assert.ok(
    found.every(
      ({ id, recordScore }) =>
        id !== docs[2]!.id && id !== docs[3]!.id && Number.isFinite(recordScore),
    ),
  );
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
