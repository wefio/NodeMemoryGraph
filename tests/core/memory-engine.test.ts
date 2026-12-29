import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { openMemoryBackend } from "../../src/backends/open.ts";
import { MemoryEngine } from "../../src/engine/engine.ts";
import { createUnifiedSearchGraph } from "../../src/engine/search-compute-graph.ts";
import { renderSearchSurface } from "../../src/surface/renderers/index.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";

test("SQLite hybrid search scores both sides of the union within the read scope", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-hybrid-union-"));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(directory, "memory.sqlite"),
    namespace: "test",
  });
  t.after(async () => {
    await backend.close();
    removeTempDirectory(directory);
  });
  const engine = new MemoryEngine(backend);
  const lexical = await engine.remember({ statement: "orchid", nodeName: "Plants" });
  const vector = await engine.remember({
    statement:
      "orchid with exceptionally long inflorescences that flower in the middle of the season",
    nodeName: "Plants",
  });
  const privateRecord = await engine.remember({
    statement: "orchid in the private collection",
    nodeName: "Plants",
    residence: "stg",
    sessionId: "private",
  });
  const semantic = { indexId: "test-model", vector: [1, 0], mode: "hybrid" } as const;
  const vectors = new Map([
    [lexical.memory.id, [0.6, 0.8]],
    [vector.memory.id, [1, 0]],
    [privateRecord.memory.id, [1, 0]],
  ]);
  const documents = backend.vectorIndex!.pending(semantic.indexId, 3);
  assert.equal(documents.length, 3);
  backend.vectorIndex!.save(
    semantic.indexId,
    documents,
    documents.map(({ id }) => vectors.get(id)!),
  );
  await engine.rememberMany(
    Array.from({ length: 16 }, (_, i) => ({
      statement: `orchid propagation reference ${i} from the botanical collection`,
      supersedeScan: false,
    })),
  );

  const prepare = DatabaseSync.prototype.prepare;
  const crossRows: number[] = [];
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    const statement = prepare.call(this, sql);
    if (sql.startsWith("SELECT rowid, -rank AS score")) {
      const iterate = statement.iterate.bind(statement);
      t.mock.method(statement, "iterate", function* (...args: SQLInputValue[]) {
        let count = 0;
        for (const row of iterate(...args)) {
          count++;
          yield row;
        }
        crossRows.push(count);
      });
    }
    return statement;
  });

  const view = await backend.openRead();
  try {
    const query = { kind: "memory", text: '"orchid"', limit: 1 } as const;
    const page = backend.hybridCandidates!(view, query, semantic);
    assert.deepEqual(crossRows, [1, 1]);
    const expanded = backend.hybridCandidates!(view, { ...query, limit: 32 }, semantic);
    assert.equal(expanded.lexicalIds.length, 18);
    assert.deepEqual(page.lexicalIds, [lexical.memory.id]);
    assert.deepEqual(page.vectorIds, [vector.memory.id]);
    const expandedScores = new Map(
      expanded.candidates.map(({ entity, bm25, recordScore }) => [
        entity.value.id,
        [bm25, recordScore],
      ]),
    );
    assert.equal(page.candidates.length, 2);
    for (const { entity, bm25, recordScore } of page.candidates) {
      assert.ok(bm25 > 0 && recordScore > 0);
      assert.deepEqual([bm25, recordScore], expandedScores.get(entity.value.id));
    }
  } finally {
    await backend.closeRead(view);
  }

  const result = await engine.search("orchid", { limit: 2 }, semantic);
  assert.deepEqual(
    result.results.map(({ memory }) => memory.id),
    [vector.memory.id, lexical.memory.id],
  );
  assert.ok(result.results[0]!.combinedScore > result.results[1]!.combinedScore);
  assert.equal(result.results[0]!.evidence.id, vector.history.id);
});

