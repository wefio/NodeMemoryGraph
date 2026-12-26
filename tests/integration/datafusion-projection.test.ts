import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  DataFusionProjection,
  loadDataFusionNative,
  type DataFusionFallbackEvent,
} from "../../src/compute/datafusion-backend.ts";
import {
  LOCAL_MEMORY_NAMESPACE,
  SqliteMemoryBackend,
} from "../../src/backends/sqlite/sqlite-backend.ts";
import {
  buildLiteCandidateProjection,
  filterLiveCandidateProjection,
} from "../../src/backends/sqlite/sqlite-candidate-projection.ts";
import {
  buildMemoryQueryFilter,
  hydrateMemoriesByIds,
  hydrateMemoriesFromRows,
  MEMORY_SELECT_COLUMNS,
  readLiteHybridCandidates,
  readSourceTurnMetadata,
} from "../../src/backends/sqlite/sqlite-relational.ts";
import { INDEXABLE_MEMORY } from "../../src/backends/sqlite/sqlite-vec-index.ts";
import { CONVERGED_BIDIR_CROSS_V3_GRAPH } from "../../src/engine/operators/converged-rerank.ts";
import { rerankCandidatesWithGraph } from "../../src/engine/operators/piecewise-rerank.ts";
import type { RerankCandidate } from "../../src/engine/operators/rerank-types.ts";
import {
  RankScratch,
  reciprocalRankResponse,
  standardizeResponseInPlace,
  tensorIdfResponse,
} from "../../src/engine/operators/response-readout.ts";
import { MemoryEngine } from "../../src/engine/engine.ts";
import {
  bumpDataFusionRevision,
  loadProjectionFromSqlite,
  openSearchSnapshot,
  queryFtsScatterScores,
  readDataFusionRevision,
} from "../../src/compute/datafusion-sqlite.ts";

function makeSyntheticBatch(
  rows: number,
  dims: number,
  sessions: number,
  seed: number,
  idPrefix = "m",
) {
  let a = seed >>> 0;
  const rng = () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const ids: string[] = [];
  const sessionIds: string[] = [];
  const turnOrds = new Int32Array(rows);
  const tsMs = new Float64Array(rows);
  const speakers: string[] = [];
  const lex = new Float64Array(rows);
  const vectors = new Float32Array(rows * dims);
  for (let i = 0; i < rows; i++) {
    ids.push(`${idPrefix}_${String(i).padStart(5, "0")}`);
    sessionIds.push(`sess_${String(i % sessions).padStart(3, "0")}`);
    turnOrds[i] = Math.floor(i / sessions);
    tsMs[i] = 1700000000000 + i * 1000;
    speakers.push(i % 2 === 0 ? "user" : "assistant");
    lex[i] = Number((rng() * 0.8).toFixed(4));
    let norm = 0;
    for (let d = 0; d < dims; d++) {
      const v = rng() * 2 - 1;
      vectors[i * dims + d] = v;
      norm += v * v;
    }
    const inv = 1 / Math.sqrt(norm || 1);
    for (let d = 0; d < dims; d++) vectors[i * dims + d]! *= inv;
  }
  return { ids, sessionIds, turnOrds, tsMs, speakers, lex, vectors };
}

function makeQuery(dims: number, seed: number): Float32Array {
  return makeSyntheticBatch(1, dims, 1, seed).vectors;
}

const native = loadDataFusionNative();

