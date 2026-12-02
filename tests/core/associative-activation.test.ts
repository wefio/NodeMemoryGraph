import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ComputeMemoCache, runGraphExperiments } from "../../src/compute/compute-graph.ts";
import {
  ASSOCIATIVE_CMR_SEARCH_GRAPH,
  ASSOCIATIVE_GNN_SEARCH_GRAPH,
  ASSOCIATIVE_OUTLET_SLOTTED_SEARCH_GRAPH,
  ASSOCIATIVE_SPREADING_SEARCH_GRAPH,
  ASSOCIATIVE_TAVERN_RESIDUAL_SEARCH_GRAPH,
  ASSOCIATIVE_WORLD_INFO_SEARCH_GRAPH,
  associativeMetaMarker,
  buildAssociativeSubgraph,
  createAssociativeExperimentRegistry,
  createAssociativePlasticityOverlay,
  createAssociativeSessionState,
  propagateStatefulCmr,
  propagateWeightedSpreading,
  propagateWorldInfoRecursive,
  updateClickAttributionPlasticity,
  updateOutcomeVerifiedPlasticity,
  updateUngatedHebbianPlasticity,
} from "../../src/core/memory/associative-activation.ts";
import { renderSearchSurface } from "../../src/integration/renderers/index.ts";
import { compactSearchContext } from "../../src/integration/search-projection.ts";
import { MemoryEngine } from "../../src/core/memory/engine.ts";
import { createSnapshotPort } from "../../src/core/memory/hydration.ts";
import { openMemoryBackend } from "../../src/core/memory/open.ts";
import { ENGINE_SEARCH_REGISTRY } from "../../src/core/memory/search-compute-graph.ts";
import type {
  MemoryContext,
  MemoryNode,
  MemoryRecord,
  MemoryRelationRecord,
  MemorySearchResult,
} from "../../src/core/types.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";

const NOW = "2026-11-27T10:00:00.000Z";

test("associative reranking retains a direct hit beyond the recent subgraph window", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-assoc-seed-window-"));
  t.after(() => removeTempDirectory(dir));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(dir, "mem.sqlite"),
    namespace: "seed-window",
  });
  try {
    let now = "2026-11-26T10:00:00.000Z";
    const engine = new MemoryEngine(backend, () => now);
    const hit = await engine.remember({ statement: "UNIQUEAUTH502 appears at ingress." });
    now = NOW;
    for (let i = 0; i < 160; i += 1) {
      await engine.remember({ statement: `Unrelated backlog note sequence ${i}` });
    }
    const result = await engine.search("UNIQUEAUTH502", {
      searchGraph: ASSOCIATIVE_SPREADING_SEARCH_GRAPH,
    });
    assert.ok(result.results.some(({ memory }) => memory.id === hit.memory.id));
    assert.equal(result.associative?.subgraphNodes, 160);
  } finally {
    await backend.close();
  }
});

test("associative outlet only discloses cues from the requested node", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-assoc-cue-node-"));
  t.after(() => removeTempDirectory(dir));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(dir, "mem.sqlite"),
    namespace: "cue-node",
  });
  try {
    const engine = new MemoryEngine(backend, () => NOW);
    const seed = await engine.remember({
      nodeName: "Auth",
      statement: "Gateway ERR_502 at ingress",
    });
    const cue = await engine.remember({
      nodeName: "Auth",
      statement: "Rotate ingress credentials.",
    });
    const other = await engine.remember({ nodeName: "Kernel", statement: "Raise backlog cap." });
    for (const target of [cue, other]) {
      await engine.linkMemories({
        sourceMemoryId: seed.memory.id,
        targetMemoryId: target.memory.id,
        type: "causes",
        weight: 0.9,
        direction: "source->target",
      });
    }
    const options = {
      searchGraph: ASSOCIATIVE_OUTLET_SLOTTED_SEARCH_GRAPH,
      associativeParams: { cueActivationThreshold: 0.1 },
    };
    const unfiltered = await engine.search("ERR_502", options);
    assert.ok(unfiltered.associativeCues?.some(({ memoryId }) => memoryId === other.memory.id));
    const filtered = await engine.search("ERR_502", { ...options, nodeName: "Auth" });
    assert.deepEqual(
      filtered.associativeCues?.map(({ memoryId }) => memoryId),
      [cue.memory.id],
    );
  } finally {
    await backend.close();
  }
});

