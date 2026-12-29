import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openMemoryBackend } from "../../../src/backends/open.ts";
import { MemoryEngine } from "../../../src/engine/engine.ts";
import { followUpEdgeId } from "../../../src/engine/follow-up-edges.ts";
import { compactSearchContext } from "../../../src/surface/search-projection.ts";
import { searchCandidateText } from "../../../src/surface/emitters/text/search.ts";

async function withTempEngine(
  fn: (engine: MemoryEngine, dir: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "nmg-follow-up-"));
  let time = Date.parse("2026-12-29T10:00:00.000Z");
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(dir, "memory.db"),
    namespace: "follow-up-test",
  });
  const engine = new MemoryEngine(backend, () => {
    time += 1000;
    return new Date(time).toISOString();
  });
  try {
    await fn(engine, dir);
  } finally {
    await backend.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("followed_by persists stats in SQLite ext_json and leaves normal relations clean", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-follow-up-rt-"));
  const dbPath = join(dir, "memory.db");
  try {
    const backend1 = await openMemoryBackend({ kind: "sqlite", path: dbPath, namespace: "rt" });
    const engine1 = new MemoryEngine(backend1, () => "2026-12-29T10:00:00.000Z");
    const a = await engine1.remember({
      statement: "PR is merged into main branch",
      nodeName: "workflow",
      evidence: "PR is merged into main branch",
    });
    const b = await engine1.remember({
      statement: "Sync the local Antigravity plugin",
      nodeName: "workflow",
      evidence: "Sync the local Antigravity plugin",
    });
    const normal = await engine1.linkMemories({
      sourceMemoryId: a.memory.id,
      targetMemoryId: b.memory.id,
      type: "related_to",
    });
    assert.equal("followUp" in normal, false);

    await engine1.recordFollowUp({
      sourceMemoryId: a.memory.id,
      targetMemoryId: b.memory.id,
      sessionId: "s1",
    });
    await engine1.recordFollowUp({
      sourceMemoryId: a.memory.id,
      targetMemoryId: b.memory.id,
      sessionId: "s2",
    });
    await engine1.recordFollowUp({
      sourceMemoryId: a.memory.id,
      targetMemoryId: b.memory.id,
      sessionId: "s3",
    });
    await backend1.close();

    const backend2 = await openMemoryBackend({ kind: "sqlite", path: dbPath, namespace: "rt" });
    const view = await backend2.openRead();
    try {
      const id = followUpEdgeId("rt", a.memory.id, b.memory.id);
      const rows = await backend2.scan(view, { kind: "memoryRelation", ids: [id] });
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.kind, "memoryRelation");
      assert.equal(rows[0]!.value.relationType, "followed_by");
      assert.equal(rows[0]!.value.origin, "follow_up");
      assert.deepEqual(rows[0]!.value.followUp, {
        hits: 3,
        trials: 3,
        lastSeenAt: "2026-12-29T10:00:00.000Z",
        lastHitSessionId: "s3",
        lastTrialSessionId: "s3",
      });
      const normalRows = await backend2.scan(view, { kind: "memoryRelation", ids: [normal.id] });
      assert.equal(normalRows.length, 1);
      assert.equal(normalRows[0]!.kind, "memoryRelation");
      assert.equal("followUp" in normalRows[0]!.value, false);
    } finally {
      await backend2.closeRead(view);
      await backend2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("follow-up dedups per session, blocks self-reinforcement, and renders [follow-up hits/trials sess]", async () => {
  await withTempEngine(async (engine) => {
    const a = await engine.remember({
      statement: "Pull request merged cleanly",
      evidence: "Pull request merged cleanly",
    });
    const b = await engine.remember({
      statement: "Rebuild and sync local plugin bundle",
      evidence: "Rebuild and sync local plugin bundle",
    });

    // Same-session retries count as a single observation.
    await engine.recordFollowUp({
      sourceMemoryId: a.memory.id,
      targetMemoryId: b.memory.id,
      sessionId: "s1",
    });
    await engine.recordFollowUp({
      sourceMemoryId: a.memory.id,
      targetMemoryId: b.memory.id,
      sessionId: "s1",
    });
    await engine.recordFollowUp({
      sourceMemoryId: a.memory.id,
      targetMemoryId: b.memory.id,
      sessionId: "s1",
    });
    const beforeThreshold = await engine.search("Pull request merged cleanly", { limit: 5 });
    assert.equal(
      beforeThreshold.results.some((r) => r.memory.id === b.memory.id && r.followUp),
      false,
    );

    // System/assistant-initiated suggestion cannot increment hits.
    const selfTrial = await engine.recordFollowUp({
      sourceMemoryId: a.memory.id,
      targetMemoryId: b.memory.id,
      sessionId: "s2",
      outcome: "hit",
      userInitiated: false,
    });
    assert.equal(selfTrial.followUp?.hits, 1);
    assert.equal(selfTrial.followUp?.trials, 2);

    // Three more user-initiated sessions reach 4/5 (0.8 >= 0.5).
    for (const sid of ["s3", "s4", "s5"]) {
      await engine.recordFollowUp({
        sourceMemoryId: a.memory.id,
        targetMemoryId: b.memory.id,
        sessionId: sid,
      });
    }

    const ctx = await engine.search("Pull request merged cleanly", { limit: 5 });
    const followUp = ctx.results.find((r) => r.memory.id === b.memory.id);
    assert.ok(followUp, "expected follow-up target to be surfaced");
    assert.deepEqual(followUp.followUp, { hits: 4, trials: 5, sourceMemoryId: a.memory.id });

    const compact = compactSearchContext(ctx);
    const candidate = compact.candidates.find((c) => c.id === b.memory.id);
    assert.ok(candidate);
    const rendered = searchCandidateText({
      kind: "search_candidate",
      purpose: "material",
      payload: candidate,
    });
    assert.match(rendered, /\[follow-up 4\/5 sess\]/u);
  });
});

test("follow-up edges extinguish naturally when misses drop probability below 0.5", async () => {
  await withTempEngine(async (engine) => {
    const a = await engine.remember({
      statement: "Release tag pushed to origin",
      evidence: "Release tag pushed to origin",
    });
    const b = await engine.remember({
      statement: "Draft changelog release announcement",
      evidence: "Draft changelog release announcement",
    });

    for (const sid of ["s1", "s2", "s3"]) {
      await engine.recordFollowUp({
        sourceMemoryId: a.memory.id,
        targetMemoryId: b.memory.id,
        sessionId: sid,
      });
    }
    const active = await engine.search("Release tag pushed", { limit: 5 });
    assert.ok(active.results.some((r) => r.memory.id === b.memory.id && r.followUp));

    // Four sessions without follow-up -> 3/7 (~0.43 < 0.5) => dormant.
    for (const sid of ["s4", "s5", "s6", "s7"]) {
      await engine.recordFollowUp({
        sourceMemoryId: a.memory.id,
        targetMemoryId: b.memory.id,
        sessionId: sid,
        outcome: "miss",
      });
    }
    const dormant = await engine.search("Release tag pushed", { limit: 5 });
    assert.equal(
      dormant.results.some((r) => r.memory.id === b.memory.id && r.followUp),
      false,
    );
  });
});

test("suppressFollowUp stops persisted resurfacing and stays suppressed on new observations", async () => {
  await withTempEngine(async (engine) => {
    const a = await engine.remember({
      statement: "Nightly benchmark finished running",
      evidence: "Nightly benchmark finished running",
    });
    const b = await engine.remember({
      statement: "Generate markdown comparison table",
      evidence: "Generate markdown comparison table",
    });

    for (const sid of ["s1", "s2", "s3", "s4"]) {
      await engine.recordFollowUp({
        sourceMemoryId: a.memory.id,
        targetMemoryId: b.memory.id,
        sessionId: sid,
      });
    }
    const before = await engine.search("Nightly benchmark finished", { limit: 5 });
    assert.ok(before.results.some((r) => r.memory.id === b.memory.id && r.followUp));

    const suppressed = await engine.suppressFollowUp({
      sourceMemoryId: a.memory.id,
      targetMemoryId: b.memory.id,
    });
    assert.equal(suppressed.status, "demoted");
    assert.equal(suppressed.followUp?.suppressed, true);

    // Observations after explicit suppression must not resurrect the edge.
    await engine.recordFollowUp({
      sourceMemoryId: a.memory.id,
      targetMemoryId: b.memory.id,
      sessionId: "s5",
    });
    const after = await engine.search("Nightly benchmark finished", { limit: 5 });
    assert.equal(
      after.results.some((r) => r.memory.id === b.memory.id),
      false,
    );
  });
});

test("online cross-session successor consensus surfaces [follow-up 3/3 sess] and respects suppression", async () => {
  await withTempEngine(async (engine) => {
    const anchors: string[] = [];
    const successors: string[] = [];
    for (const sid of ["sess-a", "sess-b", "sess-c"]) {
      const a = await engine.remember({
        statement: `Deployment pipeline green in ${sid}`,
        evidence: `Deployment pipeline green in ${sid}`,
        importedEvidence: {
          sessionId: sid,
          sourceMessageId: "1",
          role: "user",
          sourceRef: null,
          content: `Deployment pipeline green in ${sid}`,
        },
        sourceActor: "user",
      });
      const b = await engine.remember({
        statement: "Verify production health checks",
        evidence: `Verify production health checks (${sid})`,
        importedEvidence: {
          sessionId: sid,
          sourceMessageId: "2",
          role: "user",
          sourceRef: null,
          content: `Verify production health checks (${sid})`,
        },
        sourceActor: "user",
      });
      anchors.push(a.memory.id);
      successors.push(b.memory.id);
    }

    const before = await engine.search("Deployment pipeline green", { limit: 10 });
    const surfaced = before.results.find((r) => r.followUp !== undefined);
    assert.ok(surfaced, "expected online cross-session follow-up consensus to surface");
    assert.equal(surfaced.followUp?.hits, 3);
    assert.equal(surfaced.followUp?.trials, 3);
    assert.equal(surfaced.memory.statement, "Verify production health checks");

    // Suppressing the anchor->successor pair hides the consensus signal before context assembly.
    await engine.suppressFollowUp({
      sourceMemoryId: anchors[0]!,
      targetMemoryId: successors[0]!,
    });
    const after = await engine.search("Deployment pipeline green", { limit: 10 });
    assert.equal(
      after.results.some((r) => r.followUp !== undefined),
      false,
    );
  });
});