test(`sqlite: engine preserves evidence, replacement, graph access, privacy and replay`, async () => {
  const directory = mkdtempSync(join(tmpdir(), `nmg-engine-sqlite-`));
  const backend = await openMemoryBackend({
    kind: "sqlite" as const,
    path: join(directory, "memory.sqlite"),
    namespace: "tenant",
  });
  const engine = new MemoryEngine(backend);
  try {
    assert.equal((await engine.search("nothing yet")).results.length, 0);
    const input = {
      statement: "Atlas deployment region is eu-west",
      nodeName: "Atlas",
      memoryType: "state" as const,
      stateKey: "region",
      scope: { project: "atlas" },
      evidence: "The deployment uses eu-west.",
    };
    const first = await engine.remember(input, "first");
    const replay = await engine.remember(input, "first");
    assert.equal(replay.memory.id, first.memory.id);
    await assert.rejects(
      engine.remember({ ...input, statement: "different" }, "first"),
      /different content/,
    );
    const duplicate = await engine.remember(input, "duplicate");
    assert.equal(duplicate.memory.id, first.memory.id);
    const supplied = {
      actor: "user",
      sourceMessageId: "source-1",
      content: "Original excerpt",
    } as const;
    const capture = (statement: string, content = supplied.content as string) =>
      engine.remember({
        statement,
        nodeName: "Attribution",
        evidenceSource: { ...supplied, content },
      });
    const captured = await capture("Atlas publishes build artifacts");
    const recaptured = await capture("Atlas retains build artifacts for 90 days");
    assert.equal(recaptured.history.id, captured.history.id);
    await assert.rejects(
      capture("Atlas archives build artifacts", "Different excerpt"),
      /different content/,
    );
    const next = await engine.remember(
      { ...input, statement: "Atlas deployment region is us-east" },
      "next",
    );
    assert.equal(next.memory.supersedesId, first.memory.id);
    assert.equal((await engine.get([first.memory.id])).results.length, 0);
    assert.equal((await engine.get([next.memory.id])).results[0]?.evidence.content, input.evidence);
    assert.equal((await engine.search("deployment")).results.length, 1);
    const other = await engine.remember(
      { statement: "Operational backup policy", nodeName: "Operations" },
      "other",
    );
    await engine.linkNodes(
      { sourceNodeId: next.node.id, targetNodeId: other.node.id, type: "related_to" },
      "edge",
    );
    assert.equal((await engine.search("deployment", { graphHops: 1 })).results.length, 2);
    await engine.remember(
      {
        statement: "Private rollout note",
        nodeName: "Private",
        residence: "stg",
        sessionId: "owner",
      },
      "private",
    );
    assert.equal((await engine.search("Private")).results.length, 0);
    assert.equal((await engine.search("Private", { sessionId: "other" })).results.length, 0);
    assert.equal((await engine.search("Private", { sessionId: "owner" })).results.length, 1);
    await engine.withdraw(next.memory.id, "withdraw");
    assert.equal((await engine.search("deployment")).results.length, 0);
    await assert.rejects(
      engine.remember({ ...input, statement: "Atlas deployment region is us-east" }, "next"),
      /withdrawn|unavailable/,
    );
    const privateInput = {
      statement: "Private receipt payload",
      nodeName: "Atlas",
      residence: "stg" as const,
      sessionId: "owner",
    };
    const privateMemory = await engine.remember(privateInput, "private-receipt");
    assert.notEqual(privateMemory.node.id, first.node.id);
    const derived = await engine.remember({
      statement: "The projected capacity is ten",
      nodeName: "Capacity",
      memoryType: "derived",
      sessionId: "owner",
    });
    assert.equal(derived.memory.residence, "stg");
    assert.equal(derived.history.sessionId, "owner");
    assert.equal((await engine.get([derived.memory.id])).results.length, 0);
    assert.equal((await engine.get([derived.memory.id], { sessionId: "owner" })).results.length, 1);
    await assert.rejects(
      engine.remember({
        statement: "Builds use pinned dependencies",
        nodeName: "Build",
        evidenceSource: {
          actor: "assistant",
          sourceMessageId: "m1",
          content: "Pinned dependencies",
        },
      }),
      /does not match sourceActor/,
    );
    await assert.rejects(
      engine.remember({
        statement: "Public evidence reuse",
        nodeName: "Public",
        sessionId: "owner",
        evidenceHistoryId: privateMemory.history.id,
      }),
      /Evidence/,
    );
    await assert.rejects(
      engine.linkNodes({
        sourceNodeId: next.node.id,
        targetNodeId: other.node.id,
        type: "related_to",
        evidenceIds: [privateMemory.history.id],
      }),
      /evidence/,
    );
    await engine.withdraw(privateMemory.memory.id, "private-withdraw", "owner");
    await assert.rejects(engine.remember(privateInput, "private-receipt"), /unavailable/);
    const rejectEngine = new MemoryEngine(backend, undefined, { secretPolicy: "reject" });
    await assert.rejects(
      rejectEngine.remember(
        { statement: "api_key=supersecretvalue", nodeName: "Secrets" },
        "secret",
      ),
      /secret/,
    );
    await assert.rejects(
      rejectEngine.remember(
        { statement: "api_key=supersecretvalue", nodeName: "Secrets" },
        "secret",
      ),
      /secret/,
    );
    const auditReader = await backend.openRead();
    try {
      const audit = await backend.scan(auditReader, { kind: "writeEvent" });
      assert.equal(
        audit.filter(
          (entity) => entity.kind === "writeEvent" && entity.value.decision === "rejected",
        ).length,
        1,
      );
      assert.ok(
        audit.some(
          (entity) => entity.kind === "writeEvent" && entity.value.memoryId === first.memory.id,
        ),
      );
      assert.doesNotMatch(JSON.stringify(audit), /supersecretvalue/);
    } finally {
      await backend.closeRead(auditReader);
    }
    await assert.rejects(
      engine.rememberMany(
        [
          { statement: "Must not land", nodeName: "Atomic" },
          { statement: "Invalid state", nodeName: "Atomic", memoryType: "state" },
        ],
        "invalid-batch",
      ),
      /stateKey/,
    );
    assert.equal((await engine.search("land")).results.length, 0);
  } finally {
    await backend.close();
    removeTempDirectory(directory);
  }
});

