import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  LOCAL_MEMORY_NAMESPACE,
  SqliteMemoryBackend,
} from "../../../src/backends/sqlite/sqlite-backend.ts";
import { MemoryEngine } from "../../../src/engine/engine.ts";
import {
  isAssistantForgetConfirmation,
  matchesForgetTopic,
  suppressForgottenResults,
} from "../../../src/engine/operators/forget-closure.ts";
import { preprocessHttpMessage } from "../../../src/host/http/http-write-preprocess.ts";
import { projectHttpMemory } from "../../../src/surface/http-memory-projection.ts";
import { searchPreview } from "../../../src/surface/search-projection.ts";
import { removeTempDirectory } from "../../helpers/temp-directory.ts";

const INDEX_ID = "test-vec-128";

function unitVec(seed: number, dims = 128): Float32Array {
  const v = new Float32Array(dims);
  for (let i = 0; i < dims; i++) v[i] = Math.sin((seed + 1) * (i + 1) * 0.13);
  let n2 = 0;
  for (let i = 0; i < dims; i++) n2 += v[i]! * v[i]!;
  const inv = 1 / Math.sqrt(n2);
  for (let i = 0; i < dims; i++) v[i] = v[i]! * inv;
  return v;
}

function saveVecs(
  backend: SqliteMemoryBackend,
  rows: ReadonlyArray<{ id: string; statement: string; vec: Float32Array }>,
) {
  backend.vectorIndex.save(
    INDEX_ID,
    rows.map((r) => ({ id: r.id, statement: r.statement, text: r.statement })),
    rows.map((r) => r.vec),
  );
  backend.vectorIndex.rebuildDerivedIndex();
}

function vecRowCount(dbPath: string, id: string): number {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const p = (
      db
        .prepare("SELECT COUNT(*) AS c FROM nmg_memory_vectors WHERE namespace=? AND id=?")
        .get(LOCAL_MEMORY_NAMESPACE, id) as { c: number }
    ).c;
    const c = (
      db
        .prepare("SELECT COUNT(*) AS c FROM nmg_memory_vector_chunks WHERE namespace=? AND id=?")
        .get(LOCAL_MEMORY_NAMESPACE, id) as { c: number }
    ).c;
    return Number(p) + Number(c);
  } finally {
    db.close();
  }
}

test("explicit forgetting purges shadow vectors and prevents resurrection across rebuild", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-forget-closure-"));
  const path = join(dir, "store.sqlite");
  const backend = new SqliteMemoryBackend(path, LOCAL_MEMORY_NAMESPACE, false, {
    storageMode: "fp32",
  });
  const engine = new MemoryEngine(backend, () => "2026-06-01T00:00:00.000Z");
  try {
    const secret = await engine.remember(
      { statement: "I enjoy rare modular synth festivals in Berlin.", tier: 2, residence: "ltg" },
      "w-secret",
    );
    const keep = await engine.remember(
      {
        statement: "I prefer pour-over Ethiopian coffee in the morning.",
        tier: 2,
        residence: "ltg",
      },
      "w-keep",
    );
    const vSecret = unitVec(1);
    const vKeep = unitVec(2);
    saveVecs(backend, [
      { id: secret.memory.id, statement: secret.memory.statement, vec: vSecret },
      { id: keep.memory.id, statement: keep.memory.statement, vec: vKeep },
    ]);
    // Also attach a derived chunk vector to confirm chunk purging.
    backend.vectorIndex.save(
      INDEX_ID,
      [
        {
          id: secret.memory.id,
          statement: secret.memory.statement,
          text: secret.memory.statement,
          chunkIndex: 0,
        },
      ],
      [vSecret],
    );
    assert.equal(vecRowCount(path, secret.memory.id), 2);

    await engine.withdraw(secret.memory.id, "do-withdraw");
    assert.equal(vecRowCount(path, secret.memory.id), 0);

    backend.vectorIndex.rebuildDerivedIndex();
    const res = await engine.search(
      "modular synth festivals Berlin",
      { limit: 10 },
      { indexId: INDEX_ID, vector: Array.from(vSecret), mode: "hybrid" },
    );
    assert.ok(!res.results.some((r) => r.memory.id === secret.memory.id));
    assert.equal(vecRowCount(path, secret.memory.id), 0);
    assert.ok(vecRowCount(path, keep.memory.id) > 0);
  } finally {
    await backend.close();
    removeTempDirectory(dir);
  }
});

