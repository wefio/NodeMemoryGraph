import { fitExplicitSearchPage } from "../../src/surface/explicit-search-page.ts";
import {
  findBestMatchSpan,
  focusedPreview,
  formatQueryHeader,
  sliceFocusedPreview,
} from "../../src/surface/search-preview.ts";
import assert from "node:assert/strict";
import test from "node:test";
import type { MemoryContext, UserProfileEntry } from "../../src/engine/types.ts";
import { emitJson } from "../../src/surface/emitters/json.ts";
import { emitText } from "../../src/surface/emitters/text/index.ts";
import { composeFrame, textRow } from "../../src/surface/layout-engine.ts";
import { sortResultsBySessionRelevance } from "../../src/engine/operators/page-stitch-operators.ts";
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
      query: "how does tsserver work",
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
  const redactedFrame = composeSearchSurface({ ...page, results: [withdrawn] });
  const redactedJson = emitJson(redactedFrame).find((r) => r.kind === "search_candidate");
  assert.ok(redactedJson);
  assert.doesNotMatch(redactedJson.preview, /tsserver/);
  assert.match(emitText(redactedFrame), /^query=tsserver\n- `entry` \[forget\]/u);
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

test("sliceFocusedPreview prefers dense multi-term spans, aligns ASCII word edges, and reports offsets", () => {
  const text =
    "Initial workspace overview at the start of this long technical specification document. " +
    "Filler padding segment without relevant details. ".repeat(5) +
    "The lsp note states tsserver handles loaded files and pyright scans workspace roots. " +
    "Additional closing notes about configuration caching.";
  const span = findBestMatchSpan(text, "tsserver workspace", 90);
  assert.ok(span);
  const slice = sliceFocusedPreview(text, 90, "tsserver workspace");
  assert.match(slice.text, /^….*tsserver.*workspace.*…$/u);
  const points = Array.from(text);
  assert.ok(
    !(
      /[A-Za-z0-9_]/u.test(points[slice.startOffset - 1] ?? "") &&
      /[A-Za-z0-9_]/u.test(points[slice.startOffset] ?? "")
    ),
  );
  assert.ok(
    !(
      /[A-Za-z0-9_]/u.test(points[slice.endOffset - 1] ?? "") &&
      /[A-Za-z0-9_]/u.test(points[slice.endOffset] ?? "")
    ),
  );
  assert.ok(slice.truncatedStart);
  assert.ok(slice.truncatedEnd);
  assert.equal(slice.bodyLength, slice.text.length);
  assert.ok(slice.startOffset > 200 && slice.endOffset > slice.startOffset);

  assert.equal(formatQueryHeader("  multi\n  line   query  "), "query=multi line query");
  assert.equal(formatQueryHeader("a".repeat(150)).length, "query=".length + 120);
  assert.equal(formatQueryHeader("   "), "");
});

test("context mode searchBodyOnly ignores envelopes, chrome, labels, and omitted notices", () => {
  const frame = composeFrame(
    [
      textRow("material", "query=tsserver", "chrome"),
      textRow("guidance", "header instructions", "chrome"),
      {
        kind: "search_candidate",
        purpose: "material",
        tier: "primary",
        source: { kind: "memory", memoryId: "m1" },
        requiredLabels: ["[candidate preview; not exact evidence]"],
        preview: true,
        payload: {
          id: "m1",
          node: "N",
          type: "fact",
          open: false,
          external: false,
          forgotten: false,
          preview: "a".repeat(50),
          eventTime: null,
          expiresAt: null,
          chains: [],
        },
      },
      {
        kind: "search_candidate",
        purpose: "material",
        tier: "primary",
        source: { kind: "memory", memoryId: "m2" },
        requiredLabels: ["[candidate preview; not exact evidence]"],
        preview: true,
        payload: {
          id: "m2",
          node: "N",
          type: "fact",
          open: false,
          external: false,
          forgotten: false,
          preview: "b".repeat(50),
          eventTime: null,
          expiresAt: null,
          chains: [],
        },
      },
      {
        kind: "search_candidate",
        purpose: "material",
        tier: "primary",
        source: { kind: "memory", memoryId: "m3" },
        requiredLabels: ["[candidate preview; not exact evidence]"],
        preview: true,
        payload: {
          id: "m3",
          node: "N",
          type: "fact",
          open: false,
          external: false,
          forgotten: false,
          preview: "c".repeat(50),
          eventTime: null,
          expiresAt: null,
          chains: [],
        },
      },
    ],
    { format: "context", maxCharacters: 100, searchBodyOnly: true },
  );
  const candidates = emitJson(frame).filter((r) => r.kind === "search_candidate");
  assert.deepEqual(
    candidates.map((c) => c.id),
    ["m1", "m2"],
  );
  assert.equal(frame.omissionNotice, "omitted=1");
  const text = emitText(frame);
  assert.match(text, /<nmg_material>\nquery=tsserver\n/u);
  assert.match(text, /omitted=1$/u);
});