function makeRecord(id: string, statement: string, opts: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id,
    nodeId: `node:${id}`,
    evidenceId: `ev:${id}`,
    evidenceIds: [`ev:${id}`],
    statement,
    memoryType: "fact",
    stateKey: null,
    eventTime: NOW,
    sourceActor: "user",
    truthStatus: "asserted",
    confidence: 0.7,
    polarity: null,
    predicateKey: null,
    extractMethod: null,
    claims: null,
    markers: [],
    scope: { project: "alpha" },
    validFrom: NOW,
    validUntil: null,
    status: "active",
    resolution: "resolved",
    openedAt: null,
    relatedMemoryIds: [],
    residence: "ltg",
    promotedAt: NOW,
    expiresAt: null,
    evidenceRole: "support",
    supersedesId: null,
    sessionId: null,
    tier: 1,
    importance: 0.6,
    accessCount: 0,
    lastAccessedAt: null,
    writeReason: "test",
    writeSource: "agent",
    createdAt: NOW,
    ...opts,
  };
}

function makeNodeMap(memories: readonly MemoryRecord[]): Map<string, MemoryNode> {
  return new Map(
    memories.map((m) => [
      m.nodeId,
      {
        id: m.nodeId,
        canonicalName: m.nodeId.replace("node:", ""),
        summary: m.statement,
        kind: "topic",
        createdAt: NOW,
        updatedAt: NOW,
        status: "active",
        residence: "ltg",
      },
    ]),
  );
}

function makeSeedResult(memory: MemoryRecord, score: number): MemorySearchResult {
  const node: MemoryNode = {
    id: memory.nodeId,
    canonicalName: memory.nodeId,
    summary: memory.statement,
    kind: "topic",
    createdAt: NOW,
    updatedAt: NOW,
    status: "active",
    residence: "ltg",
  };
  const ev = {
    id: memory.evidenceId,
    sessionId: null,
    sourceMessageId: null,
    role: "explicit" as const,
    content: memory.statement,
    sourceRef: null,
    createdAt: NOW,
  };
  return {
    memory,
    node,
    evidence: ev,
    evidenceRecords: [ev],
    lexicalScore: score * 10,
    vectorScore: 0,
    routeScore: 0,
    combinedScore: score,
  };
}

function relEdge(
  id: string,
  sourceId: string,
  targetId: string,
  relationType: MemoryRelationRecord["relationType"],
  weight = 0.85,
): MemoryRelationRecord {
  return {
    id,
    sourceId,
    targetId,
    sourceKind: "memory",
    targetKind: "memory",
    relationType,
    weight,
    status: "consolidated",
    direction: "source->target",
    origin: "explicit",
    createdAt: NOW,
  };
}

