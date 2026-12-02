import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  archiveOrStage,
  flushArchives,
  pendingArchives,
  stageArchive,
  stagingDirFor,
} from "../../src/host/ops/archive-staging.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";

function freshDir(): string {
  return mkdtempSync(join(tmpdir(), "nmg-staging-"));
}

const ENTRY = {
  sessionId: "sess_abc123",
  sessionFile: "session.jsonl",
  projectDir: "proj",
  archivedAt: "2026-08-04T10:00:00.000Z",
  reason: "quit",
};

test("successful shutdown archive releases its deadline rather than keeping Node alive", async () => {
  const dir = freshDir();
  const timeoutCount = () =>
    process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length;
  const before = timeoutCount();
  try {
    assert.equal(await archiveOrStage(dir, ENTRY, async () => "ok", 5_000), "remembered");
    assert.equal(timeoutCount(), before, "a completed archive must not retain its deadline");
  } finally {
    removeTempDirectory(dir);
  }
});

test("archive deadline still stages a stalled write and allows teardown", async () => {
  const dir = freshDir();
  try {
    const result = await archiveOrStage(dir, ENTRY, () => new Promise(() => {}), 1);
    assert.equal(result, "staged");
    assert.equal(pendingArchives(dir)[0]?.sessionId, ENTRY.sessionId);
  } finally {
    removeTempDirectory(dir);
  }
});

test("stageArchive writes atomically and pendingArchives reads it back", () => {
  const dir = freshDir();
  const path = stageArchive(dir, ENTRY);
  assert.ok(path.endsWith("sess_abc123.json"));
  const pending = pendingArchives(dir);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].sessionId, "sess_abc123");
  assert.equal(pending[0].reason, "quit");
  // No .tmp leftovers.
  assert.ok(!readdirSync(dir).some((name) => name.endsWith(".tmp")));
  removeTempDirectory(dir);
});

test("stageArchive is idempotent per sessionId (overwrite, one file)", () => {
  const dir = freshDir();
  stageArchive(dir, ENTRY);
  stageArchive(dir, { ...ENTRY, summary: "updated" });
  const pending = pendingArchives(dir);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].summary, "updated");
  removeTempDirectory(dir);
});

test("pendingArchives drops corrupt files defensively", () => {
  const dir = freshDir();
  stageArchive(dir, ENTRY);
  writeFileSync(join(dir, "corrupt.json"), "{not json", "utf8");
  const pending = pendingArchives(dir);
  assert.equal(pending.length, 1);
  // Corrupt file was removed.
  assert.ok(!readdirSync(dir).includes("corrupt.json"));
  removeTempDirectory(dir);
});

test("flushArchives sends bounded batches and deletes entries only after batch success", async () => {
  const dir = freshDir();
  stageArchive(dir, ENTRY);
  stageArchive(dir, { ...ENTRY, sessionId: "sess_other" });
  stageArchive(dir, { ...ENTRY, sessionId: "sess_third" });
  const batches: string[][] = [];
  const n = await flushArchives(
    dir,
    async (entries) => {
      batches.push(entries.map((entry) => entry.sessionId));
    },
    2,
  );
  const flushed = batches.flat();
  assert.deepEqual(
    batches.map((batch) => batch.length),
    [2, 1],
  );
  assert.equal(n, 3);
  assert.deepEqual(flushed.sort(), ["sess_abc123", "sess_other", "sess_third"]);
  assert.equal(pendingArchives(dir).length, 0);
  removeTempDirectory(dir);
});

test("flushArchives keeps the whole failed batch for the next startup", async () => {
  const dir = freshDir();
  stageArchive(dir, ENTRY);
  await assert.rejects(
    flushArchives(dir, async () => {
      throw new Error("daemon down");
    }),
  );
  // Entry remains staged for the next startup.
  assert.equal(pendingArchives(dir).length, 1);
  removeTempDirectory(dir);
});

test("archiveOrStage remembers on success and stages on failure/timeout", async () => {
  const dir = freshDir();
  const ok = await archiveOrStage(dir, ENTRY, async () => "ok", 100);
  assert.equal(ok, "remembered");
  assert.equal(pendingArchives(dir).length, 0);

  const staged = await archiveOrStage(
    dir,
    { ...ENTRY, sessionId: "sess_fail" },
    async () => {
      throw new Error("rpc failed");
    },
    100,
  );
  assert.equal(staged, "staged");
  assert.equal(pendingArchives(dir).length, 1);
  assert.equal(pendingArchives(dir)[0].sessionId, "sess_fail");
  removeTempDirectory(dir);
});

test("archiveOrStage never throws (shutdown must proceed to teardown)", async () => {
  const dir = freshDir();
  // Both remember and staging fail; the call still resolves.
  const result = await archiveOrStage(
    join(dir, "nested", "missing"),
    ENTRY,
    async () => {
      throw new Error("rpc failed");
    },
    50,
  );
  assert.equal(result, "staged");
  removeTempDirectory(dir);
});

test("stagingDirFor scopes to the project", () => {
  assert.equal(stagingDirFor("proj"), join("proj", ".nmg", "archive-staging"));
});