test("orderSearchDensity charges bodyLength rather than ID/wrapper length under searchBodyOnly", () => {
  const longId = "long-id-" + "x".repeat(120);
  const shortId = "short-id";
  const r1 = searchResultFixture(longId, "x".repeat(20));
  const r2 = searchResultFixture(shortId, "y".repeat(20));
  const scores = new Map([
    [longId, 1.0],
    [shortId, 0.99],
  ]);
  // Without searchBodyOnly, longId's 128-char ID inflates renderedText.length and drops it below shortId.
  const withWrappers = composeSearchSurface(
    { results: [r1, r2], relations: [] },
    {},
    { maxCharacters: 200, maxMemoryRows: 1, searchDensity: { exponent: 2, scores } },
  );
  assert.equal(emitJson(withWrappers).find((r) => r.kind === "search_candidate")?.id, shortId);
  // With searchBodyOnly, both bodies are 20 chars, so higher-scoring longId wins.
  const bodyOnly = composeSearchSurface(
    { results: [r1, r2], relations: [] },
    {},
    {
      maxCharacters: 20,
      maxMemoryRows: 1,
      searchBodyOnly: true,
      searchDensity: { exponent: 2, scores },
    },
  );
  assert.equal(emitJson(bodyOnly).find((r) => r.kind === "search_candidate")?.id, longId);
});

test("sortResultsBySessionRelevance orders sessions by relevance and turns chronologically", () => {
  const mk = (id: string, sessionId: string | null, eventTime: string) => {
    const base = searchResultFixture(id, `statement ${id}`);
    return {
      ...base,
      memory: { ...base.memory, sourceSessionId: sessionId, eventTime },
    };
  };
  const bLate = mk("b2", "sess-b", "2026-08-21T12:00:00.000Z");
  const aLate = mk("a2", "sess-a", "2026-08-20T15:00:00.000Z");
  const bEarly = mk("b1", "sess-b", "2026-08-21T09:00:00.000Z");
  const aEarly = mk("a1", "sess-a", "2026-08-20T09:00:00.000Z");
  assert.deepEqual(
    sortResultsBySessionRelevance([bLate, aLate, bEarly, aEarly]).map((r) => r.memory.id),
    ["b1", "b2", "a1", "a2"],
  );
  // Single-session inputs bypass session regrouping and preserve relevance order.
  assert.deepEqual(
    sortResultsBySessionRelevance([bLate, bEarly]).map((r) => r.memory.id),
    ["b2", "b1"],
  );
});

test("groupBySession with selectionRanks admits by relevance, groups by session, and renders non-user actors", () => {
  const mk = (
    id: string,
    sessionId: string,
    eventTime: string,
    actor: "user" | "assistant" = "user",
  ) => {
    const base = searchResultFixture(id, `msg-${id} ` + "k".repeat(20));
    return {
      ...base,
      memory: { ...base.memory, sourceSessionId: sessionId, eventTime, sourceActor: actor },
    };
  };
  // Relevance order: b2 (0), a1 (1), b1 (2), a0 (3).
  const b2 = mk("b2", "sess-b", "2026-08-21T12:00:00.000Z", "assistant");
  const a1 = mk("a1", "sess-a", "2026-08-20T15:00:00.000Z", "user");
  const b1 = mk("b1", "sess-b", "2026-08-21T09:00:00.000Z", "user");
  const a0 = mk("a0", "sess-a", "2026-08-20T09:00:00.000Z", "user");
  const byRelevance = [b2, a1, b1, a0];
  const selectionRanks = new Map(byRelevance.map((r, i) => [r.memory.id, i]));
  const ordered = sortResultsBySessionRelevance(byRelevance);
  // Each body is 27 chars; budget=85 under searchBodyOnly admits top 3 by relevance (b2, a1, b1), dropping a0.
  const frame = composeSearchSurface(
    { results: ordered, relations: [] },
    { groupBySession: true },
    { maxCharacters: 85, searchBodyOnly: true },
    selectionRanks,
  );
  const json = emitJson(frame).filter((r) => r.kind === "search_candidate");
  assert.deepEqual(
    json.map((r) => r.id),
    ["b1", "b2", "a1"],
  );
  assert.equal(json.find((r) => r.id === "b2")?.actor, "assistant");
  assert.equal(json.find((r) => r.id === "b1")?.actor, undefined);
  const text = emitText(frame);
  assert.match(
    text,
    /Session sess-b:\n- `b1`[^\n]*\n- \[assistant\] `b2`[^\n]*\nSession sess-a:\n- `a1`/u,
  );
});

