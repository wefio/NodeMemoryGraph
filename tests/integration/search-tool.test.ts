import assert from "node:assert/strict";
import test from "node:test";
import type { NmgMethod } from "../../src/host/daemon/protocol.ts";
import type { MemoryContext } from "../../src/engine/types.ts";
import { fitExplicitSearchPage } from "../../src/surface/explicit-search-page.ts";
import { createSearchTool, renderSearchHeaders } from "../../src/surface/search-tool.ts";
import { searchResultFixture } from "../helpers/search-result.ts";

test("explicit search fits primary hits before cues and renders a cue-only page", () => {
  const main = searchResultFixture("primary", "Gateway ERR_502 on auth ingress");
  const cue = {
    memoryId: "associative-cue",
    nodeName: "Kernel",
    infoClass: "knowledge" as const,
    hop: 1,
    activation: 0.6,
    cue: "Raise kernel backlog cap to 4096.",
    previewComplete: true,
    path: [],
  };
  const primary: MemoryContext = { results: [main], relations: [] };
  const request = { query: "ERR_502", limit: 1, persistTrace: false };
  const budget = { maxCharacters: 380 };
  assert.deepEqual(fitExplicitSearchPage(primary, request, budget).results, [main]);
  const fitted = fitExplicitSearchPage({ ...primary, associativeCues: [cue] }, request, budget);
  assert.deepEqual(fitted.results, [main]);
  assert.equal(fitted.associativeCues?.length, 0);
  assert.ok(renderSearchHeaders(fitted).length <= budget.maxCharacters);

  const cueOnly = fitExplicitSearchPage(
    { ...primary, results: [], associativeCues: [cue] },
    request,
    {
      maxCharacters: 430,
    },
  );
  assert.match(renderSearchHeaders(cueOnly), /\[assoc:knowledge\].*Raise kernel backlog/u);
});

test("explicit search sends the bound request and formats a folded provider degradation without network", async () => {
  const requests: Array<{ method: NmgMethod; params: Record<string, unknown>; cli?: string[] }> =
    [];
  const context: MemoryContext = {
    results: [searchResultFixture("already-read", "Fixture SQLite notes")],
    relations: [],
    retrieval: { mode: "lexical", degraded: true, reason: "embedding_http_429" },
  };
  const output = await createSearchTool(true).execute(
    {
      query: "Fixture SQLite",
      scope: { project: "test" },
      maxTier: 0,
      eventTimeFrom: "2026-08-20",
      recallCue: "SQLite",
      recallRevision: 2,
      recallSource: { prompt: "spoofed observation", generation: 1, turn: 1 },
      sessionId: "spoofed-session",
      projectDir: "spoofed-project",
      autoRecall: true,
      autoRecallBudgetMs: 1,
    },
    {
      sessionId: "native-session",
      requester: "agent:fixture",
      memory: { projectDir: "C:/native-project", search: { beginDisclosureTurn: true } },
      async invoke(method, params, cli) {
        requests.push({ method, params, cli });
        return method === "search"
          ? context
          : { freshMemoryIds: [], foldedMemoryIds: ["already-read"] };
      },
    },
  );
  assert.deepEqual(
    requests.map(({ method }) => method),
    ["search", "sessionActiveGraph"],
  );
  assert.deepEqual(requests[0]?.params, {
    query: "Fixture SQLite",
    scope: { project: "test" },
    maxTier: 0,
    eventTimeFrom: "2026-08-20",
    recallCue: "SQLite",
    recallRevision: 2,
    sessionId: "native-session",
    projectDir: "C:/native-project",
  });
  assert.deepEqual(requests[0]?.cli, [
    "search",
    "Fixture SQLite",
    "--session-id",
    "native-session",
    "--json",
    "--project-dir",
    "C:/native-project",
    "--max-tier",
    "0",
    "--from",
    "2026-08-20",
    "--scope",
    "project=test",
  ]);
  assert.equal(requests[1]?.params.action, "disclose");
  assert.equal(requests[1]?.params.disclosure, "header");
  assert.match(output.text, /degraded retrieval: mode=lexical; reason=embedding_http_429/u);
  assert.match(output.text, /memory=already-read; already_in_context=true/u);
  assert.doesNotMatch(output.text, /Fixture SQLite notes|No NMG match/u);
});

test("search schema and RPC use the same endpoint selection", async () => {
  const tool = createSearchTool(false, ["query", "sessionId", "nodeName"]);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ["query", "nodeName"]);
  const output = await tool.execute(
    { query: "missing", nodeName: "fixture", eventTimeFrom: "2026-08-20" },
    {
      sessionId: "bound",
      requester: "agent:fixture",
      memory: { projectDir: "C:/local", search: { defaultTier: 3, beginDisclosureTurn: true } },
      async invoke(method, params) {
        assert.equal(method, "search");
        assert.deepEqual(params, { query: "missing", nodeName: "fixture", sessionId: "bound" });
        return { results: [], relations: [] };
      },
    },
  );
  assert.equal(output.text, "No NMG match.");
});

test("the shared search tool follows a preview key without probing or reranking", async () => {
  const searchTool = createSearchTool(true, [
    "query",
    "activeGraphId",
    "sessionId",
    "persistTrace",
    "activeGraphBudget",
  ]);
  assert.ok(searchTool.inputSchema.properties.activeGraphId);
  const response = await searchTool.execute(
    { query: "ref:abcd|SQLite", activeGraphId: "12345678" },
    {
      sessionId: "bound",
      requester: "agent:fixture",
      memory: {
        search: {
          beginDisclosureTurn: true,
          allocate: async () => {
            assert.fail("explicit neighborhood should not run a probe");
          },
          rank: async () => {
            assert.fail("explicit neighborhood should keep source order");
          },
        },
      },
      async invoke(method, params, cli) {
        assert.equal(method, "search");
        assert.deepEqual(params, {
          query: "ref:abcd|SQLite",
          activeGraphId: "12345678",
          sessionId: "bound",
        });
        assert.ok(cli?.includes("--active-graph-id"));
        return { results: [], relations: [], neighborhoodAnchorId: "anchor" };
      },
    },
  );
  assert.equal(response.text, "No readable neighbors for this memory.");
});
