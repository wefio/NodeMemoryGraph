import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { MemoryEngine } from "../../src/engine/engine.ts";
import { openMemoryBackend } from "../../src/backends/open.ts";
import type { AssociativeCueItem } from "../../src/engine/types.ts";
import { portableRecallGraph } from "../../src/host/http/portable-recall.ts";
import { fitExplicitSearchPage } from "../../src/surface/explicit-search-page.ts";
import { renderSearchHeaders } from "../../src/surface/search-tool.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";
import { searchResultFixture } from "../helpers/search-result.ts";

const SYMPTOM = "Gateway ingress drops intermittent keepalive sockets under burst traffic";
const FIX = "Disable endpoint antivirus TLS deep packet inspection to prevent resets";

async function openEngine(t: TestContext, name: string) {
  const dir = mkdtempSync(join(tmpdir(), `nmg-cf-${name}-`));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(dir, "mem.sqlite"),
    namespace: name,
  });
  t.after(async () => {
    await backend.close();
    removeTempDirectory(dir);
  });
  return new MemoryEngine(backend);
}

async function cueIds(engine: MemoryEngine): Promise<string[]> {
  const context = await engine.search("keepalive sockets", { limit: 5 });
  return (context.associativeCues ?? []).map((cue) => cue.memoryId);
}

test("co-read sessions surface a zero-overlap fix as an assoc cue only after repetition", async (t) => {
  const engine = await openEngine(t, "warm");
  const symptom = await engine.remember({ statement: SYMPTOM, nodeName: "Ingress" });
  const fix = await engine.remember({ statement: FIX, nodeName: "Endpoint security" });
  assert.deepEqual(await cueIds(engine), []);
  await engine.recordUsage([symptom.memory.id, fix.memory.id], "sess-1");
  assert.deepEqual(await cueIds(engine), [], "one session is not enough");
  await engine.recordUsage([symptom.memory.id, fix.memory.id], "sess-2");
  const context = await engine.search("keepalive sockets", { limit: 5 });
  assert.deepEqual(
    (context.associativeCues ?? []).map((cue) => cue.memoryId),
    [fix.memory.id],
  );
  assert.equal(
    context.results.some((item) => item.memory.id === fix.memory.id),
    false,
  );
});

test("spamming reads in one session never creates a cue", async (t) => {
  const engine = await openEngine(t, "spam");
  const symptom = await engine.remember({ statement: SYMPTOM });
  const fix = await engine.remember({ statement: FIX });
  for (let i = 0; i < 10; i += 1) {
    await engine.recordUsage([symptom.memory.id, fix.memory.id], "only-session");
  }
  assert.deepEqual(await cueIds(engine), []);
});

test("includeAssociativeCues false disables the supplement", async (t) => {
  const engine = await openEngine(t, "optout");
  const symptom = await engine.remember({ statement: SYMPTOM });
  const fix = await engine.remember({ statement: FIX });
  for (const session of ["a", "b", "c"]) {
    await engine.recordUsage([symptom.memory.id, fix.memory.id], session);
  }
  const context = await engine.search("keepalive sockets", {
    limit: 5,
    includeAssociativeCues: false,
  });
  assert.equal(context.associativeCues, undefined);
});

test("a superseded popular fix is suppressed immediately", async (t) => {
  const engine = await openEngine(t, "supersede");
  const symptom = await engine.remember({ statement: SYMPTOM, nodeName: "Ingress" });
  const oldFix = await engine.remember({ statement: FIX, nodeName: "Endpoint security" });
  for (const session of ["a", "b", "c", "d"]) {
    await engine.recordUsage([symptom.memory.id, oldFix.memory.id], session);
  }
  assert.deepEqual(await cueIds(engine), [oldFix.memory.id]);
  const newFix = await engine.remember({
    statement: "Pin the gateway TLS keepalive timeout to 90 seconds instead",
    nodeName: "Gateway tuning",
  });
  await engine.linkMemories({
    sourceMemoryId: newFix.memory.id,
    targetMemoryId: oldFix.memory.id,
    type: "supersedes",
  });
  assert.equal((await cueIds(engine)).includes(oldFix.memory.id), false);
});

function cueFixture(id: string): AssociativeCueItem {
  return {
    memoryId: id,
    nodeName: "Cue node",
    infoClass: "experience",
    hop: 1,
    activation: 0.6,
    cue: "Root cause lives in the antivirus certificate store.",
    previewComplete: true,
    path: [],
  };
}