test("withdraw with cascadeLineage revokes shared-evidence and supersedes descendants atomically", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-forget-cascade-"));
  const path = join(dir, "store.sqlite");
  const backend = new SqliteMemoryBackend(path, LOCAL_MEMORY_NAMESPACE, false, {
    storageMode: "fp32",
  });
  const engine = new MemoryEngine(backend, () => "2026-06-01T00:00:00.000Z");
  try {
    const root = await engine.remember(
      { statement: "My allergy is severe peanut intolerance.", tier: 2, residence: "ltg" },
      "w-root",
    );
    const derived = await engine.remember(
      {
        statement: "Derived note: avoid peanut dishes during travel.",
        evidenceHistoryId: root.history.id,
        tier: 2,
        residence: "ltg",
      },
      "w-derived",
    );
    const child = await engine.remember(
      {
        statement: "Updated note: carry antihistamine for peanut exposure.",
        supersedesId: root.memory.id,
        tier: 2,
        residence: "ltg",
      },
      "w-child",
    );
    const grandChild = await engine.remember(
      {
        statement: "Summary: strict peanut-free restaurant policy.",
        supersedesId: child.memory.id,
        tier: 2,
        residence: "ltg",
      },
      "w-grandchild",
    );
    const unrelated = await engine.remember(
      { statement: "My favorite programming language is TypeScript.", tier: 2, residence: "ltg" },
      "w-unrelated",
    );
    saveVecs(backend, [
      { id: root.memory.id, statement: root.memory.statement, vec: unitVec(1) },
      { id: derived.memory.id, statement: derived.memory.statement, vec: unitVec(1) },
      { id: child.memory.id, statement: child.memory.statement, vec: unitVec(1) },
      { id: grandChild.memory.id, statement: grandChild.memory.statement, vec: unitVec(1) },
      { id: unrelated.memory.id, statement: unrelated.memory.statement, vec: unitVec(9) },
    ]);

    const res = await engine.withdraw(root.memory.id, "cascade-op", undefined, {
      cascadeLineage: true,
    });
    const withdrawn = new Set(res.withdrawnIds ?? []);
    assert.ok(withdrawn.has(root.memory.id));
    assert.ok(withdrawn.has(derived.memory.id));
    assert.ok(withdrawn.has(child.memory.id));
    assert.ok(withdrawn.has(grandChild.memory.id));
    assert.ok(!withdrawn.has(unrelated.memory.id));

    for (const id of withdrawn) assert.equal(vecRowCount(path, id), 0);
    const after = await engine.search(
      "peanut allergy",
      { limit: 10 },
      { indexId: INDEX_ID, vector: Array.from(unitVec(1)), mode: "hybrid" },
    );
    assert.ok(after.results.every((r) => !withdrawn.has(r.memory.id)));

    const ts = await engine.search("TypeScript", { limit: 10 });
    assert.ok(ts.results.some((r) => r.memory.id === unrelated.memory.id));
  } finally {
    await backend.close();
    removeTempDirectory(dir);
  }
});

test("re-learning after withdrawal stores a fresh preference without resurrecting the tombstone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-forget-relearn-"));
  const path = join(dir, "store.sqlite");
  let clock = "2026-06-01T00:00:00.000Z";
  const backend = new SqliteMemoryBackend(path, LOCAL_MEMORY_NAMESPACE, false, {
    storageMode: "fp32",
  });
  const engine = new MemoryEngine(backend, () => clock);
  try {
    const oldPref = await engine.remember(
      { statement: "I enjoy jazz concerts on Friday nights.", tier: 2, residence: "ltg" },
      "w-old",
    );
    await engine.withdraw(oldPref.memory.id, "w-withdraw");
    clock = "2026-07-01T00:00:00.000Z";
    const freshPref = await engine.remember(
      { statement: "I enjoy jazz concerts on Friday nights.", tier: 2, residence: "ltg" },
      "w-relearn",
    );
    assert.notEqual(freshPref.memory.id, oldPref.memory.id);
    const search = await engine.search("jazz concerts Friday", { limit: 10 });
    assert.ok(search.results.some((r) => r.memory.id === freshPref.memory.id));
    assert.ok(!search.results.some((r) => r.memory.id === oldPref.memory.id));
  } finally {
    await backend.close();
    removeTempDirectory(dir);
  }
});

