import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  PolicyViolationError,
  resolveLayeredConfig,
} from "../../../src/config/capability-config.ts";
import {
  ComputeMemoCache,
  ComputeRegistry,
  INPUT_NODE_ID,
  compileComputeGraph,
  executeComputeGraph,
  evaluateSyncComputeGraph,
} from "../../../src/compute/compute-graph.ts";
import {
  estimateWorkerPayloadBytes,
  localWorkerOperator,
  withWorkerTransferables,
} from "../../../src/compute/runtime/worker-pool.ts";
import {
  ComputeCostModel,
  HostLoadGovernor,
  InFlightCoalescer,
  LocalWorkerThreadPool,
  ResourceLockManager,
  SchedulingDomain,
  UnifiedRuntimeScheduler,
  ZeroPollLatch,
  computeUpwardRanks,
  evaluatePlacementCost,
  withRuntimePolicy,
} from "../../../src/compute/runtime/index.ts";
import {
  createConvergedRerankGraph,
  rankCandidatesForSearch,
  rerankCandidatesWithGraph,
} from "../../../src/engine/operators/piecewise-rerank.ts";
import { resolveEffectiveNmgConfig } from "../../../src/config/runtime-config.ts";
import { drainSummaryTasks } from "../../../src/recall/summary-drain.ts";

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("independent production graphs arbitrate named resources together", async () => {
  const entered = latch();
  const release = latch();
  const trace: string[] = [];
  const registry = new ComputeRegistry()
    .register(
      "write",
      async () => {
        entered.resolve();
        await release.promise;
        trace.push("write");
      },
      { effect: "write", resources: { writes: ["runtime-regression-db"] } },
    )
    .register("read", () => trace.push("read"), {
      effect: "read",
      resources: { reads: ["runtime-regression-db"] },
    });
  const graph = (op: string) => ({ id: op, nodes: [{ id: op, op }], edges: [], output: op });
  const write = executeComputeGraph(graph("write"), registry, null, null);
  await entered.promise;
  const read = executeComputeGraph(graph("read"), registry, null, null);
  await setImmediate();
  assert.deepEqual(trace, []);
  release.resolve();
  await Promise.all([write, read]);
  assert.deepEqual(trace, ["write", "read"]);
});

test("timed-out writes hold their resource until the operation settles", async () => {
  const scheduler = new UnifiedRuntimeScheduler();
  const release = latch();
  const trace: string[] = [];
  try {
    await assert.rejects(
      scheduler.runTask(
        async () => {
          await release.promise;
          trace.push("write");
        },
        { timeoutMs: 5, effect: "write", resources: { writes: ["db"] } },
      ),
      /timed out/,
    );
    const read = scheduler.runTask(() => trace.push("read"), { resources: { reads: ["db"] } });
    await setImmediate();
    release.resolve();
    await read;
    assert.deepEqual(trace, ["write", "read"]);
  } finally {
    release.resolve();
    await scheduler.close();
  }
});

test("graph failure drains already-started I/O before returning to the snapshot owner", async () => {
  const ioStarted = latch();
  const releaseIo = latch();
  const trace: string[] = [];
  const registry = new ComputeRegistry()
    .register(
      "read",
      async () => {
        ioStarted.resolve();
        await releaseIo.promise;
        trace.push("io-settled");
      },
      { effect: "read", parallelSafe: true },
    )
    .register(
      "fail",
      async () => {
        await ioStarted.promise;
        trace.push("failed");
        throw new Error("graph failed");
      },
      { effect: "read", parallelSafe: true },
    )
    .register("join", () => trace.push("joined"));
  const graph = {
    id: "snapshot-ownership",
    nodes: ["read", "fail", "join"].map((op) => ({ id: op, op })),
    edges: [
      { from: "read", to: "join" },
      { from: "fail", to: "join", port: "failure" },
    ],
    output: "join",
  };
  const result = assert
    .rejects(executeComputeGraph(graph, registry, null, null), /graph failed/)
    .then(() => trace.push("snapshot-closed"));
  await ioStarted.promise;
  await setImmediate();
  assert.deepEqual(trace, ["failed"]);
  releaseIo.resolve();
  await result;
  assert.deepEqual(trace, ["failed", "io-settled", "snapshot-closed"]);
});

test("two ports fed by one node count as one readiness dependency", async () => {
  const release = latch();
  const registry = new ComputeRegistry()
    .register("fast", () => 1, { effect: "pure" })
    .register(
      "slow",
      async () => {
        await release.promise;
        return 2;
      },
      {
        effect: "read",
        parallelSafe: true,
      },
    )
    .register("join", (i) => [i.left, i.right, i.slow], { effect: "pure" });
  const graph = {
    id: "same-source-two-ports",
    nodes: ["fast", "slow", "join"].map((op) => ({ id: op, op })),
    edges: [
      { from: "fast", to: "join", port: "left" },
      { from: "fast", to: "join", port: "right" },
      { from: "slow", to: "join", port: "slow" },
    ],
    output: "join",
  };
  const result = executeComputeGraph(graph, registry, null, null);
  await setImmediate();
  release.resolve();
  assert.deepEqual(await result, [1, 1, 2]);
});