test("page quota keeps a cue next to direct hits and drops tail neighbors first", () => {
  const direct = searchResultFixture("direct", "Gateway ERR_502 on auth ingress");
  const tail = Array.from({ length: 12 }, (_, index) => ({
    ...searchResultFixture(`tail-${index}`, `Neighbor turn ${index} ${"filler ".repeat(30)}`),
    neighborhood: "source_group" as const,
  }));
  const request = { query: "ERR_502", limit: 20, persistTrace: false };
  const context = {
    results: [direct, ...tail],
    relations: [],
    associativeCues: [cueFixture("cue-1"), cueFixture(direct.memory.id)],
  };
  const fitted = fitExplicitSearchPage(context, request, { maxCharacters: 1_200 });
  assert.equal(fitted.results[0], direct);
  assert.deepEqual(
    fitted.associativeCues?.map((cue) => cue.memoryId),
    ["cue-1"],
    "cue survives and never duplicates a primary hit",
  );
  assert.ok(renderSearchHeaders(fitted).includes(direct.memory.statement));
  assert.ok(fitted.results.length < context.results.length);
});

async function warm(engine: MemoryEngine, ids: string[], sessions: string[]) {
  for (const session of sessions) await engine.recordUsage(ids, session);
}

test("a pair warmed in one scope never surfaces in another scope", async (t) => {
  const engine = await openEngine(t, "scope");
  const symptom = await engine.remember({ statement: SYMPTOM, scope: { svc: "billing" } });
  const fix = await engine.remember({ statement: FIX, scope: { svc: "billing" } });
  await warm(engine, [symptom.memory.id, fix.memory.id], ["a", "b", "c"]);
  const billing = await engine.search("keepalive sockets", { scope: { svc: "billing" } });
  assert.deepEqual(
    (billing.associativeCues ?? []).map((cue) => cue.memoryId),
    [fix.memory.id],
  );
  const auth = await engine.search("keepalive sockets", { scope: { svc: "auth" } });
  assert.equal(auth.associativeCues, undefined);
});

test("tier three keeps one cue per node and balances root cause with action", async (t) => {
  const engine = await openEngine(t, "slots");
  const symptom = await engine.remember({ statement: SYMPTOM, nodeName: "Ingress" });
  const noteA = await engine.remember({
    statement: "Antivirus certificate store drifted after the last agent upgrade",
    nodeName: "Alpha Notes",
  });
  const noteB = await engine.remember({
    statement: "Endpoint agent rewrites trust anchors during nightly refresh",
    nodeName: "Alpha Notes",
  });
  const runbook = await engine.remember({
    statement: "Rotate the trust bundle then restart the listener pool",
    nodeName: "TLS Runbook",
    memoryType: "strategy",
  });
  const ids = [symptom.memory.id, noteA.memory.id, noteB.memory.id, runbook.memory.id];
  await warm(engine, ids, ["a", "b", "c"]);
  const context = await engine.search("keepalive sockets", { limit: 5 });
  const cues = context.associativeCues ?? [];
  assert.ok(cues.length <= 2);
  assert.equal(cues.filter((cue) => cue.nodeName === "Alpha Notes").length, 1);
  assert.ok(cues.some((cue) => cue.memoryId === runbook.memory.id));
  const primary = new Set(context.results.map((item) => item.memory.id));
  assert.equal(
    cues.some((cue) => primary.has(cue.memoryId)),
    false,
    "cues never repeat a primary or neighbor result",
  );
});

test("the active graph authorizes every disclosed assoc cue", async (t) => {
  const engine = await openEngine(t, "graph");
  const symptom = await engine.remember({ statement: SYMPTOM });
  const fix = await engine.remember({ statement: FIX });
  await warm(engine, [symptom.memory.id, fix.memory.id], ["a", "b", "c"]);
  const context = await engine.search("keepalive sockets", { limit: 5 });
  const recalled = portableRecallGraph(
    context,
    { query: "keepalive sockets", sessionId: "s-verify", limit: 5 },
    5,
  );
  assert.ok(recalled.activeGraph.memoryIds.includes(fix.memory.id));
});

test("tight pages keep every direct hit ahead of tail neighbors", () => {
  const first = searchResultFixture("d1", "Gateway ERR_502 first");
  const second = searchResultFixture("d2", "Gateway ERR_502 second");
  const neighbor = {
    ...searchResultFixture("n1", `Neighbor ${"filler ".repeat(40)}`),
    neighborhood: "source_group" as const,
  };
  const request = { query: "ERR_502", limit: 3, persistTrace: false };
  const fitted = fitExplicitSearchPage(
    { results: [first, neighbor, second], relations: [] },
    request,
    { maxCharacters: 700 },
  );
  assert.ok(fitted.results.includes(second));
  assert.ok(renderSearchHeaders(fitted).length <= 700);
});
