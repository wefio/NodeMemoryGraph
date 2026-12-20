import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { SegmentedVectorSoa } from "../../../src/compute/segmented-vector-soa.ts";
import test from "node:test";
import { load } from "sqlite-vec";
import { boundary, range } from "../../helpers/boundaries.ts";
import type {
  MemoryEntityQuery,
  MemoryReadView,
  MemoryVectorDocument,
} from "../../../src/backends/backend.ts";
import { SqliteMemoryBackend } from "../../../src/backends/sqlite/sqlite-backend.ts";
import { SqliteMemoryVectors } from "../../../src/backends/sqlite/sqlite-vectors.ts";
import { saveEmbeddedDocuments } from "../../../src/backends/vector-backfill.ts";
import {
  ResidentMemoryBudget,
  UnifiedRuntimeScheduler,
} from "../../../src/compute/runtime/index.ts";
import { attachEvidenceToCandidates, createSnapshotPort } from "../../../src/engine/hydration.ts";
import { MemoryEngine } from "../../../src/engine/engine.ts";
import type { MemoryRecord } from "../../../src/engine/types.ts";

import { doc, model, namespace, semantic, setup } from "../../helpers/sqlite-vector-fixture.ts";

const query = { kind: "memory", limit: 20 } as const;

function result(backend: SqliteMemoryBackend, view: MemoryReadView, filter: MemoryEntityQuery) {
  return backend.vectorIndex.candidates(view, filter, semantic).map(({ entity, recordScore }) => ({
    id: entity.value.id,
    recordScore,
  }));
}

async function current(backend: SqliteMemoryBackend, filter: MemoryEntityQuery = query) {
  const view = await backend.openRead();
  try {
    return result(backend, view, filter);
  } finally {
    await backend.closeRead(view);
  }
}

function openInspector(path: string) {
  const db = new DatabaseSync(path, { allowExtension: true });
  load(db);
  return db;
}

function tableFor(db: DatabaseSync, indexId = model, dimensions = 2): string {
  const name = String(
    db
      .prepare("SELECT table_name FROM nmg_vec_indexes WHERE model=? AND dimensions=?")
      .get(indexId, dimensions)?.table_name,
  );
  assert.match(name, /^nmg_vec_idx_[0-9a-f]{16}$/u);
  return name;
}

function indexedIds(db: DatabaseSync) {
  return db
    .prepare(`SELECT memory_id FROM ${tableFor(db)} WHERE namespace=? ORDER BY memory_id`)
    .all(namespace)
    .map((row) => row.memory_id);
}

function bruteForce(docs: readonly MemoryVectorDocument[], vectors: readonly number[][]) {
  const grouped = new Map<string, number[]>();
  docs.forEach(({ id }, index) => {
    const vector = vectors[index]!;
    const norm = Math.hypot(...vector);
    const scores = grouped.get(id) ?? [];
    scores.push(norm ? vector[0]! / norm : 0);
    grouped.set(id, scores);
  });
  return [...grouped]
    .map(([id, scores]) => ({
      id,
      recordScore:
        0.8 * Math.max(...scores) + (0.2 * scores.reduce((a, b) => a + b, 0)) / scores.length,
    }))
    .filter(({ recordScore }) => recordScore > 0)
    .sort((a, b) => b.recordScore - a.recordScore || (a.id < b.id ? -1 : 1));
}

test("live projection isolates direct reads and copies only matching scan pages", async (t) => {
  const { backend, engine } = setup(t);
  for (let i = 0; i < 5; i++) {
    await engine.remember({
      statement: "signal " + i,
      nodeName: "one",
      scope: { group: "one" },
      markers: i ? [{ kind: "tag", attributes: { tag: "original" } }] : [],
      claims: [
        {
          text: "claim",
          polarity: null,
          predicateKey: null,
          confidence: null,
          extractMethod: "rule",
        },
      ],
    });
  }
  const view = await backend.openRead();
  try {
    const read = () =>
      backend
        .allHybridCandidates(view, { ...query, text: "signal", limit: 1 })
        .candidates.map((row) => row.entity.value);
    const records = read();
    assert.equal(records.length, 5);
    const expected = structuredClone(records);
    for (const rec of records) {
      rec.scope.group = "changed";
      rec.evidenceIds.push("extra");
      rec.relatedMemoryIds.push("extra");
      rec.claims![0]!.text = "changed";
      if (rec.markers.length) rec.markers[0]!.attributes!.tag = "changed";
      else rec.markers.push({ kind: "extra" });
    }
    assert.deepEqual(read(), expected);
    const ids = expected.slice(1).map((row) => row.id);
    const scan = (offset: number, limit: number) =>
      backend.scanIndexableMemories(view, { ...query, ids, offset, limit }).map((row) => row.value);
    const copies = t.mock.method(globalThis, "structuredClone");
    const page = scan(1, 1);
    assert.equal(copies.mock.callCount(), 1);
    for (const [offset, limit] of [
      [0, 0],
      [4, 1],
      [2, 8],
    ] as const) {
      copies.mock.resetCalls();
      const rows = scan(offset, limit);
      assert.equal(copies.mock.callCount(), rows.length);
      assert.deepEqual(rows, expected.slice(1 + offset, 1 + offset + limit));
    }
    copies.mock.restore();
    assert.deepEqual(page, [expected[2]]);
    page[0]!.scope.group = "changed";
    assert.deepEqual(scan(1, 1), [expected[2]]);
  } finally {
    await backend.closeRead(view);
  }
});

test("projected search borrows frozen records but returns independent mutable results", async (t) => {
  const { backend, engine } = setup(t);
  for (let i = 0; i < 4; i++)
    await engine.remember({ statement: "signal " + i, nodeName: "one", scope: { group: "one" } });
  const pages = t.mock.method(backend, "allHybridCandidates");
  const search = () => engine.search("signal", { limit: 1 }, semantic);
  const copies = t.mock.method(globalThis, "structuredClone");
  const first = await search();
  copies.mock.restore();
  const expected = structuredClone(first.results);
  assert.equal(first.results.length, 1);
  const rows = pages.mock.calls[0]!.result!.candidates;
  assert.equal(rows.length, 4);
  const borrowed = new Set<unknown>(rows.map((row) => row.entity.value));
  assert.equal(copies.mock.calls.filter((call) => borrowed.has(call.arguments[0])).length, 1);
  for (const {
    entity: { value },
  } of rows) {
    assert.ok(
      Object.isFrozen(value) && Object.isFrozen(value.scope) && Object.isFrozen(value.markers),
    );
  }
  const rec = first.results[0]!.memory;
  rec.statement = "changed";
  rec.scope.group = "changed";
  rec.markers.push({ kind: "extra" });
  rec.evidenceIds.push("extra");
  assert.deepEqual((await search()).results, expected);
  assert.equal(pages.mock.calls[1]!.result!.candidates[0]!.entity.value, rows[0]!.entity.value);
});

