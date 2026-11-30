import assert from "node:assert/strict";
import test from "node:test";
import {
  type Conversation,
  type Document,
  LOCOMO_ADJACENCY,
} from "../../evals/associative-gnn/adjacency-data.ts";
import { fitBinary } from "../../evals/associative-gnn/adjacency-model.ts";
import {
  makeArena,
  RULE_ARMS,
  selectWithRules,
  selectWithState,
  trainingRows,
  visibleState,
  type Arena,
} from "../../evals/associative-gnn/task-state-selection.ts";

function doc(id: string, vector: number[], turnOrdinal: number): Document {
  return {
    id,
    statement: id,
    sessionId: "session-one",
    speaker: undefined,
    nodeId: "",
    combinedScore: 0,
    eventTime: "2026-01-01",
    turnOrdinal,
    vector: Float32Array.from(vector),
    terms: new Set(),
  };
}

function fixture(): Arena {
  const anchor = doc("anchor", [0, 0, 1], 0);
  const x = doc("x", [1, 0, 0], 1);
  const y = doc("y", [1, 0.1, 0], 2);
  const z = doc("z", [0, 1, 0], 3);
  return {
    primary: [anchor],
    queryScores: new Map([
      ["anchor", 0.98],
      ["x", 0.9],
      ["y", 0.7],
      ["z", 0.8],
    ]),
    pool: [
      { doc: x, query: 0.9, rule: 0 },
      { doc: y, query: 0.7, rule: 0.25 },
      { doc: z, query: 0.8, rule: 0.05 },
    ],
  };
}

test("read-time state sees a supplement only after consuming that read", () => {
  const arena = fixture();
  const score = (features: readonly number[]) => features[0]! + 0.5 * features[3]!;
  const frozen = selectWithState(arena, "C_frozen_state", score);
  const live = selectWithState(arena, "D_read_updates", score);
  assert.deepEqual(frozen.ids, ["x", "z", "y"]);
  assert.deepEqual(live.ids, ["x", "y", "z"]);
  assert.deepEqual(frozen.stateIds, [["anchor"], ["anchor"], ["anchor"]]);
  assert.deepEqual(live.stateIds, [["anchor"], ["anchor", "x"], ["anchor", "x", "y"]]);
  assert.deepEqual(visibleState(arena, "A_query", arena.primary), []);
  assert.deepEqual(visibleState(arena, "B_anchor", arena.primary), arena.primary);
});

test("rule hybrids spend the same first read within the shared cap", () => {
  const arena = fixture();
  const link = fitBinary([
    { features: new Array<number>(10).fill(0), positive: false },
    { features: new Array<number>(10).fill(1), positive: true },
  ]);
  const selections = RULE_ARMS.map((arm) => selectWithRules(arena, arm, [link]).ids);
  assert.deepEqual(selections[0], ["y", "z"]);
  assert.ok(
    selections.every(
      (ids) => ids[0] === "y" && ids.length <= 3 && new Set(ids).size === ids.length,
    ),
  );
  assert.ok(selections.slice(1).every((ids) => ids.includes("x")));
});

test("training keeps low-ranked negatives in the same window as the positive", () => {
  const arena = fixture();
  const pool = [
    ...arena.pool,
    ...Array.from({ length: 10 }, (_, index) => ({
      doc: doc(`filler-${index}`, [0, 1, 0], index + 4),
      query: 0.1,
      rule: 0,
    })),
  ];
  const rows = trainingRows({
    ...arena,
    pool,
    question: {
      id: "train",
      question: "why",
      category: "fixture",
      evidence: ["y"],
      vector: Float32Array.of(0, 1, 1),
    },
    startingPoint: "actual",
    prepareMs: 0,
  });
  assert.equal(rows.length, 4 * (13 + 12 + 11));
  assert.equal(rows.filter((row) => row.features[0] === 0.1 && !row.positive).length, 4 * 3 * 10);
});

test("the oracle source page substitutes one annotated turn without increasing the primary budget", () => {
  const arena = fixture();
  const documents = [...arena.primary, ...arena.pool.map(({ doc }) => doc)];
  const question = {
    id: "task",
    question: "why",
    category: "fixture",
    evidence: ["y"],
    vector: Float32Array.of(-1, -0.5, 1),
  };
  const conversation: Conversation = {
    id: "conversation",
    documents,
    byId: new Map(documents.map((item) => [item.id, item])),
    questions: [question],
    relations: new Map(),
  };
  const actual = makeArena(conversation, question, LOCOMO_ADJACENCY, "actual");
  const oracle = makeArena(conversation, question, LOCOMO_ADJACENCY, "known_anchor");
  assert.ok(!actual.primary.some(({ id }) => id === "y"));
  assert.equal(oracle.primary[0]?.id, "y");
  assert.equal(oracle.primary.length, actual.primary.length);
  assert.ok(oracle.pool.every(({ doc }) => !oracle.primary.some(({ id }) => id === doc.id)));
});