test("nested graphs reuse background admission and resource re-entry fails before deadlock", async () => {
  const scheduler = new UnifiedRuntimeScheduler({ maxConcurrentBackground: 1 });
  const registry = new ComputeRegistry().register("identity", (i) => i.default, {
    effect: "read",
    resources: { reads: ["nested-db"] },
  });
  const child = { id: "child", nodes: [{ id: "node", op: "identity" }], edges: [], output: "node" };
  const parent = {
    id: "parent",
    nodes: [{ id: "node", op: "subgraph", subgraph: child }],
    edges: [],
    output: "node",
  };
  try {
    assert.equal(
      await scheduler.runTask(() => executeComputeGraph(parent, registry, 42, null), {
        priority: "background",
      }),
      42,
    );
    await assert.rejects(
      scheduler.runTask(() => executeComputeGraph(child, registry, 42, null), {
        resources: { writes: ["nested-db"] },
      }),
      /resource-holding task/,
    );
    assert.equal(evaluateSyncComputeGraph(child, registry, 7, null), 7);
  } finally {
    await scheduler.close();
  }
});

test("production graph singleflight shares only compatible cacheable nodes", async () => {
  let calls = 0;
  const registry = new ComputeRegistry().register(
    "pure-result",
    async () => {
      calls += 1;
      await setImmediate();
      return { value: [1] };
    },
    { effect: "pure" },
  );
  const graph = {
    id: "flight",
    nodes: [{ id: "out", op: "pure-result" }],
    edges: [],
    output: "out",
  };
  const memo = new ComputeMemoCache();
  const run = (configIdentity: string) =>
    executeComputeGraph<null, { value: number[] }>(graph, registry, null, null, memo, {
      configIdentity,
    });
  const [a, b] = await Promise.all([run("same"), run("same")]);
  a.value.push(2);
  assert.deepEqual(b, { value: [1] });
  assert.equal(calls, 1);
  await run("different");
  assert.equal(calls, 2);
  // Distinct snapshot identities never merge, even when they share a memo scope.
  const runIn = (snapshot: string) =>
    executeComputeGraph<null, { value: number[] }>(graph, registry, null, { snapshot }, memo);
  const [c, d] = await Promise.all([runIn("a"), runIn("b")]);
  assert.deepEqual(c, d);
  assert.equal(calls, 4);
  assert.equal(memo.set("shared", { bytes: new Uint8Array(new SharedArrayBuffer(4)) }), false);
});

test("bound runtime policy selects the executable rerank Worker and preserves the inline result", async () => {
  const governor = new HostLoadGovernor();
  governor.sampleHost = () => ({
    ...governor.evaluateSample({ eventLoopUtilization: 0, p99DelayMs: 0, nowMs: Date.now() }),
    recommendedWorkers: 4,
  });
  const pool = new LocalWorkerThreadPool({ maxWorkers: 2 });
  // Timing is tested by the benchmark. This test forces a deterministic warm-target estimate.
  pool.estimatedQueueWaitMs = () => 0;
  const original = pool.execute.bind(pool);
  let workerCalls = 0;
  pool.execute = (...args) => {
    workerCalls += 1;
    return original(...args);
  };
  const domain = new SchedulingDomain("host", [new SchedulingDomain("local", [pool])]);
  const scheduler = new UnifiedRuntimeScheduler({ domain, governor });
  const candidates = Array.from({ length: 40 }, (_, i) => ({
    id: String(i),
    statement: "Database migration record " + i,
    combinedScore: 40 - i,
    eventTime: null,
    sessionId: null,
    nodeId: String(i),
  }));
  scheduler.costModel.observe("piecewise_rank_ids", { cpuMs: 21, itemCount: 40 });
  const l1 = { runtime: { objective: "throughput" as const, minOffloadCpuMs: 0.1, maxWorkers: 1 } };
  const inline = resolveEffectiveNmgConfig({ l1, l2: { runtime: { minOffloadCpuMs: 100 } } });
  const offload = resolveEffectiveNmgConfig({ l1 });
  const latency = resolveEffectiveNmgConfig({ l1, l2: { runtime: { objective: "latency" } } });
  try {
    const expected = rerankCandidatesWithGraph(candidates, "database");
    const run = () => rankCandidatesForSearch(candidates, "database");
    const placed = await withRuntimePolicy(offload.runtime, run, scheduler);
    assert.deepEqual(placed, expected);
    assert.equal(workerCalls, 1);
    assert.deepEqual(await withRuntimePolicy(inline.runtime, run, scheduler), expected);
    assert.equal(workerCalls, 1);
    scheduler.costModel.observe("piecewise_rank_ids", { cpuMs: 21, itemCount: 40 });
    assert.deepEqual(await withRuntimePolicy(latency.runtime, run, scheduler), expected);
    assert.equal(workerCalls, 1);
    assert.equal(inline.resultIdentityHash, offload.resultIdentityHash);
  } finally {
    await scheduler.close();
  }
});

