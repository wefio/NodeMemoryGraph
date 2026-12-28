import assert from "node:assert/strict";
import test from "node:test";
import {
  applyCalendarWindowBoost,
  DEFAULT_CALENDAR_WINDOW_WEIGHT,
  parseCalendarQueryWindow,
} from "../../src/engine/operators/calendar-window-boost.ts";

test("parseCalendarQueryWindow parses single unambiguous absolute dates", () => {
  assert.deepEqual(parseCalendarQueryWindow("What happened on 2025-05-12?"), [2025, 5, 12]);
  assert.deepEqual(parseCalendarQueryWindow("Events on 12 May 2025"), [2025, 5, 12]);
  assert.deepEqual(parseCalendarQueryWindow("Events on May 12th, 2025"), [2025, 5, 12]);
  assert.deepEqual(parseCalendarQueryWindow("Plans for May 2025"), [2025, 5, 0]);
  assert.deepEqual(parseCalendarQueryWindow("Goals in 2025"), [2025, 0, 0]);
  assert.deepEqual(parseCalendarQueryWindow("Trip in Sept 2025"), [2025, 9, 0]);
  assert.deepEqual(parseCalendarQueryWindow("What happened in May?"), [0, 5, 0]);
});

test("parseCalendarQueryWindow ignores bare modal May and rejects invalid dates", () => {
  assert.equal(parseCalendarQueryWindow("May I ask about coffee?"), null);
  assert.equal(parseCalendarQueryWindow("What happened on 2025-02-30?"), null);
  assert.equal(parseCalendarQueryWindow("What happened on February 30, 2025?"), null);
});

test("parseCalendarQueryWindow rejects multi-date, relative, and comparison/cutoff queries", () => {
  assert.equal(parseCalendarQueryWindow("Compare May 2025 and June 2025"), null);
  assert.equal(parseCalendarQueryWindow("What happened yesterday?"), null);
  assert.equal(parseCalendarQueryWindow("What happened last week?"), null);
  assert.equal(parseCalendarQueryWindow("What happened before May 2025?"), null);
  assert.equal(parseCalendarQueryWindow("Current status as of June 15, 2033"), null);
  assert.equal(parseCalendarQueryWindow("How did income change by April 25, 2033?"), null);
});

test("applyCalendarWindowBoost leaves scores untouched for non-calendar queries", () => {
  const scores = new Float64Array([1.0, 2.0, 3.0]);
  const items = [
    { statement: "Moved to Berlin in May 2025.", eventTime: "2025-05-10T10:00:00Z" },
    { statement: "Likes green tea.", eventTime: "2025-05-11T10:00:00Z" },
    { statement: "Bought a bike.", eventTime: "2024-03-01T10:00:00Z" },
  ];
  applyCalendarWindowBoost(scores, "How did income change by April 25, 2033?", (i) => items[i]!);
  assert.deepEqual([...scores], [1.0, 2.0, 3.0]);
  applyCalendarWindowBoost(scores, "What tea do I like?", (i) => items[i]!);
  assert.deepEqual([...scores], [1.0, 2.0, 3.0]);
});

test("applyCalendarWindowBoost rewards in-window document dates and guards conflicts", () => {
  const items = [
    { statement: "Started piano lessons.", eventTime: "2025-05-10T09:00:00Z" },
    { statement: "In March 2024 I moved to Berlin.", eventTime: "2025-05-10T09:00:00Z" },
    { statement: "Bought a lamp.", eventTime: "2025-08-01T09:00:00Z" },
    { statement: "Visited Kyoto.", eventTime: "2024-11-12T09:00:00Z" },
  ];
  const scores = new Float64Array([0, 0, 0, 0]);
  applyCalendarWindowBoost(scores, "What did I do in May 2025?", (i) => items[i]!);

  const expectedD = DEFAULT_CALENDAR_WINDOW_WEIGHT * Math.log((items.length + 1) / (1 + 1));
  assert.ok(Math.abs(scores[0]! - expectedD) < 1e-12);
  assert.equal(scores[1], 0);
  assert.equal(scores[2], 0);
  assert.equal(scores[3], 0);
});

test("applyCalendarWindowBoost resolves relative and explicit event dates in channel E", () => {
  const items = [
    { statement: "Yesterday I ran 5k.", eventTime: "2025-05-10T09:00:00Z" },
    { statement: "On May 9, 2025 I signed the lease.", eventTime: "2025-05-20T09:00:00Z" },
    { statement: "Tomorrow I will rest.", eventTime: "2025-05-10T09:00:00Z" },
    { statement: "Unrelated note.", eventTime: "2025-01-01T09:00:00Z" },
  ];
  const scores = new Float64Array([0, 0, 0, 0]);
  applyCalendarWindowBoost(scores, "What happened on May 9, 2025?", (i) => items[i]!);

  const expectedE = DEFAULT_CALENDAR_WINDOW_WEIGHT * Math.log((items.length + 1) / (2 + 1));
  assert.ok(Math.abs(scores[0]! - expectedE) < 1e-12);
  assert.ok(Math.abs(scores[1]! - expectedE) < 1e-12);
  assert.equal(scores[2], 0);
  assert.equal(scores[3], 0);
});
