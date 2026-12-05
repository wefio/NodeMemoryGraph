import assert from "node:assert/strict";
import { test } from "node:test";
import { queryScope, statementIntervals, structuredEventDay } from "./temporal-input.mts";

test("explicit English, Chinese and ISO mentions preserve calendar granularity", () => {
  assert.deepEqual(queryScope("in 2023"), { kind: "bounded", interval: [19358, 19723] });
  assert.deepEqual(queryScope("on 25 June 2024"), queryScope("on 2024-06-25"));
  assert.deepEqual(queryScope("in 2024-02"), queryScope("in February 2024"));
  assert.deepEqual(queryScope("在2025年11月6日做了什么"), queryScope("on 2025-11-06"));
});

test("time windows and open comparisons retain different semantics", () => {
  assert.deepEqual(queryScope("from June 2023 to October 2023"), {
    kind: "bounded",
    interval: [19509, 19662],
  });
  assert.deepEqual(queryScope("as of Sep 06, 2025"), {
    kind: "asOf",
    interval: [20337, 20338],
  });
  assert.equal(queryScope("2 weeks before May 7, 2020"), null);
  assert.equal(queryScope("Which was earlier, May 6, 2024 or July 2, 2024?"), null);
  assert.equal(queryScope("Who bought 2025 pencils?"), null);
});

test("statement interval tokens preserve repeat occurrences without using record time", () => {
  assert.deepEqual(
    statementIntervals("Between March 1, 2024 and March 6, 2024. March 1, 2024 twice."),
    [
      [19783, 19789],
      [19783, 19784],
    ],
  );
  assert.deepEqual(statementIntervals("March 1, 2024 and March 1, 2024"), [
    [19783, 19784],
    [19783, 19784],
  ]);
  assert.equal(structuredEventDay(null), null);
});