test("full projections reuse IDs while filtered BM25 and term reads agree with SQL", async (t) => {
  const { backend, engine } = setup(t);
  const rows = (
    await engine.rememberMany([
      { statement: "orchard signal 苹果", nodeName: "tree" },
      { statement: "other signal 香蕉", nodeName: "fruit" },
    ])
  ).map(({ memory }) => memory);
  backend.vectorIndex.save(
    model,
    rows.map((row) => doc(row)),
    [
      [1, 0],
      [0, 1],
    ],
  );
  const scores = t.mock.method(backend.vectorIndex, "scoresWithSoa");
  const view = await backend.openRead();
  try {
    const all = rows.map(({ id }) => id).sort();
    for (const ids of [undefined, [all[0]!], [all[1]!], [], [...all].reverse()]) {
      const q = { ...query, ids, text: "orchard 苹果" };
      const page = backend.allHybridCandidates(view, q, semantic);
      assert.deepEqual(
        page.candidates.map(({ entity }) => entity.value.id),
        ids?.slice().sort() ?? all,
      );
      for (const channel of ["bm25", "match"] as const) {
        const read = (cached: boolean) =>
          backend.allHybridCandidates(view, q, undefined, channel, {
            termPostings: true,
            ...(cached ? { vectorRead: "cached-exact" as const } : {}),
          }).candidates;
        assert.deepEqual(read(false), read(true));
      }
    }
    const calls = scores.mock.calls;
    assert.deepEqual(calls[0]!.arguments[1], all);
    assert.equal(calls.at(-1)!.arguments[1], calls[0]!.arguments[1]);
  } finally {
    await backend.closeRead(view);
  }
});

test("cached snapshot rehydrates isolated records and respects filters and old views", async (t) => {
  const { backend, engine } = setup(t);
  const a = (
    await engine.remember({ statement: "first signal", nodeName: "one", scope: { group: "one" } })
  ).memory;
  const view = await backend.openRead();
  const hit: string[] = [];
  const trace = Object.assign(() => {}, { count: (name: string) => hit.push(name) });
  const read = (v: MemoryReadView, scope?: { group: string }) => {
    const q = { ...query, text: "signal", scope };
    const page = backend.allHybridCandidates(v, q, undefined, "hybrid", {
      vectorRead: "cached-exact",
      trace,
    });
    assert.deepEqual(page, backend.allHybridCandidates(v, q));
    return page.candidates;
  };
  const record = read(view)[0]!.entity.value;
  record.statement = "modified outside the backend";
  record.evidenceIds.push("extra");
  record.relatedMemoryIds.push("extra");
  Object.assign(record.scope, { group: "external" });
  assert.equal(read(view)[0]!.entity.value.statement, a.statement);
  assert.ok(hit.includes("cachedCandidateRows"));
  assert.equal(read(view, { group: "two" }).length, 0);
  await engine.remember({ statement: "second signal", nodeName: "two", scope: { group: "two" } });
  const other = await backend.openRead();
  assert.equal(read(other).length, 2);
  assert.equal(read(view).length, 1);
  await backend.closeRead(other);
  await backend.closeRead(view);
  const fresh = await backend.openRead();
  assert.equal(read(fresh).length, 2);
  await backend.closeRead(fresh);
});

test("evidence keeps distinct candidate page order across the SQLite 512-ID boundary", async (t) => {
  const { backend, engine } = setup(t);
  await engine.rememberMany([
    { statement: "orchard signal", nodeName: "tree" },
    { statement: "orchard fruit", nodeName: "fruit" },
  ]);
  const results = (await engine.search("orchard")).results;
  const [low, high] = results.map((r) => r.evidence.id).sort();
  assert.ok(low && high && low !== high);
  const item = results[0]!;
  const memory = { ...item.memory, evidenceIds: [low, high, low] };
  const view = await backend.openRead();
  try {
    const port = createSnapshotPort(backend, view, new Date().toISOString());
    for (const count of [511, 512, 513]) {
      // The repeated high ID consumes only one slot. SQLite sorts inside each page.
      const prefix = [high, high, ...Array.from({ length: count - 1 }, (_, i) => "unused-" + i)];
      const [hit] = await attachEvidenceToCandidates(
        port,
        [{ ...item, memory }],
        [{ ...memory, evidenceIds: prefix }, memory],
      );
      assert.deepEqual(
        hit!.evidenceRecords.map((r) => r.id),
        count < 512 ? [low, high] : [high, low],
      );
    }
    await assert.rejects(attachEvidenceToCandidates(port, [item], []), /Broken memory references/);
  } finally {
    await backend.closeRead(view);
  }
});

