import assert from "node:assert/strict";
import test from "node:test";
import {
  associativeMetaMarker,
  buildAssociativeSubgraph,
  type AssociativeSubgraph,
} from "../../src/engine/operators/associative-activation.ts";
import type {
  MemoryNode,
  MemoryRecord,
  MemoryRelationRecord,
  MemorySearchResult,
} from "../../src/engine/types.ts";
import {
  AssociativeGraphNetwork,
  type AssociativeTrainingSample,
} from "../../src/lab/associative-gnn.ts";

const NOW = "2026-11-27T10:00:00.000Z";

function makeMem(id: string, statement: string, extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id,
    nodeId: `n:${id}`,
    evidenceId: `e:${id}`,
    evidenceIds: [`e:${id}`],
    statement,
    memoryType: extra.memoryType ?? "fact",
    stateKey: null,
    eventTime: NOW,
    sourceActor: "user",
    truthStatus: "asserted",
    confidence: 0.7,
    polarity: null,
    predicateKey: null,
    extractMethod: null,
    claims: null,
    markers: extra.markers ?? [],
    scope: { d: "test" },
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
    supersedesId: extra.supersedesId ?? null,
    sessionId: null,
    tier: 1,
    importance: 0.6,
    accessCount: 0,
    lastAccessedAt: null,
    writeReason: "test",
    writeSource: "agent",
    createdAt: NOW,
  };
}