describe(
  "datafusion-projection (integration)",
  { skip: !native && "native addon not built" },
  () => {
    it("streams scores by physical slot across partitions, delta replacement and deletion", async () => {
      const proj = new DataFusionProjection({ dims: 16, partitionCount: 4, native: native! });
      const { engine, native: df } = proj;
      const batch = makeSyntheticBatch(40, 16, 8, 13);
      engine.loadSealed(batch, 1);
      const first = batch.ids[0]!,
        second = batch.ids[1]!;
      assert.deepEqual([...engine.resolveSlots([second, "missing", first], 1)], [1, -1, 0]);
      const q = makeQuery(16, 8);
      const build = (root: ReturnType<typeof engine.snapshot>) =>
        root.withColumn("sim", proj.vecDot(q)).select([df.dfCol("slot"), df.dfCol("sim")]);
      const old = build(engine.snapshot({ exactRevision: 1 }));
      engine.applyDelta(makeSyntheticBatch(1, 16, 1, 77), 2);
      assert.throws(() => engine.resolveSlots([first], 1), /revision/);
      assert.equal(engine.resolveSlots([first], 2)[0], 40);
      engine.deleteIds([second], true, 3);
      const before = await old.collectSlotScores();
      assert.ok(Number.isFinite(before.raw[0]));
      assert.ok(Number.isNaN(before.raw[1]));
      old.releaseSnapshot();
      const result = await proj.withPlan({ exactRevision: 3 }, build, (plan) =>
        plan.collectSlotScores(),
      );
      assert.equal(result.raw.length, 41);
      assert.ok(Number.isNaN(result.raw[0]) && Number.isNaN(result.raw[1]));
      assert.equal(result.white, undefined);
      const expected = await build(engine.snapshot()).collect();
      assert.equal(expected.rowCount, 39);
      for (const [i, slot] of expected.slot!.entries())
        assert.equal(result.raw[slot], expected.extraF64[0]!.values[i]);
      const w = engine.whitenQuery(q, { exactRevision: 3 })!;
      assert.ok(w);
      const pair = new Float32Array([...q, ...w.qWhite]);
      const both = engine
        .snapshot()
        .withColumn("pair", proj.vecDotBatch(pair, 2))
        .withWhiteInvNorm("white_inv_norm")
        .select(["slot", "pair", "white_inv_norm"].map((name) => df.dfCol(name)));
      const streamed = await both.collectSlotScores(w.qWhiteDotMu);
      const reference = await both.collect();
      for (const [i, slot] of reference.slot!.entries()) {
        assert.equal(streamed.raw[slot], reference.batchScores[0]!.values[2 * i]);
        assert.equal(
          streamed.white![slot],
          (reference.batchScores[0]!.values[2 * i + 1]! - w.qWhiteDotMu) *
            reference.extraF64[0]!.values[i]!,
        );
      }
      both.releaseSnapshot();
    });

    it("releases managed plans and cached vectors independently of V8 finalizers", async () => {
      const proj = new DataFusionProjection({
        dims: 32,
        mrlPrefixDim: 8,
        partitionCount: 2,
        native: native!,
      });
      proj.engine.loadSealed(makeSyntheticBatch(8, 32, 2, 11, "s"), 1);
      assert.ok(proj.engine.residentVectorBytes() >= 8 * 32 * 4);
      const independent = proj.engine.snapshot().select([proj.native.dfCol("id")]);
      const derived: (typeof independent)[] = [];
      await proj.execute(undefined, (root, df) => {
        derived.push(root.limit(2));
        return root.select([df.dfCol("id")]);
      });
      await assert.rejects(
        proj.execute(undefined, (root) => {
          derived.push(root.limit(1));
          throw new Error("build failed");
        }),
        /build failed/,
      );
      for (const plan of derived) await assert.rejects(plan.collect(), /snapshot released/);
      proj.engine.releaseResident();
      assert.equal(proj.engine.residentVectorBytes(), 0);
      assert.equal((await independent.collect()).rowCount, 8);
      independent.releaseSnapshot();
    });

    it("preserves same-session window ordering across Sealed + Growing and eliminates full sort/repartition", async () => {
      const proj = new DataFusionProjection({
        dims: 32,
        mrlPrefixDim: 8,
        partitionCount: 4,
        native: native!,
      });
      const sealed = makeSyntheticBatch(8, 32, 2, 11, "s");
      proj.engine.loadSealed(sealed, 1);

      const delta = makeSyntheticBatch(2, 32, 2, 22, "g");
      delta.turnOrds[0] = 1; // interleaved inside sess_000 between sealed turn 0 and 2
      delta.turnOrds[1] = 1;
      proj.engine.applyDelta(delta, 2);

      const df = proj.native;
      const plan = proj.engine
        .snapshot({ exactRevision: 2 })
        .withColumn(
          "prev_turn",
          df
            .dfWindow(df.dfCol("turn_ord"), {
              func: "lag",
              offset: 1,
              partitionBy: ["session_id"],
              orderBy: ["turn_ord", "id"],
            })
            .fillNull(df.dfLitI32(-1))
            .cast("f64"),
        )
        .select([
          df.dfCol("id"),
          df.dfCol("session_id"),
          df.dfCol("turn_ord"),
          df.dfCol("prev_turn"),
        ])
        .sort(
          [df.dfCol("session_id"), df.dfCol("turn_ord"), df.dfCol("id")],
          [false, false, false],
        );

      const explain = await plan.explain();
      assert.equal(explain.hasRepartitionExec, false);

      const res = await plan.collect();
      const prevVals = res.extraF64[0]!.values;
      const sess0: Array<{ id: string; turn: number; prev: number }> = [];
      for (let i = 0; i < res.rowCount; i++) {
        if (res.sessionId![i] === "sess_000") {
          sess0.push({ id: res.id![i]!, turn: res.turnOrd![i]!, prev: prevVals[i]! });
        }
      }
      assert.equal(sess0.length, 5);
      for (let i = 0; i < sess0.length; i++) {
        assert.equal(sess0[i]!.prev, i === 0 ? -1 : sess0[i - 1]!.turn);
      }
    });

    it("enforces MVCC isolation for normal deletes and real-time fence for explicit forgets", async () => {
      const proj = new DataFusionProjection({
        dims: 16,
        partitionCount: 4,
        maxRetainedRevisions: 4,
        native: native!,
      });
      proj.engine.loadSealed(makeSyntheticBatch(10, 16, 2, 5, "m"), 1);

      // Normal delete (no fence): rev 1 retains row, rev 2 hides it
      proj.engine.deleteIds(["m_00002"], false, 2);
      const r1 = await proj.engine
        .snapshot({ exactRevision: 1 })
        .select([native!.dfCol("id")])
        .collect();
      const r2 = await proj.engine
        .snapshot({ exactRevision: 2 })
        .select([native!.dfCol("id")])
        .collect();
      assert.equal(r1.id!.includes("m_00002"), true);
      assert.equal(r2.id!.includes("m_00002"), false);

      // Explicit forget (with fence): even older rev 1 immediately hides forgotten row
      proj.engine.deleteIds(["m_00000"], true, 3);
      const r1AfterForget = await proj.engine
        .snapshot({ exactRevision: 1 })
        .select([native!.dfCol("id")])
        .collect();
      const r3AfterForget = await proj.engine
        .snapshot({ exactRevision: 3 })
        .select([native!.dfCol("id")])
        .collect();
      assert.equal(r1AfterForget.id!.includes("m_00000"), false);
      assert.equal(r3AfterForget.id!.includes("m_00000"), false);

      // Per-segment compaction (>15% tombstone ratio only)
      const compact = proj.engine.compact(false, 4);
      assert.ok(compact.compactedPartitions.length >= 1);
      assert.ok(compact.reclaimedTombstones >= 2);
    });

    it("cancels one request among 16 concurrent queries without affecting siblings", async () => {
      const proj = new DataFusionProjection({
        dims: 64,
        mrlPrefixDim: 16,
        partitionCount: 4,
        maxConcurrent: 4,
        native: native!,
      });
      proj.engine.loadSealed(makeSyntheticBatch(2000, 64, 50, 3, "c"), 1);
      const q = makeQuery(64, 99);
      const ac = new AbortController();
      const tasks = Array.from({ length: 16 }, (_, idx) => {
        if (idx === 7) ac.abort(new Error("single-cancel"));
        return proj.execute(
          { exactRevision: 1 },
          (root, df, p) =>
            root
              .withColumn("sim", p.vecDot(q))
              .select([df.dfCol("id"), df.dfCol("sim")])
              .sort([df.dfCol("sim"), df.dfCol("id")], [true, false])
              .limit(10),
          idx === 7 ? ac.signal : undefined,
        );
      });
      const settled = await Promise.allSettled(tasks);
      assert.equal(settled[7]!.status, "rejected");
      const fulfilled = settled.filter((s) => s.status === "fulfilled");
      assert.equal(fulfilled.length, 15);
    });

    it("emits fallback telemetry and returns identical result when primary fails", async () => {
      const events: DataFusionFallbackEvent[] = [];
      const proj = new DataFusionProjection({
        dims: 16,
        partitionCount: 2,
        native: native!,
        onFallback: (e) => events.push(e),
      });
      const res = await proj.executeWithFallback(
        "hybrid_w3",
        42n,
        async () => {
          throw new Error("simulated-df-error");
        },
        async () => ["fallback_id"],
      );
      assert.equal(res.usedFallback, true);
      assert.deepEqual(res.value, ["fallback_id"]);
      assert.equal(events.length, 1);
      assert.equal(events[0]!.revision, 42n);
      assert.equal(events[0]!.queryShape, "hybrid_w3");
    });

    it("syncs SQLite vectors + real nmg_memory_fts (-bm25) under one transactional SearchSnapshot", async () => {
      const dir = mkdtempSync(join(tmpdir(), "nmg-df-sql-"));
      const dbPath = join(dir, "test.sqlite");
      const db = new DatabaseSync(dbPath);
      try {
        db.exec(`
        CREATE TABLE nmg_memory_vectors (
          namespace TEXT NOT NULL, model TEXT NOT NULL, id TEXT NOT NULL,
          dimensions INTEGER NOT NULL, vector BLOB NOT NULL,
          PRIMARY KEY(namespace, model, id)
        );
        CREATE TABLE nmg_memories (
          namespace TEXT NOT NULL, id TEXT NOT NULL,
          source_session_id TEXT, session_id TEXT, event_time INTEGER,
          created_at INTEGER, source_actor TEXT,
          PRIMARY KEY(namespace, id)
        );
        CREATE VIRTUAL TABLE nmg_memory_fts USING fts5(statement);
        CREATE TABLE nmg_memory_fts_rows (
          namespace TEXT NOT NULL, key TEXT NOT NULL, fts_rowid INTEGER NOT NULL,
          PRIMARY KEY(namespace, key)
        );
      `);
        const dims = 16;
        const batch = makeSyntheticBatch(4, dims, 2, 77, "sql");
        const texts = [
          "quantum photonics lab experiment",
          "ordinary coffee break note",
          "quantum entanglement research paper",
          "weekend hiking trail map",
        ];
        for (let i = 0; i < 4; i++) {
          const vecSlice = batch.vectors.subarray(i * dims, (i + 1) * dims);
          db.prepare(
            "INSERT INTO nmg_memory_vectors (namespace, model, id, dimensions, vector) VALUES (?, ?, ?, ?, ?)",
          ).run(
            "ns",
            "test-model",
            batch.ids[i]!,
            dims,
            new Uint8Array(vecSlice.buffer, vecSlice.byteOffset, vecSlice.byteLength),
          );
          db.prepare(
            "INSERT INTO nmg_memories (namespace, id, source_session_id, event_time, source_actor) VALUES (?, ?, ?, ?, ?)",
          ).run("ns", batch.ids[i]!, batch.sessionIds[i]!, batch.tsMs[i]!, batch.speakers[i]!);
          const info = db
            .prepare("INSERT INTO nmg_memory_fts (statement) VALUES (?)")
            .run(texts[i]!);
          db.prepare(
            "INSERT INTO nmg_memory_fts_rows (namespace, key, fts_rowid) VALUES (?, ?, ?)",
          ).run("ns", `memory:${batch.ids[i]!}`, info.lastInsertRowid);
        }

        const rev1 = bumpDataFusionRevision(db, "ns");
        assert.equal(rev1, 1n);
        assert.equal(readDataFusionRevision(db, "ns"), 1n);

        const proj = new DataFusionProjection({ dims, partitionCount: 2, native: native! });
        const loaded = loadProjectionFromSqlite(db, proj, "ns", "test-model");
        assert.equal(loaded.rowCount, 4);
        assert.equal(loaded.revision, 1n);

        const snap = openSearchSnapshot(db, proj, "ns", "quantum", loaded.slotById, 10);
        assert.equal(snap.lexical.hitCount, 2);
        assert.equal(snap.revision, 1n);

        const ftsCheck = queryFtsScatterScores(
          db,
          "ns",
          "quantum",
          loaded.slotById,
          loaded.rowCount,
          1,
        );
        assert.equal(ftsCheck.hitCount, 1);

        const q = makeQuery(dims, 55);
        const res = (await proj.execute({ exactRevision: Number(snap.revision) }, (root, df, p) =>
          root
            .withColumn("sim", p.vecDot(q))
            .withColumn("fts", p.ftsScatter(snap.lexical.slots!, snap.lexical.scores!))
            .withColumn("score", df.dfCol("sim").add(df.dfCol("fts")))
            .select([df.dfCol("id"), df.dfCol("fts"), df.dfCol("score")])
            .sort([df.dfCol("score"), df.dfCol("id")], [true, false])
            .limit(4),
        )) as Awaited<
          ReturnType<ReturnType<DataFusionProjection["engine"]["snapshot"]>["collect"]>
        >;
        assert.equal(res.rowCount, 4);
        const ftsVals = res.extraF64.find((c) => c.name === "fts")!.values;
        assert.ok(ftsVals.some((v) => v > 0));
      } finally {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("matches streaming chunked load, Rust-side batchVectorTopK, and tombstone-projected W4", async () => {
      const dims = 32;
      const rows = 200;
      const full = makeSyntheticBatch(rows, dims, 10, 777, "st");
      const streamProj = new DataFusionProjection({
        dims,
        mrlPrefixDim: 8,
        partitionCount: 4,
        native: native!,
      });
      streamProj.engine.beginLoad(1);
      const chunk = 50;
      for (let off = 0; off < rows; off += chunk) {
        const end = Math.min(rows, off + chunk);
        streamProj.engine.appendLoadChunk({
          ids: full.ids.slice(off, end),
          sessionIds: full.sessionIds.slice(off, end),
          turnOrds: full.turnOrds.subarray(off, end),
          tsMs: full.tsMs.subarray(off, end),
          speakers: full.speakers.slice(off, end),
          lex: full.lex.subarray(off, end),
          vectors: full.vectors.subarray(off * dims, end * dims),
        });
      }
      streamProj.engine.finishLoad();

      // 16-query batchVectorTopK parity against single vecDot queries
      const qc = 16;
      const qMat = new Float32Array(qc * dims);
      const qs: Float32Array[] = [];
      for (let i = 0; i < qc; i++) {
        const q = makeQuery(dims, 900 + i);
        qs.push(q);
        qMat.set(q, i * dims);
      }
      const batchTop = await streamProj.batchVectorTopK(qMat, qc, 10, { exactRevision: 1 });
      assert.equal(batchTop.length, qc);
      for (let i = 0; i < qc; i++) {
        const single = await streamProj.engine
          .snapshot({ exactRevision: 1 })
          .withColumn("sim", streamProj.vecDot(qs[i]!))
          .select([native!.dfCol("id"), native!.dfCol("sim")])
          .sort([native!.dfCol("sim"), native!.dfCol("id")], [true, false])
          .limit(10)
          .collect();
        assert.deepEqual(batchTop[i]!.ids, single.id);
        const simVals = single.extraF64[0]!.values;
        for (let k = 0; k < 10; k++) {
          assert.ok(Math.abs(batchTop[i]!.scores[k]! - simVals[k]!) <= 1e-6);
        }
      }

      // W4 pure window correctness when 1% tombstones are active (project-before-filter path)
      streamProj.engine.deleteIds([full.ids[0]!, full.ids[1]!], false, 2);
      const df = streamProj.native;
      const w4Res = await streamProj.engine
        .snapshot({ exactRevision: 2 })
        .withColumn(
          "prev_lex",
          df
            .dfWindow(df.dfCol("lex"), {
              func: "lag",
              offset: 1,
              partitionBy: ["session_id"],
              orderBy: ["turn_ord", "id"],
            })
            .fillNull(df.dfLitF64(0)),
        )
        .select([df.dfCol("id"), df.dfCol("prev_lex")])
        .collect();
      assert.equal(w4Res.rowCount, rows - 2);
      assert.equal(w4Res.id!.includes(full.ids[0]!), false);
      assert.equal(w4Res.id!.includes(full.ids[1]!), false);
    });

    it("executes all 5 zero-Rust-change algorithm drills via direct LogicalPlanBuilder API", async () => {
      const dims = 32;
      const proj = new DataFusionProjection({
        dims,
        mrlPrefixDim: 8,
        partitionCount: 4,
        native: native!,
      });
      proj.engine.loadSealed(makeSyntheticBatch(120, dims, 10, 123, "d"), 1);
      const df = proj.native;
      const q = makeQuery(dims, 456);
      const snap = () => proj.engine.snapshot({ exactRevision: 1 });

      // Drill 1: Custom exponential time decay
      const nowMs = 1700000120000;
      const ageDays = df
        .dfLitF64(nowMs)
        .sub(df.dfCol("ts_ms").cast("f64"))
        .div(df.dfLitF64(86400000));
      const decay = ageDays.neg().mul(df.dfLitF64(0.1)).exp();
      const d1 = await snap()
        .withColumn("score", proj.vecDot(q).mul(decay))
        .select([df.dfCol("id"), df.dfCol("score")])
        .sort([df.dfCol("score"), df.dfCol("id")], [true, false])
        .limit(10)
        .collect();
      assert.equal(d1.rowCount, 10);

      // Drill 2: +-2-hop weighted neighbors
      const win = (func: "lag" | "lead", offset: number) =>
        df
          .dfWindow(df.dfCol("lex"), {
            func,
            offset,
            partitionBy: ["session_id"],
            orderBy: ["turn_ord", "id"],
          })
          .fillNull(df.dfLitF64(0));
      const d2 = await snap()
        .withColumn(
          "score",
          df
            .dfCol("lex")
            .add(win("lag", 1).mul(df.dfLitF64(0.25)))
            .add(win("lag", 2).mul(df.dfLitF64(0.1)))
            .add(win("lead", 1).mul(df.dfLitF64(0.25)))
            .add(win("lead", 2).mul(df.dfLitF64(0.1))),
        )
        .select([df.dfCol("id"), df.dfCol("score")])
        .sort([df.dfCol("score"), df.dfCol("id")], [true, false])
        .limit(10)
        .collect();
      assert.equal(d2.rowCount, 10);

      // Drill 3: Session max-normalized bonus
      const sessMax = df.dfWindow(df.dfCol("lex"), {
        func: "max",
        partitionBy: ["session_id"],
        orderBy: [],
      });
      const d3 = await snap()
        .withColumn(
          "norm_lex",
          df.dfCol("lex").div(df.dfWhen(sessMax.gt(df.dfLitF64(0)), sessMax, df.dfLitF64(1))),
        )
        .select([df.dfCol("id"), df.dfCol("norm_lex")])
        .sort([df.dfCol("norm_lex"), df.dfCol("id")], [true, false])
        .limit(10)
        .collect();
      assert.equal(d3.rowCount, 10);
      assert.ok(d3.extraF64[0]!.values[0]! <= 1.00001);

      // Drill 4: Two-stage Top-K sessions -> join
      const topSessions = snap()
        .groupBy([df.dfCol("session_id")], [df.dfAgg("max", df.dfCol("lex")).alias("s_max")])
        .sort([df.dfCol("s_max"), df.dfCol("session_id")], [true, false])
        .limit(3);
      const d4 = await snap()
        .join(topSessions, ["session_id"], ["session_id"], "inner")
        .select([df.dfCol("id"), df.dfCol("s_max")])
        .sort([df.dfCol("s_max"), df.dfCol("id")], [true, false])
        .limit(20)
        .collect();
      assert.ok(d4.rowCount > 0 && d4.rowCount <= 20);

      // Drill 5: Time-range window (RANGE BETWEEN 5000ms PRECEDING AND 5000ms FOLLOWING)
      const rangeSum = df.dfWindow(df.dfCol("lex"), {
        func: "sum",
        partitionBy: ["session_id"],
        orderBy: ["ts_ms"],
        frameUnits: "range",
        frameStart: -5000,
        frameEnd: 5000,
      });
      const d5 = await snap()
        .withColumn("range_lex", rangeSum)
        .select([df.dfCol("id"), df.dfCol("range_lex")])
        .sort([df.dfCol("range_lex"), df.dfCol("id")], [true, false])
        .limit(10)
        .collect();
      assert.equal(d5.rowCount, 10);
    });

    it("wires SqliteMemoryBackend hybrid search (off/primary/shadow), write-after-read, and forget purge", async () => {
      const dir = mkdtempSync(join(tmpdir(), "nmg-df-e2e-"));
      const dbPath = join(dir, "store.sqlite");
      const backend = new SqliteMemoryBackend(dbPath, LOCAL_MEMORY_NAMESPACE, false, {
        storageMode: "fp32",
      });
      const engine = new MemoryEngine(backend, () => "2026-06-01T00:00:00.000Z");
      const prevMode = process.env.NMG_DATAFUSION_MODE;
      const prevMin = process.env.NMG_DATAFUSION_MIN_ROWS;
      const dims = 128;
      const indexId = "df-e2e-128";
      try {
        const docs = [];
        const vecs = [];
        const savedIds: string[] = [];
        const texts = [
          "Starlight telescope calibration notes for ridge observatory.",
          "Grocery checklist with oat milk and green apples.",
          "Starlight spectroscopy run achieved low noise baseline.",
          "Morning coffee brew ratio experiment at 1 to 16.",
          "Backup generator test completed successfully on Sunday.",
          "Starlight lens cleaning schedule for winter nights.",
        ];
        for (let i = 0; i < texts.length; i++) {
          const saved = await engine.remember(
            { statement: texts[i]!, tier: 2, residence: "ltg" },
            `s-${i}`,
          );
          savedIds.push(saved.memory.id);
          docs.push({
            id: saved.memory.id,
            statement: saved.memory.statement,
            text: saved.memory.statement,
          });
          // Deliberately unnormalized vector to confirm cosine parity via unit normalization!
          const raw = Array.from(makeQuery(dims, 100 + i), (v) => v * 3.5);
          vecs.push(raw);
        }
        backend.vectorIndex.save(indexId, docs, vecs);
        backend.vectorIndex.rebuildDerivedIndex();
        const q = Array.from(makeQuery(dims, 100));

        // Baseline: off
        process.env.NMG_DATAFUSION_MODE = "off";
        process.env.NMG_DATAFUSION_MIN_ROWS = "1";
        const base = await engine.search(
          "Starlight telescope",
          { limit: 5 },
          { indexId, vector: q, mode: "hybrid" },
        );

        // Primary: DataFusion auto-wired via SqliteMemoryVectors
        process.env.NMG_DATAFUSION_MODE = "primary";
        const primary = await engine.search(
          "Starlight telescope",
          { limit: 5 },
          { indexId, vector: q, mode: "hybrid" },
        );
        assert.deepEqual(
          primary.results.map((r) => r.memory.id),
          base.results.map((r) => r.memory.id),
        );
        for (let i = 0; i < base.results.length; i++) {
          assert.ok(
            Math.abs(primary.results[i]!.vectorScore - base.results[i]!.vectorScore) <= 1e-4,
          );
          assert.ok(
            Math.abs(primary.results[i]!.combinedScore - base.results[i]!.combinedScore) <= 1e-4,
          );
        }

        // Write-after-read incremental sync
        const fresh = await engine.remember(
          {
            statement: "Starlight telescope primary mirror aligned today.",
            tier: 2,
            residence: "ltg",
          },
          "s-fresh",
        );
        backend.vectorIndex.save(
          indexId,
          [
            {
              id: fresh.memory.id,
              statement: fresh.memory.statement,
              text: fresh.memory.statement,
            },
          ],
          [Array.from(makeQuery(dims, 100), (v) => v * 2.0)],
        );
        const afterWrite = await engine.search(
          "Starlight telescope",
          { limit: 10 },
          { indexId, vector: q, mode: "hybrid" },
        );
        assert.ok(afterWrite.results.some((r) => r.memory.id === fresh.memory.id));

        // Explicit delete/forget immediately suppressed via forgetFence
        backend.vectorIndex.deleteForMemory(fresh.memory.id);
        await engine.withdraw(fresh.memory.id);
        const afterDelete = await engine.search(
          "Starlight telescope",
          { limit: 10 },
          { indexId, vector: q, mode: "hybrid" },
        );
        assert.equal(
          afterDelete.results.some((r) => r.memory.id === fresh.memory.id),
          false,
        );

        // Shadow mode preserves exact results
        process.env.NMG_DATAFUSION_MODE = "shadow";
        const shadow = await engine.search(
          "Starlight telescope",
          { limit: 5 },
          { indexId, vector: q, mode: "hybrid" },
        );
        assert.deepEqual(
          shadow.results.map((r) => r.memory.id),
          base.results.map((r) => r.memory.id),
        );
      } finally {
        if (prevMode === undefined) delete process.env.NMG_DATAFUSION_MODE;
        else process.env.NMG_DATAFUSION_MODE = prevMode;
        if (prevMin === undefined) delete process.env.NMG_DATAFUSION_MIN_ROWS;
        else process.env.NMG_DATAFUSION_MIN_ROWS = prevMin;
        await backend.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("computes DataFusion dual-view whitening via shared vecDotBatch + point vector lookups", async () => {
      const dims = 16;
      const proj = new DataFusionProjection({
        dims,
        partitionCount: 2,
        native: native!,
      });
      const batch = makeSyntheticBatch(24, dims, 4, 77, "w");
      proj.engine.loadSealed(batch, 1);
      const q = makeQuery(dims, 91);

      const wq = proj.engine.whitenQuery(q, { exactRevision: 1 });
      assert.ok(wq !== null);
      assert.equal(wq.qWhite.length, dims);

      const qPair = new Float32Array(dims * 2);
      qPair.set(q, 0);
      qPair.set(wq.qWhite, dims);
      const res = await proj.execute({ exactRevision: 1 }, (root, df, p) => {
        return root
          .withColumn("pair", p.vecDotBatch(qPair, 2))
          .withWhiteInvNorm("white_inv_norm")
          .select([df.dfCol("id"), df.dfCol("pair"), df.dfCol("white_inv_norm")]);
      });
      const collected = res as {
        id?: string[];
        extraF64: Array<{ name: string; values: Float64Array }>;
        batchScores: Array<{ name: string; queryCount: number; values: Float64Array }>;
      };
      const pair = collected.batchScores.find((c) => c.name === "pair");
      const inv = collected.extraF64.find((c) => c.name === "white_inv_norm");
      assert.ok(pair && inv);
      assert.equal(collected.id!.length, 24);

      const directDot = proj.engine.scoreQueryForIds(wq.qWhite, ["w_00000", "missing_id"], {
        exactRevision: 1,
      });
      assert.ok(Number.isFinite(directDot[0]!));
      assert.ok(Number.isNaN(directDot[1]!));

      const fetched = proj.engine.getVectorsByIds(["w_00000", "missing_id"], { exactRevision: 1 });
      assert.ok(fetched[0] !== null && fetched[0]!.length === dims);
      assert.equal(fetched[1], null);

      proj.engine.deleteIds(["w_00000"], true, 2);
      const afterForget = proj.engine.getVectorsByIds(["w_00000"], { exactRevision: 1 });
      assert.equal(afterForget[0], null);
    });

    it("keeps parallel feedback bit-exact across uneven chunks and duplicate slots", () => {
      const dims = 256;
      const n = 4101;
      const batch = makeSyntheticBatch(n, dims, 17, 32);
      const slots = Int32Array.from({ length: n }, (_, i) => (i * 13) % (n - 1));
      const next = Int32Array.from(slots, (_, i) => (i + 1) % n);
      const offsets = Float64Array.of(0.1, -0.2);
      const q = batch.vectors.slice(0, 2 * dims);
      const probe = batch.vectors.slice(2 * dims, 3 * dims);
      function run(partitionCount: number) {
        const { engine } = new DataFusionProjection({ dims, partitionCount, native: native! });
        engine.loadSealed(batch, 1);
        const bits = new Uint8Array(Math.ceil(n / 8));
        const mean = engine.feedbackMean(slots, next, 0, bits, 1);
        assert.ok(mean);
        const out = new Float64Array(2 * n);
        assert.ok(engine.feedbackMax(slots, q, offsets, new Uint32Array(), out, 1, probe));
        assert.deepEqual(out.subarray(n), engine.scoreQueryForSlots(probe, slots, 1));
        return { mean, bits, out };
      }
      assert.deepEqual(run(3), run(1));
    });

    for (const mrlPrefixDim of [undefined, 3]) {
      it(`scores aligned feedback columns with fences (prefix ${mrlPrefixDim ?? "full"})`, () => {
        const dims = 8;
        const { engine } = new DataFusionProjection({
          dims,
          partitionCount: 2,
          maxRetainedRevisions: 3,
          mrlPrefixDim,
          native: native!,
        });
        const batch = makeSyntheticBatch(3, dims, 2, 71, "edge");
        batch.vectors.fill(0);
        batch.vectors.set([3, 0, 0, 0, 4], 0);
        batch.vectors.set([0, 0, 0, 0, 2], dims);
        batch.vectors.set([0, 1], 2 * dims);
        engine.loadSealed(batch, 1);
        const ids = [batch.ids[1]!, batch.ids[0]!];
        const next = new Int32Array([1, -1]);
        const slots = Int32Array.of(1, 0);
        const bits = Uint8Array.of(255);
        const cols = engine.feedbackMean(slots, next, 0.8, bits, 1);
        assert.ok(cols);
        assert.equal(cols.length, dims);
        assert.ok(Math.abs(cols[0]! - 0.3) < 1e-10 && Math.abs(cols[4]! - 0.9) < 1e-10);
        assert.equal(bits[0], 1);
        const q = new Float32Array(2 * dims);
        q[0] = 1;
        q[dims + 4] = 1;
        const out = new Float64Array(2);
        const offsets = Float64Array.of(0, 0.25);
        assert.ok(engine.feedbackMax(slots, q, offsets, new Uint32Array(), out, 1));
        assert.deepEqual([...out], [0.75, 0.6000000000000001]);
        assert.ok(engine.feedbackMax(slots, q, offsets, Uint32Array.of(1, 2, 2, 1), out, 1));
        assert.deepEqual([...out], [0, 0.55]);
        const first = q.subarray(0, dims);
        const fused = new Float64Array(2 * slots.length);
        const sessions = Uint32Array.of(1, 2, 2, 1);
        assert.ok(engine.feedbackMax(slots, q, offsets, sessions, fused, 1, first));
        assert.deepEqual(fused.subarray(0, slots.length), out);
        assert.deepEqual(fused.subarray(slots.length), engine.scoreQueryForSlots(first, slots, 1));
        assert.throws(() => engine.feedbackMax(slots, q, offsets, sessions, out, 1, first));
        assert.throws(() => engine.feedbackMax(slots, q, offsets, sessions, fused, 1, q));
        assert.deepEqual(
          engine.scoreQueryForSlots(first, Int32Array.of(1, 0, 0), 1),
          Float64Array.of(0, Math.fround(0.6), Math.fround(0.6)),
        );
        assert.throws(() => engine.feedbackMean(slots, Int32Array.of(2, -1), 0, bits, 1));
        assert.throws(() =>
          engine.feedbackMax(slots, q.subarray(1), offsets, new Uint32Array(), out, 1),
        );
        assert.equal(engine.feedbackMean(Int32Array.of(-1), Int32Array.of(-1), 0, bits, 1), null);
        engine.deleteIds([ids[0]!], false, 2);
        assert.equal(engine.feedbackMean(slots, next, 0, bits, 2), null);
        assert.ok(engine.feedbackMean(slots, next, 0, bits, 1));
        engine.deleteIds([ids[1]!], true, 3);
        assert.equal(engine.feedbackMax(slots, q, offsets, sessions, fused, 1, first), false);
        assert.equal(
          engine.feedbackMax(Int32Array.of(0, 2), q, offsets, new Uint32Array(), out, 2),
          false,
        );
        assert.ok(Number.isNaN(engine.scoreQueryForSlots(first, slots, 2)[1]!));
        const delta = makeSyntheticBatch(1, dims, 1, 71, "edge");
        delta.vectors.fill(0);
        delta.vectors[0] = 7;
        engine.applyDelta(delta, 4);
        engine.compact(true, 5);
        assert.equal(engine.scoreQueryForSlots(first, Int32Array.of(3), 5)[0], 1);
        assert.equal(engine.feedbackMean(Int32Array.of(3), Int32Array.of(-1), 0, bits, 5)?.[0], 1);
      });
    }

    it("matches off vs primary end-to-end scores when zWhite5, zRocchio, and bidir_cross are all active (N=20)", async () => {
      const dir = mkdtempSync(join(tmpdir(), "nmg-df-v3-"));
      const dbPath = join(dir, "store.sqlite");
      const backend = new SqliteMemoryBackend(dbPath, LOCAL_MEMORY_NAMESPACE, false, {
        storageMode: "fp32",
      });
      const engine = new MemoryEngine(backend, () => "2026-06-01T00:00:00.000Z");
      const prevMode = process.env.NMG_DATAFUSION_MODE;
      const prevMin = process.env.NMG_DATAFUSION_MIN_ROWS;
      const dims = 128; // Exercise the native path at SIMD_MIN_DIMENSIONS.
      const indexId = "df-v3-128";
      try {
        const docs = [];
        const vecs = [];
        for (let i = 0; i < 20; i++) {
          const st =
            i % 4 === 0
              ? `Starlight telescope calibration entry ${i} for ridge observatory.`
              : `Daily engineering note ${i} covering storage metrics and scheduling.`;
          const saved = await engine.remember(
            { statement: st, tier: 2, residence: "ltg", sessionId: `s-${i % 4}` },
            `op-${i}`,
          );
          docs.push({ id: saved.memory.id, statement: st, text: st });
          vecs.push(Array.from(makeQuery(dims, 200 + i), (v) => v * 2.5));
        }
        backend.vectorIndex.save(indexId, docs, vecs);
        backend.vectorIndex.rebuildDerivedIndex();
        const q = Array.from(makeQuery(dims, 200));

        process.env.NMG_DATAFUSION_MODE = "off";
        process.env.NMG_DATAFUSION_MIN_ROWS = "1";
        const graph = CONVERGED_BIDIR_CROSS_V3_GRAPH;
        const base = await engine.search(
          "Starlight telescope",
          { limit: 8, rerankGraph: graph },
          { indexId, vector: q, mode: "hybrid" },
        );

        process.env.NMG_DATAFUSION_MODE = "primary";
        const index = backend.vectorIndex;
        const score = index.scoresWithDataFusionAsync.bind(index);
        let fetched = 0,
          scored = 0,
          fused = 0,
          batches = 0;
        index.scoresWithDataFusionAsync = async (...args) => {
          const result = await score(...args);
          const access = result.datafusionVectors;
          if (!access) return result;
          const reduce = access.feedbackMax.bind(access);
          const fetch = access.getVectorsByIds.bind(access);
          const dots = access.scoreQueryForIds.bind(access);
          access.getVectorsByIds = (ids) => {
            fetched += ids.length;
            return fetch(ids);
          };
          access.scoreQueryForIds = (x, ids) => {
            scored += ids.length;
            return dots(x, ids);
          };
          access.feedbackMax = (...args) => {
            batches++;
            if (args[5]) {
              assert.equal(batches, 1);
              assert.equal(args[4].length, docs.length * 2);
              fused++;
            }
            return reduce(...args);
          };
          return result;
        };
        const primary = await engine.search(
          "Starlight telescope",
          { limit: 8, rerankGraph: graph },
          { indexId, vector: q, mode: "hybrid" },
        );
        assert.ok(
          fetched >= 5 && fetched < docs.length,
          JSON.stringify({ fetched, scored, batches }),
        );
        assert.equal(scored, 0);
        assert.equal(fused, 1);
        assert.ok(batches >= 1);
        assert.deepEqual(
          primary.results.map((r) => r.memory.id),
          base.results.map((r) => r.memory.id),
        );
        for (let i = 0; i < base.results.length; i++) {
          assert.ok(
            Math.abs(primary.results[i]!.vectorScore - base.results[i]!.vectorScore) <= 1e-4,
          );
          assert.ok(
            Math.abs(primary.results[i]!.combinedScore - base.results[i]!.combinedScore) <= 1e-3,
          );
        }
      } finally {
        if (prevMode === undefined) delete process.env.NMG_DATAFUSION_MODE;
        else process.env.NMG_DATAFUSION_MODE = prevMode;
        if (prevMin === undefined) delete process.env.NMG_DATAFUSION_MIN_ROWS;
        else process.env.NMG_DATAFUSION_MIN_ROWS = prevMin;
        await backend.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  },
);

describe("tao lite candidate hydration (integration)", () => {
  it("preserves ranking fields on lite reads and restores full records on late hydration", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nmg-tao-lite-"));
    const dbPath = join(dir, "store.sqlite");
    const backend = new SqliteMemoryBackend(dbPath, "lite-ns");
    const engine = new MemoryEngine(backend, () => "2026-06-01T00:00:00.000Z");
    try {
      const a = await engine.remember(
        {
          statement: "Alice keeps telescope calibration notes in observatory",
          residence: "ltg",
          sessionId: "s1",
          scope: { project: "sky" },
          importance: 0.9,
          confidence: 0.8,
          markers: [{ kind: "recall_trigger", attributes: { trigger: "calib" } }],
          evidenceSource: {
            sourceMessageId: "msg-1",
            actor: "user",
            content: "Alice keeps telescope calibration notes in observatory",
          },
        },
        "op-lite-1",
      );
      const b = await engine.remember(
        {
          statement: "Alice archived old tripod receipt",
          residence: "ltg",
          sessionId: "s1",
          scope: { project: "sky" },
          resolution: "open",
          relatedMemoryIds: [a.memory.id],
          markers: [{ kind: "forget" }],
          evidenceSource: {
            sourceMessageId: "msg-2",
            actor: "user",
            content: "Alice archived old tripod receipt",
          },
        },
        "op-lite-2",
      );
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const filter = buildMemoryQueryFilter("lite-ns", {}, "m");
        const lite = readLiteHybridCandidates(db, "lite-ns", filter);
        const fullRows = db
          .prepare(
            `SELECT ${MEMORY_SELECT_COLUMNS} FROM nmg_memories m WHERE ${filter.sql} AND ${INDEXABLE_MEMORY} ORDER BY m.id`,
          )
          .all(...filter.bind);
        const full = hydrateMemoriesFromRows(db, "lite-ns", fullRows).memories;
        assert.deepEqual(
          lite.memories.map((m) => m.id),
          full.map((m) => m.id),
        );
        for (let i = 0; i < full.length; i++) {
          assert.equal(lite.memories[i]!.statement, full[i]!.statement);
          assert.equal(lite.memories[i]!.sessionId, full[i]!.sessionId);
          assert.equal(lite.memories[i]!.tier, full[i]!.tier);
          assert.deepEqual(lite.memories[i]!.markers, full[i]!.markers);
          assert.deepEqual(lite.memories[i]!.relatedMemoryIds, full[i]!.relatedMemoryIds);
        }
        const expectedTurns = readSourceTurnMetadata(
          db,
          "lite-ns",
          full.map((m) => m.evidenceId),
        );
        assert.deepEqual(lite.turns, expectedTurns);
        assert.equal(typeof lite.turns.get(a.memory.evidenceId)?.ordinal, "number");
        assert.deepEqual(
          lite.memories.map((m) => m.id),
          [a.memory.id],
        );
        const rehydrated = hydrateMemoriesByIds(db, "lite-ns", [a.memory.id, b.memory.id]);
        const rehydratedById = new Map(rehydrated.map((m) => [m.id, m]));
        const fullById = new Map(full.map((m) => [m.id, m]));
        assert.deepEqual(rehydratedById.get(a.memory.id), fullById.get(a.memory.id));
        assert.deepEqual(rehydratedById.get(b.memory.id)?.markers, [{ kind: "forget" }]);
        assert.deepEqual(rehydratedById.get(b.memory.id)?.relatedMemoryIds, [a.memory.id]);
        assert.deepEqual(rehydratedById.get(b.memory.id)?.scope, { project: "sky" });
        const liteProj = buildLiteCandidateProjection(db, "lite-ns", 1, 1, 0);
        assert.ok(liteProj?.lite);
        assert.ok(liteProj.estimatedBytes > 0);
        assert.deepEqual(
          filterLiveCandidateProjection(liteProj, { scope: { project: "sky" } }).map((m) => m.id),
          [a.memory.id],
        );
        assert.deepEqual(
          filterLiveCandidateProjection(liteProj, { scope: { project: "other" } }),
          [],
        );
        assert.equal(
          liteProj.normalizedStatements.get(a.memory.id),
          a.memory.statement.toLowerCase(),
        );
        assert.deepEqual(liteProj.turns, expectedTurns);
        assert.ok(liteProj.ftsRowidToId.size >= 1);
      } finally {
        db.close();
      }
    } finally {
      await backend.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("native topology columns (integration)", { skip: !native?.computeTopologyColumns }, () => {
  it("matches JS reciprocalRankResponse, tensorIdfResponse, and standardized offsets", () => {
    const n = 4105;
    const cols = Array.from({ length: 10 }, (_, c) => {
      const a = new Float64Array(n);
      if (c === 3) return a; // constant zero column
      let s = 9187 + c * 31;
      for (let i = 0; i < n; i++) {
        s ^= s << 13;
        s ^= s >>> 17;
        s ^= s << 5;
        if (c === 0)
          a[i] = i % 7 === 0 ? Math.abs(s / 2147483648) : 0; // sparse
        else a[i] = s / 2147483648;
      }
      return a;
    });
    const jsCols = cols.map((c) => c.slice());
    let jsRrf2!: Float64Array;
    const jsRank = reciprocalRankResponse(
      jsCols,
      {
        length: 2,
        write: (values) => {
          jsRrf2 = values;
        },
      },
      new RankScratch(n),
    );
    const jsTidf = standardizeResponseInPlace(tensorIdfResponse(jsCols));
    for (let c = 2; c < jsCols.length; c++) standardizeResponseInPlace(jsCols[c]!);

    const nativeCols = cols.map((c) => c.slice());
    const out = native!.computeTopologyColumns!(nativeCols, 2);
    const assertClose = (a: Float64Array, b: Float64Array, label: string) => {
      assert.equal(a.length, b.length, label);
      let maxDiff = 0;
      for (let i = 0; i < a.length; i++) {
        const d = Math.abs(a[i]! - b[i]!);
        if (d > maxDiff) maxDiff = d;
      }
      assert.ok(maxDiff <= 1e-12, `${label} maxDiff=${maxDiff}`);
    };
    assertClose(out.rrf2, jsRrf2, "rrf2");
    assertClose(out.topoBRank, jsRank, "topoBRank");
    assertClose(out.topoBTidf, jsTidf, "topoBTidf");
    for (let c = 2; c < cols.length; c++) {
      assertClose(nativeCols[c]!, jsCols[c]!, `offset[${c}]`);
    }
  });
});

describe("physical-order converged rerank", () => {
  it("produces identical Top-K IDs for id ASC vs combinedScore DESC input order", () => {
    const queryText = "starlight telescope calibration ridge observatory";
    const dims = 16;
    const candidates: RerankCandidate[] = Array.from({ length: 40 }, (_, i) => {
      const id = `m_${String(i).padStart(4, "0")}`;
      const score = ((i * 17) % 40) / 40 + (i % 7 === 0 ? 0.5 : 0);
      return {
        id,
        statement:
          i % 5 === 0
            ? `Starlight telescope calibration log ${i} at ridge observatory.`
            : `Routine engineering journal entry ${i} about schedules and budgets.`,
        eventTime: `2026-06-${String((i % 28) + 1).padStart(2, "0")}T12:00:00.000Z`,
        sessionId: `s-${i % 6}`,
        nodeId: `n-${i % 6}`,
        turnOrdinal: i,
        combinedScore: score,
        bm25: i % 5 === 0 ? 3.5 + (i % 3) * 0.2 : 0.1 * (i % 4),
        vectorScore: 0.2 + ((i * 13) % 40) / 60,
      };
    });
    const sorted = [...candidates].sort((a, b) => {
      const diff = b.combinedScore - a.combinedScore;
      if (diff) return diff > 0 ? 1 : -1;
      return a.id < b.id ? -1 : Number(a.id > b.id);
    });
    const vectors = new Map<string, Float32Array>(
      candidates.map((c, i) => [c.id, makeQuery(dims, 500 + i)]),
    );
    const queryVec = makeQuery(dims, 999);
    const fromPhysical = rerankCandidatesWithGraph(
      candidates,
      queryText,
      CONVERGED_BIDIR_CROSS_V3_GRAPH,
      undefined,
      undefined,
      20,
      undefined,
      vectors,
      queryVec,
    );
    const fromSorted = rerankCandidatesWithGraph(
      sorted,
      queryText,
      CONVERGED_BIDIR_CROSS_V3_GRAPH,
      undefined,
      undefined,
      20,
      undefined,
      vectors,
      queryVec,
    );
    assert.deepEqual(
      fromPhysical.map((r) => r.id),
      fromSorted.map((r) => r.id),
    );
  });
});

describe("columnar hybrid candidate contract (integration)", { skip: !native }, () => {
  it("exposes parallel columns and lazy candidates getter with identical hybrid search output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nmg-col-"));
    const dbPath = join(dir, "store.sqlite");
    const backend = new SqliteMemoryBackend(dbPath, LOCAL_MEMORY_NAMESPACE, false, {
      storageMode: "fp32",
    });
    const engine = new MemoryEngine(backend, () => "2026-06-01T00:00:00.000Z");
    const prevMode = process.env.NMG_DATAFUSION_MODE;
    const prevMin = process.env.NMG_DATAFUSION_MIN_ROWS;
    const dims = 128;
    const indexId = "col-128";
    try {
      const docs = [];
      const vecs = [];
      for (let i = 0; i < 12; i++) {
        const st = `Observatory log ${i} about calibration and starlight`;
        const saved = await engine.remember(
          { statement: st, tier: 2, residence: "ltg", sessionId: `s-${i % 3}` },
          `col-op-${i}`,
        );
        docs.push({ id: saved.memory.id, statement: st, text: st });
        vecs.push(Array.from(makeQuery(dims, 700 + i)));
      }
      backend.vectorIndex.save(indexId, docs, vecs);
      process.env.NMG_DATAFUSION_MODE = "primary";
      process.env.NMG_DATAFUSION_MIN_ROWS = "1";
      const qv = Array.from(makeQuery(dims, 777));
      const view = await backend.openRead();
      try {
        const page = await backend.allHybridCandidatesAsync(
          view,
          { kind: "memory", text: "calibration starlight" },
          { indexId, mode: "hybrid", vector: qv },
          "hybrid",
          { borrowFrozenRecords: true },
        );
        assert.ok(page.columns, "expected parallel columns on DataFusion projection path");
        assert.equal(page.columns.memories.length, 12);
        assert.equal(page.columns.bm25?.length, 12);
        assert.equal(page.columns.vectorSlots?.length, 12);
        assert.ok(page.columns.vectorRaw && page.columns.vectorRaw.length >= 12);
        assert.equal(page.columns.normalizedStatements?.length, 12);
        // Lazy getter still materializes exact candidate objects when accessed directly.
        const materialized = page.candidates;
        assert.equal(materialized.length, 12);
        for (let i = 0; i < 12; i++) {
          assert.equal(materialized[i]!.entity.value.id, page.columns.memories[i]!.id);
          assert.equal(materialized[i]!.bm25, page.columns.bm25![i]!);
        }
      } finally {
        await backend.closeRead(view);
      }
    } finally {
      if (prevMode === undefined) delete process.env.NMG_DATAFUSION_MODE;
      else process.env.NMG_DATAFUSION_MODE = prevMode;
      if (prevMin === undefined) delete process.env.NMG_DATAFUSION_MIN_ROWS;
      else process.env.NMG_DATAFUSION_MIN_ROWS = prevMin;
      await backend.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
