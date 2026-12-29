import assert from "node:assert/strict";
import test from "node:test";

import {
  goldLetters,
  normalizePredictionText,
  predictedLetters,
  scoreScriptMemItem,
  summarizeScriptMemResults,
} from "../../../evals/scriptmem/score.ts";

test("goldLetters extracts leading option letters for single and multi-answer items", () => {
  assert.deepEqual(goldLetters("B. That the door was chained."), ["B"]);
  assert.deepEqual(goldLetters(["D. Fourth", "A. First", "invalid"]), ["D", "A"]);
});

test("normalizePredictionText unwraps boxed answers, Final Answer markers, and think tags", () => {
  assert.equal(normalizePredictionText("Reasoning... \\boxed{(C)}"), "(C)");
  assert.equal(normalizePredictionText("Some note \\box{B}"), "B");
  assert.equal(normalizePredictionText("analysis\nFinal Answer: (A, C)"), "(A, C)");
  assert.equal(normalizePredictionText("<think>draft</think>\n(D)"), "(D)");
  assert.equal(normalizePredictionText("Final Answer: <think>x</think> (B)"), "(B)");
});

test("predictedLetters parses single_choice, multi_select, ordering, and malformed outputs", () => {
  assert.deepEqual(predictedLetters("(B)", "single_choice"), { letters: ["B"], malformed: false });
  assert.deepEqual(predictedLetters("b", "single_choice"), { letters: ["B"], malformed: false });
  assert.deepEqual(predictedLetters("(C. Option text)", "single_choice"), {
    letters: ["C"],
    malformed: false,
  });
  assert.deepEqual(predictedLetters("(A)(B)", "single_choice"), { letters: [], malformed: true });
  assert.deepEqual(predictedLetters("[A][B]", "single_choice"), { letters: [], malformed: true });

  assert.deepEqual(predictedLetters("(C, A, D)", "multi_select"), {
    letters: ["C", "A", "D"],
    malformed: false,
  });
  assert.deepEqual(predictedLetters("(A, A, B)", "multi_select"), {
    letters: ["A", "A", "B"],
    malformed: true,
  });
  assert.deepEqual(predictedLetters("Order: [D, B, A, C]", "ordering"), {
    letters: ["D", "B", "A", "C"],
    malformed: false,
  });
  assert.deepEqual(predictedLetters("(B, B, A)", "ordering"), {
    letters: ["B", "B", "A"],
    malformed: true,
  });
});

test("scoreScriptMemItem enforces exact match, set equality, order sensitivity, and rejects malformed", () => {
  assert.equal(scoreScriptMemItem("single_choice", ["B"], ["B"]), 1);
  assert.equal(scoreScriptMemItem("single_choice", ["B"], ["A", "B"]), 0);
  assert.equal(scoreScriptMemItem("single_choice", ["B"], ["B"], true), 0);

  assert.equal(scoreScriptMemItem("multi_select", ["A", "C"], ["C", "A"]), 1);
  assert.equal(scoreScriptMemItem("multi_select", ["A", "C"], ["A", "C", "D"]), 0);
  assert.equal(scoreScriptMemItem("multi_select", ["A", "C"], ["A", "C"], true), 0);

  assert.equal(scoreScriptMemItem("ordering", ["D", "A", "C", "B"], ["D", "A", "C", "B"]), 1);
  assert.equal(scoreScriptMemItem("ordering", ["D", "A", "C", "B"], ["A", "D", "C", "B"]), 0);
  assert.throws(() => scoreScriptMemItem("unknown", ["A"], ["A"]), /unsupported qa_type/);
});

test("summarizeScriptMemResults aggregates overall, byWork, and byType counts", () => {
  const summary = summarizeScriptMemResults([
    { work: "angry", qaType: "single_choice", score: 1 },
    { work: "angry", qaType: "multi_select", score: 0 },
    { work: "enemy", qaType: "single_choice", score: 1 },
    { work: "enemy", qaType: "ordering", score: 0 },
  ]);
  assert.deepEqual(summary, {
    n: 4,
    correct: 2,
    accuracy: 0.5,
    byWork: {
      angry: { n: 2, correct: 1, accuracy: 0.5 },
      enemy: { n: 2, correct: 1, accuracy: 0.5 },
    },
    byType: {
      multi_select: { n: 1, correct: 0, accuracy: 0 },
      ordering: { n: 1, correct: 0, accuracy: 0 },
      single_choice: { n: 2, correct: 2, accuracy: 1 },
    },
  });
});
