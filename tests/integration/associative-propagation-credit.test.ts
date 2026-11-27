import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { runPropagationCredit } from "../../evals/associative-gnn/propagation-credit.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";

test("propagation credit holds candidates fixed and scores a new edge only after reading its source", (t) => {
  const out = mkdtempSync(join(tmpdir(), "nmg-propagation-credit-cli-"));
  t.after(() => removeTempDirectory(out));
  const entry = fileURLToPath(
    new URL("../../evals/associative-gnn/propagation-credit.ts", import.meta.url),
  );
  execFileSync(process.execPath, [
    "--experimental-strip-types",
    entry,
    "--out",
    out,
    "--train",
    "1",
    "--heldout",
    "1",
    "--epochs",
    "1",
    "--repeats",
    "1",
  ]);
  const report = JSON.parse(readFileSync(join(out, "report.json"), "utf8")) as Awaited<
    ReturnType<typeof runPropagationCredit>
  >;
  assert.equal(report.llmCalls, 0);
  assert.equal(report.trials.length, 96);
  assert.equal(report.training.rootLabels.length, 24);
  assert.notDeepEqual(report.models.gold.layers, report.models.delayed.layers);
  const fixture = report.cases.find(
    ({ kind, route }) => kind === "joint" && route === "read_lookup",
  )!;
  const rows = report.trials.filter(({ taskId }) => taskId === fixture.task.taskId);
  assert.equal(new Set(rows.map(({ fingerprint }) => fingerprint)).size, 1);
  assert.equal(new Set(rows.map(({ startedWith }) => startedWith.join(","))).size, 1);
  assert.ok(
    rows.every(
      (row) => row.startedWith.includes(fixture.c) && !row.startedWith.includes(fixture.d),
    ),
  );
  const rule = rows.filter(({ arm }) => arm === "fixed_rule");
  const full = rule.find(({ mask }) => mask === "both")!;
  assert.equal(full.diagnosis, 1);
  assert.deepEqual(full.queryLinks, [{ sourceMemoryId: fixture.c, targetMemoryId: fixture.d }]);
  const first = full.trace.findIndex(({ kind, source }) => kind === "get" && source === fixture.c);
  const lookup = full.trace.findIndex(
    ({ kind, source }) => kind === "lookup" && source === fixture.c,
  );
  const last = full.trace.findIndex(({ kind, source }) => kind === "get" && source === fixture.d);
  assert.ok(first >= 0 && first < lookup && lookup < last);
  assert.ok(
    rule
      .filter(({ mask }) => mask !== "both")
      .every(({ diagnosis, readC, lookedUp }) => !diagnosis && !readC && !lookedUp),
  );
});