test("queued hybrid queries share admission, vector and anchor scans without mixing scores", async (t) => {
  const { backend, engine } = setup(t);
  const rows = [];
  for (let i = 0; i < 20; i++)
    rows.push(
      (await engine.remember({ statement: "orchard signal " + i, nodeName: "tree" + i })).memory,
    );
  const vectors = rows.map((_, i) => Array.from({ length: 128 }, (_, j) => Math.sin(i + j * 0.7)));
  backend.vectorIndex.save(
    model,
    rows.map((row) => doc(row)),
    vectors,
  );
  const widths: Record<string, number[]> = {};
  const evaluationTrace = Object.assign(() => {}, {
    count: (key: string, n: number) => {
      (widths[key] ??= []).push(n);
    },
  });
  const search = (i: number, trace = false) =>
    engine.search(
      "orchard " + i,
      { limit: 4, evaluationTrace: trace ? evaluationTrace : undefined },
      { ...semantic, vector: vectors[i]! },
    );
  const expected: Awaited<ReturnType<typeof search>>["results"][] = [];
  for (let i = 0; i < 4; i++) expected.push((await search(i)).results);
  const opened = t.mock.method(backend, "openRead");
  const shared = t.mock.method(SegmentedVectorSoa.prototype, "scoreShared");
  const vectorsSolo = t.mock.method(SegmentedVectorSoa.prototype, "scoreIdsResolved");
  const anchorsSolo = t.mock.method(SegmentedVectorSoa.prototype, "scoreEdgesMaxResolved");
  function checkScans(tiles: readonly number[]) {
    const widths = tiles.filter((w) => w > 1);
    assert.deepEqual(
      shared.mock.calls.map(({ arguments: [lookup, columns] }) => [
        lookup.count,
        columns.length,
        columns.reduce((n, c) => n + c.queries.length, 0),
      ]),
      widths.flatMap((w) => [
        [rows.length, w, w],
        [rows.length, w, 5 * w],
      ]),
    );
    assert.equal(vectorsSolo.mock.callCount(), tiles.length - widths.length);
    assert.equal(anchorsSolo.mock.callCount(), tiles.length - widths.length);
    shared.mock.resetCalls();
    vectorsSolo.mock.resetCalls();
    anchorsSolo.mock.resetCalls();
  }
  const scans = t.mock.method(backend, "scan");
  const actual = await Promise.all(expected.map((_, i) => search(i, true)));
  checkScans([4]);
  assert.deepEqual(
    actual.map((value) => value.results),
    expected,
  );
  assert.equal(opened.mock.callCount(), 1);
  assert.deepEqual(widths.sharedVectorWidth, [4, 4, 4, 4]);
  assert.deepEqual(widths.sharedAnchorWidth, [4, 4, 4, 4]);
  const duplicates = await Promise.all(Array.from({ length: 4 }, () => search(0)));
  checkScans([4]);
  for (const kind of ["node", "history"]) {
    const pages = scans.mock.calls
      .map((call) => call.arguments[1])
      .filter((q) => q.kind === kind && q.ids);
    assert.equal(pages.length, 2);
    assert.equal(pages[1]!.ids!.length, 4);
  }
  const first = duplicates[0]!.results[0]!;
  first.node.canonicalName = "modified outside the snapshot";
  first.evidence.content = "modified evidence";
  first.evidenceRecords[0]!.role = "system";
  for (const other of duplicates.slice(1)) assert.deepEqual(other.results, expected[0]);
  scans.mock.restore();
  // Every complete group consumes four requests. Pin the tail independently.
  const tails = [[], [1], [2], [2, 1]];
  const requests = { label: "queued requests", domain: "positive-int" } as const;
  for (const { value: count } of [
    ...range(1, 9, { ...requests, mode: "all" }),
    ...boundary(16, { ...requests, neighbors: [-1, 1] }),
  ]) {
    if (count === 4) continue; // Checked above with a single reader.
    const tiles =
      count === 9
        ? [4, 4, 1]
        : [...Array<number>(Math.floor(count / 4)).fill(4), ...tails[count % 4]!];
    widths.scanWidth = [];
    const results = await Promise.all(Array.from({ length: count }, (_, i) => search(i % 4, true)));
    assert.deepEqual(
      widths.scanWidth,
      tiles.flatMap((width) => Array(width).fill(width)),
    );
    checkScans(tiles);
    results.forEach((r, i) => assert.deepEqual(r.results, expected[i % 4]));
  }
  const before = opened.mock.callCount();
  const [normal, filtered, after] = await Promise.all([
    search(0),
    engine.search(
      "orchard 0",
      { nodeName: "unrelated", limit: 4 },
      { ...semantic, vector: vectors[0]! },
    ),
    search(1),
  ]);
  assert.equal(opened.mock.callCount() - before, 3);
  assert.deepEqual(normal.results, expected[0]);
  assert.deepEqual(filtered.results, []);
  assert.deepEqual(after.results, expected[1]);

  // A lane can exit before either hydration phase. Its sibling must still flush.
  const failed = engine.search(
    "orchard 0",
    {
      limit: 4,
      evaluationTrace: (stage) => {
        if (stage === "snapshot.openMs") throw new Error("lane stopped");
      },
    },
    { ...semantic, vector: vectors[0]! },
  );
  const [survivor] = await Promise.all([search(1), assert.rejects(failed, /lane stopped/)]);
  assert.equal(opened.mock.callCount() - before, 4);
  assert.deepEqual(survivor.results, expected[1]);
});

test("a queued leader can be cancelled without cancelling later readers or accepting a late join", async (t) => {
  const { backend, engine } = setup(t);
  const vector = Array(128).fill(1);
  const record = (await engine.remember({ statement: "garden", nodeName: "garden" })).memory;
  backend.vectorIndex.save(model, [doc(record)], [vector]);
  const query = { ...semantic, vector };
  const scheduler = new UnifiedRuntimeScheduler({
    residentMemory: new ResidentMemoryBudget(64 * 1024 ** 2),
  });
  const reader = new MemoryEngine(backend, undefined, { scheduler });
  const run = (signal?: AbortSignal) => reader.search("garden", { limit: 1, signal }, query);
  const expected = (await run()).results;
  const open = t.mock.method(backend, "openRead");
  let held!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    held = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const blocker = scheduler.runRead(
    async () => {
      held();
      await waiting;
    },
    undefined,
    backend.residentCache,
  );
  await started;
  const controller = new AbortController();
  const first = run(controller.signal);
  const survivor = run();
  await new Promise((resolve) => setImmediate(resolve));
  const queued = run();
  controller.abort();
  await assert.rejects(first, { name: "AbortError" });
  assert.equal(open.mock.callCount(), 0);
  release();
  await blocker;
  const results = await Promise.all([survivor, queued]);
  assert.equal(open.mock.callCount(), 1);
  for (const result of results) assert.deepEqual(result.results, expected);
  const broken = reader.search(
    "garden",
    {
      evaluationTrace: () => {
        throw new Error("trace failed");
      },
    },
    query,
  );
  const healthy = run();
  await assert.rejects(broken, /trace failed/);
  assert.deepEqual((await healthy).results, expected);
  assert.equal(open.mock.callCount(), 2);
  const low = new MemoryEngine(backend, undefined, {
    scheduler: new UnifiedRuntimeScheduler({ residentMemory: new ResidentMemoryBudget(0) }),
  });
  await Promise.all([low.search("garden", {}, query), low.search("garden", {}, query)]);
  assert.equal(open.mock.callCount(), 4);
  let late: ReturnType<typeof run> | undefined;
  const original = reader.search(
    "garden",
    {
      evaluationTrace: (phase) => {
        if (phase === "snapshot.openMs") late = run();
      },
    },
    query,
  );
  await original;
  assert.ok(late);
  assert.deepEqual((await late).results, expected);
  assert.equal(open.mock.callCount(), 6);
});

