import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SqliteMemoryBackend } from "../../../src/backends/sqlite/sqlite-backend.ts";
import {
  buildLiveCandidateProjection,
  filterLiveCandidateProjection,
  pickLiveCandidateProjection,
  resolveCandidateProjectionLimits,
} from "../../../src/backends/sqlite/sqlite-candidate-projection.ts";
import { MemoryEngine } from "../../../src/engine/engine.ts";
import { removeTempDirectory } from "../../helpers/temp-directory.ts";

test("candidate projection limits scale with ResidentMemoryBudget and gate buildLiveCandidateProjection", async (t) => {
  const MiB = 1024 ** 2;
  assert.deepEqual(resolveCandidateProjectionLimits(), {
    fullMaxRows: 100_000,
    liteMaxRows: 500_000,
    maxTextUnits: 64 * MiB,
  });
  assert.deepEqual(resolveCandidateProjectionLimits(0), {
    fullMaxRows: 0,
    liteMaxRows: 0,
    maxTextUnits: 0,
  });
  assert.deepEqual(resolveCandidateProjectionLimits(64 * MiB), {
    fullMaxRows: 25_000,
    liteMaxRows: 125_000,
    maxTextUnits: 16 * MiB,
  });
  assert.deepEqual(resolveCandidateProjectionLimits(512 * MiB), {
    fullMaxRows: 200_000,
    liteMaxRows: 1_000_000,
    maxTextUnits: 128 * MiB,
  });
  assert.deepEqual(resolveCandidateProjectionLimits(72 * 1024), {
    fullMaxRows: 1_024,
    liteMaxRows: 4_096,
    maxTextUnits: 256 * 1024,
  });

  const dir = mkdtempSync(join(tmpdir(), "nmg-proj-limits-"));
  const dbPath = join(dir, "mem.sqlite");
  const backend = new SqliteMemoryBackend(dbPath, "limits-ns");
  const engine = new MemoryEngine(backend);
  t.after(async () => {
    await backend.close();
    removeTempDirectory(dir);
  });

  await engine.rememberMany(
    Array.from({ length: 4 }, (_, i) => ({ statement: `limit test ${i}`, nodeName: "limits" })),
  );
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const emptyTurns = () => new Map();
    const full = buildLiveCandidateProjection(ro, "limits-ns", 1, 1, 0, emptyTurns, true, {
      fullMaxRows: 10,
      liteMaxRows: 20,
      maxTextUnits: 1024,
    });
    assert.ok(full && !full.lite);
    assert.equal(full.records.length, 4);

    const lite = buildLiveCandidateProjection(ro, "limits-ns", 1, 1, 0, emptyTurns, true, {
      fullMaxRows: 2,
      liteMaxRows: 5,
      maxTextUnits: 1024,
    });
    assert.ok(lite && lite.lite);
    assert.equal(lite.records.length, 4);

    const disabled = buildLiveCandidateProjection(ro, "limits-ns", 1, 1, 0, emptyTurns, true, {
      fullMaxRows: 0,
      liteMaxRows: 0,
      maxTextUnits: 0,
    });
    assert.equal(disabled, undefined);
  } finally {
    ro.close();
  }
});