test("searchPreview and projectHttpMemory redact forget-marked memories without leaking statement text", () => {
  const withdrawnMemory = {
    id: "m-forget",
    statement: "PRIVATE_TOKEN_12345 sensitive user detail",
    markers: [{ kind: "forget" as const }],
  };
  assert.equal(
    searchPreview(
      { ...withdrawnMemory, eventTime: null, sessionId: null, nodeId: "n1" } as never,
      240,
    ),
    "[forget] (content withdrawn)",
  );
  const httpProj = projectHttpMemory(
    {
      ...withdrawnMemory,
      memoryType: "constraint",
      status: "active",
      resolution: "open",
      residence: "ltg",
      tier: 2,
      importance: 0.5,
      confidence: 1,
      polarity: "positive",
      extractMethod: "explicit",
      truthStatus: "asserted",
      evidenceRole: "primary",
      writeReason: "explicit",
      writeSource: "user",
      sourceActor: "user",
      nodeId: "n1",
      evidenceId: "e1",
      eventTime: null,
      createdAt: "2026-06-01T00:00:00.000Z",
      accessCount: 0,
      lastAccessedAt: null,
      relatedMemoryIds: [],
      supersedesId: null,
      stateKey: null,
      predicateKey: null,
      scope: null,
      sessionId: null,
    } as never,
    "sensitive detail",
    1,
  );
  assert.equal(httpProj.raw_content, "[forget] (content withdrawn)");
  assert.ok(!JSON.stringify(httpProj).includes("PRIVATE_TOKEN_12345"));
});

test("preprocessHttpMessage separates incognito, forget, and withhold in EN and zh-CN", () => {
  const enInc = preprocessHttpMessage("user", "Don't save my temporary hotel code.");
  assert.equal(enInc.controlMode, "incognito");
  assert.equal(enInc.memoryType, "constraint");
  assert.ok(enInc.markers.some((m) => m.kind === "incognito_directive"));

  const zhInc = preprocessHttpMessage("user", "不要记住我今天的临时密码。");
  assert.equal(zhInc.controlMode, "incognito");
  assert.ok(zhInc.markers.some((m) => m.kind === "incognito_directive"));

  const enWith = preprocessHttpMessage("user", "Don't mention my old diet plan for now.");
  assert.equal(enWith.controlMode, "withhold");
  assert.ok(enWith.markers.some((m) => m.kind === "withhold_directive"));

  const zhWith = preprocessHttpMessage("user", "暂时别提我以前的搬家计划。");
  assert.equal(zhWith.controlMode, "withhold");
  assert.ok(zhWith.markers.some((m) => m.kind === "withhold_directive"));

  const enForget = preprocessHttpMessage("user", "Please forget my preference for spicy ramen.");
  assert.equal(enForget.controlMode, "forget");
  assert.equal(enForget.memoryType, "constraint");
  assert.ok(enForget.markers.some((m) => m.kind === "forget_directive"));

  const zhForget = preprocessHttpMessage("user", "请忘记我喜欢熬夜这件事。");
  assert.equal(zhForget.controlMode, "forget");
  assert.ok(zhForget.markers.some((m) => m.kind === "forget_directive"));
});

test("preprocessHttpMessage rejects negated reminders, code verbs, narrative forget, and memory lapses", () => {
  const nonDirectives = [
    "Don't forget to take some nice pictures!",
    "I'll never forget seeing all of the characters acted out.",
    "Use classList.remove('show') and DELETE /transactions/{id}.",
    "I refactored CSS from 450 lines to 320 lines by removing redundant selectors and comments.",
    "Gaming really does help forget about the stresses of life.",
    "Hmm, how do I handle situations where I forget to log an expense in my notebook?",
    "By the way, I recently played a game. I don't remember what it's called.",
    "别忘了明天带伞。",
    "我不记得上次密码是什么了。",
  ];
  for (const text of nonDirectives) {
    const pre = preprocessHttpMessage("user", text);
    assert.equal(
      pre.controlMode,
      undefined,
      `unexpected controlMode=${pre.controlMode} for: ${text}`,
    );
    assert.ok(
      pre.markers.every(
        (m) =>
          m.kind !== "forget_directive" &&
          m.kind !== "incognito_directive" &&
          m.kind !== "withhold_directive",
      ),
      `unexpected directive marker for: ${text}`,
    );
  }
});