test("SQLite retains the candidate projection exactly when flat vectors and candidates fit", async (t) => {
  const { backend, engine } = setup(t);
  // Cross the native packing threshold and leave a partially occupied tail.
  const rows = await engine.rememberMany(
    Array.from({ length: 33 }, (_, i) => ({ statement: "budget signal " + i, nodeName: "budget" })),
  );
  const dimensions = 128;
  const vector = Array(dimensions).fill(1);
  const docs = [...rows.map(({ memory }) => doc(memory)), doc(rows[0]!.memory, 0)];
  backend.vectorIndex.save(
    model,
    docs,
    docs.map(() => vector),
  );
  const q = { ...semantic, vector };
  const warm = await engine.search("signal", { limit: 1 }, q);
  const { candidates } = backend.residentBytes();
  assert.ok(candidates > 0);

  // Derive the budget from the fixture, independently of the vector accounting.
  // One 64-row Float32 tail, one chunk, 512 alive flags and timestamps, one sum per dimension.
  const vectors = (64 + 1) * dimensions * 4 + 512 * (1 + 8) + dimensions * 8;
  const pages = t.mock.method(backend, "allHybridCandidates");
  for (const slack of [0, 1, -1]) {
    const budget = new ResidentMemoryBudget(candidates + vectors + slack);
    const reader = new MemoryEngine(backend, undefined, {
      scheduler: new UnifiedRuntimeScheduler({ residentMemory: budget }),
    });
    pages.mock.resetCalls();
    for (let i = 0; i < 2; i++) {
      const result = await reader.search("signal", { limit: 1 }, q);
      assert.deepEqual(result.results, warm.results);
    }
    const [first, second] = pages.mock.calls.map((call) => call.result!);
    assert.ok(first?.normalizedStatements && second?.normalizedStatements);
    assert.ok(first.vectorSoa);
    assert.equal(first.vectorSoa, second.vectorSoa);
    assert.equal(
      first.normalizedStatements === second.normalizedStatements,
      slack >= 0,
      "candidate projection reuse with " + slack + " bytes of headroom",
    );
    assert.deepEqual(backend.residentBytes(), {
      packing: 0,
      vectors,
      candidates: slack >= 0 ? candidates : 0,
    });
    assert.equal(budget.snapshot().total, vectors + (slack >= 0 ? candidates : 0));
  }
  const tiny = new ResidentMemoryBudget(0);
  const cold = new MemoryEngine(backend, undefined, {
    scheduler: new UnifiedRuntimeScheduler({ residentMemory: tiny }),
  });
  for (let i = 0; i < 2; i++) {
    assert.deepEqual((await cold.search("signal", { limit: 1 }, q)).results, warm.results);
    assert.deepEqual(backend.residentBytes(), { packing: 0, candidates: 0, vectors: 0 });
  }
});

test("exact snapshot cache preserves chunks, isolates filters and sees vector-only commits", async (t) => {
  const { backend, engine } = setup(t);
  const a = (await engine.remember({ statement: "first signal", nodeName: "one" })).memory;
  const b = (await engine.remember({ statement: "second signal", nodeName: "two" })).memory;
  const vectors = backend.vectorIndex;
  vectors.save(
    model,
    [doc(a), doc(a, 0), doc(b)],
    [
      [1, 0],
      [0, 1],
      [-1, 0],
    ],
  );
  const ids = [a.id, b.id];
  const counts: Record<string, number> = {};
  const read = (
    view: MemoryReadView,
    keys = ids,
    q: typeof semantic | { indexId: string; mode: "hybrid"; vector: number[] } = semantic,
  ) => {
    const scores = vectors.cachedSnapshotScores(view, keys, q, (name, value) => {
      counts[name] = value;
    });
    assert.deepEqual(scores, vectors.scoresFor(view, keys, q));
    return scores;
  };
  const first = await backend.openRead();
  const original = read(first);
  const primary = new Map<string, Float32Array>();
  assert.deepEqual(vectors.scoresFor(first, [...ids, "absent"], semantic, primary), original);
  assert.deepEqual(
    primary,
    new Map([
      [a.id, Float32Array.of(1, 0)],
      [b.id, Float32Array.of(-1, 0)],
    ]),
  );
  primary.get(a.id)![0] = 0;
  assert.deepEqual(vectors.scoresFor(first, ids, semantic), original);
  assert.equal(counts.readVectorRows, 3);
  await backend.closeRead(first);
  const pinned = await backend.openRead();
  read(pinned, ids, { ...semantic, vector: [0, 1] });
  assert.equal(counts.cachedVectorRows, 3);
  vectors.save(model, [doc(a, 1)], [[0, -1]]);
  assert.deepEqual(read(pinned), original);
  await backend.closeRead(pinned);
  const updated = await backend.openRead();
  assert.equal(updated.revision, first.revision);
  assert.notDeepEqual(read(updated), original);
  assert.equal(read(updated, [b.id]).size, 1);
  assert.equal(read(updated, ids, { ...semantic, indexId: "missing", vector: [1, 0] }).size, 0);
  await backend.closeRead(updated);
});