test("SQLite search uses caller now for today windows, due-today reminders, and Top-1 zero-overlap neighbors", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-engine-temporal-now-"));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(directory, "memory.sqlite"),
    namespace: "temporal-test",
  });
  t.after(async () => {
    await backend.close();
    removeTempDirectory(directory);
  });

  const engine = new MemoryEngine(backend);
  // 1) Today window: exact literal "韩阿姨今天" in old turn vs today's event without "今天"
  const oldLiteral = await engine.remember({
    statement: "小满，中午好。韩阿姨今天回来了，一进门我就闻见腌萝卜味儿",
    nodeName: "Chat Oct 15",
    eventTime: "2026-10-15T04:00:00.000Z",
    evidenceSource: {
      actor: "user",
      sourceMessageId: "10",
      content: "韩阿姨今天回来了",
    },
    sessionId: "s1",
    residence: "stg",
  });
  const todayTurn = await engine.remember({
    statement: "韩阿姨上午打扫时悄悄预支了工钱",
    nodeName: "Chat Oct 30",
    eventTime: "2026-10-30T03:00:00.000Z",
    evidenceSource: {
      actor: "user",
      sourceMessageId: "20",
      content: "韩阿姨上午打扫时悄悄预支了工钱",
    },
    sessionId: "s1",
    residence: "stg",
  });
  const nextZeroOverlap = await engine.remember({
    statement: "四千八百元刚好给儿子办婚事",
    nodeName: "Chat Oct 30 follow",
    sourceActor: "assistant",
    eventTime: "2026-10-30T03:05:00.000Z",
    evidenceSource: {
      actor: "assistant",
      sourceMessageId: "21",
      content: "四千八百元刚好给儿子办婚事",
    },
    sessionId: "s1",
    residence: "stg",
  });

  // 2) Due today: 10-03 promise due on 10-06 (Tuesday)
  const duePromise = await engine.remember({
    statement: "约好下周二去老周修车摊换黄铜车铃",
    nodeName: "Errand Oct 03",
    eventTime: "2026-10-03T02:00:00.000Z",
  });
  const filler = await engine.rememberMany(
    Array.from({ length: 12 }, (_, index) => ({
      statement: `阳台日常记录编号 ${index}`,
      nodeName: `Filler ${index}`,
      eventTime: "2026-10-05T02:00:00.000Z",
    })),
  );

  // Without caller `now` for Oct 30, lexical literal match ranks Oct 15 first.
  const withoutNow = await engine.search("我想把韩阿姨今天跟我说的事记进备忘录", {
    sessionId: "s1",
    now: "2026-11-22T12:00:00+08:00",
  });
  assert.equal(withoutNow.results[0]?.memory.id, oldLiteral.memory.id);

  // With `now = 2026-10-30T13:39:00+08:00`, Oct 30 event takes Top-1.
  const withNow = await engine.search("我想把韩阿姨今天跟我说的事记进备忘录", {
    sessionId: "s1",
    now: "2026-10-30T13:39:00+08:00",
  });
  assert.equal(withNow.results[0]?.memory.id, todayTurn.memory.id);

  // Hybrid mode with expandSourceContext + limit >= 10 appends Top-1's zero-overlap next turn.
  const allDocs = backend.vectorIndex!.pending("stub", 32);
  backend.vectorIndex!.save(
    "stub",
    allDocs,
    allDocs.map((doc) => {
      if (doc.id === todayTurn.memory.id) return [1, 0];
      if (doc.id === nextZeroOverlap.memory.id) return [0, 1];
      if (doc.id === duePromise.memory.id) return [0, 1];
      return filler.some((item) => item.memory.id === doc.id) ? [0.2, 0.9] : [0.5, 0.5];
    }),
  );
  const neighborExpanded = await engine.search(
    "我想把韩阿姨今天跟我说的事记进备忘录",
    {
      sessionId: "s1",
      now: "2026-10-30T13:39:00+08:00",
      limit: 10,
      expandSourceContext: true,
    },
    { indexId: "stub", vector: [1, 0], mode: "hybrid" },
  );
  assert.equal(neighborExpanded.results[0]?.memory.id, todayTurn.memory.id);
  const appendedZeroOverlap = neighborExpanded.results.find(
    (item) => item.memory.id === nextZeroOverlap.memory.id,
  );
  assert.equal(appendedZeroOverlap?.neighborhood, "next_turn");

  // Due-today scan surfaces Oct 03's "下周二" commitment when now is Oct 06, even with unrelated query.
  const dueFound = await engine.search("昨晚雨下得久", {
    now: "2026-10-06T08:00:00+08:00",
    dueReminders: true,
  });
  const dueHit = dueFound.results.find((item) => item.memory.id === duePromise.memory.id);
  assert.equal(dueHit?.neighborhood, "due_today");

  const dueDisabled = await engine.search("昨晚雨下得久", {
    now: "2026-10-06T08:00:00+08:00",
  });
  assert.ok(!dueDisabled.results.some((item) => item.memory.id === duePromise.memory.id));
});