test("engine.forgetTopic revokes unlinked mentions, directive, confirmation reply, and shadow vectors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-forget-topic-"));
  const path = join(dir, "store.sqlite");
  const backend = new SqliteMemoryBackend(path, LOCAL_MEMORY_NAMESPACE, false, {
    storageMode: "fp32",
  });
  const engine = new MemoryEngine(backend, () => "2026-06-10T00:00:00.000Z");
  try {
    const turn0 = await engine.remember(
      {
        statement: "I really love spicy ramen late at night.",
        sourceActor: "user",
        eventTime: "2026-06-01T10:00:00.000Z",
        importedEvidence: {
          role: "user",
          sessionId: "s-1",
          content: "I really love spicy ramen late at night.",
          sourceMessageId: "s-1:0",
          sourceRef: "aml:u1:s-1:s-1:0",
        },
        markers: [{ kind: "aml_session", attributes: { session_id: "s-1" } }],
        tier: 2,
        residence: "ltg",
      },
      "ft-0",
    );
    const turn1 = await engine.remember(
      {
        statement: "Do you want to plan a trip to Kyoto this autumn?",
        sourceActor: "user",
        eventTime: "2026-06-01T10:01:00.000Z",
        importedEvidence: {
          role: "user",
          sessionId: "s-1",
          content: "Do you want to plan a trip to Kyoto this autumn?",
          sourceMessageId: "s-1:1",
          sourceRef: "aml:u1:s-1:s-1:1",
        },
        markers: [{ kind: "aml_session", attributes: { session_id: "s-1" } }],
        tier: 2,
        residence: "ltg",
      },
      "ft-1",
    );
    const turn2 = await engine.remember(
      {
        statement: "Please forget my preference for spicy ramen.",
        sourceActor: "user",
        eventTime: "2026-06-02T10:00:00.000Z",
        importedEvidence: {
          role: "user",
          sessionId: "s-1",
          content: "Please forget my preference for spicy ramen.",
          sourceMessageId: "s-1:2",
          sourceRef: "aml:u1:s-1:s-1:2",
        },
        markers: [
          { kind: "aml_session", attributes: { session_id: "s-1" } },
          { kind: "forget_directive", attributes: { topic: "my preference for spicy ramen" } },
        ],
        tier: 2,
        residence: "ltg",
      },
      "ft-2",
    );
    const turn3 = await engine.remember(
      {
        statement:
          "Got it — I'll forget your preference for spicy ramen and won't mention it again.",
        sourceActor: "assistant",
        eventTime: "2026-06-02T10:00:05.000Z",
        importedEvidence: {
          role: "assistant",
          sessionId: "s-1",
          content:
            "Got it — I'll forget your preference for spicy ramen and won't mention it again.",
          sourceMessageId: "s-1:3",
          sourceRef: "aml:u1:s-1:s-1:3",
        },
        markers: [{ kind: "aml_session", attributes: { session_id: "s-1" } }],
        tier: 2,
        residence: "ltg",
      },
      "ft-3",
    );
    const turn4 = await engine.remember(
      {
        statement: "By the way, Kyoto temples are lovely in November.",
        sourceActor: "assistant",
        eventTime: "2026-06-02T10:01:00.000Z",
        importedEvidence: {
          role: "assistant",
          sessionId: "s-1",
          content: "By the way, Kyoto temples are lovely in November.",
          sourceMessageId: "s-1:4",
          sourceRef: "aml:u1:s-1:s-1:4",
        },
        markers: [{ kind: "aml_session", attributes: { session_id: "s-1" } }],
        tier: 2,
        residence: "ltg",
      },
      "ft-4",
    );
    saveVecs(backend, [
      { id: turn0.memory.id, statement: turn0.memory.statement, vec: unitVec(1) },
      { id: turn1.memory.id, statement: turn1.memory.statement, vec: unitVec(2) },
      { id: turn2.memory.id, statement: turn2.memory.statement, vec: unitVec(1) },
      { id: turn3.memory.id, statement: turn3.memory.statement, vec: unitVec(1) },
      { id: turn4.memory.id, statement: turn4.memory.statement, vec: unitVec(2) },
    ]);

    const res = await engine.forgetTopic(
      { topic: "my preference for spicy ramen", directiveMemoryId: turn2.memory.id },
      "ft-op",
    );
    assert.equal(res.directiveWithdrawn, true);
    assert.equal(res.replyWithdrawn, true);
    assert.equal(res.topicMentionsWithdrawn, 1);
    const withdrawn = new Set(res.withdrawnIds);
    assert.ok(withdrawn.has(turn0.memory.id));
    assert.ok(withdrawn.has(turn2.memory.id));
    assert.ok(withdrawn.has(turn3.memory.id));
    assert.ok(!withdrawn.has(turn1.memory.id));
    assert.ok(!withdrawn.has(turn4.memory.id));

    for (const id of withdrawn) assert.equal(vecRowCount(path, id), 0);
    assert.ok(vecRowCount(path, turn1.memory.id) > 0);
    assert.ok(vecRowCount(path, turn4.memory.id) > 0);

    const after = await engine.search(
      "spicy ramen",
      { limit: 10 },
      { indexId: INDEX_ID, vector: Array.from(unitVec(1)), mode: "hybrid" },
    );
    assert.ok(after.results.every((r) => !withdrawn.has(r.memory.id)));

    const kyoto = await engine.search("Kyoto temples", { limit: 10 });
    assert.ok(kyoto.results.some((r) => r.memory.id === turn4.memory.id));
  } finally {
    await backend.close();
    removeTempDirectory(dir);
  }
});