test("Worker abort and serialization failure leave a usable pool", async () => {
  const pool = new LocalWorkerThreadPool({ maxWorkers: 1 });
  const request = {
    op: "identity_rank",
    inputs: { default: [{ id: "x", score: 1 }] },
    context: { candidates: [] },
    params: {},
  };
  try {
    const expected = (await pool.execute(request)).value;
    await assert.rejects(pool.execute({ ...request, context: { bad: () => 1 } }), /clone/i);
    const abort = new AbortController();
    const canceled = pool.execute(request, abort.signal);
    abort.abort(new Error("stop Worker"));
    await assert.rejects(canceled, /stop Worker/);
    assert.deepEqual((await pool.execute(request)).value, expected);
  } finally {
    await pool.close();
  }
});

async function runWorkerCapCase(
  candidates: readonly Record<string, unknown>[],
  expected: readonly string[][],
  maxWorkers: number,
): Promise<number> {
  const rankOperator = localWorkerOperator("piecewise_rank_ids");
  assert.ok(rankOperator);
  const pool = new LocalWorkerThreadPool({ maxWorkers: 2 });
  pool.estimatedQueueWaitMs = () => 0;
  const original = pool.execute.bind(pool);
  let workerCalls = 0;
  pool.execute = (...args) => {
    workerCalls += 1;
    return original(...args);
  };
  const governor = new HostLoadGovernor();
  governor.sampleHost = () => ({
    ...governor.evaluateSample({ eventLoopUtilization: 0, p99DelayMs: 0, nowMs: Date.now() }),
    recommendedWorkers: 4,
  });
  const scheduler = new UnifiedRuntimeScheduler({
    domain: new SchedulingDomain("cap", [pool]),
    governor,
  });
  // A large hint keeps the worker/inline comparison far from its 5% threshold,
  // so the assertion measures the configured cap rather than a marginal EFT.
  const registry = new ComputeRegistry()
    .register("piecewise_rank_ids", rankOperator, {
      effect: "pure",
      parallelSafe: true,
      resources: { execution: "cpu" },
      costHint: { baseMs: 300 },
    })
    .register("collect", (inputs) => [inputs.a, inputs.b, inputs.c, inputs.d], { effect: "pure" });
  const ids = ["a", "b", "c", "d"];
  const graph = {
    id: "worker-cap",
    nodes: [
      ...ids.map((id) => ({ id, op: "piecewise_rank_ids" })),
      { id: "collect", op: "collect" },
    ],
    edges: [
      ...ids.map((id) => ({ from: INPUT_NODE_ID, to: id })),
      ...ids.map((id) => ({ from: id, to: "collect", port: id })),
    ],
    output: "collect",
  };
  const policy = resolveEffectiveNmgConfig({
    l1: { runtime: { objective: "throughput", minOffloadCpuMs: 0.1, maxWorkers } },
  }).runtime;
  try {
    const result = await withRuntimePolicy(
      policy,
      () =>
        executeComputeGraph(
          graph,
          registry,
          { candidates, queryText: "database" },
          undefined,
          undefined,
          { enableCse: false },
          undefined,
          { itemEstimate: candidates.length },
        ),
      scheduler,
    );
    assert.deepEqual(result, expected);
    return workerCalls;
  } finally {
    await scheduler.close();
  }
}

test("runtime.maxWorkers caps concurrent Worker dispatch across independent nodes", async () => {
  const candidates = Array.from({ length: 40 }, (_, i) => ({
    id: String(i),
    statement: "Database migration record " + i,
    combinedScore: 40 - i,
    eventTime: null,
    sessionId: null,
    nodeId: String(i),
  }));
  const rankIds = rerankCandidatesWithGraph(candidates, "database").map(({ id }) => id);
  const expected = [rankIds, rankIds, rankIds, rankIds];
  // Four independent nodes: a cap of N dispatches exactly N and runs the rest inline.
  assert.equal(await runWorkerCapCase(candidates, expected, 1), 1);
  assert.equal(await runWorkerCapCase(candidates, expected, 2), 2);
});

