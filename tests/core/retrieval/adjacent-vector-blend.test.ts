import assert from "node:assert/strict";
import test from "node:test";

import type { MemoryHybridPage } from "../../../src/backends/backend.ts";
import {
  ADJACENT_ROLE_SWITCH_VECTOR_WEIGHT,
  blendAdjacentRoleSwitchSignals,
} from "../../../src/engine/search-compute-graph.ts";
import type { MemoryRecord } from "../../../src/engine/types.ts";

function makeCandidate(
  id: string,
  sessionId: string,
  turnOrdinal: number,
  sourceActor: "user" | "assistant",
  recordScore: number,
): MemoryHybridPage["candidates"][number] {
  const value = {
    id,
    nodeId: "node-1",
    evidenceId: `ev-${id}`,
    statement: `statement-${id}`,
    memoryType: "conversation_evidence",
    sourceActor,
    truthStatus: "asserted",
    confidence: 1,
    polarity: "positive",
    extractMethod: "source",
    claims: [],
    markers: [],
    sessionId,
    sourceSessionId: sessionId,
    scope: {},
    status: "active",
    resolution: "resolved",
    relatedMemoryIds: [],
    residence: "stg",
    tier: 1,
    importance: 0.5,
    accessCount: 0,
    storageState: "active",
    createdAt: "2026-12-21T00:00:00.000Z",
    eventTime: "2026-12-21T00:00:00.000Z",
  } as unknown as MemoryRecord;
  return {
    entity: { kind: "memory", value },
    recordScore,
    bm25: 0,
    sourceSessionId: sessionId,
    turnOrdinal,
  };
}

function indexSignals(page: MemoryHybridPage) {
  return new Map(page.candidates.map((row) => [row.entity.value.id, row]));
}

test("blendAdjacentRoleSwitchSignals applies exact spherical interpolation on role switches", () => {
  const u1 = makeCandidate("u1", "s1", 1, "user", 1.0);
  const a2 = makeCandidate("a2", "s1", 2, "assistant", 0.0);
  const page: MemoryHybridPage = {
    exhaustive: true,
    vectorIds: [],
    lexicalIds: [],
    primaryVectors: new Map([
      ["u1", Float32Array.of(1, 0)],
      ["a2", Float32Array.of(0, 1)],
    ]),
    candidates: [a2, u1],
  };
  const signals = indexSignals(page);
  const blended = blendAdjacentRoleSwitchSignals(page, signals);

  assert.equal(ADJACENT_ROLE_SWITCH_VECTOR_WEIGHT, 0.25);
  assert.equal(blended.get("u1")?.recordScore, 1.0);
  // cos([1,0], [0,1]) = 0; q·norm(0.75·[0,1] + 0.25·[1,0]) = 0.25 / sqrt(0.75² + 0.25²)
  const expected = 0.25 / Math.sqrt(0.75 ** 2 + 0.25 ** 2);
  assert.ok(Math.abs((blended.get("a2")?.recordScore ?? 0) - expected) < 1e-12);
  // Original candidate rows remain unmutated.
  assert.equal(page.candidates[0]?.recordScore, 0.0);
});

test("blendAdjacentRoleSwitchSignals skips same-role, cross-session, and is strictly 1-step", () => {
  const u1 = makeCandidate("u1", "s1", 1, "user", 1.0);
  const a2 = makeCandidate("a2", "s1", 2, "assistant", 0.0);
  const u3 = makeCandidate("u3", "s1", 3, "user", 0.2);
  const u4 = makeCandidate("u4", "s1", 4, "user", 0.9);
  const a5 = makeCandidate("a5", "s2", 5, "assistant", 0.0);
  const page: MemoryHybridPage = {
    exhaustive: true,
    vectorIds: [],
    lexicalIds: [],
    primaryVectors: new Map([
      ["u1", Float32Array.of(1, 0)],
      ["a2", Float32Array.of(0, 1)],
      ["u3", Float32Array.of(1, 0)],
      ["u4", Float32Array.of(0, 1)],
      ["a5", Float32Array.of(0, 1)],
    ]),
    candidates: [u1, a2, u3, u4, a5],
  };
  const signals = indexSignals(page);
  const blended = blendAdjacentRoleSwitchSignals(page, signals);
  const denom = Math.sqrt(0.75 ** 2 + 0.25 ** 2);

  // u3 blends with original a2 (0.0), not blended a2.
  assert.ok(Math.abs((blended.get("u3")?.recordScore ?? 0) - (0.75 * 0.2) / denom) < 1e-12);
  // Same-role pair (u3 -> u4) and cross-session turn (a5 in s2) stay unchanged.
  assert.equal(blended.get("u4")?.recordScore, 0.9);
  assert.equal(blended.get("a5")?.recordScore, 0.0);
});