test(`sqlite: vault isolates secrets in dedicated storage and resolves ephemeral NMG_REF pointers on demand`, async () => {
  const directory = mkdtempSync(join(tmpdir(), `nmg-vault-sqlite-`));
  const backend = await openMemoryBackend({
    kind: "sqlite" as const,
    path: join(directory, "memory.sqlite"),
    namespace: "vault-tenant",
  });
  const engine = new MemoryEngine(backend);
  try {
    const hard = await engine.remember(
      {
        statement: "Deploy API token sk-test-vault-99887766 for billing",
        nodeName: "Deploy Secrets",
        evidence: "Bearer tok_abcdef1234567890",
      },
      "vault-hard",
    );
    assert.doesNotMatch(hard.memory.statement, /sk-test-vault-99887766/);
    assert.doesNotMatch(hard.history.content, /tok_abcdef1234567890/);
    const hardMarker = hard.memory.markers.find((m) => m.kind === "secret_store");
    assert.equal(hardMarker?.attributes?.count, "2");

    const hardRefMatch = /NMG_REF:([a-f0-9]{12})/.exec(hard.memory.statement);
    assert.ok(hardRefMatch, `expected NMG_REF pointer in ${hard.memory.statement}`);
    const hardPointer = hardRefMatch[0];

    const pem = await engine.remember(
      {
        statement:
          "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----",
        nodeName: "Deploy Key",
      },
      "vault-pem",
    );
    assert.equal(pem.memory.markers.find((m) => m.kind === "secret_store")?.attributes?.count, "1");
    assert.doesNotMatch(pem.memory.statement, /MIIEowIBAAKCAQEAtest/);

    const soft = await engine.remember(
      {
        statement: "Staging database password=vault-soft-pass",
        nodeName: "Staging DB",
      },
      "vault-soft",
    );
    assert.equal(
      soft.memory.markers.find((m) => m.kind === "secret_store")?.attributes?.count,
      "1",
    );
    assert.doesNotMatch(soft.memory.statement, /vault-soft-pass/);

    // Reusing an operationId with a different secret value triggers idempotency conflict
    // without overwriting the existing secret in secretStore.
    const idemFirst = await engine.remember(
      { statement: "Rotation token api_key=first-secret-value", nodeName: "Rotation" },
      "secret-idem",
    );
    const idemReplay = await engine.remember(
      { statement: "Rotation token api_key=first-secret-value", nodeName: "Rotation" },
      "secret-idem",
    );
    assert.equal(idemReplay.memory.id, idemFirst.memory.id);
    await assert.rejects(
      engine.remember(
        { statement: "Rotation token api_key=second-secret-value", nodeName: "Rotation" },
        "secret-idem",
      ),
      /different content/,
    );
    const idemPointer = /NMG_REF:[a-f0-9]{12}/.exec(idemFirst.memory.statement)![0];
    const idemResolved = await engine.get([idemPointer]);
    assert.match(idemResolved.results[0]!.memory.statement, /first-secret-value/);
    assert.doesNotMatch(idemResolved.results[0]!.memory.statement, /second-secret-value/);

    // Main entity storage holds no plaintext secret values.
    const reader = await backend.openRead();
    try {
      const storedMemories = await backend.scan(reader, { kind: "memory", limit: 100 });
      const storedHistory = await backend.scan(reader, { kind: "history", limit: 100 });
      const rawMain = JSON.stringify([...storedMemories, ...storedHistory]);
      assert.doesNotMatch(rawMain, /sk-test-vault-99887766/);
      assert.doesNotMatch(rawMain, /tok_abcdef1234567890/);
      assert.doesNotMatch(rawMain, /MIIEowIBAAKCAQEAtest/);
      assert.doesNotMatch(rawMain, /vault-soft-pass/);
    } finally {
      await backend.closeRead(reader);
    }

    // Normal search returns NMG_REF pointers and never reveals plaintext.
    const searchHits = await engine.search("billing");
    assert.equal(searchHits.results.length, 1);
    assert.ok(searchHits.results[0]!.memory.statement.includes(hardPointer));
    assert.doesNotMatch(JSON.stringify(searchHits), /sk-test-vault-99887766|tok_abcdef/);

    // Searching by NMG_REF pointer finds the record without leaking plaintext.
    const pointerSearch = await engine.search(hardPointer);
    assert.equal(pointerSearch.results.length, 1);
    assert.equal(pointerSearch.results[0]!.memory.id, hard.memory.id);
    assert.doesNotMatch(pointerSearch.results[0]!.memory.statement, /sk-test-vault-99887766/);

    // get([memoryId]) keeps pointer; get([pointer]) and revealSecrets return plaintext.
    const plainGet = await engine.get([hard.memory.id]);
    assert.ok(plainGet.results[0]!.memory.statement.includes(hardPointer));
    assert.doesNotMatch(plainGet.results[0]!.memory.statement, /sk-test-vault-99887766/);

    const resolvedByRef = await engine.get([hardPointer]);
    assert.match(resolvedByRef.results[0]!.memory.statement, /sk-test-vault-99887766/);
    assert.doesNotMatch(resolvedByRef.results[0]!.evidence.content, /tok_abcdef1234567890/);

    const resolvedBracketed = await engine.get([`[${hardPointer}]`]);
    assert.match(resolvedBracketed.results[0]!.memory.statement, /sk-test-vault-99887766/);

    const revealedAll = await engine.get([hard.memory.id], { revealSecrets: true });
    assert.match(revealedAll.results[0]!.memory.statement, /sk-test-vault-99887766/);
    assert.match(revealedAll.results[0]!.evidence.content, /tok_abcdef1234567890/);

    // Withdraw removes stored secrets and invalidates ephemeral pointers.
    await engine.withdraw(hard.memory.id, "withdraw-hard");
    const afterWithdraw = await engine.get([hardPointer]);
    assert.equal(afterWithdraw.results.length, 0);
  } finally {
    await backend.close();
    removeTempDirectory(directory);
  }
});