test("L0 -> L1 -> L2 config inheritance, recursive subgraph override, policy guard, and cache isolation", async () => {
  const base = resolveEffectiveNmgConfig({ environment: {} });
  assert.equal(base.autoRecall.limit, 13);
  assert.equal(base.provenance.get("autoRecall.limit")?.layer, "L0");

  const withL1 = resolveEffectiveNmgConfig({
    environment: {},
    l1: {
      autoRecall: { limit: 18 },
      runtime: { profile: "eco" },
      bindings: {
        "memory.candidate_rerank": {
          nodeOverrides: {
            converged_rank: { params: { residualScale: 0.75 } },
          },
        },
      },
    },
    l2: {
      autoRecall: { limit: 22 },
    },
  });

  assert.equal(withL1.autoRecall.limit, 22);
  assert.equal(withL1.provenance.get("autoRecall.limit")?.layer, "L2");
  assert.equal(withL1.runtime.profile, "eco");
  assert.equal(withL1.provenance.get("runtime.profile")?.layer, "L1");

  const rerankSpec = withL1.resolveGraph("memory.candidate_rerank");
  const convergedNode = rerankSpec.nodes.find((n) => n.id === "converged_rank");
  assert.equal(convergedNode?.params?.residualScale, 0.75);

  const inspected = withL1.inspect();
  assert.equal(inspected.boundContracts["memory.candidate_rerank"]?.layer, "L1");
  assert.notEqual(base.resultIdentityHash, withL1.resultIdentityHash);

  // Unauthorized algorithmic recipe override fails closed unless allowedAlgorithmicVariants permits it
  assert.throws(
    () =>
      resolveEffectiveNmgConfig({
        environment: {},
        l1: { bindings: { "memory.candidate_rerank": { recipeId: "piecewise-bm25f" } } },
      }).resolveGraph("memory.candidate_rerank"),
    PolicyViolationError,
  );

  const allowed = resolveEffectiveNmgConfig({
    environment: {},
    l1: {
      allowedAlgorithmicVariants: ["piecewise-bm25f"],
      bindings: { "memory.candidate_rerank": { recipeId: "piecewise-bm25f" } },
    },
  });
  assert.match(allowed.resolveGraph("memory.candidate_rerank").id, /piecewise-bm25f/);

  // Plan cache isolates by configIdentity
  const reg = new ComputeRegistry().register("op", (i) => i.default, { effect: "pure" });
  const spec = {
    id: "g",
    nodes: [{ id: "n", op: "op" }],
    edges: [{ from: INPUT_NODE_ID, to: "n" }],
    output: "n",
  };
  const planA = compileComputeGraph(spec, reg, { configIdentity: base.resultIdentityHash });
  const planB = compileComputeGraph(spec, reg, { configIdentity: withL1.resultIdentityHash });
  assert.notEqual(planA, planB);

  // Bounds validation rejects out-of-range values
  assert.throws(
    () => resolveLayeredConfig({ l1: { config: { autoRecall: { limit: 999 } } } }),
    /autoRecall\.limit/,
  );

  // A key that cannot control anything fails closed instead of resolving to its L0 default.
  for (const [bad, pattern] of [
    [{ runtime: { profil: "eco" } }, /runtime\.profil/],
    [{ autoRecall: { limitt: 5 } }, /autoRecall\.limitt/],
    [{ maintenance: { nodeLimit: 0 } }, /maintenance\.nodeLimit/],
    [{ runtimex: {} }, /Unknown NMG capability configuration key: runtimex/],
    [{ allowAlgorithmicOverrides: "yes" }, /must be a boolean/],
    [{ allowedAlgorithmicVariants: "piecewise-bm25f" }, /array of recipe ids/],
  ] as const) {
    assert.throws(() => resolveLayeredConfig({ l1: { config: bad as never } }), pattern);
  }
});

test("observed I/O wait informs critical-path ranks without inflating CPU cost", async (t) => {
  let wall = performance.now();
  let cpuUs = 0;
  t.mock.method(performance, "now", () => wall);
  if (typeof process.threadCpuUsage === "function") {
    t.mock.method(process, "threadCpuUsage", () => ({ user: cpuUs, system: 0 }));
  }
  const scheduler = new UnifiedRuntimeScheduler();
  const hint = { baseMs: 1, perItemUs: 1 };
  const registry = new ComputeRegistry().register(
    "cpu_then_io",
    async (inputs: Readonly<Record<string, unknown>>) => {
      wall += 10;
      cpuUs += 10_000;
      await Promise.resolve();
      wall += 80;
      return inputs.default;
    },
    { effect: "pure", resources: { execution: "cpu" }, costHint: hint },
  );
  const graph = {
    id: "io-wait",
    nodes: [{ id: "io", op: "cpu_then_io" }],
    edges: [],
    output: "io",
  };
  try {
    const value = await withRuntimePolicy(
      undefined,
      () => executeComputeGraph(graph, registry, 1, undefined),
      scheduler,
    );
    assert.equal(value, 1);
    const stats = scheduler.costModel.getStats("cpu_then_io");
    const estimate = scheduler.costModel.estimate("cpu_then_io", hint, 1);
    assert.ok(stats !== undefined);
    // The two dimensions stay separate: suspended wall time is wait, never CPU.
    assert.ok(estimate.waitMs >= 50 && estimate.waitMs < 1000, `wait ${estimate.waitMs}`);
    assert.ok(estimate.cpuMs < 40, `cpu estimate ${estimate.cpuMs}`);
    assert.ok(
      estimate.cpuMs + 20 <= estimate.waitMs,
      `cpu ${estimate.cpuMs} wait ${estimate.waitMs}`,
    );
    assert.ok(estimate.totalMs >= estimate.waitMs);

    const ranks = computeUpwardRanks(compileComputeGraph(graph, registry), scheduler.costModel, 1);
    assert.ok(ranks.get("io")! >= estimate.cpuMs + estimate.waitMs - 1e-9);
  } finally {
    await scheduler.close();
  }
});