test("completeShortestGaps spends leftover budget on the smallest truncated preview gaps first", () => {
  const longA = searchResultFixture("long-a", "Alpha " + "x".repeat(90));
  const shortB = searchResultFixture("short-b", "Beta " + "y".repeat(25));
  const midC = searchResultFixture("mid-c", "Gamma " + "z".repeat(45));
  // With previewCodePoints=20 under searchBodyOnly, all three are truncated to 20 code points (60 chars total).
  const baseFrame = composeSearchSurface(
    { results: [longA, shortB, midC], relations: [] },
    {},
    { maxCharacters: 95, previewCodePoints: 20, searchBodyOnly: true },
  );
  const baseBodies = emitJson(baseFrame)
    .filter((r) => r.kind === "search_candidate")
    .map((r) => ({ id: r.id, preview: r.preview }));
  assert.equal(baseBodies.length, 3);
  assert.ok(
    baseBodies.every(
      (r) => r.preview !== longA.memory.statement && r.preview !== shortB.memory.statement,
    ),
  );

  // Enabling completeShortestGaps upgrades short-b (gap ~10) first within remaining=35, leaving long-a truncated.
  const completedFrame = composeSearchSurface(
    { results: [longA, shortB, midC], relations: [] },
    {},
    { maxCharacters: 95, previewCodePoints: 20, searchBodyOnly: true, completeShortestGaps: true },
  );
  const completed = emitJson(completedFrame).filter((r) => r.kind === "search_candidate");
  assert.deepEqual(
    completed.map((r) => r.id),
    ["long-a", "short-b", "mid-c"],
  );
  assert.equal(completed[1]!.preview, shortB.memory.statement);
  assert.notEqual(completed[0]!.preview, longA.memory.statement);
  const totalBodyLen = completed.reduce((sum, r) => sum + Array.from(r.preview).length, 0);
  assert.ok(totalBodyLen <= 95, `expected body length <= 95, got ${totalBodyLen}`);
});

test("sliceFocusedPreview shows distant multi-term hits within the automatic-recall budget", () => {
  const text =
    "Module layoutEngine handles frame packing and admission priorities cleanly. " +
    "Filler context describing unrelated setup steps and cache configuration. ".repeat(6) +
    "Final note: shortestGap fills leftover character budget without dropping rows.";
  const prefix = focusedPreview(text, 160);
  const slice = sliceFocusedPreview(text, 160, "layoutEngine shortestGap");
  assert.ok(slice.text.includes("layoutEngine"), `missing start hit: ${slice.text}`);
  assert.ok(slice.text.includes("shortestGap"), `missing end hit: ${slice.text}`);
  assert.ok(slice.text.includes("…"), `expected ellipsis separator: ${slice.text}`);
  assert.ok(Array.from(slice.text).length <= 160);
  assert.ok(slice.text.length <= prefix.length);
});

test("sliceFocusedPreview merges overlapping or near-adjacent multi-term windows into one span", () => {
  const text =
    "Intro filler segment without matching tokens. ".repeat(4) +
    "Alpha token appears here and beta token sits right nearby in the same paragraph. " +
    "Trailing filler segment without matching tokens. ".repeat(4);
  const slice = sliceFocusedPreview(text, 120, "alpha beta");
  assert.ok(slice.text.includes("Alpha") && slice.text.includes("beta"));
  const inner = slice.text.replace(/^…|…$/gu, "");
  assert.ok(!inner.includes("…"), `expected merged continuous span, got: ${slice.text}`);
  assert.ok(Array.from(slice.text).length <= 120);
});

test("sliceFocusedPreview leaves single-region prefix matches unchanged", () => {
  const text =
    "Both layoutEngine and shortestGap appear right at the beginning of this long record. " +
    "Filler padding segment without relevant details. ".repeat(6);
  const prefix = focusedPreview(text, 160);
  const slice = sliceFocusedPreview(text, 160, "layoutEngine shortestGap");
  assert.equal(slice.text, prefix);
});

test("search surface renders (#N) writeSequence for untimed memories and omits it when eventTime exists", () => {
  const untimed = searchResultFixture("m-seq", "Dialogue line without timestamp");
  untimed.memory.eventTime = null;
  untimed.evidence.writeSequence = 142;

  const timed = searchResultFixture("m-time", "Dated event statement");
  timed.memory.eventTime = "2026-08-01T12:00:00Z";
  timed.evidence.writeSequence = 143;

  const frame = composeSearchSurface({ results: [untimed, timed], relations: [] });
  const text = emitText(frame);
  assert.match(text, /`m-seq` \(#142\) Dialogue line without timestamp/u);
  assert.doesNotMatch(text, /`m-seq`.*time=/u);
  assert.match(text, /`m-time` Dated event statement/u);
  assert.match(text, /time=2026-08-01T12:00Z/u);
  assert.doesNotMatch(text, /#143/u);

  const jsonRows = emitJson(frame).filter((row) => row.kind === "search_candidate");
  assert.equal(jsonRows[0]?.writeSequence, 142);
  assert.equal(jsonRows[1]?.writeSequence, 143);
});