test("World Info recursive activation, gating, inclusion group, sticky and cooldown", () => {
  const mA = makeRecord("mA", "Database failover triggered in cluster blue.", {
    markers: [{ kind: "recall_trigger", attributes: { value: "failover" } }],
  });
  const mB = makeRecord("mB", "Run pg-reconcile tool check before traffic cutover.", {
    markers: [
      { kind: "recall_trigger", attributes: { value: "cluster blue" } },
      associativeMetaMarker({ infoClass: "procedure", stickyTurns: 2, cooldownTurns: 1 }),
    ],
  });
  const mTool1 = makeRecord("mTool1", "Tool pg-reconcile --mode safe", {
    markers: [
      { kind: "recall_trigger", attributes: { value: "pg-reconcile" } },
      associativeMetaMarker({
        infoClass: "tool",
        inclusionGroup: "reconcile-mode",
        toolRef: "pg-reconcile",
      }),
    ],
  });
  const mLeafStop = makeRecord("mLeafStop", "Archive cold logs manually using cold-archive-cli.", {
    markers: [
      { kind: "recall_trigger", attributes: { value: "traffic cutover" } },
      associativeMetaMarker({ preventRecursion: true, excludeTriggers: ["maintenance-off"] }),
    ],
  });
  const mAfterStop = makeRecord("mAfterStop", "Never triggers past preventRecursion.", {
    markers: [{ kind: "recall_trigger", attributes: { value: "cold-archive-cli" } }],
  });
  const mAndGate = makeRecord("mAndGate", "Emergency token rotation required.", {
    markers: [
      { kind: "recall_trigger", attributes: { value: "failover" } },
      associativeMetaMarker({ requireAllTriggers: ["failover", "breach"] }),
    ],
  });

  const memories = [mA, mB, mTool1, mLeafStop, mAfterStop, mAndGate];
  const sg = buildAssociativeSubgraph({
    queryText: "failover observed now",
    now: NOW,
    seeds: [makeSeedResult(mA, 0.9)],
    memories,
    nodesById: makeNodeMap(memories),
    nodeRelations: [],
    memoryRelations: [],
  });

  const session0 = createAssociativeSessionState("s1");
  const out = propagateWorldInfoRecursive(sg, session0, { maxRecursionDepth: 3 });

  assert.ok((out.activations[sg.nodeIndexById.get("mA")!] ?? 0) > 0.7);
  assert.ok((out.activations[sg.nodeIndexById.get("mB")!] ?? 0) > 0.4, "recursive chain mA -> mB");
  assert.ok(
    (out.activations[sg.nodeIndexById.get("mTool1")!] ?? 0) > 0.3,
    "recursive chain mB -> mTool1",
  );
  assert.ok((out.activations[sg.nodeIndexById.get("mLeafStop")!] ?? 0) > 0.3);
  assert.equal(
    out.activations[sg.nodeIndexById.get("mAfterStop")!] ?? 0,
    0,
    "preventRecursion halts cascade",
  );
  assert.equal(
    out.activations[sg.nodeIndexById.get("mAndGate")!] ?? 0,
    0,
    "AND gate blocks without second keyword",
  );

  // Sticky keeps mB active on unrelated turn 2
  const sgTurn2 = buildAssociativeSubgraph({
    queryText: "completely unrelated greeting",
    now: NOW,
    seeds: [],
    memories,
    nodesById: makeNodeMap(memories),
    nodeRelations: [],
    memoryRelations: [],
  });
  const outTurn2 = propagateWorldInfoRecursive(sgTurn2, out.nextSessionState, {
    maxRecursionDepth: 1,
  });
  assert.ok(
    (outTurn2.activations[sgTurn2.nodeIndexById.get("mB")!] ?? 0) >= 0.65,
    "sticky keeps mB active",
  );
});