test("Event-driven async DAG bypasses wave barriers and preserves coalescing, locks, and semantic retry", async () => {
  // 1. The fast chain must complete while the independent slow branch is held.
  const fastDone = latch();
  const diamond = {
    id: "diamond",
    nodes: [
      { id: "slow", op: "slow" },
      { id: "f1", op: "f1" },
      { id: "f2", op: "f2" },
      { id: "join", op: "join" },
    ],
    edges: [
      { from: INPUT_NODE_ID, to: "slow" },
      { from: INPUT_NODE_ID, to: "f1" },
      { from: "f1", to: "f2" },
      { from: "slow", to: "join", port: "s" },
      { from: "f2", to: "join", port: "f" },
    ],
    output: "join",
  };
  const events: string[] = [];
  const timedReg = new ComputeRegistry()
    .register(
      "slow",
      async () => {
        await fastDone.promise;
        events.push("slow");
        return "s";
      },
      { effect: "read", parallelSafe: true },
    )
    .register(
      "f1",
      async () => {
        events.push("f1");
        return 1;
      },
      { effect: "read", parallelSafe: true },
    )
    .register(
      "f2",
      async (i) => {
        events.push("f2");
        fastDone.resolve();
        return Number(i.default) + 1;
      },
      { effect: "read", parallelSafe: true },
    )
    .register("join", (i) => ({ s: i.s, f: i.f }), { effect: "pure", parallelSafe: true });
  const out = await executeComputeGraph<number, { s: string; f: number }>(diamond, timedReg, 0, {});
  assert.deepEqual(out, { s: "s", f: 2 });
  assert.equal(events[0], "f1");
  assert.equal(events[1], "f2");
  assert.equal(events[2], "slow");

  // 2. Singleflight coalescing isolates cloned outputs
  const coalescer = new InFlightCoalescer();
  let calls = 0;
  const [c1, c2] = await Promise.all([
    coalescer.coalesce("k", async () => {
      calls += 1;
      await setImmediate();
      return { arr: [1, 2] };
    }),
    coalescer.coalesce("k", async () => {
      calls += 1;
      return { arr: [9] };
    }),
  ]);
  assert.equal(calls, 1);
  assert.equal(c1.coalesced || c2.coalesced, true);
  c1.value.arr.push(99);
  assert.deepEqual(c2.value.arr, [1, 2]);

  // 3. Semantic retry retries pure/read but NEVER write/opaque
  const scheduler = new UnifiedRuntimeScheduler();
  try {
    let readAttempts = 0;
    const readVal = await scheduler.runTask(
      () => {
        readAttempts += 1;
        if (readAttempts < 2) throw new Error("transient");
        return "ok";
      },
      { effect: "read", retryPolicy: { maxAttempts: 3 } },
    );
    assert.equal(readVal, "ok");
    assert.equal(readAttempts, 2);

    let writeAttempts = 0;
    await assert.rejects(
      () =>
        scheduler.runTask(
          () => {
            writeAttempts += 1;
            throw new Error("no-retry");
          },
          { effect: "write", retryPolicy: { maxAttempts: 3 } },
        ),
      /no-retry/,
    );
    assert.equal(writeAttempts, 1);

    // ZeroPollLatch & ResourceLockManager exclusion
    const latch = new ZeroPollLatch();
    latch.increment();
    const drained = latch.waitForZero(500);
    latch.decrement();
    await drained;
    assert.equal(latch.current, 0);

    const locks = new ResourceLockManager();
    const trace: string[] = [];
    await Promise.all([
      locks.withResources({ writes: ["db"] }, async () => {
        trace.push("w-start");
        await setImmediate();
        trace.push("w-end");
      }),
      locks.withResources({ reads: ["db"] }, async () => {
        trace.push("r");
      }),
    ]);
    assert.deepEqual(trace, ["w-start", "w-end", "r"]);
  } finally {
    await scheduler.close();
  }
});

