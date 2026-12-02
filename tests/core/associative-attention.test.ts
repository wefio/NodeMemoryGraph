import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildAssociativeSubgraph } from "../../src/engine/operators/associative-activation.ts";
import {
  aggregateActiveAttentionState,
  computeAttentionObservation,
  computeConjunctiveSynergy,
  decideAttentionStep,
  extractNaturalReadCues,
  generateAttentionCandidates,
  packAttentionDisclosure,
  propagateExternalAttention,
} from "../../src/engine/operators/associative-attention.ts";
import { newHistory, newMemory, newNode } from "../../src/engine/model.ts";
import type {
  MemoryNode,
  MemoryRecord,
  MemoryRelationRecord,
  MemorySearchResult,
} from "../../src/engine/types.ts";

const NOW = "2026-11-28T10:00:00.000Z";
const NOW_MS = Date.parse(NOW);

function makeNode(id: string, name: string, kind: MemoryNode["kind"] = "concept"): MemoryNode {
  return newNode({ statement: name, nodeName: name, nodeKind: kind }, id, NOW);
}

function makeMemory(
  id: string,
  nodeId: string,
  statement: string,
  overrides: Partial<MemoryRecord> = {},
): MemoryRecord {
  const base = newMemory(
    {
      statement,
      memoryType: overrides.memoryType ?? "fact",
      importance: overrides.importance ?? 0.7,
      scope: overrides.scope ?? { world: "unit" },
      validUntil: overrides.validUntil ?? undefined,
    },
    id,
    nodeId,
    `ev-${id}`,
    NOW,
  );
  return { ...base, ...overrides };
}

function makeHit(
  memory: MemoryRecord,
  node: MemoryNode,
  combinedScore = 0.8,
  evidenceContent = "",
): MemorySearchResult {
  const rec = newHistory(
    {
      statement: evidenceContent || memory.statement,
      evidence: evidenceContent || memory.statement,
    },
    `ev-${memory.id}`,
    NOW,
  );
  return {
    memory,
    node,
    combinedScore,
    lexicalScore: combinedScore,
    vectorScore: combinedScore * 0.8,
    routeScore: 0,
    recallReason: "hybrid_match",
    evidence: rec,
    evidenceRecords: evidenceContent ? [rec] : [],
  };
}

