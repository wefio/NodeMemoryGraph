import type { ShadowFeedbackEvent, ShadowRetrievalEvent } from "../../src/lab/shadow-evaluation.ts";

/** Each call owns its arrays. Tests mutate events to reproduce missing and legacy data. */
export function singleCandidateRetrieval({
  graphId,
  sessionId,
  task,
  recordedAt,
  memoryId,
  nodeId,
  costs,
}: Pick<ShadowRetrievalEvent, "graphId" | "sessionId" | "recordedAt" | "costs"> & {
  task: string;
  memoryId: string;
  nodeId: string;
}): ShadowRetrievalEvent {
  return {
    version: 1,
    type: "retrieval",
    graphId,
    sessionId,
    recordedAt,
    origin: "tool",
    query: `query ${task}`,
    queryTaskId: `query:${task}`,
    candidateMemoryIds: [memoryId],
    candidateNodeIds: [nodeId],
    selections: [],
    qpp: null,
    baselineNodeIds: [nodeId],
    learnedNodeIds: [nodeId],
    changed: false,
    controllerTrainingSteps: 0,
    costs,
  };
}

export function naturalFeedback(
  { graphId, sessionId, recordedAt }: ShadowRetrievalEvent,
  semanticTaskId: string,
  labels: Pick<
    ShadowFeedbackEvent,
    | "taskSuccess"
    | "userCorrection"
    | "evidenceSufficient"
    | "expansionUseful"
    | "excessiveNoise"
    | "noMemoryNeeded"
  >,
): ShadowFeedbackEvent {
  return {
    version: 1,
    type: "feedback",
    collectionOrigin: "natural",
    graphId,
    sessionId,
    recordedAt,
    semanticTaskId,
    ...labels,
    memoryMisleading: null,
  };
}

export function replayBudget(): NonNullable<ShadowRetrievalEvent["budget"]> {
  return {
    maxNodes: 8,
    maxEdges: 12,
    maxEvidence: 13,
    maxTokens: 4_000,
    maxGraphHops: 1,
    maxLocalTier: 1,
    maxTierBudget: 1,
    maxLatencyMs: 500,
  };
}