test("HostLoadGovernor hysteresis, anti-starvation, HEFT placement, and LocalWorkerThreadPool parity", async () => {
  const governor = new HostLoadGovernor({ profile: "balanced", minDwellMs: 1000 });
  const idleBudget = governor.evaluateSample({
    eventLoopUtilization: 0.05,
    p99DelayMs: 2,
    nowMs: 100,
  });
  assert.equal(idleBudget.loadState, "idle");
  assert.equal(idleBudget.maxBackgroundConcurrency, 4);

  // Hysteresis ignores sample before minDwellMs
  const prematureHeavy = governor.evaluateSample({
    eventLoopUtilization: 0.95,
    p99DelayMs: 80,
    nowMs: 500,
  });
  assert.equal(prematureHeavy.loadState, "idle");

  // Enters heavy after dwell
  const heavyBudget = governor.evaluateSample({
    eventLoopUtilization: 0.95,
    p99DelayMs: 80,
    nowMs: 1500,
  });
  assert.equal(heavyBudget.loadState, "heavy");
  assert.equal(heavyBudget.maxBackgroundConcurrency, 1);
  assert.equal(heavyBudget.preferWorkerOffload, false);

  // Cost model refuses offloading microsecond ops, approves heavy pure ops
  const costModel = new ComputeCostModel();
  costModel.observe("micro_op", { cpuMs: 0.05 });
  costModel.observe("heavy_op", { cpuMs: 25 });
  const microDecision = evaluatePlacementCost({
    node: {
      id: "m",
      op: "micro_op",
      params: {},
      incoming: [],
      capabilities: {
        version: "1",
        effect: "pure",
        contracts: [],
        deterministic: true,
        cacheable: true,
        immutableOutput: false,
        parallelSafe: true,
        reorderable: true,
        eliminable: true,
        batchable: false,
        idempotentWrite: false,
        transactional: false,
        externalDeps: [],
        resources: {},
      },
      kind: "operator",
    },
    costModel,
    itemCount: 16,
    payloadBytes: 512,
    minOffloadCpuMs: 1.5,
    objective: "latency",
    localQueueDepth: 0,
    candidates: [
      {
        id: "w",
        kind: "worker_thread",
        capacity: 2,
        activeLoad: 0,
        estimatedQueueWaitMs: () => 0.3,
      },
    ],
    preferOffload: true,
  });
  assert.equal(microDecision.offload, false);

  // Worker pool + SchedulingDomain equivalence against synchronous rerank operator
  const pool = new LocalWorkerThreadPool({ maxWorkers: 2 });
  const domain = new SchedulingDomain("test-domain", [pool]);
  const scheduler = new UnifiedRuntimeScheduler({ domain, maxWorkers: 2 });
  try {
    const workerResult = await domain.execute({
      op: "identity_rank",
      inputs: { default: [{ id: "candidate", score: 3 }] },
      context: { candidates: [] },
      params: {},
    });
    assert.deepEqual(workerResult.value, [{ id: "candidate", score: 3 }]);

    // Execute trivial graph through scheduler.executePlan and verify HEFT ranks compute cleanly
    const reg = new ComputeRegistry()
      .register("r5", (i) => i.default, { effect: "pure", costHint: { baseMs: 2 } })
      .register("tail", (i) => Number(i.default) + 1, { effect: "pure", costHint: { baseMs: 1 } });
    const spec = {
      id: "sched-plan",
      nodes: [
        { id: "a", op: "r5" },
        { id: "b", op: "tail" },
      ],
      edges: [
        { from: INPUT_NODE_ID, to: "a" },
        { from: "a", to: "b" },
      ],
      output: "b",
    };
    const plan = compileComputeGraph(spec, reg);
    const ranks = computeUpwardRanks(plan, costModel);
    assert.ok((ranks.get("a") ?? 0) > (ranks.get("b") ?? 0));
    const memo = new ComputeMemoCache();
    const schedOut = await scheduler.executePlan<number, number, unknown>(
      plan,
      reg,
      7,
      {},
      {
        memo,
        invokeNodeAsync: (node, r, inputs, ctx) =>
          Promise.resolve(r.get(node.op)(inputs, ctx, node.params)),
      },
    );
    assert.equal(schedOut, 8);
  } finally {
    await scheduler.close();
  }
});

test("background watermark defers above threshold during active foreground and tracks completions", async () => {
  const scheduler = new UnifiedRuntimeScheduler({
    backgroundCpuBudgetMs: 40,
    backgroundWatermark: 0.35,
    backgroundAnyInterval: 2,
    starvationMaxWaitMs: 5_000,
  });
  const fgEntered = latch();
  const fgRelease = latch();
  let fgTask: Promise<string> | undefined;
  let bgDeferred: Promise<string> | undefined;
  try {
    // Burn just enough CPU to cross one OS thread-CPU tick (>=15ms) while staying below ceiling (40ms)
    await scheduler.runTask(
      () => {
        const baseline = process.threadCpuUsage?.();
        const start = performance.now();
        while (performance.now() - start < 35) {
          if (baseline && process.threadCpuUsage) {
            const nowCpu = process.threadCpuUsage();
            if (nowCpu.user - baseline.user + (nowCpu.system - baseline.system) >= 15_000) break;
          }
        }
      },
      { priority: "background", label: "bg-warm" },
    );

    fgTask = scheduler.runTask(
      async () => {
        fgEntered.resolve();
        await fgRelease.promise;
        return "fg-done";
      },
      { priority: "foreground", label: "fg-active" },
    );
    await fgEntered.promise;

    let bgRanWhileFgActive = false;
    bgDeferred = scheduler.runTask(
      () => {
        bgRanWhileFgActive = scheduler.activeCounts.foreground > 0;
        return "bg-done";
      },
      { priority: "background", label: "bg-throttled" },
    );

    await setImmediate();
    assert.equal(bgRanWhileFgActive, false);
    fgRelease.resolve();
    assert.equal(await fgTask, "fg-done");
    assert.equal(await bgDeferred, "bg-done");
    assert.equal(scheduler.activeCounts.foregroundCompletions, 1);
  } finally {
    fgRelease.resolve();
    await Promise.allSettled([fgTask, bgDeferred].filter(Boolean));
    await scheduler.close();
  }
});

