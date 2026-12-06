import assert from "node:assert/strict";
import { test } from "node:test";
import {
  adjacentTurns,
  createStatementCatalogue,
  neighborhoodInput,
} from "./neighborhood-input.mts";

test("only exact adjacent turns within a known session are linked", () => {
  assert.deepEqual(
    adjacentTurns([
      { sessionId: "a", turnOrdinal: 1 },
      { sessionId: "a", turnOrdinal: 2 },
      { sessionId: "a", turnOrdinal: 2 },
      { sessionId: "a", turnOrdinal: 4 },
      { sessionId: "b", turnOrdinal: 1 },
      { sessionId: null, turnOrdinal: 2 },
      { sessionId: "a" },
    ]),
    [[1, 2], [0], [0], [], [], [], []],
  );
});

test("the capture retains document multiplicities without storing query or statement text", () => {
  const common = { sessionId: "a", combinedScore: 0, eventTime: null, nodeId: "node" };
  assert.deepEqual(
    neighborhoodInput("apples banana apples", [
      { ...common, id: "a", turnOrdinal: 1, statement: "apple apples banana carrot" },
      { ...common, id: "b", turnOrdinal: 2, statement: "banana" },
    ]),
    {
      lengths: [4, 1],
      frequencies: [
        [2, 1],
        [0, 1],
      ],
      neighbors: [[1], [0]],
    },
  );
});

test("the redundancy catalogue reuses anonymous term and statement identifiers", () => {
  const catalogue = createStatementCatalogue();
  assert.deepEqual(
    catalogue.register([{ statement: "apples apples banana" }, { statement: "banana carrot" }]),
    [0, 1],
  );
  assert.deepEqual(catalogue.register([{ statement: "apples apples banana" }]), [0]);
  assert.deepEqual(catalogue.records, [
    [0, 1],
    [1, 2],
  ]);
});
