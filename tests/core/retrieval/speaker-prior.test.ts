import assert from "node:assert/strict";
import test from "node:test";

import { CONVERGED_BIDIR_CROSS_V2_GRAPH } from "../../../src/engine/operators/converged-rerank.ts";
import { rerankCandidatesWithGraph } from "../../../src/engine/operators/piecewise-rerank.ts";
import type { RerankCandidate } from "../../../src/engine/operators/rerank-types.ts";
import {
  SPEAKER_MATCH_BONUS,
  SPEAKER_QUESTION_PENALTY,
  computeSpeakerPrior,
} from "../../../src/engine/operators/speaker-prior.ts";

function candidate(id: string, statement: string, score = 0.5): RerankCandidate {
  return {
    id,
    statement,
    combinedScore: score,
    vectorScore: score,
    bm25: score,
    eventTime: "2026-01-01T00:00:00.000Z",
    sessionId: "s1",
    nodeId: "n1",
    turnOrdinal: 0,
  };
}

test("computeSpeakerPrior boosts matched recurring speaker and penalizes questions", () => {
  const candidates = [
    { statement: "Alice: I adopted a rescue dog last spring." },
    { statement: "Alice: Did you adopt a cat too?" },
    { statement: "Alice: Her name is Maple." },
    { statement: "Bob: Nice, I love golden retrievers." },
    { statement: "What did you name your dog?" },
  ];
  const prior = computeSpeakerPrior(candidates, "What dog did Alice adopt?");
  assert.ok(prior instanceof Float64Array);
  assert.equal(prior.length, candidates.length);
  assert.equal(prior[0], SPEAKER_MATCH_BONUS);
  assert.equal(prior[1], SPEAKER_MATCH_BONUS - SPEAKER_QUESTION_PENALTY);
  assert.equal(prior[2], SPEAKER_MATCH_BONUS);
  assert.equal(prior[3], 0);
  assert.equal(prior[4], -SPEAKER_QUESTION_PENALTY);
});

test("computeSpeakerPrior ignores non-recurring prefixes and CJK labels", () => {
  const nonRecurring = [
    { statement: "Alice: One." },
    { statement: "Alice: Two." },
    ...Array.from({ length: 10 }, (_, i) => ({ statement: `Note ${i}: filler content.` })),
  ];
  assert.equal(computeSpeakerPrior(nonRecurring, "What did Alice say?"), undefined);

  const cjkPrefixes = [
    { statement: "总结：第一条。" },
    { statement: "总结：第二条。" },
    { statement: "总结：第三条。" },
    { statement: "总结：第四条。" },
  ];
  assert.equal(computeSpeakerPrior(cjkPrefixes, "总结里写了什么？"), undefined);

  const highPoolRatio = [
    { statement: "Carol: One." },
    { statement: "Carol: Two." },
    { statement: "Carol: Three." },
    ...Array.from({ length: 97 }, () => ({ statement: "Plain message without prefix." })),
  ];
  // 5% of 100 is 5, so 3 occurrences should NOT qualify as recurring.
  assert.equal(computeSpeakerPrior(highPoolRatio, "What did Carol say?"), undefined);
});

test("computeSpeakerPrior returns undefined when query names no recurring speaker", () => {
  const candidates = [
    { statement: "Alice: First turn." },
    { statement: "Alice: Second turn." },
    { statement: "Alice: Third turn." },
    { statement: "Bob: Reply." },
  ];
  assert.equal(computeSpeakerPrior(candidates, "What pet was adopted?"), undefined);
  assert.equal(computeSpeakerPrior(candidates, "What did malice do?"), undefined);
});

test("CONVERGED_BIDIR_CROSS_V2_GRAPH promotes named speaker statement over unattributed question", () => {
  const candidates: RerankCandidate[] = [
    candidate("q-turn", "Did anyone adopt a pet recently?", 0.8),
    candidate("alice-1", "Alice: I adopted a rescue dog named Maple.", 0.79),
    candidate("alice-2", "Alice: Maple loves morning walks.", 0.75),
    candidate("alice-3", "Alice: She sleeps by the window.", 0.7),
    candidate("bob-1", "Bob: That sounds wonderful.", 0.65),
    candidate("bob-2", "Bob: Maybe I should visit soon.", 0.6),
  ];
  const out = rerankCandidatesWithGraph(
    candidates,
    "What pet did Alice adopt?",
    CONVERGED_BIDIR_CROSS_V2_GRAPH,
    undefined,
    undefined,
    6,
  );
  assert.equal(out[0]?.id, "alice-1");
  assert.ok(out.findIndex((s) => s.id === "alice-1") < out.findIndex((s) => s.id === "q-turn"));
});