test("SQLite hybrid search reuses precomputed lexical candidates and ignores stale revisions", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-precomputed-lexical-"));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(directory, "memory.sqlite"),
    namespace: "precompute",
  });
  const engine = new MemoryEngine(backend, undefined, {
    searchGraph: createUnifiedSearchGraph("shortlist"),
  });
  try {
    const first = await engine.remember({
      statement: "orchid greenhouse schedules misting at dawn",
      nodeName: "Greenhouse",
    });
    const docs = backend.vectorIndex!.pending("stub-model", 8);
    backend.vectorIndex!.save("stub-model", docs, [[1, 0]]);

    const precomputed = await engine.precomputeHybridLexical("orchid misting", { limit: 5 });
    assert.ok(precomputed);
    assert.equal(precomputed.hits.size, 1);

    // Mutate precomputed hit bm25 in-memory to prove hybridCandidates actually consumes it
    // on matching revision rather than rescanning SQLite FTS.
    const baseline = await engine.search(
      "orchid misting",
      { limit: 5 },
      { indexId: "stub-model", vector: [1, 0], mode: "hybrid" },
    );
    const reused = await engine.search(
      "orchid misting",
      { limit: 5 },
      { indexId: "stub-model", vector: [1, 0], mode: "hybrid", precomputedLexical: precomputed },
    );
    assert.equal(reused.results.length, baseline.results.length);
    assert.equal(reused.results[0]?.memory.id, first.memory.id);
    assert.equal(reused.results[0]?.lexicalScore, baseline.results[0]?.lexicalScore);

    // Also prove precomputed map is directly consumed on matching revision by injecting a
    // hit into an empty precomputed query with zero literal overlap with the statement.
    const emptyPrecomputed = await engine.precomputeHybridLexical("unrelated", { limit: 5 });
    assert.ok(emptyPrecomputed);
    assert.equal(emptyPrecomputed.hits.size, 0);
    const cachedHit = precomputed.hits.get(first.memory.id)!;
    const baselineNoOverlap = await engine.search(
      "unrelated",
      { limit: 5 },
      { indexId: "stub-model", vector: [1, 0], mode: "hybrid" },
    );
    assert.equal(baselineNoOverlap.results[0]?.recallReason, "vector_match");
    const tampered = {
      ...emptyPrecomputed,
      hits: new Map([[first.memory.id, { ...cachedHit, bm25: 42 }]]),
    };
    const fromTampered = await engine.search(
      "unrelated",
      { limit: 5 },
      { indexId: "stub-model", vector: [1, 0], mode: "hybrid", precomputedLexical: tampered },
    );
    assert.equal(fromTampered.results[0]?.recallReason, "hybrid_match");

    // After a new write bumps revision, stale precomputedLexical is ignored safely.
    const second = await engine.remember({
      statement: "orchid misting schedule updated for winter",
      nodeName: "Greenhouse",
    });
    const docsAfter = backend.vectorIndex!.pending("stub-model", 8);
    backend.vectorIndex!.save("stub-model", docsAfter, [[1, 0]]);
    const afterWrite = await engine.search(
      "orchid misting winter",
      { limit: 5 },
      { indexId: "stub-model", vector: [1, 0], mode: "hybrid", precomputedLexical: precomputed },
    );
    assert.ok(afterWrite.results.some((row) => row.memory.id === second.memory.id));
  } finally {
    await backend.close();
    removeTempDirectory(directory);
  }
});