test("vec0 and relational filters match exact record scoring with chunks and session isolation", async (t) => {
  const { backend, engine } = setup(t, true);
  const shared = (
    await engine.remember({
      statement: "Shared vector",
      nodeName: "Vector node",
      scope: { group: "one" },
      eventTime: "2026-01-10",
    })
  ).memory;
  const other = (
    await engine.remember({
      statement: "Alternate vector",
      scope: { group: "two" },
      eventTime: "2026-01-02",
    })
  ).memory;
  const visible = (
    await engine.remember({
      statement: "Visible session vector",
      residence: "stg",
      sessionId: "visible-session-1234",
      scope: { group: "one" },
    })
  ).memory;
  const hidden = (
    await engine.remember({
      statement: "Hidden session vector",
      residence: "stg",
      sessionId: "hidden-session-1234",
      scope: { group: "one" },
    })
  ).memory;
  const docs = [doc(shared), doc(shared, 0), doc(shared, 1), doc(other), doc(visible), doc(hidden)];
  const vectors = [
    [-1, 0],
    [1, 0],
    [0, 0],
    [3, 4],
    [1, 0],
    [1, 0],
  ];
  backend.vectorIndex.save(model, docs, vectors);
  const expected = bruteForce(docs, vectors);
  const cases: [Partial<MemoryEntityQuery>, MemoryRecord[]][] = [
    [{}, [shared, other]],
    [{ scope: { group: "one" } }, [shared]],
    [{ excludeScope: { group: "one" } }, [other]],
    [{ sessionId: "visible-session-1234" }, [shared, other, visible]],
    [{ sessionId: "visible-session-1234", scope: { group: "one" } }, [shared, visible]],
    [{ eventTimeFrom: "2026-01-05T00:00:00.000Z" }, [shared]],
    [{ nodeId: shared.nodeId }, [shared]],
    [{ ids: [hidden.id, other.id] }, [other]],
  ];
  const prepare = DatabaseSync.prototype.prepare;
  const statements = t.mock.method(
    DatabaseSync.prototype,
    "prepare",
    function (this: DatabaseSync, sql: string) {
      return prepare.call(this, sql);
    },
  );
  for (const [filter, eligible] of cases) {
    const actual = await current(backend, { ...query, ...filter });
    const wanted = expected.filter(({ id }) => eligible.some((memory) => memory.id === id));
    assert.deepEqual(
      actual.map(({ id }) => id),
      wanted.map(({ id }) => id),
    );
    assert.ok(
      actual.every(({ recordScore }, i) => Math.abs(recordScore - wanted[i]!.recordScore) < 1e-6),
    );
  }
  const sqls = statements.mock.calls.map(({ arguments: [sql] }) => sql);
  assert.equal(sqls.filter((sql) => sql.includes("embedding MATCH ?")).length, 5);
  assert.equal(sqls.filter((sql) => sql.startsWith("WITH eligible AS MATERIALIZED")).length, 3);
});

test("crowded chunks and ties at the KNN cutoff preserve the exact top candidate", async (t) => {
  const { backend, engine } = setup(t);
  const [crowd, winner] = (
    await engine.rememberMany([
      { statement: "Many high and low scoring windows", scope: { fixture: "chunks" } },
      { statement: "Higher aggregate below the row cutoff", scope: { fixture: "chunks" } },
    ])
  ).map(({ memory }) => memory);
  const chunks = Array.from({ length: 140 }, (_, i) => doc(crowd!, i));
  backend.vectorIndex.save(
    model,
    [doc(crowd!), doc(winner!), ...chunks],
    [[-1, 0], [3, 2.6], ...chunks.map((_, i) => (i < 70 ? [4, 3] : [-1, 0]))],
  );
  const top = await current(backend, { ...query, limit: 1, scope: { fixture: "chunks" } });
  assert.equal(top[0]?.id, winner!.id);

  const ties = (
    await engine.rememberMany(
      Array.from({ length: 70 }, (_, i) => ({
        statement: `Tied vector record ${i}`,
        scope: { fixture: "tie" },
        supersedeScan: false,
      })),
    )
  ).map(({ memory }) => memory);
  backend.vectorIndex.save(
    model,
    ties.map((memory) => doc(memory)),
    ties.map(() => [1, 0]),
  );
  const tied = await current(backend, { ...query, limit: 1, scope: { fixture: "tie" } });
  assert.deepEqual(tied, [{ id: ties.map(({ id }) => id).sort()[0], recordScore: 1 }]);
});

async function updateMemory(backend: SqliteMemoryBackend, memory: MemoryRecord) {
  const view = await backend.openRead();
  try {
    const outcome = await backend.commit({
      expectedRevision: view.revision,
      operationId: `metadata-${memory.id}`,
      requestHash: `metadata-${memory.id}`,
      resultIds: [memory.id],
      changes: { upsert: [{ kind: "memory", value: memory }] },
    });
    assert.equal(outcome.status, "committed");
  } finally {
    await backend.closeRead(view);
  }
}

test("save, promotion and rollback keep the derived index on the same snapshot", async (t) => {
  const { backend, engine, path } = setup(t);
  const memory = (
    await engine.remember({
      statement: "A provisional vector",
      residence: "stg",
      sessionId: "long-private-session",
      scope: { group: "private" },
    })
  ).memory;
  const other = new SqliteMemoryBackend(path, namespace, true);
  t.after(() => other.close());
  const scoped = { ...query, sessionId: "long-private-session" };
  const old = await backend.openRead();
  try {
    const writer = other["writer"];
    writer.exec("BEGIN IMMEDIATE");
    other.vectorIndex.save(model, [doc(memory)], [[1, 0]]);
    assert.equal((await current(other, scoped))[0]?.id, memory.id);
    writer.exec("ROLLBACK");
    assert.deepEqual(await current(other, scoped), []);
    other.vectorIndex.save(
      model,
      [doc(memory), doc(memory, 0)],
      [
        [1, 0],
        [0, 1],
      ],
    );
    assert.deepEqual(result(backend, old, scoped), []);
    const before = await current(backend, scoped);
    assert.equal(before[0]?.id, memory.id);
    writer.exec("BEGIN IMMEDIATE");
    other.vectorIndex.save(model, [doc(memory, 0)], [[-1, 0]]);
    assert.ok((await current(other, scoped))[0]!.recordScore < before[0]!.recordScore);
    writer.exec("ROLLBACK");
    assert.deepEqual(await current(backend, scoped), before);
    assert.deepEqual(await current(backend), []);
    await updateMemory(other, {
      ...memory,
      sessionId: null,
      residence: "ltg",
      scope: { group: "public" },
    });
    assert.equal(
      (await current(backend, { ...query, scope: { group: "public" } }))[0]?.id,
      memory.id,
    );
    assert.deepEqual(await current(backend, { ...scoped, scope: { group: "private" } }), []);
    assert.deepEqual(result(backend, old, scoped), []);
  } finally {
    await backend.closeRead(old);
    await other.close();
  }
});

