import assert from "node:assert/strict";
import type { BenchmarkCase } from "../../evals/benchmarks/types.ts";
import { buildConversation } from "../../evals/omnimemeval/research/audits/static-neighbor-recall.ts";

export function conversationCase(): BenchmarkCase {
  return {
    id: "q1",
    benchmark: "LoCoMo",
    category: "1",
    question: "What happened next?",
    reference: "answer",
    officialMetadata: { sampleId: "conv-t", category: 1 },
    evidenceIds: ["turn-0"],
    sessions: [
      {
        id: "session_1",
        turns: [
          {
            role: "user",
            speaker: "Ada",
            content: "I won the hackathon yesterday.",
            sourceId: "turn-0",
          },
          {
            role: "assistant",
            speaker: "Bob",
            content: "Congrats! Which track?",
            sourceId: "turn-1",
          },
          {
            role: "user",
            speaker: "Ada",
            content: "The sustainability track.",
            sourceId: "turn-2",
          },
          {
            role: "user",
            speaker: "Ada",
            content: "next line one\nnext line two",
            sourceId: "turn-3",
          },
          { role: "assistant", speaker: "Bob", content: "Amazing.", sourceId: "turn-4" },
        ],
      },
      {
        id: "session_2",
        turns: [
          {
            role: "user",
            speaker: "Ada",
            content: "Back to the prize money question.",
            sourceId: "turn-5",
          },
          { role: "assistant", speaker: "Bob", content: "How much was it?", sourceId: "turn-6" },
        ],
      },
    ],
  };
}

export const conversation = buildConversation(conversationCase());
export const ingested = (sourceId: string): string => {
  const turn = [...conversation.sessions.flat()].find(
    (candidate) => candidate.sourceId === sourceId,
  );
  assert.ok(turn, `fixture missing ${sourceId}`);
  return turn.ingested;
};