function makeSeed(memory: MemoryRecord, score: number): MemorySearchResult {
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

function rel(
  id: string,
  sourceId: string,
  targetId: string,
  relationType: MemoryRelationRecord["relationType"],
  weight = 0.9,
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

function buildBridgeSubgraph(suffix: string): {
  subgraph: AssociativeSubgraph;
  utility: Map<string, number>;
} {
  const clueA = makeMem(`a_${suffix}`, `alert signal alpha ${suffix}`);
  const clueB = makeMem(`b_${suffix}`, `env context beta ${suffix}`);
  const bridgeSkill = makeMem(`skill_${suffix}`, `runbook remediate ${suffix}`, {
    memoryType: "strategy",
    markers: [associativeMetaMarker({ infoClass: "skill", toolRef: `tool_${suffix}` })],
  });
  const staleOld = makeMem(`old_${suffix}`, `legacy env context beta ${suffix} obsolete`);
  const distractor = makeMem(`dist_${suffix}`, `unrelated chatter ${suffix}`);

  const memories = [clueA, clueB, bridgeSkill, staleOld, distractor];
  const nodes = new Map(memories.map((m) => [m.nodeId, makeSeed(m, 0).node]));
  const rels = [
    rel(`r1_${suffix}`, clueA.id, bridgeSkill.id, "causes", 0.95),
    rel(`r2_${suffix}`, clueB.id, bridgeSkill.id, "depends_on", 0.95),
    rel(`r3_${suffix}`, clueB.id, staleOld.id, "supersedes", 0.95),
  ];

  const subgraph = buildAssociativeSubgraph({
    queryText: `alpha ${suffix} beta ${suffix}`,
    now: NOW,
    seeds: [makeSeed(clueA, 0.9), makeSeed(clueB, 0.85), makeSeed(staleOld, 0.55)],
    memories,
    nodesById: nodes,
    nodeRelations: [],
    memoryRelations: rels,
  });

  const utility = new Map<string, number>([
    [clueA.id, 1],
    [clueB.id, 1],
    [bridgeSkill.id, 1],
    [staleOld.id, 0],
    [distractor.id, 0],
  ]);
  return { subgraph, utility };
}

test("AssociativeGraphNetwork finite-difference gradient check and convergence", () => {
  const gnn = new AssociativeGraphNetwork({ hiddenDim: 8, numLayers: 2, seed: 42 });
  const { subgraph, utility } = buildBridgeSubgraph("grad");

  // Analytical vs central finite-difference gradient check on readoutBias
  const sample: AssociativeTrainingSample = { subgraph, utilityByMemoryId: utility };
  const eps = 1e-3;
  const readoutParam = gnn.parameters().at(-1)!;
  gnn.computeSampleGradients(sample);
  const analyticalGrad = readoutParam.grad[0]!;
  const saved = readoutParam.data[0]!;

  readoutParam.data[0] = saved + eps;
  const plusLoss = gnn.computeSampleGradients(sample);
  readoutParam.data[0] = saved - eps;
  const minusLoss = gnn.computeSampleGradients(sample);
  readoutParam.data[0] = saved;

  const fdGrad = (plusLoss - minusLoss) / (2 * eps);
  assert.ok(
    Math.abs(analyticalGrad - fdGrad) < 1e-2,
    `analytical (${analyticalGrad}) and FD (${fdGrad}) gradients must match`,
  );

  // Multi-epoch training reduces loss and prioritizes bridgeSkill over staleOld
  const samples = ["k1", "k2", "k3", "k4"].map((k) => {
    const built = buildBridgeSubgraph(k);
    return { subgraph: built.subgraph, utilityByMemoryId: built.utility };
  });

  const lossStart = gnn.trainEpoch(samples, { learningRate: 0.08 }).meanLoss;
  let lossEnd = lossStart;
  for (let epoch = 0; epoch < 30; epoch += 1) {
    lossEnd = gnn.trainEpoch(samples, { learningRate: 0.08 }).meanLoss;
  }
  assert.ok(
    lossEnd < lossStart * 0.8,
    `expected clear loss drop (${lossStart.toFixed(4)} -> ${lossEnd.toFixed(4)})`,
  );

  // Zero-shot generalization on brand-new unseen nodes and edges after training freezes
  const unseen = buildBridgeSubgraph("brand_new_unseen_999");
  const out = gnn.scoreSubgraph(unseen.subgraph);
  const skillScore =
    out.activations[unseen.subgraph.nodeIndexById.get("skill_brand_new_unseen_999")!]!;
  const staleScore =
    out.activations[unseen.subgraph.nodeIndexById.get("old_brand_new_unseen_999")!]!;
  const distScore =
    out.activations[unseen.subgraph.nodeIndexById.get("dist_brand_new_unseen_999")!]!;

  assert.ok(
    skillScore > distScore,
    `zero-shot skill (${skillScore.toFixed(3)}) must outrank distractor (${distScore.toFixed(3)})`,
  );
  assert.ok(
    skillScore > staleScore,
    `regulatory gate + GNN must rank skill (${skillScore.toFixed(3)}) above stale (${staleScore.toFixed(3)})`,
  );

  // Round-trip serialization preserves exact scores
  const cloned = AssociativeGraphNetwork.fromJSON(gnn.toJSON());
  const outCloned = cloned.scoreSubgraph(unseen.subgraph);
  assert.deepEqual(Array.from(outCloned.activations), Array.from(out.activations));
});

test("candidate value targets train on all-negative states and preserve graded supervision", () => {
  const { subgraph } = buildBridgeSubgraph("graded");
  const id = "skill_graded";
  const model = () => new AssociativeGraphNetwork({ hiddenDim: 4, seed: 108 });
  const low = model();
  const high = model();
  const score = (gnn: AssociativeGraphNetwork) =>
    gnn.scoreSubgraph(subgraph).activations[subgraph.nodeIndexById.get(id)!]!;
  const untrained = score(low);
  for (let step = 0; step < 12; step += 1) {
    low.trainSample({ subgraph, utilityByMemoryId: new Map([[id, 0.1]]) }, { valueTargets: true });
    high.trainSample({ subgraph, utilityByMemoryId: new Map([[id, 0.4]]) }, { valueTargets: true });
  }
  assert.ok(score(low) < score(high) && score(low) < untrained);
  assert.equal(low.toJSON().trainingSteps, 12);
  assert.throws(
    () =>
      low.trainSample(
        { subgraph, utilityByMemoryId: new Map([[id, 1.1]]) },
        { valueTargets: true },
      ),
    /Invalid associative candidate target/,
  );
});