test("vec0 isolates namespaces, models and dimensions, and purges closed-out records", async (t) => {
  const { backend, engine, path } = setup(t);
  const records = (
    await engine.rememberMany(
      ["withdraw", "archive", "delete", "orphan", "keep"].map((kind) => ({
        statement: `Vector to ${kind}`,
        supersedeScan: false,
      })),
    )
  ).map(({ memory }) => memory);
  backend.vectorIndex.save(
    model,
    records.map((memory) => doc(memory)),
    records.map(() => [1, 0]),
  );
  const another = new SqliteMemoryBackend(path, "another-namespace");
  try {
    const foreign = (await new MemoryEngine(another).remember({ statement: "Foreign vector" }))
      .memory;
    another.vectorIndex.save(model, [doc(foreign, 0)], [[1, 0, 0]]);
    another.vectorIndex.save("another-model", [doc(foreign)], [[1, 0]]);
    assert.deepEqual(await current(another), []);
    another.vectorIndex.save(model, [doc(foreign)], [[1, 0]]);
    assert.deepEqual(await current(another), [{ id: foreign.id, recordScore: 1 }]);
    assert.equal((await current(backend)).length, records.length);
    const db = openInspector(path);
    try {
      assert.notEqual(tableFor(db), tableFor(db, model, 3));
      assert.notEqual(tableFor(db), tableFor(db, "another-model"));
      await engine.withdraw(records[0]!.id);
      await engine.setStorageState(records[1]!.id, "dormant");
      await updateMemory(backend, { ...records[2]!, status: "deleted" });
      db.prepare("DELETE FROM nmg_memories WHERE namespace=? AND id=?").run(
        namespace,
        records[3]!.id,
      );
      backend.vectorIndex.pruneOrphans();
      assert.deepEqual(indexedIds(db), [records[4]!.id]);
      db.prepare(`DELETE FROM ${tableFor(db)} WHERE memory_id=?`).run(records[4]!.id);
      db.exec(`DROP TABLE ${tableFor(db)}`);
      backend.rebuildDerivedIndexes();
      assert.deepEqual(indexedIds(db), [records[4]!.id]);
      assert.deepEqual(await current(another), [{ id: foreign.id, recordScore: 1 }]);
      assert.equal((await current(backend))[0]?.id, records[4]!.id);
      assert.equal(backend.vectorIndex.stats(model).indexed, 1);
    } finally {
      db.close();
    }
  } finally {
    await another.close();
  }
});

test("opening a legacy vector store builds vec0 from original BLOB and JSON rows", async (t) => {
  const { backend, engine, path } = setup(t);
  const rows = await engine.rememberMany(
    ["Binary", "JSON", "Zero", "Broken"].map((text) => ({
      statement: `${text} legacy vector`,
      supersedeScan: false,
    })),
  );
  await backend.close();
  const db = new DatabaseSync(path);
  try {
    db.exec("DROP TABLE nmg_vec_indexes; CREATE TABLE nmg_vector_generations (generation INTEGER)");
    const insert = db.prepare("INSERT INTO nmg_memory_vectors VALUES (?, ?, ?, 2, ?)");
    const values = [new Float32Array([1, 0]), "[0.6,0.8]", "[0,0]", new Uint8Array(1)];
    rows.forEach(({ memory }, i) => insert.run(namespace, model, memory.id, values[i]!));
  } finally {
    db.close();
  }
  const reopened = new SqliteMemoryBackend(path, namespace);
  try {
    assert.deepEqual(
      (await current(reopened)).map(({ id }) => id),
      rows.slice(0, 2).map(({ memory }) => memory.id),
    );
    const inspection = openInspector(path);
    try {
      assert.equal(indexedIds(inspection).length, 2);
      assert.equal(
        inspection.prepare("SELECT 1 FROM sqlite_schema WHERE name='nmg_vector_generations'").get(),
        undefined,
      );
    } finally {
      inspection.close();
    }
  } finally {
    await reopened.close();
  }
});

test("drained vector backfill observes both local and external writes", async (t) => {
  const { backend, engine, path } = setup(t);
  const prepare = DatabaseSync.prototype.prepare;
  const statements = t.mock.method(
    DatabaseSync.prototype,
    "prepare",
    function (this: DatabaseSync, sql: string) {
      return prepare.call(this, sql);
    },
  );
  assert.deepEqual(backend.vectorIndex.pending(model, 64), []);
  assert.deepEqual(backend.vectorIndex.pending(model, 20), []);
  assert.equal(
    statements.mock.calls.filter(({ arguments: [sql] }) => sql.includes("pending AS MATERIALIZED"))
      .length,
    1,
  );

  const local = (await engine.remember({ statement: "A newly unindexed local record" })).memory;
  const [document] = backend.vectorIndex.pending(model, 64);
  assert.equal(document?.id, local.id);
  backend.vectorIndex.save(model, [document!], [[1, 0]]);
  assert.deepEqual(backend.vectorIndex.pending(model, 64), []);

  const other = new SqliteMemoryBackend(path, namespace);
  try {
    const external = await new MemoryEngine(other).remember({
      statement: "A newly unindexed external record",
    });
    assert.equal(backend.vectorIndex.pending(model, 64)[0]?.id, external.memory.id);
  } finally {
    await other.close();
  }
});