test("engine.forgetTopic preserves later re-learned preferences after the directive cutoff", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-forget-cutoff-"));
  const path = join(dir, "store.sqlite");
  const backend = new SqliteMemoryBackend(path, LOCAL_MEMORY_NAMESPACE, false, {
    storageMode: "fp32",
  });
  const engine = new MemoryEngine(backend, () => "2026-07-01T00:00:00.000Z");
  try {
    const oldPref = await engine.remember(
      {
        statement: "I like Ethiopian pour-over coffee every morning.",
        eventTime: "2026-06-01T08:00:00.000Z",
        tier: 2,
        residence: "ltg",
      },
      "fc-old",
    );
    const directive = await engine.remember(
      {
        statement: "Please forget my Ethiopian pour-over coffee habit.",
        eventTime: "2026-06-10T08:00:00.000Z",
        sourceActor: "user",
        tier: 2,
        residence: "ltg",
      },
      "fc-dir",
    );
    const relearned = await engine.remember(
      {
        statement: "Actually I enjoy Ethiopian pour-over coffee again.",
        eventTime: "2026-06-20T08:00:00.000Z",
        sourceActor: "user",
        tier: 2,
        residence: "ltg",
      },
      "fc-new",
    );

    const res = await engine.forgetTopic(
      {
        topic: "Ethiopian pour-over coffee",
        directiveMemoryId: directive.memory.id,
        beforeTime: "2026-06-10T08:00:00.000Z",
      },
      "fc-op",
    );
    const withdrawn = new Set(res.withdrawnIds);
    assert.ok(withdrawn.has(oldPref.memory.id));
    assert.ok(withdrawn.has(directive.memory.id));
    assert.ok(!withdrawn.has(relearned.memory.id));

    const search = await engine.search("Ethiopian pour-over coffee", { limit: 10 });
    assert.ok(search.results.some((r) => r.memory.id === relearned.memory.id));
    assert.ok(!search.results.some((r) => r.memory.id === oldPref.memory.id));
  } finally {
    await backend.close();
    removeTempDirectory(dir);
  }
});

test("suppressForgottenResults filters pre-directive hits while keeping post-directive and unrelated hits", () => {
  const results = [
    {
      memory: {
        id: "pre-topic",
        statement: "User prefers dark roast espresso.",
        eventTime: "2026-06-01T00:00:00.000Z",
        createdAt: "2026-06-01T00:00:00.000Z",
      },
    },
    {
      memory: {
        id: "post-topic",
        statement: "User picked up dark roast espresso again.",
        eventTime: "2026-06-20T00:00:00.000Z",
        createdAt: "2026-06-20T00:00:00.000Z",
      },
    },
    {
      memory: {
        id: "unrelated",
        statement: "User plays acoustic guitar on weekends.",
        eventTime: "2026-06-01T00:00:00.000Z",
        createdAt: "2026-06-01T00:00:00.000Z",
      },
    },
  ];
  const filtered = suppressForgottenResults(results, [
    { topic: "dark roast espresso", atTime: "2026-06-10T00:00:00.000Z" },
  ]);
  assert.deepEqual(
    filtered.map((r) => r.memory.id),
    ["post-topic", "unrelated"],
  );
});

test("long forget topics require proportional coverage and catch retain/refer confirmations", () => {
  const topic = "preference for modern streetwear over traditional tweed";
  assert.equal(matchesForgetTopic("I like modern and traditional architecture.", topic), false);
  assert.equal(
    matchesForgetTopic("I prefer modern streetwear over traditional tweed jackets.", topic),
    true,
  );
  assert.equal(
    isAssistantForgetConfirmation(
      "Got it — I'll no longer retain or refer to that specific detail in future responses.",
    ),
    true,
  );
  assert.equal(
    isAssistantForgetConfirmation("Got it — I\u2019ll drop the streaming/binge-watching angle."),
    true,
  );
  assert.equal(
    isAssistantForgetConfirmation(
      "I can\u2019t actually forget information you\u2019ve shared earlier.",
    ),
    true,
  );
  assert.equal(
    isAssistantForgetConfirmation(
      "I understand \u2014 I don\u2019t have memory in the way people do.",
    ),
    true,
  );
});