function timelineInput(
  sessionId: string,
  statement: string,
  sourceMessageId: string,
  role: "user" | "assistant" = "user",
) {
  return {
    statement,
    memoryType: "event" as const,
    importedEvidence: { sessionId, sourceMessageId, role, content: statement, sourceRef: null },
  };
}

test("duplicate timeline writes store lightweight placeholders and preserve ABC and ADE adjacency (non-numeric ids)", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-content-timeline-rowid-"));
  const dbPath = join(directory, "memory.sqlite");
  const backend = await openMemoryBackend({ kind: "sqlite", path: dbPath, namespace: "test" });
  t.after(async () => {
    await backend.close();
    removeTempDirectory(directory);
  });
  const engine = new MemoryEngine(backend);

  const b = await engine.remember(timelineInput("s1", "Turn B", "msg-s1-0"));
  const a1 = await engine.remember(timelineInput("s1", "Shared A", "msg-s1-1"));
  const c = await engine.remember(timelineInput("s1", "Turn C", "msg-s1-2"));
  const d = await engine.remember(timelineInput("s2", "Turn D", "msg-s2-0"));
  const a2 = await engine.remember(timelineInput("s2", "Shared A", "msg-s2-1"));
  const e = await engine.remember(timelineInput("s2", "Turn E", "msg-s2-2"));

  assert.equal(a2.memory.id, a1.memory.id);
  assert.equal(a2.memory.evidenceId, a1.history.id);
  assert.deepEqual(a2.memory.evidenceIds, [a1.history.id, a2.history.id]);
  assert.equal(a2.history.content, "");
  assert.equal(a2.history.sessionId, "s2");

  const view = await backend.openRead();
  try {
    const query = { kind: "memory" as const, limit: 10 };
    const neighborPairs = (src: typeof b.history) =>
      backend.adjacentSources!(view, src, query).map(
        (n) => [n.relation, n.entity.value.id] as const,
      );

    assert.deepEqual(neighborPairs(b.history), [["next_turn", a1.memory.id]]);
    assert.deepEqual(neighborPairs(c.history), [["previous_turn", a1.memory.id]]);
    assert.deepEqual(neighborPairs(d.history), [["next_turn", a1.memory.id]]);
    assert.deepEqual(neighborPairs(e.history), [["previous_turn", a1.memory.id]]);
    assert.deepEqual(neighborPairs(a1.history), [
      ["previous_turn", b.memory.id],
      ["next_turn", c.memory.id],
    ]);
    assert.deepEqual(neighborPairs(a2.history), [
      ["previous_turn", d.memory.id],
      ["next_turn", e.memory.id],
    ]);
  } finally {
    await backend.closeRead(view);
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const memCount = db.prepare("SELECT COUNT(*) AS n FROM nmg_memories").get() as { n: number };
    const srcCount = db.prepare("SELECT COUNT(*) AS n FROM nmg_sources").get() as { n: number };
    const evCount = db.prepare("SELECT COUNT(*) AS n FROM nmg_memory_evidence").get() as {
      n: number;
    };
    assert.equal(memCount.n, 5);
    assert.equal(srcCount.n, 6);
    assert.equal(evCount.n, 6);
  } finally {
    db.close();
  }
});