test("cosine indexes rebuild atomically as L2 and use 220 rows for 100 candidates", async (t) => {
  const { backend, engine, path } = setup(t);
  const { memory } = await engine.remember({
    statement: "A vector with two independent directions",
  });
  backend.vectorIndex.save(
    model,
    [doc(memory), doc(memory, 0)],
    [
      [1, 0],
      [0, 1],
    ],
  );
  const expected = await current(backend);
  assert.equal(expected[0]?.recordScore, 0.9);
  await backend.close();

  const db = openInspector(path);
  try {
    const table = tableFor(db);
    const cosineTable = `nmg_vec_idx_${createHash("sha256").update(`${model}:2`).digest("hex").slice(0, 16)}`;
    const definition = db.prepare("SELECT sql FROM sqlite_schema WHERE name=?");
    db.exec(`DROP TABLE ${table};
      CREATE VIRTUAL TABLE ${cosineTable} USING vec0(
        vector_key TEXT PRIMARY KEY, namespace TEXT PARTITION KEY,
        scope TEXT, session_id TEXT, memory_id TEXT, embedding float[2] distance_metric=cosine
      );
      DROP TABLE nmg_vec_indexes;
      CREATE TABLE nmg_vec_indexes (
        model TEXT NOT NULL, dimensions INTEGER NOT NULL, table_name TEXT NOT NULL UNIQUE,
        PRIMARY KEY(model, dimensions)
      ) WITHOUT ROWID`);
    db.prepare("INSERT INTO nmg_vec_indexes VALUES (?, 2, ?)").run(model, cosineTable);
    db.exec(`CREATE TRIGGER reject_index_migration BEFORE INSERT ON nmg_vec_indexes
      BEGIN SELECT RAISE(ABORT, 'fixture migration failure'); END`);
    assert.throws(() => {
      const unexpected = new SqliteMemoryBackend(path, namespace);
      void unexpected.close();
    }, /fixture migration failure/u);
    assert.match(String(definition.get(cosineTable)?.sql), /distance_metric=cosine/u);
    assert.equal(tableFor(db), cosineTable);
    db.exec("DROP TRIGGER reject_index_migration");

    const reopened = new SqliteMemoryBackend(path, namespace);
    try {
      assert.equal(definition.get(cosineTable), undefined);
      assert.equal(tableFor(db), table);
      assert.match(String(definition.get(table)?.sql), /distance_metric=l2/u);
      assert.deepEqual(indexedIds(db), [memory.id, memory.id]);
      const native = db
        .prepare(`SELECT distance FROM ${table} WHERE embedding MATCH ? AND k=2 ORDER BY distance`)
        .all(new Float32Array([1, 0]));
      assert.ok(Math.abs(Number(native[1]?.distance) - Math.SQRT2) < 1e-6);

      const windows: number[] = [];
      const prepare = DatabaseSync.prototype.prepare;
      t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
        const statement = prepare.call(this, sql);
        if (sql.includes("embedding MATCH ?")) {
          const all = statement.all.bind(statement);
          t.mock.method(statement, "all", (...args: SQLInputValue[]) => {
            windows.push(Number(args.at(-1)));
            return all(...args);
          });
        }
        return statement;
      });
      assert.deepEqual(await current(reopened, { ...query, limit: 100 }), expected);
      assert.deepEqual(windows, [220]);
    } finally {
      await reopened.close();
    }
  } finally {
    db.close();
  }
});

test("exact snapshot reuses high-dimensional norms across queries and chunks", async (t) => {
  const { backend, engine } = setup(t);
  const a = (await engine.remember({ statement: "a repeated vector", nodeName: "one" })).memory;
  const row = (seed: number) => Array.from({ length: 1024 }, (_, i) => Math.sin(i + seed) * seed);
  const vectors = backend.vectorIndex;
  const b = (await engine.remember({ statement: "another record", nodeName: "two" })).memory;
  const ids = [b.id, a.id];
  // Small primary set forces page transitions with groups spanning pages.
  vectors.save(
    model,
    [doc(a), doc(a, 0), doc(a, 1), doc(b), doc(b, 0)],
    [row(1), row(2), row(3), row(4), row(-5)],
  );
  const view = await backend.openRead();
  let reused = 0;
  try {
    for (const seed of [1, 3, 0, 7]) {
      const q = { ...semantic, vector: row(seed) };
      const primary = new Map<string, Float32Array>();
      const result = vectors.cachedSnapshotScores(
        view,
        ids,
        q,
        (name, n) => {
          if (name === "cachedVectorRows") reused += n;
        },
        primary,
      );
      assert.deepEqual(primary.get(a.id), Float32Array.from(row(1)));
      primary.get(a.id)!.fill(0);
      const full = vectors.scoresFor(view, ids, q);
      assert.deepEqual([...result], [...full]);
      assert.deepEqual([...result.keys()], ids);
    }
    assert.equal(reused, 15);
  } finally {
    await backend.closeRead(view);
  }
});

test("time cutoffs precede vector reads and reuse overlapping immutable rows only", async (t) => {
  const { engine, backend } = setup(t);
  const days = ["2026-01-01", "2026-01-02", "2026-01-03"].map((d) => d + "T00:00:00.000Z");
  const memories = [];
  for (const eventTime of days) {
    memories.push(
      (await engine.remember({ statement: "signal " + eventTime, nodeName: "events", eventTime }))
        .memory,
    );
  }
  backend.vectorIndex.save(
    model,
    [...memories.map((m) => doc(m)), doc(memories[0]!, 0)],
    [
      [1, 0],
      [0, 1],
      [1, 1],
      [0, -1],
    ],
  );
  const read = async (to: number, expected: number, readRows: number, reused: number) => {
    const view = await backend.openRead();
    try {
      const counts = new Map<string, number>();
      const trace = Object.assign(() => {}, {
        count: (key: string, n: number) => counts.set(key, n),
      });
      const q = { ...query, text: "signal", eventTimeTo: days[to]! };
      const page = backend.allHybridCandidates(view, q, semantic, "hybrid", {
        vectorRead: "cached-exact",
        trace,
      });
      assert.deepEqual(page, backend.allHybridCandidates(view, q, semantic));
      assert.equal(page.candidates.length, expected);
      assert.equal(counts.get("readVectorRows") ?? 0, readRows);
      assert.equal(counts.get("cachedVectorRows") ?? 0, reused);
    } finally {
      await backend.closeRead(view);
    }
  };
  await read(0, 1, 2, 0);
  await read(2, 3, 2, 2);
  await read(1, 2, 0, 3);
  await read(0, 1, 0, 2);
  backend.vectorIndex.save(model, [doc(memories[0]!)], [[0, 1]]);
  await read(1, 2, 3, 0);
});

