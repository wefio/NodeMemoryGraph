import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { runAdaptivePolicy } from "../../evals/associative-gnn/adaptive-policy.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";

type Report = Awaited<ReturnType<typeof runAdaptivePolicy>>;

test("the adaptive-policy CLI keeps train and test domains separate and freezes admissible evidence", (t) => {
  const root = mkdtempSync(join(tmpdir(), "nmg-adaptive-policy-cli-"));
  t.after(() => removeTempDirectory(root));
  const report = run(root, "first");
  const replay = run(root, "replay");
  assert.ok(report.trainDomains.every((domain) => !report.heldoutDomains.includes(domain)));
  assert.equal(report.llmCalls, 0);
  assert.equal(report.cases.length, 10);
  assert.equal(report.trials.length, 64);
  assert.deepEqual(replay.models, report.models);
  assert.deepEqual(replay.trials.map(choice), report.trials.map(choice));

  for (const fixture of report.cases) {
    const rows = report.trials.filter(({ taskId }) => taskId === fixture.task.taskId);
    assert.equal(new Set(rows.map(({ primaryFingerprint }) => primaryFingerprint)).size, 1);
    assert.ok(rows.every((row) => row.reads <= report.budget.exactReads));
    assert.ok(rows.every((row) => row.discovery <= report.budget.discoveryCalls));
    assert.ok(rows.every((row) => row.chars <= report.budget.supplementChars));
    assert.ok(rows.every((row) => row.supplementalIds.every((id) => !row.primaryIds.includes(id))));
  }
  checkApplicability(report);
  checkLocator(report);
});

function run(root: string, name: string): Report {
  const entry = fileURLToPath(
    new URL("../../evals/associative-gnn/adaptive-policy.ts", import.meta.url),
  );
  const out = join(root, name);
  execFileSync(process.execPath, [
    "--experimental-strip-types",
    entry,
    "--out",
    out,
    "--train",
    "2",
    "--heldout",
    "1",
    "--repeats",
    "1",
  ]);
  return JSON.parse(readFileSync(join(out, "report.json"), "utf8")) as Report;
}

function choice(row: Report["trials"][number]) {
  return Object.fromEntries(
    Object.entries(row).filter(
      ([key]) => key !== "extraMs" && key !== "totalMs" && key !== "primaryFingerprint",
    ),
  );
}

function checkApplicability(report: Report) {
  const id = report.cases.find(({ control }) => control === "exception_control")!.task
    .requiredIds[0]!;
  const ordinary = report.trials.filter(({ archetype }) => archetype === "stale_supersession");
  const allowed = report.trials.filter(({ archetype }) => archetype === "exception_control");
  assert.equal(ordinary.length, 4);
  assert.equal(allowed.length, 4);
  for (const row of ordinary) {
    assert.ok(row.excludedPrimaryIds.includes(id));
    assert.ok(!row.primaryIds.includes(id) && !row.supplementalIds.includes(id));
  }
  assert.ok(allowed.every((row) => row.primaryIds.includes(id)));
}

function checkLocator(report: Report) {
  const { chain } = report.cases.find(({ suite }) => suite === "evidence_locator")!;
  assert.ok(chain);
  const learned = report.trials.filter(
    ({ suite, arm }) => suite === "evidence_locator" && arm === "learned",
  );
  const full = learned.find(({ ablation }) => ablation === "full")!;
  const readBridge = full.trace.findIndex(
    ({ kind, source }) => kind === "get" && source === chain.c,
  );
  const lookup = full.trace.findIndex(
    ({ kind, query }) => kind === "lookup" && query === chain.locator,
  );
  const readDestination = full.trace.findIndex(
    ({ kind, source }) => kind === "get" && source === chain.d,
  );
  assert.ok(readBridge >= 0 && readBridge < lookup && lookup < readDestination);
  assert.equal(learned.length, 4);
  for (const row of learned.filter(({ ablation }) => ablation !== "full")) {
    assert.equal(row.reachedD, false);
    assert.ok(!row.trace.some(({ kind }) => kind === "lookup"));
  }
}