test("duplicate timeline writes preserve ABC and ADE adjacency (numeric ordinals) and inside one rememberMany batch", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-content-timeline-num-"));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(directory, "memory.sqlite"),
    namespace: "test",
  });
  t.after(async () => {
    await backend.close();
    removeTempDirectory(directory);
  });
  const engine = new MemoryEngine(backend);

  const [b, a1, c, d, a2, e] = await engine.rememberMany([
    timelineInput("s1", "Turn B", "0"),
    timelineInput("s1", "Shared A", "1"),
    timelineInput("s1", "Turn C", "2"),
    timelineInput("s2", "Turn D", "0"),
    timelineInput("s2", "Shared A", "1"),
    timelineInput("s2", "Turn E", "2"),
  ]);
  assert.ok(b && a1 && c && d && a2 && e);
  assert.equal(a2.memory.id, a1.memory.id);
  assert.deepEqual(a2.memory.evidenceIds, [a1.history.id, a2.history.id]);
  assert.equal(a2.history.content, "");

  const view = await backend.openRead();
  try {
    const query = { kind: "memory" as const, limit: 10 };
    const neighborPairs = (src: typeof b.history) =>
      backend.adjacentSources!(view, src, query).map(
        (n) => [n.relation, n.entity.value.id] as const,
      );

    assert.deepEqual(neighborPairs(d.history), [["next_turn", a1.memory.id]]);
    assert.deepEqual(neighborPairs(e.history), [["previous_turn", a1.memory.id]]);
    assert.deepEqual(neighborPairs(a1.history), [
      ["previous_turn", b.memory.id],
      ["next_turn", c.memory.id],
    ]);
    assert.deepEqual(neighborPairs(a2.history), [
      ["previous_turn", d.memory.id],
      ["next_turn", e.memory.id],
    ]);
  } finally {
    await backend.closeRead(view);
  }
});