test("drainSummaryTasks dispatches slices through UnifiedRuntimeScheduler as background tasks", async () => {
  const scheduler = new UnifiedRuntimeScheduler();
  const items = ["a", "b", "c"];
  const committed: string[] = [];
  const priorities: string[] = [];
  try {
    const result = await drainSummaryTasks({
      batch: 2,
      concurrency: 2,
      scheduler,
      priority: "background",
      pull: (limit) => items.splice(0, limit),
      summarize: async (item) => {
        priorities.push(scheduler.activeCounts.background > 0 ? "background" : "other");
        return `sum:${item}`;
      },
      commit: (item, summary) => {
        committed.push(`${item}->${summary}`);
        return true;
      },
    });
    assert.deepEqual(result, { summarized: 3, failed: 0, truncated: false });
    assert.deepEqual(committed, ["a->sum:a", "b->sum:b", "c->sum:c"]);
    assert.ok(priorities.every((p) => p === "background"));
  } finally {
    await scheduler.close();
  }
});

test("snapshot admission leaves child work and writers runnable and releases after failure", async () => {
  const scheduler = new UnifiedRuntimeScheduler({ maxConcurrentReads: 1 });
  const entered = latch(),
    release = latch();
  const order: string[] = [];
  try {
    const first = scheduler.runRead(async () => {
      await scheduler.runRead(async () => order.push("nested"));
      entered.resolve();
      await release.promise;
      throw new Error("read failed");
    });
    await entered.promise;
    const second = scheduler.runRead(async () => order.push("second"));
    await scheduler.runTask(() => order.push("write"), { effect: "write" });
    assert.equal(scheduler.activeCounts.activeReads, 1);
    assert.deepEqual(order, ["nested", "write"]);
    release.resolve();
    await assert.rejects(first, /read failed/);
    await second;
    assert.deepEqual(order, ["nested", "write", "second"]);
    await assert.rejects(
      scheduler.runTask(() => scheduler.runRead(async () => {}), {
        resources: { writes: ["snapshot-lock"] },
        effect: "write",
      }),
      /holding named resources/,
    );
    const independent = new UnifiedRuntimeScheduler({ maxConcurrentReads: 1 });
    try {
      await withRuntimePolicy(
        undefined,
        () =>
          independent.runRead(async () => {
            assert.equal(independent.activeCounts.activeReads, 1);
          }),
        independent,
      );
    } finally {
      await independent.close();
    }
  } finally {
    release.resolve();
    await scheduler.close();
  }
});

test("a profiled Converged subgraph can occupy one worker and preserves score and demand", async () => {
  const governor = new HostLoadGovernor();
  governor.sampleHost = () => ({
    ...governor.evaluateSample({ eventLoopUtilization: 0, p99DelayMs: 0, nowMs: Date.now() }),
    recommendedWorkers: 2,
    preferWorkerOffload: true,
  });
  const pool = new LocalWorkerThreadPool({ maxWorkers: 1 });
  pool.estimatedQueueWaitMs = () => 0;
  const scheduler = new UnifiedRuntimeScheduler({
    domain: new SchedulingDomain("host", [pool]),
    governor,
    objective: "throughput",
    minOffloadCpuMs: 0.1,
  });
  const candidates = Array.from({ length: 160 }, (_, i) => ({
    id: String(i),
    statement: "Database migration " + i,
    combinedScore: i % 13,
    vectorScore: i % 7,
    bm25: i % 3,
    eventTime: null,
    sessionId: "s",
    turnOrdinal: i,
    nodeId: String(i),
  }));
  const graph = createConvergedRerankGraph({
    id: "converged-columns-v1",
    execution: "bounded",
    columnar: true,
  });
  const counts = new Map<string, number>();
  const trace = Object.assign(() => {}, {
    count: (key: string, n: number) => {
      counts.set(key, n);
    },
  });
  const expected = rerankCandidatesWithGraph(
    candidates,
    "migration",
    graph,
    undefined,
    undefined,
    10,
  );
  const policy = resolveEffectiveNmgConfig({
    l1: { runtime: { objective: "throughput", minOffloadCpuMs: 0.1 } },
  }).runtime;
  const run = () => rankCandidatesForSearch(candidates, "migration", graph, trace, undefined, 10);
  try {
    scheduler.costModel.observe("converged_rank_batch", { cpuMs: 200, itemCount: 160 });
    assert.deepEqual(await withRuntimePolicy(policy, run, scheduler), expected);
    assert.equal(counts.get("ranking.workerNodes"), 1);
    const config = resolveEffectiveNmgConfig({
      l1: {
        runtime: {
          objective: "throughput",
          hostPartitions: 3,
          maxConcurrentReads: 2,
          minOffloadCpuMs: 0.1,
        },
      },
    });
    assert.deepEqual(await withRuntimePolicy(config.runtime, run, scheduler), expected);
    assert.equal(counts.get("ranking.workerNodes"), 0);
    counts.clear();
    const custom = { ...graph, output: "match" };
    assert.throws(() => rerankCandidatesWithGraph(candidates, "migration", custom));
    await assert.rejects(
      withRuntimePolicy(
        policy,
        () => rankCandidatesForSearch(candidates, "migration", custom, trace),
        scheduler,
      ),
    );
    assert.equal(counts.has("ranking.workerNodes"), false);
  } finally {
    await scheduler.close();
  }
});