test("Weighted spreading: conjunctive bridge convergence, hub dilution, cycle stability, and regulatory inhibition", () => {
  const c1 = makeRecord("c1", "Symptom error-77 on billing API");
  const c2 = makeRecord("c2", "Deployment uses legacy pool-v1 config");
  const bridge = makeRecord("bridge", "Root cause: socket exhaustion skill-fix", {
    markers: [associativeMetaMarker({ infoClass: "skill" })],
  });
  const weakSingle = makeRecord("weak", "Single-clue weak leaf note");
  const hub = makeRecord("hub", "Generic hub log note");
  const spokes = Array.from({ length: 18 }, (_, i) =>
    makeRecord(`spoke${i}`, `Generic spoke ${i}`),
  );
  const staleV1 = makeRecord("v1", "Use deprecated billing API retry v1");
  const activeV2 = makeRecord("v2", "Current billing API retry v2 supersedes error-77", {
    supersedesId: "v1",
  });

  const memories = [c1, c2, bridge, weakSingle, hub, ...spokes, staleV1, activeV2];
  const rels: MemoryRelationRecord[] = [
    relEdge("r1", "c1", "bridge", "causes", 0.9),
    relEdge("r2", "c2", "bridge", "depends_on", 0.9),
    relEdge("r3", "c1", "weak", "related_to", 0.45),
    relEdge("r_cyc", "bridge", "c1", "related_to", 0.8),
    relEdge("r_hub_in", "c1", "hub", "related_to", 0.6),
    ...spokes.map((s, i) => relEdge(`r_spoke_${i}`, "hub", s.id, "related_to", 0.8)),
  ];

  const sg = buildAssociativeSubgraph({
    queryText: "error-77 pool-v1",
    now: NOW,
    seeds: [
      makeSeedResult(c1, 0.9),
      makeSeedResult(c2, 0.85),
      makeSeedResult(activeV2, 0.8),
      makeSeedResult(staleV1, 0.55),
    ],
    memories,
    nodesById: makeNodeMap(memories),
    nodeRelations: [],
    memoryRelations: rels,
  });

  const out = propagateWeightedSpreading(sg, { maxRounds: 5 });
  const bridgeAct = out.activations[sg.nodeIndexById.get("bridge")!]!;
  const weakAct = out.activations[sg.nodeIndexById.get("weak")!]!;
  const spokeAct = out.activations[sg.nodeIndexById.get("spoke0")!]!;
  const v1Act = out.activations[sg.nodeIndexById.get("v1")!]!;
  const v2Act = out.activations[sg.nodeIndexById.get("v2")!]!;

  assert.ok(
    bridgeAct > weakAct + 0.15,
    `conjunctive bridge (${bridgeAct}) should beat single weak (${weakAct})`,
  );
  assert.ok(spokeAct < 0.15, `high fan-out hub should dilute spoke activation (${spokeAct})`);
  assert.ok(
    v2Act > v1Act + 0.4,
    `regulatory supersedes edge must suppress stale v1 (${v1Act}) below v2 (${v2Act})`,
  );
  assert.ok(Number.isFinite(bridgeAct) && bridgeAct <= 1);
});

test("State separation & outcome-verified vs ungated Hebbian plasticity", () => {
  const m1 = makeRecord("m1", "Cue A");
  const m2 = makeRecord("m2", "Useful bridge B");
  const mBad = makeRecord("mBad", "Distractor C");
  const sg = buildAssociativeSubgraph({
    queryText: "Cue A",
    now: NOW,
    seeds: [makeSeedResult(m1, 0.9)],
    memories: [m1, m2, mBad],
    nodesById: makeNodeMap([m1, m2, mBad]),
    nodeRelations: [],
    memoryRelations: [],
  });

  const res = propagateStatefulCmr(sg, createAssociativeSessionState("s-cmr"));
  assert.ok(res.nextSessionState);
  let normSq = 0;
  for (const v of res.nextSessionState.contextVector) normSq += v * v;
  assert.ok(normSq <= 1.0001, "CMR context vector remains unit-bounded");

  let verified = createAssociativePlasticityOverlay();
  let ungated = createAssociativePlasticityOverlay();
  for (let t = 1; t <= 4; t += 1) {
    verified = updateOutcomeVerifiedPlasticity(
      verified,
      [{ sourceMemoryId: "m1", targetMemoryId: "mBad" }],
      0,
      0.7,
      { turn: t },
    );
    ungated = updateUngatedHebbianPlasticity(
      ungated,
      [{ sourceMemoryId: "m1", targetMemoryId: "mBad" }],
      { turn: t },
    );
  }
  assert.ok(
    (verified.edges.get("m1->mBad")?.deltaWeight ?? 0) < 0,
    "outcome-verified RW depresses distracting pair",
  );
  assert.ok(
    (ungated.edges.get("m1->mBad")?.deltaWeight ?? 0) > 0,
    "ungated Hebbian blindly reinforces distraction",
  );
});