test("SoA caches rejected builds by SQLite stamp, retries after deletion and remembers failed saves", async (t) => {
  const { backend, engine, path } = setup(t, true);
  const memory = (await engine.remember({ statement: "one more vector" })).memory;
  const db = backend["writer"];
  const view = await backend.openRead();
  const vector = Array.from({ length: 128 }, (_, i) => (i === 0 ? 1 : 0));
  const request = { ...semantic, vector };
  // One page fits. Populate the vector authority directly to avoid 512 unrelated memory commits.
  const index = new SqliteMemoryVectors(db, namespace, () => db, 270000);
  db.prepare(
    `WITH RECURSIVE rows(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM rows WHERE i<513)
    INSERT INTO nmg_memory_vectors SELECT ?, ?, 'row-' || i, 128, ? FROM rows`,
  ).run(namespace, model, Buffer.from(Float32Array.from(vector).buffer));
  const prepared = t.mock.method(db, "prepare");
  const scans = () =>
    prepared.mock.calls.filter((call) => call.arguments[0].includes("ORDER BY m.event_time, v.id"))
      .length;
  const read = () => index.scoresWithSoa(view, ["row-1", memory.id], request);
  assert.equal(read().vectorSoa, undefined);
  assert.equal(read().scores.get("row-1"), 1);
  assert.equal(scans(), 1);
  const other = openInspector(path);
  try {
    other
      .prepare("UPDATE nmg_memory_vectors SET vector=? WHERE namespace=? AND id='row-1'")
      .run(Buffer.from(Float32Array.from(vector, (v) => -v).buffer), namespace);
  } finally {
    other.close();
  }
  assert.equal(read().scores.get("row-1"), -1);
  assert.equal(read().vectorSoa, undefined);
  assert.equal(scans(), 2);
  index.deleteForMemory("row-513");
  assert.equal(read().vectorSoa?.aliveCount, 512);
  assert.equal(scans(), 3);
  index.save(model, [doc(memory)], [vector]);
  assert.equal(read().scores.get(memory.id), 1);
  assert.equal(read().vectorSoa, undefined);
  assert.equal(scans(), 3);
  index.deleteForMemory("row-512");
  const live = read().vectorSoa;
  assert.equal(live?.aliveCount, 512);
  assert.equal(scans(), 4);
  index.deleteForMemory("row-511");
  assert.equal(read().vectorSoa, live);
  assert.equal(live?.aliveCount, 511);
  index.save(model, [doc(memory)], [vector.map((v) => -v)]);
  assert.equal(read().scores.get(memory.id), 1);
  assert.equal(scans(), 4);
  db.exec("BEGIN IMMEDIATE");
  try {
    index.deleteForMemory(memory.id);
    assert.equal(read().scores.has(memory.id), false);
  } finally {
    db.exec("ROLLBACK");
  }
  assert.equal(read().scores.get(memory.id), 1);
  assert.equal(scans(), 5);
  await backend.closeRead(view);
});

test("pending attaches contextText only on short role-switching turns and saveEmbeddedDocuments blends unit vectors", async (t) => {
  const { backend, engine } = setup(t);
  const [s1, s2, s3, s4] = await engine.rememberMany(
    [
      {
        sessionId: "ctx-session",
        residence: "stg",
        sourceActor: "user",
        statement: "When did you move to Chengdu?",
        evidenceSource: {
          actor: "user",
          sourceMessageId: "1",
          content: "When did you move to Chengdu?",
        },
      },
      {
        sessionId: "ctx-session",
        residence: "stg",
        sourceActor: "assistant",
        statement: "Second year after graduation.",
        evidenceSource: {
          actor: "assistant",
          sourceMessageId: "2",
          content: "Second year after graduation.",
        },
      },
      {
        sessionId: "ctx-session",
        residence: "stg",
        sourceActor: "assistant",
        statement: "Same speaker follow-up.",
        evidenceSource: {
          actor: "assistant",
          sourceMessageId: "3",
          content: "Same speaker follow-up.",
        },
      },
      {
        sessionId: "ctx-session",
        residence: "stg",
        sourceActor: "user",
        statement: "L".repeat(800),
        evidenceSource: {
          actor: "user",
          sourceMessageId: "4",
          content: "L".repeat(800),
        },
      },
    ],
    "source",
  );

  const pending = backend.vectorIndex.pending(model, 20);
  const byId = new Map(pending.map((item) => [item.id, item]));
  assert.equal(byId.get(s1!.memory.id)?.contextText, undefined);
  assert.equal(
    byId.get(s2!.memory.id)?.contextText,
    "Context: When did you move to Chengdu?\nReply: Second year after graduation.",
  );
  assert.equal(byId.get(s2!.memory.id)?.contextWeight, 0.5);
  assert.equal(byId.get(s3!.memory.id)?.contextText, undefined);
  assert.equal(byId.get(s4!.memory.id)?.contextText, undefined);

  const calls: string[][] = [];
  const fakeVectors: Record<string, number[]> = {
    "When did you move to Chengdu?": [1, 0],
    "Second year after graduation.": [1, 0],
    "Context: When did you move to Chengdu?\nReply: Second year after graduation.": [0, 1],
    "Same speaker follow-up.": [0, 1],
    ["L".repeat(800)]: [1, 0],
  };
  await saveEmbeddedDocuments(
    backend.vectorIndex,
    {
      indexId: model,
      embedDocuments: async (inputs) => {
        calls.push(inputs);
        return inputs.map((text) => fakeVectors[text]!);
      },
    },
    pending,
    new AbortController().signal,
  );
  // Primary and auxiliary texts are deduplicated into one embedding batch.
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.length, new Set(calls[0]).size);

  const saved = await current(backend, { ...query, sessionId: "ctx-session", limit: 10 });
  const scoreS2 = saved.find((row) => row.id === s2!.memory.id)?.recordScore ?? 0;
  // Query [1, 0] dot unit([0.5, 0.5]) === 1 / sqrt(2).
  assert.ok(Math.abs(scoreS2 - Math.SQRT1_2) < 1e-6, `expected ~0.7071, got ${scoreS2}`);
  const scoreS3 = saved.find((row) => row.id === s3!.memory.id)?.recordScore ?? 0;
  assert.ok(Math.abs(scoreS3) < 1e-6, `expected 0 for unblended [0, 1], got ${scoreS3}`);
});