describe("associative external attention operators", () => {
  it("tracks superseded and expired records without mutating facts", () => {
    const n1 = makeNode("n1", "tls-v2");
    const n2 = makeNode("n2", "tls-v1");
    void n2;
    const mNew = makeMemory("m-new", "n1", "TLS v2 requires strict ALPN pinning");
    const mOld = makeMemory("m-old", "n2", "Legacy v1 workaround disables ALPN pinning");
    const mExpired = makeMemory("m-exp", "n2", "Temporary maintenance bypass", {
      validUntil: "2026-10-01T00:00:00.000Z",
    });
    const rels: MemoryRelationRecord[] = [
      {
        id: "rel-sup",
        sourceId: "m-new",
        targetId: "m-old",
        sourceKind: "memory",
        targetKind: "memory",
        relationType: "supersedes",
        weight: 0.9,
        status: "consolidated",
        direction: "source->target",
        origin: "supersedes",
        createdAt: NOW,
      },
    ];
    const state = aggregateActiveAttentionState({
      queryText: "TLS ingress handshake drop",
      primaryResults: [makeHit(mNew, n1, 0.86)],
      openedResults: [],
      memories: [mNew, mOld, mExpired],
      memoryRelations: rels,
      nowMs: NOW_MS,
    });
    assert.equal(state.conflicts.supersededIds.has("m-old"), true);
    assert.equal(state.conflicts.staleIds.has("m-old"), true);
    assert.equal(state.conflicts.staleIds.has("m-exp"), true);
    assert.equal(state.conflicts.staleIds.has("m-new"), false);
  });

  it("rewards conjunctive support only from mutually non-redundant clues", () => {
    const nA = makeNode("na", "clue-a");
    const nB = makeNode("nb", "clue-b");
    const nZ = makeNode("nz", "target-z", "procedure");
    const mA = makeMemory(
      "ma",
      "na",
      "Observed column stripe dictionary checksum drift under zstd frame compression",
    );
    const mB = makeMemory(
      "mb",
      "nb",
      "Concurrent background object compaction rewrites SST block epochs",
    );
    const mADup = makeMemory(
      "mad",
      "na",
      "Observed column stripe dictionary checksum drift with zstd frames",
    );
    const mZ = makeMemory("mz", "nz", "Enable epoch_fenced_dict_commit before compaction flush", {
      memoryType: "strategy",
    });
    const vA = new Float32Array([1, 0, 0, 0]);
    const vB = new Float32Array([0, 1, 0, 0]);
    const vADup = new Float32Array([0.96, 0.28, 0, 0]);
    const vZ = new Float32Array([0.68, 0.68, 0.27, 0]);
    const denseMap = new Map([
      ["ma", vA],
      ["mb", vB],
      ["mad", vADup],
      ["mz", vZ],
    ]);
    const rels: MemoryRelationRecord[] = [
      {
        id: "r1",
        sourceId: "ma",
        targetId: "mz",
        sourceKind: "memory",
        targetKind: "memory",
        relationType: "causes",
        weight: 0.75,
        status: "consolidated",
        direction: "source->target",
        origin: "explicit",
        createdAt: NOW,
      },
      {
        id: "r2",
        sourceId: "mb",
        targetId: "mz",
        sourceKind: "memory",
        targetKind: "memory",
        relationType: "causes",
        weight: 0.75,
        status: "consolidated",
        direction: "source->target",
        origin: "explicit",
        createdAt: NOW,
      },
    ];
    const subgraph = buildAssociativeSubgraph({
      queryText: "export worker corruption",
      now: NOW,
      seeds: [makeHit(mA, nA, 0.75)],
      memories: [mA, mB, mADup, mZ],
      nodesById: new Map([
        ["na", nA],
        ["nb", nB],
        ["nz", nZ],
      ]),
      nodeRelations: [],
      memoryRelations: rels,
      denseVectorsById: denseMap,
    });
    const twoIndependent = aggregateActiveAttentionState({
      queryText: "export worker corruption",
      primaryResults: [makeHit(mA, nA, 0.75), makeHit(mB, nB, 0.74)],
      openedResults: [],
      memories: [mA, mB, mZ],
      memoryRelations: rels,
      denseVectorsById: denseMap,
      nowMs: NOW_MS,
      fullStateAggregation: true,
    });
    const redundantPair = aggregateActiveAttentionState({
      queryText: "export worker corruption",
      primaryResults: [makeHit(mA, nA, 0.75), makeHit(mADup, nA, 0.72)],
      openedResults: [],
      memories: [mA, mADup, mZ],
      memoryRelations: rels,
      denseVectorsById: denseMap,
      nowMs: NOW_MS,
      fullStateAggregation: true,
    });
    const { edgeWeights } = generateAttentionCandidates(subgraph, twoIndependent, {
      includeRuleOneHop: true,
      includeVectorSupplement: true,
    });
    const targetNode = subgraph.nodes.find((n) => n.memory.id === "mz")!;
    const indSyn = computeConjunctiveSynergy(twoIndependent, targetNode, edgeWeights);
    const dupSyn = computeConjunctiveSynergy(redundantPair, targetNode, edgeWeights);
    assert.ok(indSyn.synergy > 0.35, `expected strong independent synergy, got ${indSyn.synergy}`);
    assert.ok(
      dupSyn.synergy < indSyn.synergy * 0.4,
      `expected near-duplicate pair suppression (${dupSyn.synergy})`,
    );
  });

  it("extracts novel natural technical cues after exact read without synthetic markers", () => {
    const node = makeNode("n1", "incident-1");
    const mem = makeMemory(
      "m1",
      "n1",
      "Worker logged ERR_WAL_READER_PIN during snapshot rotation",
      { importance: 0.8 },
    );
    const hit = makeHit(
      mem,
      node,
      0.85,
      "Mitigation requires running wal_pin_inspector --strict-lease on shard_lease.epoch.",
    );
    const seen = new Set(["worker", "logged", "during", "snapshot", "rotation"]);
    const cues = extractNaturalReadCues([hit], seen, 4);
    const texts = cues.map((c) => c.text);
    assert.ok(texts.includes("ERR_WAL_READER_PIN"));
    assert.ok(texts.includes("--strict-lease") || texts.includes("wal_pin_inspector"));
  });

  it("enforces fixed total budget and stops early when primary hits are self-sufficient and noisy", () => {
    const n1 = makeNode("n1", "direct-fix", "procedure");
    const n2 = makeNode("n2", "assoc-skill", "concept");
    const m1 = makeMemory(
      "m1",
      "n1",
      "Direct solution: set worker_pool_size=16 and restart worker cleanly.",
      {
        memoryType: "strategy",
      },
    );
    const m2 = makeMemory(
      "m2",
      "n2",
      "Routine Friday standup note discussing coffee machine schedule and office hours.",
    );
    const m3 = makeMemory("m3", "n2", "Stale legacy workaround for v1", {
      validUntil: "2025-01-01T00:00:00.000Z",
    });
    const rels: MemoryRelationRecord[] = [];
    const subgraph = buildAssociativeSubgraph({
      queryText: "Direct solution for worker_pool_size",
      now: NOW,
      seeds: [makeHit(m1, n1, 0.92)],
      memories: [m1, m2, m3],
      nodesById: new Map([
        ["n1", n1],
        ["n2", n2],
      ]),
      nodeRelations: [],
      memoryRelations: rels,
    });
    const state = aggregateActiveAttentionState({
      queryText: "Direct solution for worker_pool_size",
      primaryResults: [makeHit(m1, n1, 0.92)],
      openedResults: [],
      memories: [m1, m2, m3],
      memoryRelations: rels,
      nowMs: NOW_MS,
    });
    const prop = propagateExternalAttention(subgraph, state, {
      includeRuleOneHop: true,
      includeVectorSupplement: true,
      conjunctiveSynergy: true,
      conflictGate: true,
    });
    const { observation, vector } = computeAttentionObservation({
      queryText: "Direct solution for worker_pool_size",
      primaryResults: [makeHit(m1, n1, 0.92)],
      supports: prop.supports,
      naturalCues: [],
      remainingBudgetRatio: 0.8,
    });
    const step = decideAttentionStep(observation, vector, ["stop", "disclose_local"]);
    assert.equal(step, "stop");
    void n2;

    const packed = packAttentionDisclosure({
      primary: [makeHit(m1, n1, 0.92)],
      supports: prop.supports,
      subgraph,
      options: {
        regime: "fixed_total_budget",
        totalBudgetChars: 240,
        activationThreshold: 0.05,
      },
    });
    assert.ok(packed.totalRenderedChars <= 240);
    assert.ok(packed.suppressedIds.includes("m3"));
  });
});
