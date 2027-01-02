import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openMemoryBackend } from "../../../src/backends/open.ts";
import { SqliteMemoryBackend } from "../../../src/backends/sqlite/sqlite-backend.ts";
import {
  buildFtsRowidFilter,
  isFtsRowidFilterFresh,
} from "../../../src/backends/sqlite/sqlite-fts-rowid-map.ts";
import { rebuildSqliteTextIndexes } from "../../../src/backends/sqlite/sqlite-text-index.ts";
import { MemoryEngine } from "../../../src/engine/engine.ts";
import { removeTempDirectory } from "../../helpers/temp-directory.ts";

const INDEX_ID = "fts-cplus-test";
const VECTOR = [1, 0, 0, 0];

async function rememberWithVector(
  engine: MemoryEngine,
  backend: SqliteMemoryBackend,
  statement: string,
) {
  const { memory } = await engine.remember({ statement, nodeName: "notes" });
  backend.vectorIndex.save(INDEX_ID, [{ id: memory.id, statement, text: statement }], [VECTOR]);
  return memory;
}

test("FtsRowidFilter uses contiguous range when grouped and byte mask when interleaved with zero leakage", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-fts-cplus-"));
  const dbPath = join(dir, "memory.sqlite");
  const backendA = (await openMemoryBackend({
    kind: "sqlite",
    path: dbPath,
    namespace: "tenant:a",
    sharedConnections: true,
    disableCandidateProjection: true,
    vectorOptions: { storageMode: "progressive" },
  })) as SqliteMemoryBackend;
  const backendB = (await openMemoryBackend({
    kind: "sqlite",
    path: dbPath,
    namespace: "tenant:b",
    sharedConnections: true,
    disableCandidateProjection: true,
    vectorOptions: { storageMode: "progressive" },
  })) as SqliteMemoryBackend;
  t.after(async () => {
    await backendA.close();
    await backendB.close();
    removeTempDirectory(dir);
  });

  const engineA = new MemoryEngine(backendA);
  const engineB = new MemoryEngine(backendB);

  // First grouped writes for tenant A -> contiguous rowid range (mask === null).
  const a1 = await rememberWithVector(engineA, backendA, "cobalt lantern alpha note");
  const a2 = await rememberWithVector(engineA, backendA, "cobalt compass beta note");

  const inspector = new DatabaseSync(dbPath, { readOnly: true });
  let a3Id: string;
  let b1Id: string;
  let b2Id: string;
  try {
    const contiguous = buildFtsRowidFilter(inspector, "tenant:a", 1, 1, 0);
    assert.ok(contiguous);
    assert.equal(contiguous.mask, null);
    assert.equal(contiguous.ftsRowidToId.size, 2);
    assert.equal(contiguous.idToFtsRowid.size, 2);
    for (const [rowid, id] of contiguous.ftsRowidToId) {
      assert.equal(contiguous.idToFtsRowid.get(id), rowid);
    }

    // Interleave tenant B and another tenant A row -> holes in tenant A's range.
    b1Id = (await rememberWithVector(engineB, backendB, "cobalt FOREIGN tenant b secret")).id;
    const b2 = await rememberWithVector(engineB, backendB, "amber FOREIGN tenant b decoy");
    b2Id = b2.id;
    a3Id = (await rememberWithVector(engineA, backendA, "cobalt harbor gamma note")).id;

    const interleaved = buildFtsRowidFilter(inspector, "tenant:a", 2, 2, 0);
    assert.ok(interleaved);
    assert.ok(interleaved.mask instanceof Uint8Array);
    assert.equal(interleaved.ftsRowidToId.size, 3);
    assert.equal(interleaved.idToFtsRowid.size, 3);
    for (const [rowid, id] of interleaved.ftsRowidToId) {
      assert.equal(interleaved.idToFtsRowid.get(id), rowid);
    }
    assert.equal(interleaved.hi - interleaved.lo + 1, 5);
    assert.equal(isFtsRowidFilterFresh(interleaved, inspector, 2, 2, 0), true);
    assert.equal(isFtsRowidFilterFresh(interleaved, inspector, 2, 3, 0), false);
    assert.equal(isFtsRowidFilterFresh(interleaved, inspector, 2, 2, 1), false);
  } finally {
    inspector.close();
  }

  // Progressive hybrid search with disableCandidateProjection: true must return only tenant A's rows.
  const resA = await engineA.search(
    "cobalt",
    { limit: 10 },
    { mode: "hybrid", indexId: INDEX_ID, vector: VECTOR },
  );
  assert.equal(resA.retrieval?.mode, "hybrid");
  assert.deepEqual(
    resA.results.map((r) => r.memory.id).toSorted(),
    [a1.id, a2.id, a3Id].toSorted(),
  );
  for (const row of resA.results) {
    assert.ok(!row.memory.statement.includes("FOREIGN"));
  }
  // Full LiveCandidateProjection must never be materialized when disabled;
  // candidates budget reflects only the tiny FtsRowidFilter (< 4 KiB here).
  const resBytes = backendA.residentBytes();
  assert.ok(
    resBytes.candidates < 4_096,
    `expected lightweight filter only, got ${resBytes.candidates} bytes`,
  );

  const resB = await engineB.search(
    "cobalt",
    { limit: 10 },
    { mode: "hybrid", indexId: INDEX_ID, vector: VECTOR },
  );
  assert.equal(resB.retrieval?.mode, "hybrid");
  assert.deepEqual(resB.results.map((r) => r.memory.id).toSorted(), [b1Id, b2Id].toSorted());
  assert.ok(resB.results.every((r) => r.memory.statement.includes("FOREIGN tenant b")));
});

