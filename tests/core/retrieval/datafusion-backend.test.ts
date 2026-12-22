import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DataFusionAdmissionGate,
  extractTopKPerQuery,
  loadDataFusionNative,
  resolveMrlPrefixDim,
  resolvePhysicalPartitionCount,
  tryCreateDataFusionProjection,
  type DataFusionFallbackEvent,
  type DataFusionProjection,
} from "../../../src/compute/datafusion-backend.ts";
import {
  DataFusionDualTrackBridge,
  type DualTrackShadowTelemetry,
  type RankedVectorHit,
} from "../../../src/compute/datafusion-search-bridge.ts";
import { resolveDataFusionRuntimeMode } from "../../../src/backends/sqlite/sqlite-datafusion.ts";
import {
  GeminiEmbeddingClient,
  geminiEmbeddingProvider,
} from "../../../src/providers/embedding-providers/gemini.ts";

describe("datafusion-backend (unit)", () => {
  it("resolves mrlPrefixDim strictly from adapter capability metadata", () => {
    assert.equal(resolveMrlPrefixDim(1024, undefined), undefined);
    assert.equal(resolveMrlPrefixDim(1024, 0), undefined);
    assert.equal(resolveMrlPrefixDim(1024, 1024), undefined);
    assert.equal(resolveMrlPrefixDim(1024, 2048), undefined);
    assert.equal(resolveMrlPrefixDim(1024, 128.5), undefined);
    assert.equal(resolveMrlPrefixDim(1024, 256), 256);
    assert.equal(resolveMrlPrefixDim(384, 128), 128);
  });

  it("bounds default fixed physical partition count to [1, 8]", () => {
    const def = resolvePhysicalPartitionCount();
    assert.ok(def >= 1 && def <= 8);
    assert.equal(resolvePhysicalPartitionCount(16), 16);
    assert.equal(resolvePhysicalPartitionCount(0), def);
  });

  it("defaults DataFusionAdmissionGate maxConcurrent to 16", async () => {
    const gate = new DataFusionAdmissionGate();
    const releases: Array<() => void> = [];
    let completed = 0;
    const tasks = Array.from({ length: 18 }, () =>
      gate
        .run(
          () =>
            new Promise<void>((resolve) => {
              releases.push(resolve);
            }),
        )
        .then(() => {
          completed += 1;
        }),
    );
    assert.equal(gate.inFlight, 16);
    assert.equal(gate.queued, 2);
    while (completed < 18) {
      await new Promise((r) => setImmediate(r));
      while (releases.length) releases.shift()!();
    }
    await Promise.all(tasks);
    assert.equal(gate.inFlight, 0);
    assert.equal(gate.queued, 0);
  });

  it("emits structured telemetry and returns null when native addon fails to load", () => {
    const events: DataFusionFallbackEvent[] = [];
    const loaded = loadDataFusionNative({
      addonPath: "/nonexistent/path/nmg_datafusion.node",
      forceReload: true,
      observer: (e) => events.push(e),
    });
    assert.equal(loaded, null);
    assert.equal(events.length, 1);
    assert.match(events[0]!.reason, /^addon_load_failed:/);
    assert.equal(events[0]!.queryShape, "init");
    assert.equal(events[0]!.revision, 0n);

    const proj = tryCreateDataFusionProjection({
      dims: 64,
      native: undefined,
      onFallback: (e) => events.push(e),
    });
    assert.ok(proj === null || proj.dims === 64);
  });

  it("caps in-flight concurrency via DataFusionAdmissionGate and aborts queued requests", async () => {
    const gate = new DataFusionAdmissionGate(2);
    let peak = 0;
    const releases: Array<() => void> = [];

    const startTask = (signal?: AbortSignal) =>
      gate.run(
        () =>
          new Promise<string>((resolve) => {
            peak = Math.max(peak, gate.inFlight);
            releases.push(() => resolve("ok"));
          }),
        signal,
      );

    const t1 = startTask();
    const t2 = startTask();
    const ac = new AbortController();
    const t3 = startTask(ac.signal);
    const t4 = startTask();
    assert.equal(gate.inFlight, 2);
    assert.equal(gate.queued, 2);

    ac.abort(new Error("cancelled-while-queued"));
    await assert.rejects(t3, /cancelled-while-queued/);
    assert.equal(gate.queued, 1);

    releases.shift()!();
    await t1;
    releases.shift()!();
    await t2;
    await new Promise((r) => setImmediate(r));
    releases.shift()!();
    await t4;
    assert.equal(peak, 2);
    assert.equal(gate.inFlight, 0);
  });

  it("extracts Top-K per query with deterministic id ASC tie-breaking", () => {
    const ids = ["m_b", "m_a", "m_c"];
    // 3 rows x 2 queries
    const flat = new Float64Array([0.5, 0.1, 0.5, 0.9, 0.2, 0.9]);
    const top = extractTopKPerQuery(ids, flat, 2, 2);
    assert.deepEqual(
      top[0]!.map((x) => x.id),
      ["m_a", "m_b"],
    );
    assert.deepEqual(
      top[1]!.map((x) => x.id),
      ["m_a", "m_c"],
    );
  });

  it("routes DataFusionDualTrackBridge modes (off, shadow, primary) and >=4 batch routing", async () => {
    const legacyHits: RankedVectorHit[][] = [
      [
        { id: "a", score: 0.9 },
        { id: "b", score: 0.7 },
      ],
    ];
    let batchCalls = 0;
    let singleCalls = 0;
    let shouldFail = false;

    const fakeProj = {
      onFallback: undefined,
      async batchVectorTopK(_mat: Float32Array, qCount: number) {
        batchCalls += 1;
        if (shouldFail) throw new Error("df-boom");
        return Array.from({ length: qCount }, () => ({
          ids: ["a", "b"],
          slots: new Int32Array([0, 1]),
          scores: new Float64Array([0.9, 0.700001]),
        }));
      },
      async execute() {
        singleCalls += 1;
        if (shouldFail) throw new Error("df-single-boom");
        return {
          rowCount: 2,
          id: ["a", "b"],
          extraF64: [{ name: "sim", values: new Float64Array([0.9, 0.7]) }],
          batchScores: [],
          timing: { tsBuildMs: 0, planBuildMs: 0, optimizeMs: 0, physicalPlanMs: 0, executeMs: 0 },
        };
      },
    } as unknown as DataFusionProjection;

    const q1 = [new Float32Array([1, 0])];
    const q4 = Array.from({ length: 4 }, () => new Float32Array([1, 0]));

    // Mode: off -> calls legacy directly
    const offBridge = new DataFusionDualTrackBridge({ mode: "off", projection: fakeProj });
    assert.deepEqual(await offBridge.searchBatchVectors(q1, 2, async () => legacyHits), legacyHits);
    assert.equal(singleCalls, 0);
    assert.equal(batchCalls, 0);

    // Mode: shadow -> authoritative legacy + parity telemetry (and error isolation)
    const shadows: DualTrackShadowTelemetry[] = [];
    const shadowBridge = new DataFusionDualTrackBridge({
      mode: "shadow",
      projection: fakeProj,
      onShadowTelemetry: (e) => shadows.push(e),
    });
    const outShadow = await shadowBridge.searchBatchVectors(q4, 2, async () =>
      Array.from({ length: 4 }, () => legacyHits[0]!),
    );
    assert.equal(outShadow.length, 4);
    assert.equal(batchCalls, 1);
    assert.equal(shadows[0]!.parityRatio, 1);
    assert.ok(shadows[0]!.maxScoreDiff < 1e-5);
    assert.equal(shadows[0]!.usedFallback, false);

    shouldFail = true;
    await shadowBridge.searchBatchVectors(q1, 2, async () => legacyHits);
    assert.equal(singleCalls, 1);
    assert.equal(shadows[1]!.usedFallback, true);

    // Mode: primary -> falls back to legacy with structured telemetry
    const fallbacks: DataFusionFallbackEvent[] = [];
    const primaryBridge = new DataFusionDualTrackBridge({
      mode: "primary",
      projection: fakeProj,
      onFallback: (e) => fallbacks.push(e),
    });
    const fallbackOut = await primaryBridge.searchBatchVectors(
      q4,
      2,
      async () => Array.from({ length: 4 }, () => legacyHits[0]!),
      { exactRevision: 7 },
    );
    assert.equal(fallbackOut.length, 4);
    assert.equal(fallbacks.length, 1);
    assert.equal(fallbacks[0]!.revision, 7n);
    assert.equal(fallbacks[0]!.queryShape, "batch_vector_topk");
  });

  it("aligns GeminiEmbeddingClient.mrlPrefixDim and resolves runtime modes", () => {
    const direct = new GeminiEmbeddingClient({ apiKey: "k", mrlPrefixDim: 256 });
    assert.equal(direct.mrlPrefixDim, 256);
    const bad = new GeminiEmbeddingClient({ apiKey: "k", mrlPrefixDim: 0 });
    assert.equal(bad.mrlPrefixDim, undefined);

    const fromEnv = geminiEmbeddingProvider.create({
      GEMINI_API_KEY: "k",
      NMG_EMBED_MRL_PREFIX_DIM: "512",
    });
    assert.equal(fromEnv.mrlPrefixDim, 512);

    assert.deepEqual(resolveDataFusionRuntimeMode({}), {
      mode: "auto",
      minRows: 2000,
      mrlPrefixDim: undefined,
    });
    assert.deepEqual(
      resolveDataFusionRuntimeMode({
        NMG_DATAFUSION_MODE: "shadow",
        NMG_DATAFUSION_MIN_ROWS: "100",
        NMG_EMBED_MRL_PREFIX_DIM: "256",
      }),
      { mode: "shadow", minRows: 100, mrlPrefixDim: 256 },
    );
    assert.equal(resolveDataFusionRuntimeMode({ NMG_DATAFUSION_MODE: "off" }).mode, "off");
    assert.equal(resolveDataFusionRuntimeMode({ NMG_DATAFUSION_MODE: "primary" }).minRows, 1);
  });
});
