import { fitExplicitSearchPage } from "../../src/surface/explicit-search-page.ts";
import { previewMatches, focusedPreview } from "../../src/surface/search-preview.ts";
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

test("search body budget keeps long matches through compact admission without charging IDs or notices", () => {
  const statement =
    "unrelated lead ".repeat(50) + "TsServer loaded project " + "trailing details ".repeat(50);
  const results = ["first", "second", "third"].map((id) => searchResultFixture(id, statement));
  const frame = composeSearchSurface(
    { results, relations: [] },
    {},
    {
      maxCharacters: 216,
      previewCodePoints: 120,
      adaptiveDowngrade: true,
      previewMatches: previewMatches("how does tsserver work", results),
      searchBodyOnly: true,
    },
  );
  const rows = emitJson(frame).filter((r) => r.kind === "search_candidate");
  assert.deepEqual(
    rows.map((r) => r.id),
    ["first", "second"],
  );
  assert.deepEqual(
    rows.map((r) => r.density),
    ["full", "compact"],
  );
  assert.ok(rows.reduce((n, r) => n + r.preview.length, 0) <= 216);
  for (const row of rows) {
    assert.match(row.preview, /TsServer/);
    assert.ok(emitText(frame).includes(row.preview));
  }
  assert.ok(emitText(frame).length > 216);
  assert.equal(frame.omissionNotice, "omitted=1");
});

test("explicit daemon search preserves focused code-point windows and redactions through ref binding", () => {
  const text = "\u{1F30D}".repeat(150) + "tsserver " + "end ".repeat(45);
  const row = searchResultFixture("entry", text);
  const query = "tsserver";
  const page = fitExplicitSearchPage(
    { results: [row], relations: [] },
    { query, persistTrace: false },
    { previewCodePoints: 48 },
  );
  assert.ok(!JSON.stringify(page.searchPage).includes(query));
  const first = emitJson(composeSearchSurface(page)).find((r) => r.kind === "search_candidate");
  assert.ok(first);
  assert.match(first.preview, /tsserver/);
  assert.equal(Buffer.from(first.preview).toString(), first.preview);
  assert.ok(Array.from(first.preview).length <= 48);
  const withdrawn = { ...row, memory: { ...row.memory, markers: [{ kind: "forget" }] } };
  assert.doesNotMatch(
    emitText(composeSearchSurface({ ...page, results: [withdrawn] })),
    /tsserver/,
  );
});

test("profile search focuses before applying the tighter 120 code point cap", () => {
  const row = searchResultFixture(
    "profile",
    "noise ".repeat(60) + "tsserver " + "tail ".repeat(50),
  );
  Object.assign(row.memory, {
    memoryType: "preference",
    scope: { profile: "user" },
    residence: "ltg",
  });
  const page = fitExplicitSearchPage(
    { results: [row], relations: [] },
    { query: "tsserver", persistTrace: false },
  );
  const first = emitJson(composeSearchSurface(page)).find((r) => r.kind === "search_candidate");
  assert.ok(first?.userProfile);
  assert.match(first.preview, /tsserver/);
  assert.ok(Array.from(first.preview).length <= 120);
});

test("focus never increases the price of a prefix or crops an already visible term", () => {
  for (const token of ["tsserver", "\u4e0a\u4e0b\u6587"]) {
    const head = "short sentence. ".repeat(20);
    for (const tail of ["", " " + "\u{1F30D}".repeat(80)]) {
      const text = head + token + tail;
      const range = [head.length, head.length + token.length] as const;
      for (const limit of [48, 96, 120, 240]) {
        const original = focusedPreview(text, limit);
        const focused = focusedPreview(text, limit, range);
        assert.ok(focused.includes(token));
        assert.equal(Buffer.from(focused).toString(), focused);
        assert.ok(Array.from(focused).length <= limit);
        assert.ok(focused.length <= original.length);
        assert.equal(focusedPreview(text, limit, [0, 5]), original);
      }
    }
  }
});