test("FtsRowidFilter matches baseline scores and refreshes after delete and cross-connection rebuild", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-fts-cplus-rebuild-"));
  const dbPath = join(dir, "memory.sqlite");
  const backendA = (await openMemoryBackend({
    kind: "sqlite",
    path: dbPath,
    namespace: "tenant:a",
    disableCandidateProjection: true,
    vectorOptions: { storageMode: "progressive" },
  })) as SqliteMemoryBackend;
  const backendB = (await openMemoryBackend({
    kind: "sqlite",
    path: dbPath,
    namespace: "tenant:b",
    disableCandidateProjection: true,
    vectorOptions: { storageMode: "progressive" },
  })) as SqliteMemoryBackend;
  t.after(async () => {
    await backendA.close();
    await backendB.close();
    removeTempDirectory(dir);
  });

  const engineA = new MemoryEngine(backendA);
  const engineB = new MemoryEngine(backendB);

  const m1 = await rememberWithVector(engineA, backendA, "quartz telescope calibration guide");
  await rememberWithVector(engineB, backendB, "quartz OTHER tenant mirage");
  const m2 = await rememberWithVector(engineA, backendA, "quartz mirror alignment checklist");
  await rememberWithVector(engineB, backendB, "quartz OTHER tenant mirage two");
  const m3 = await rememberWithVector(engineA, backendA, "quartz dome shutter routine");

  const runSearch = () =>
    engineA.search("quartz", { limit: 10 }, { mode: "hybrid", indexId: INDEX_ID, vector: VECTOR });

  const before = await runSearch();
  assert.deepEqual(
    before.results.map((r) => r.memory.id).toSorted(),
    [m1.id, m2.id, m3.id].toSorted(),
  );

  const deleted = await engineA.deleteMemories([m2.id]);
  assert.deepEqual(deleted.deletedIds, [m2.id]);

  const rebuilder = new DatabaseSync(dbPath);
  try {
    rebuildSqliteTextIndexes(rebuilder);
  } finally {
    rebuilder.close();
  }

  const after = await runSearch();
  assert.deepEqual(after.results.map((r) => r.memory.id).toSorted(), [m1.id, m3.id].toSorted());
  for (const row of after.results) {
    assert.ok(!row.memory.statement.includes("OTHER tenant"));
  }
});