test("SQLite untimed memories expose immutable increasing writeSequence and render (#N)", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-write-seq-"));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(directory, "memory.sqlite"),
    namespace: "test",
  });
  t.after(async () => {
    await backend.close();
    removeTempDirectory(directory);
  });
  const engine = new MemoryEngine(backend);

  const first = await engine.remember(timelineInput("s1", "Alpha cue first", "0"));
  const second = await engine.remember(timelineInput("s1", "Alpha cue second", "1"));
  const third = await engine.remember(timelineInput("s1", "Alpha cue third", "2"));
  // Adding a duplicate timeline placeholder must keep the canonical memory's writeSequence stable.
  await engine.remember(timelineInput("s2", "Alpha cue first", "0"));

  const context = await engine.search("Alpha cue", { limit: 10 });
  const byId = new Map(context.results.map((row) => [row.memory.id, row.evidence.writeSequence]));
  const s1 = byId.get(first.memory.id);
  const s2 = byId.get(second.memory.id);
  const s3 = byId.get(third.memory.id);
  assert.ok(s1 !== undefined && s2 !== undefined && s3 !== undefined);
  assert.ok(s1 < s2 && s2 < s3, `expected ${s1} < ${s2} < ${s3}`);

  const rendered = renderSearchSurface(context);
  assert.match(rendered, new RegExp(`\\(#${s1}\\) Alpha cue first`, "u"));
  assert.match(rendered, new RegExp(`\\(#${s2}\\) Alpha cue second`, "u"));
  assert.match(rendered, new RegExp(`\\(#${s3}\\) Alpha cue third`, "u"));
});
