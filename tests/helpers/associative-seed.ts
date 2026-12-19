import type { MemoryNode, MemoryRecord, MemorySearchResult } from "../../src/engine/types.ts";

export const NOW = "2026-11-27T10:00:00.000Z";

export function makeSeedResult(memory: MemoryRecord, score: number): MemorySearchResult {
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