test("estimateWorkerPayloadBytes prices transferred buffers O(1) and rejects non-transferables", () => {
  const cloned = new Float32Array(1024);
  const clonedBytes = estimateWorkerPayloadBytes({
    op: "x",
    inputs: { default: { data: cloned } },
    context: {},
    params: {},
  });
  assert.ok(clonedBytes !== undefined && clonedBytes >= cloned.byteLength);

  const transferred = new Float32Array(1024 * 1024);
  const carried = withWorkerTransferables({ data: transferred }, [transferred.buffer]);
  const transferredBytes = estimateWorkerPayloadBytes({
    op: "x",
    inputs: { default: carried },
    context: {},
    params: {},
    transferables: [transferred.buffer],
  });
  assert.ok(transferredBytes !== undefined && transferredBytes < 256);

  const shared = new Float32Array(new SharedArrayBuffer(1024 * 1024));
  const sharedBytes = estimateWorkerPayloadBytes({
    op: "x",
    inputs: { default: { data: shared } },
    context: {},
    params: {},
  });
  assert.ok(sharedBytes !== undefined && sharedBytes < 256);

  assert.equal(
    estimateWorkerPayloadBytes({
      op: "x",
      inputs: { default: new Map() },
      context: {},
      params: {},
    }),
    undefined,
  );
  assert.equal(
    estimateWorkerPayloadBytes({
      op: "x",
      inputs: { default: () => 1 },
      context: {},
      params: {},
    }),
    undefined,
  );
});

test("LocalWorkerThreadPool warmup reaches idle readiness and throughput offload survives main-thread heavy ELU", async () => {
  const pool = new LocalWorkerThreadPool({ maxWorkers: 1 });
  pool.warmup(1);
  try {
    const deadline = Date.now() + 5000;
    while (!pool.hasIdleReadySlot() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(pool.hasIdleReadySlot(), true);
    assert.equal(pool.estimatedQueueWaitMs(0), 0);
  } finally {
    await pool.close();
  }

  const governor = new HostLoadGovernor();
  governor.sampleHost = () => ({
    ...governor.evaluateSample({
      eventLoopUtilization: 0.96,
      p99DelayMs: 120,
      hostCpuUtilization: 0.52,
      nowMs: Date.now() + 10_000,
    }),
    loadState: "heavy",
    preferWorkerOffload: false,
    recommendedWorkers: 0,
  });
  const offloadPool = new LocalWorkerThreadPool({ maxWorkers: 1 });
  offloadPool.estimatedQueueWaitMs = () => 0;
  const scheduler = new UnifiedRuntimeScheduler({
    domain: new SchedulingDomain("heavy-elu", [offloadPool]),
    governor,
    objective: "throughput",
    minOffloadCpuMs: 0.1,
  });
  const candidates = Array.from({ length: 160 }, (_, i) => ({
    id: String(i),
    statement: "Database migration " + i,
    combinedScore: i % 13,
    vectorScore: i % 7,
    bm25: i % 3,
    eventTime: null,
    sessionId: "s",
    turnOrdinal: i,
    nodeId: String(i),
  }));
  const graph = createConvergedRerankGraph({
    id: "converged-columns-v1",
    execution: "bounded",
    columnar: true,
  });
  const counts = new Map<string, number>();
  const trace = Object.assign(() => {}, {
    count: (key: string, n: number) => counts.set(key, n),
  });
  const policy = resolveEffectiveNmgConfig({
    l1: { runtime: { objective: "throughput", minOffloadCpuMs: 0.1, maxWorkers: 1 } },
  }).runtime;
  try {
    scheduler.costModel.observe("converged_rank_batch", { cpuMs: 200, itemCount: 160 });
    await withRuntimePolicy(
      policy,
      () => rankCandidatesForSearch(candidates, "migration", graph, trace, undefined, 10),
      scheduler,
    );
    assert.equal(counts.get("ranking.workerNodes"), 1);
  } finally {
    await scheduler.close();
  }
});