test("SQLite pushdown parity, cross-session isolation, and shared prefix memoization in ComputeGraph", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-assoc-core-"));
  t.after(() => removeTempDirectory(dir));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(dir, "mem.sqlite"),
    namespace: "assoc",
  });

  try {
    const engine = new MemoryEngine(backend, () => NOW);
    const seedMem = await engine.remember({
      statement: "Gateway timeout 504 happens on auth proxy cluster",
      scope: { service: "gateway" },
      recallTriggers: ["504", "gateway timeout"],
    });
    const bridgeSkill = await engine.remember({
      statement: "Diagnostic playbook: inspect upstream TLS certificate expiry using tls_probe",
      scope: { service: "gateway" },
      nodeKind: "procedure",
      memoryType: "strategy",
      markers: [associativeMetaMarker({ infoClass: "skill", toolRef: "tls_probe" })],
    });
    const privateSessionMem = await engine.remember({
      statement: "Private session secret draft note",
      residence: "stg",
      sessionId: "secret-session-B",
      scope: { service: "gateway" },
      recallTriggers: ["504"],
    });
    await engine.linkMemories({
      sourceMemoryId: seedMem.memory.id,
      targetMemoryId: bridgeSkill.memory.id,
      type: "causes",
      weight: 0.92,
      direction: "source->target",
    });

    const viewBefore = await backend.openRead();
    const revBefore = viewBefore.revision;
    await backend.closeRead(viewBefore);

    const outSqlite = await engine.search("504 timeout", {
      scope: { service: "gateway" },
      sessionId: "caller-session-A",
      limit: 6,
      searchGraph: ASSOCIATIVE_SPREADING_SEARCH_GRAPH,
    });
    const portableEngine = new MemoryEngine(backend, () => NOW, {
      optimization: {
        backend: "portable",
        enableRegionLowering: false,
        enableLinearFusion: true,
        enableSyncKernel: true,
        costRatioThreshold: 1,
      },
    });
    const outPortable = await portableEngine.search("504 timeout", {
      scope: { service: "gateway" },
      sessionId: "caller-session-A",
      limit: 6,
      searchGraph: ASSOCIATIVE_SPREADING_SEARCH_GRAPH,
    });

    assert.deepEqual(
      outSqlite.results.map((r) => r.memory.id),
      outPortable.results.map((r) => r.memory.id),
      "SQLite pushdown and portable fallback return identical associative ranking",
    );
    assert.ok(
      outSqlite.results.some((r) => r.memory.id === bridgeSkill.memory.id),
      "non-lexical skill disclosed via associative edge",
    );
    assert.equal(
      outSqlite.results.some((r) => r.memory.id === privateSessionMem.memory.id),
      false,
      "foreign session STG never leaks",
    );

    const skillEntry = outSqlite.results.find((r) => r.memory.id === bridgeSkill.memory.id)!;
    assert.equal(
      skillEntry.memory.truthStatus,
      "asserted",
      "confidence/truthStatus unmodified by activation",
    );

    // Prefix memoization across multiple associative ComputeGraph variants
    const expReg = createAssociativeExperimentRegistry(ENGINE_SEARCH_REGISTRY);
    const view = await backend.openRead();
    const port = createSnapshotPort(backend, view, NOW);
    const exp = await runGraphExperiments<unknown, MemoryContext, typeof port>(
      [
        ASSOCIATIVE_WORLD_INFO_SEARCH_GRAPH,
        ASSOCIATIVE_SPREADING_SEARCH_GRAPH,
        ASSOCIATIVE_CMR_SEARCH_GRAPH,
        ASSOCIATIVE_GNN_SEARCH_GRAPH,
      ],
      expReg,
      { text: "504 timeout", options: { scope: { service: "gateway" }, limit: 6 }, callerNow: NOW },
      port,
    );
    await backend.closeRead(view);
    assert.ok(
      exp.cacheHits >= 9,
      `shared search/subgraph prefix must be memoized (hits=${exp.cacheHits})`,
    );

    const viewAfter = await backend.openRead();
    assert.equal(
      viewAfter.revision,
      revBefore,
      "associative propagation never mutates storage revision",
    );
    await backend.closeRead(viewAfter);
    const dummyCache = new ComputeMemoCache();
    assert.equal(dummyCache.size, 0);
  } finally {
    await backend.close();
  }
});