test("standard hybrid search restores full MemoryRecord fields via hydrateSelectedMemories on lite pages", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-lite-std-"));
  const dbPath = join(dir, "mem.sqlite");
  const backend = new SqliteMemoryBackend(dbPath, "lite-std-ns");
  const engine = new MemoryEngine(backend);
  t.after(async () => {
    await backend.close();
    removeTempDirectory(dir);
  });

  const saved = await engine.rememberMany([
    { statement: "cobalt telescope calibration note", nodeName: "optics" },
    { statement: "amber lantern storage location", nodeName: "gear" },
  ]);
  const model = "test-lite-128";
  const vec = Array<number>(128).fill(1);
  backend.vectorIndex.save(
    model,
    saved.map(({ memory }) => ({
      id: memory.id,
      statement: memory.statement,
      text: memory.statement,
    })),
    [vec, vec],
  );
  const fullById = new Map(saved.map(({ memory }) => [memory.id, memory]));
  const target = saved[0]!.memory;
  assert.ok(target.importance > 0 || target.writeReason.length > 0);

  const origAllHybrid = backend.allHybridCandidates.bind(backend);
  let hydratedIds: readonly string[] = [];
  backend.allHybridCandidates = (view, query, semantic, channels, execution) => {
    const page = origAllHybrid(view, query, semantic, channels, execution);
    const stripped = page.candidates.map((cand) => ({
      ...cand,
      entity: {
        ...cand.entity,
        value: {
          ...cand.entity.value,
          importance: 0,
          promotedAt: null,
          writeReason: "",
        },
      },
    }));
    return {
      ...page,
      candidates: stripped,
      hydrateSelectedMemories(ids: readonly string[]) {
        hydratedIds = ids;
        return ids.map((id) => fullById.get(id)!).filter(Boolean);
      },
    };
  };

  const res = await engine.search(
    "cobalt telescope",
    { limit: 1 },
    { indexId: model, mode: "hybrid", vector: vec },
  );
  assert.equal(res.results.length, 1);
  assert.deepEqual(hydratedIds, [target.id]);
  assert.equal(res.results[0]!.memory.importance, target.importance);
  assert.equal(res.results[0]!.memory.promotedAt, target.promotedAt);
  assert.equal(res.results[0]!.memory.writeReason, target.writeReason);
});

test("pickLiveCandidateProjection matches filtered scan across sparse gather, dense scan, clones, and stale map fallback", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-late-gather-"));
  const dbPath = join(dir, "mem.sqlite");
  const backend = new SqliteMemoryBackend(dbPath, "gather-ns");
  const engine = new MemoryEngine(backend);
  t.after(async () => {
    await backend.close();
    removeTempDirectory(dir);
  });

  await engine.rememberMany(
    Array.from({ length: 12 }, (_, i) => ({
      statement: `gather note ${i}`,
      nodeName: i % 2 === 0 ? "even" : "odd",
    })),
  );
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const proj = buildLiveCandidateProjection(ro, "gather-ns", 1, 1, 0, () => new Map(), true);
    assert.ok(proj && proj.cjkPostings?.idToProjRow);
    const ids = proj.records.map((r) => r.id);
    const refPick = (wantedIds: string[], query: object) => {
      const set = new Set(wantedIds);
      return filterLiveCandidateProjection(proj, query).filter((r) => set.has(r.id));
    };

    // Sparse path (<= N/4): reverse order, duplicate, and unknown ID.
    const sparseIds = [ids[10]!, ids[2]!, ids[2]!, "missing-id"];
    const sparseExpected = refPick(sparseIds, {});
    const sparseBorrowed = pickLiveCandidateProjection(proj, {}, sparseIds, true);
    assert.equal(sparseBorrowed.length, sparseExpected.length);
    for (let i = 0; i < sparseExpected.length; i++) {
      assert.equal(sparseBorrowed[i], sparseExpected[i]);
    }
    const sparseCloned = pickLiveCandidateProjection(proj, {}, sparseIds, false);
    assert.deepEqual(sparseCloned, sparseExpected);
    assert.notEqual(sparseCloned[0], sparseExpected[0]);

    // Dense path (> N/4).
    const denseIds = [ids[11]!, ids[9]!, ids[7]!, ids[5]!, ids[3]!, ids[1]!];
    const denseExpected = refPick(denseIds, {});
    const denseActual = pickLiveCandidateProjection(proj, {}, denseIds, true);
    assert.equal(denseActual.length, denseExpected.length);
    for (let i = 0; i < denseExpected.length; i++) {
      assert.equal(denseActual[i], denseExpected[i]);
    }

    // Corrupted idToProjRow falls back cleanly to physical scan.
    const corrupted = {
      ...proj,
      cjkPostings: {
        ...proj.cjkPostings,
        idToProjRow: new Map([[ids[2]!, 999]]),
      },
    };
    const fallbackActual = pickLiveCandidateProjection(corrupted, {}, sparseIds, true);
    assert.equal(fallbackActual.length, sparseExpected.length);
    for (let i = 0; i < sparseExpected.length; i++) {
      assert.equal(fallbackActual[i], sparseExpected[i]);
    }

    assert.deepEqual(pickLiveCandidateProjection(proj, {}, [], true), []);
  } finally {
    ro.close();
  }
});
