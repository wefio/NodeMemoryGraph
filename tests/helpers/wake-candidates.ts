import type { WakeCandidate } from "../../src/coordination/board/board-wake.ts";

export const candidates = (count: number): WakeCandidate[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `notice-${i}`,
    taskId: "notices",
    sequence: i,
    agentId: `author-${i}`,
    kind: "note",
    status: "open",
    content: `Reply from author-${i}`,
    to: "receiver",
    notificationChannelId: i === count - 1 ? "other" : "discussion",
    notificationSourceId: `source-${i}`,
    notificationScopes: ["channel"],
  }));