test("Dense embedding subgraph geometry, [assoc] surface provenance, and Good-Abandonment click attribution", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-assoc-dense-"));
  t.after(() => removeTempDirectory(dir));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(dir, "mem.sqlite"),
    namespace: "dense-test",
  });

  try {
    const engine = new MemoryEngine(backend, () => NOW);
    const cue = await engine.remember({
      statement: "Gateway ERR_502 on auth ingress",
      scope: { svc: "auth" },
      recallTriggers: ["ERR_502"],
    });
    const shortFix = await engine.remember({
      statement: "Raise kernel backlog cap to 4096.",
      scope: { svc: "auth" },
    });
    const longGuide = await engine.remember({
      statement:
        "Detailed multi-step diagnostic verification playbook with exhaustive socket timeout inspection and TLS handshake replay steps for auth cluster recovery",
      scope: { svc: "auth" },
    });
    await engine.linkMemories({
      sourceMemoryId: cue.memory.id,
      targetMemoryId: shortFix.memory.id,
      type: "causes",
      weight: 0.9,
      direction: "source->target",
    });

    // Save deterministic 4D dense unit vectors; query [1,0,0,0] only hits cue, while shortFix <-> longGuide link via semantic_knn (0.92)
    const docs = backend.vectorIndex!.pending("dense-v1", 20);
    const vecMap = new Map<string, number[]>([
      [cue.memory.id, [1, 0, 0, 0]],
      [shortFix.memory.id, [0, 1, 0, 0]],
      [longGuide.memory.id, [0, 0.92, 0.3919, 0]],
    ]);
    backend.vectorIndex!.save(
      "dense-v1",
      docs,
      docs.map((d) => vecMap.get(d.id)!),
    );

    const view = await backend.openRead();
    const port = createSnapshotPort(backend, view, NOW);
    const fetched = port.vectorEmbeddings!([cue.memory.id, longGuide.memory.id], "dense-v1", 4);
    assert.equal(fetched.size, 2);
    assert.ok(fetched.get(longGuide.memory.id)![1]! > 0.9);
    await backend.closeRead(view);

    const res = await engine.search(
      "ERR_502",
      { scope: { svc: "auth" }, limit: 6, searchGraph: ASSOCIATIVE_SPREADING_SEARCH_GRAPH },
      { indexId: "dense-v1", vector: [1, 0, 0, 0], mode: "hybrid" },
    );
    const compact = compactSearchContext({ ...res, searchPreviewCodePoints: 90 });
    const rendered = renderSearchSurface({ ...res, searchPreviewCodePoints: 90 });
    const fixEntry = compact.candidates.find((c) => c.id === shortFix.memory.id)!;
    const guideEntry = compact.candidates.find((c) => c.id === longGuide.memory.id)!;
    assert.equal(fixEntry.associative, true);
    assert.equal(fixEntry.previewComplete, true);
    assert.equal(guideEntry.associative, true);
    assert.equal(guideEntry.previewComplete, undefined);
    assert.ok(rendered.includes("[assoc]"));

    // Good Abandonment protection: unclicked complete short preview must NOT incur negative LTD
    const longPath = [
      {
        relationId: "r-l",
        sourceNodeId: cue.memory.id,
        targetNodeId: longGuide.memory.id,
        relationType: "related_to" as const,
        hop: 1,
      },
    ];
    const fixPath = [
      {
        relationId: "r-f",
        sourceNodeId: cue.memory.id,
        targetNodeId: shortFix.memory.id,
        relationType: "causes" as const,
        hop: 1,
      },
    ];
    const clickedLower = new Set(["lower-item"]);
    // Good Abandonment protection: unclicked complete short preview must NOT incur negative LTD
    const downstreamFromFixPath = [
      fixPath[0]!,
      {
        relationId: "r-d",
        sourceNodeId: shortFix.memory.id,
        targetNodeId: "downstream-truncated",
        relationType: "related_to" as const,
        hop: 2,
      },
    ];
    const disclosed = [
      { memoryId: shortFix.memory.id, previewComplete: true, path: fixPath },
      { memoryId: longGuide.memory.id, previewComplete: false, path: longPath },
      { memoryId: "downstream-truncated", previewComplete: false, path: downstreamFromFixPath },
      { memoryId: "lower-item", previewComplete: false, path: longPath },
    ];
    const smart = updateClickAttributionPlasticity(
      createAssociativePlasticityOverlay(),
      disclosed,
      clickedLower,
      { turn: 1 },
    );
    const naive = updateClickAttributionPlasticity(
      createAssociativePlasticityOverlay(),
      disclosed,
      clickedLower,
      { turn: 1, naivePunishAllUnclicked: true },
    );
    assert.equal(
      smart.edges.get(`${cue.memory.id}->${shortFix.memory.id}`),
      undefined,
      "complete short preview incurs zero LTD even across downstream hops",
    );
    assert.ok(
      (smart.edges.get(`${shortFix.memory.id}->downstream-truncated`)?.deltaWeight ?? 0) < 0,
      "terminal skipped edge still decays",
    );
    assert.ok(
      (naive.edges.get(`${cue.memory.id}->${shortFix.memory.id}`)?.deltaWeight ?? 0) < 0,
      "naive CTR wrongly penalizes short preview",
    );

    // Priority-protected SillyTavern residual budget & dedicated slotted [assoc:<class>] outlet
    const baseline = await engine.search("ERR_502", { scope: { svc: "auth" }, limit: 6 });
    const residual = await engine.search(
      "ERR_502",
      {
        scope: { svc: "auth" },
        limit: 6,
        searchGraph: ASSOCIATIVE_TAVERN_RESIDUAL_SEARCH_GRAPH,
        associativeParams: { primaryBudgetChars: 180, cueActivationThreshold: 0.25 },
      },
      { indexId: "dense-v1", vector: [1, 0, 0, 0], mode: "hybrid" },
    );
    assert.deepEqual(
      residual.results.map((r) => r.memory.id),
      baseline.results.map((r) => r.memory.id),
      "Tavern residual mode leaves primary hits completely untouched",
    );
    assert.equal(residual.associative?.disclosureMode, "residual_budget");
    assert.equal(residual.associativeCues?.[0]?.memoryId, shortFix.memory.id);
    assert.equal(
      residual.associativeCues?.some((c) => c.memoryId === longGuide.memory.id),
      false,
      "stop-on-first-overflow drops hop-2 longGuide rather than stuffing past residual cap",
    );

    const slotted = await engine.search(
      "ERR_502",
      {
        scope: { svc: "auth" },
        limit: 6,
        searchGraph: ASSOCIATIVE_OUTLET_SLOTTED_SEARCH_GRAPH,
        associativeParams: { outletMaxChars: 320, cueActivationThreshold: 0.25 },
      },
      { indexId: "dense-v1", vector: [1, 0, 0, 0], mode: "hybrid" },
    );
    assert.deepEqual(
      slotted.results.map((r) => r.memory.id),
      baseline.results.map((r) => r.memory.id),
      "Dedicated slotted outlet preserves primary hits untouched",
    );
    const outletRendered = renderSearchSurface(slotted);
    assert.ok(outletRendered.includes("Associative cues (on-demand via nmg_get):"));
    assert.ok(outletRendered.includes("[assoc:knowledge]"));
  } finally {
    await backend.close();
  }
});
