import assert from "node:assert/strict";
import test from "node:test";
import type { MemoryContext, UserProfileEntry } from "../../src/engine/types.ts";
import { emitJson } from "../../src/surface/emitters/json.ts";
import { emitText } from "../../src/surface/emitters/text/index.ts";
import { composeFrame, textRow } from "../../src/surface/layout-engine.ts";
import { composeSearchSurface, composeUserProfile } from "../../src/surface/renderers/search.ts";
import { searchResultFixture } from "../helpers/search-result.ts";

function cue(memoryId: string, text: string) {
  return {
    memoryId,
    nodeName: "Atlas",
    infoClass: "knowledge" as const,
    hop: 1,
    activation: 0.5,
    cue: text,
    previewComplete: false,
    path: [],
  };
}

test("search JSON and text use the same ordered memory IDs and selected density", () => {
  const statement = "Retain the first fact. ".repeat(30) + "Exclude this compact preview ending.";
  const context: MemoryContext = {
    results: [searchResultFixture("primary", statement)],
    relations: [],
    associativeCues: [cue("primary", "duplicate"), cue("cue", "Inspect the runbook.")],
    tesserae: [
      { id: "bookmark", path: "runbook.md", label: "Runbook", score: 3, fileSimhash: "internal" },
    ],
  };
  const frame = composeSearchSurface(context, {}, { maxCharacters: 260, adaptiveDowngrade: true });
  const json = emitJson(frame);
  const text = emitText(frame);
  assert.deepEqual(
    json.flatMap((row) => (row.source?.kind === "memory" ? [row.source.memoryId] : [])),
    ["primary", "cue"],
  );
  assert.deepEqual(
    [...text.matchAll(/`([^`]+)`/gu)].map((match) => match[1]),
    ["primary", "cue"],
  );
  assert.equal(json[0]?.kind, "search_candidate");
  if (json[0]?.kind !== "search_candidate") assert.fail("missing candidate");
  assert.equal(json[0].density, "compact");
  assert.ok(text.includes(json[0].preview));
  assert.doesNotMatch(text, /compact preview ending|duplicate/u);
  assert.doesNotMatch(JSON.stringify(json), /combinedScore|activation|fileSimhash|internal/u);
  assert.deepEqual(
    frame.omitted.map((row) => (row.source?.kind === "memory" ? row.source.memoryId : row.kind)),
    ["primary"],
  );
  assert.ok(text.length <= 260);
});

test("a cue can represent a memory whose candidate row did not fit", () => {
  const frame = composeSearchSurface(
    {
      results: [searchResultFixture("memory", "Oversized preview ".repeat(30))],
      relations: [],
      associativeCues: [cue("memory", "Inspect the runbook.")],
    },
    {},
    { maxCharacters: 110 },
  );
  assert.deepEqual(
    frame.rows.map(({ row }) => row.kind),
    ["associative_cue"],
  );
  assert.deepEqual(
    frame.omitted.map(({ kind }) => kind),
    ["search_candidate"],
  );
  assert.match(emitText(frame), /omitted=1$/u);
});

test("layout gives primary rows priority and reserves 18 percent for cues at the threshold", () => {
  const primary = textRow("material", "p".repeat(492), "primary");
  const neighbor = textRow("material", "n".repeat(100), "neighbor");
  const associative = textRow("material", "c".repeat(95), "cue");
  const frame = composeFrame([neighbor, primary, associative], { maxCharacters: 600 });
  assert.deepEqual(
    frame.rows.map(({ row }) => row.tier),
    ["primary", "cue"],
  );
  assert.deepEqual(
    frame.omitted.map((row) => row.tier),
    ["neighbor"],
  );
  assert.equal(frame.omissionNotice, "omitted=1");
  assert.equal(emitText(frame).length, 598);

  const aboveReserve = textRow("material", "p".repeat(493), "primary");
  const above = composeFrame([aboveReserve, associative], { maxCharacters: 600 });
  assert.deepEqual(
    above.rows.map(({ row }) => row.tier),
    ["cue"],
  );
  const belowThreshold = composeFrame([aboveReserve, associative], { maxCharacters: 599 });
  assert.deepEqual(
    belowThreshold.rows.map(({ row }) => row.tier),
    ["primary", "cue"],
  );
});

test("profile receipts reflect admitted rows and omissions after atomic packing", () => {
  const entries: UserProfileEntry[] = [
    {
      memoryId: "preference",
      memoryType: "preference",
      statement: "Prefer morning standups.",
      evidenceIds: ["e1"],
    },
    {
      memoryId: "constraint",
      memoryType: "constraint",
      statement: "Keep the legacy syntax. ".repeat(30),
      evidenceIds: ["e2"],
    },
  ];
  const frame = composeUserProfile(entries, { maxCharacters: 94, adaptiveDowngrade: false });
  const text = emitText(frame);
  assert.match(text, /Preferences\n- Prefer morning standups\.\n {2}memory=preference/u);
  assert.doesNotMatch(text, /Constraints|legacy|e2/u);
  assert.match(text, new RegExp(`${frame.omissionNotice}$`, "u"));
  assert.deepEqual(
    frame.included.map(({ source, disclosure }) => [source, disclosure]),
    [[{ kind: "memory", memoryId: "preference" }, "preview"]],
  );
  assert.strictEqual(frame.included, frame.included);
  assert.deepEqual(
    frame.omitted.flatMap((row) => (row.kind === "user_profile" ? [row.payload.memoryId] : [])),
    ["constraint"],
  );
  assert.equal(emitJson(frame).filter((row) => row.kind === "user_profile").length, 1);
  entries[0]!.evidenceIds.push("after snapshot");
  assert.doesNotMatch(JSON.stringify(emitJson(frame)), /after snapshot/u);
  assert.ok(Object.isFrozen(frame.rows[1]?.row.payload));
  assert.ok(text.length <= 94);
});

test("length admission preserves reserved neighbor rows before unreserved primaries", () => {
  const results = [
    searchResultFixture("head", "The first ranked result."),
    {
      ...searchResultFixture("reserved", "The cross-session bridge."),
      neighborhood: "graph" as const,
    },
    searchResultFixture("remainder", "Short outside result."),
  ];
  const ranks = new Map(results.map(({ memory }, i) => [memory.id, i]));
  const scores = new Map([
    ["head", 1],
    ["reserved", 1],
    ["remainder", 30],
  ]);
  const frame = composeSearchSurface(
    { results, relations: [] },
    {},
    {
      maxCharacters: 1000,
      maxMemoryRows: 2,
      searchDensity: { exponent: 0.75, scores, protectedPrefix: 2 },
    },
    ranks,
  );
  assert.deepEqual(
    emitJson(frame).flatMap((row) => (row.kind === "search_candidate" ? [row.id] : [])),
    ["head", "reserved"],
  );
});
