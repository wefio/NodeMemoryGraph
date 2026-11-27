import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { runEvidenceExpansion } from "../../evals/associative-gnn/evidence-expansion.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";

test("evidence expansion CLI keeps the default page fixed and opens a locator before following it", (t) => {
  const out = mkdtempSync(join(tmpdir(), "nmg-evidence-expansion-cli-"));
  t.after(() => removeTempDirectory(out));
  const entry = fileURLToPath(
    new URL("../../evals/associative-gnn/evidence-expansion.ts", import.meta.url),
  );
  execFileSync(process.execPath, [
    "--experimental-strip-types",
    entry,
    "--out",
    out,
    "--domains",
    "1",
    "--repeats",
    "1",
  ]);
  const report = JSON.parse(readFileSync(join(out, "report.json"), "utf8")) as Awaited<
    ReturnType<typeof runEvidenceExpansion>
  >;
  assert.equal(report.llmCalls, 0);
  assert.equal(report.cases.length, 8);
  const fixture = report.cases.find(({ suite }) => suite === "evidence_locator")!;
  assert.ok(fixture.chain);
  const { c, d, locator } = fixture.chain;
  const rows = report.trials.filter(({ taskId }) => taskId === fixture.task.taskId);
  assert.equal(rows.length, 16);
  for (const row of rows) {
    assert.equal(row.primaryFingerprint, fixture.primary.fingerprint);
    assert.ok(row.discoveryCalls <= report.budget.discoveryCalls);
    assert.ok(row.reads <= report.budget.exactReads);
    assert.ok(row.chars <= report.budget.supplementChars);
  }
  const fixed = rows.find((row) => row.ablation === "full" && row.arm === "fixed_multiround")!;
  const adaptive = rows.find((row) => row.ablation === "full" && row.arm === "read_then_expand")!;
  assert.equal(fixed.openedBridge, true);
  assert.equal(fixed.disclosedDestination, false);
  assert.equal(adaptive.diagnosisSuccess, 1);
  const bridgeRead = adaptive.trace.findIndex(({ kind, source }) => kind === "get" && source === c);
  const lookup = adaptive.trace.findIndex((row) => row.kind === "lookup" && row.query === locator);
  const destinationRead = adaptive.trace.findIndex(
    ({ kind, source }) => kind === "get" && source === d,
  );
  assert.ok(bridgeRead >= 0 && bridgeRead < lookup && lookup < destinationRead);
  for (const row of rows.filter(
    ({ arm, ablation }) => arm === "read_then_expand" && ablation !== "full",
  )) {
    assert.equal(row.openedBridge, false);
    assert.equal(row.disclosedDestination, false);
    assert.equal(row.usedLocator, false);
  }
});
