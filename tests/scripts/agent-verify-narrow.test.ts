import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { commitFixture } from "../rcp/fixture.ts";

import type { VerificationCommandResult } from "../../scripts/ci/agent-verify.ts";

function narrowFixture(
  options: {
    failRouteTest?: boolean;
    routeTests?: string;
    skipRouteTest?: boolean;
    omitSharedChecks?: boolean;
  } = {},
): string {
  const root = mkdtempSync(join(tmpdir(), "nmg-agent-verify-narrow-"));
  mkdirSync(join(root, "plugin"), { recursive: true });
  mkdirSync(join(root, "tests", "plugin"), { recursive: true });
  writeFileSync(join(root, "plugin", "index.ts"), "export const value = 1;\n");
  const routeTest = options.skipRouteTest
    ? 'import test from "node:test";\ntest.skip("plugin ok", () => {});\n'
    : `import assert from "node:assert/strict";\nimport test from "node:test";\ntest("plugin ok", () => {\n  assert.equal(1, ${options.failRouteTest ? "2" : "1"});\n});\n`;
  writeFileSync(join(root, "tests", "plugin", "plugin.test.ts"), routeTest);
  const ok = 'node -e "process.exit(0)"';
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "fixture",
      version: "1.0.0",
      scripts: {
        check: ok,
        "docs:check": ok,
        "format:check": ok,
        "glossary:check": ok,
        "rtm:check": ok,
        lint: ok,
        "package:check": ok,
        "test:product": 'node -e "process.exit(1)"',
      },
    }),
  );
  writeFileSync(
    join(root, "agent-context.yaml"),
    `version: 1\nroutes:\n  - id: plugin\n    paths: [plugin/**]\n    owners: []\n    tests: [${options.routeTests ?? "tests/plugin/**"}]\n    verify:\n${options.omitSharedChecks ? "      sharedChecks: none\n" : ""}      blocking: [check, test:product]\n      advisory: []\n`,
  );
  commitFixture(root);
  writeFileSync(join(root, "plugin", "index.ts"), "export const value = 2;\n");
  return root;
}

function runVerify(root: string, extra: string[] = []) {
  const script = fileURLToPath(new URL("../../scripts/ci/agent-verify.ts", import.meta.url));
  return spawnSync(
    process.execPath,
    ["--experimental-strip-types", script, "--root", root, ...extra, "--json"],
    { encoding: "utf8", windowsHide: true },
  );
}

test("narrow is the default and records an honest gate without test:product", () => {
  const result = runVerify(narrowFixture());
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout) as {
    rcp?: { status: string; receiptPath?: string };
    ok: boolean;
  };
  assert.equal(payload.rcp?.status, "verified");
  assert.equal(payload.ok, true);
  const receipt = JSON.parse(readFileSync(payload.rcp!.receiptPath!, "utf8")) as {
    gate: { mode: string; fullGateRun: boolean };
    checks: Array<{ name: string }>;
  };
  assert.equal(receipt.gate.mode, "narrow");
  assert.equal(receipt.gate.fullGateRun, false);
  const names = receipt.checks.map((check) => check.name);
  for (const shared of [
    "check",
    "docs:check",
    "format:check",
    "glossary:check",
    "lint",
    "package:check",
    "rtm:check",
  ])
    assert.ok(names.includes(shared), `missing shared check ${shared}`);
  assert.ok(names.includes("node-test:plugin"));
  assert.ok(!names.includes("test:product"), "narrow must not run the whole suite");
});

test("--full forces the declared blocking set instead of narrowing", () => {
  const result = runVerify(narrowFixture(), ["--full"]);
  const payload = JSON.parse(result.stdout) as {
    results: VerificationCommandResult[];
    rcp?: unknown;
  };
  assert.ok(payload.results.some((entry) => entry.command === "test:product"));
  assert.equal(payload.rcp, undefined);
});

test("a failing route test fails the narrow gate instead of passing vacuously", () => {
  const result = runVerify(narrowFixture({ failRouteTest: true, omitSharedChecks: true }));
  assert.notEqual(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout) as {
    rcp?: { status: string; receiptPath?: string };
    ok: boolean;
  };
  assert.equal(payload.ok, false);
  assert.equal(payload.rcp?.status, "failed");
  const receipt = JSON.parse(readFileSync(payload.rcp!.receiptPath!, "utf8")) as {
    checks: Array<{ name: string; status: string }>;
  };
  assert.deepEqual(
    receipt.checks.map((check) => check.name),
    ["node-test:plugin"],
  );
  assert.equal(receipt.checks.find((check) => check.name === "node-test:plugin")?.status, "failed");
});

test("route test patterns that match no files fail closed", () => {
  const result = runVerify(narrowFixture({ routeTests: "tests/nope/**", omitSharedChecks: true }));
  assert.notEqual(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout) as {
    rcp?: { status: string; receiptPath?: string };
  };
  assert.equal(payload.rcp?.status, "failed");
  const receipt = JSON.parse(readFileSync(payload.rcp!.receiptPath!, "utf8")) as {
    checks: Array<{ name: string; status: string; reason?: string }>;
  };
  const check = receipt.checks.find((entry) => entry.name === "node-test:plugin");
  assert.equal(check?.status, "failed");
  assert.match(check?.reason ?? "", /match no files/);
});

test("route tests that are only skipped do not pass", () => {
  const result = runVerify(narrowFixture({ skipRouteTest: true, omitSharedChecks: true }));
  assert.notEqual(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout) as {
    rcp?: { status: string; receiptPath?: string };
  };
  assert.equal(payload.rcp?.status, "failed");
  const receipt = JSON.parse(readFileSync(payload.rcp!.receiptPath!, "utf8")) as {
    checks: Array<{ name: string; status: string; reason?: string }>;
  };
  const check = receipt.checks.find((entry) => entry.name === "node-test:plugin");
  assert.equal(check?.status, "failed");
  assert.match(check?.reason ?? "", /TAP acceptance rule/);
  // The reason has to name what the rule rejected. This run's only defect is one declared skip,
  // and without the counts the reader is sent looking for a broken test instead.
  assert.match(check?.reason ?? "", /skipped 1/);
  assert.match(check?.reason ?? "", /plugin ok/);
});

test("a failed check restates its own last lines and names the evidence file", () => {
  const root = mkdtempSync(join(tmpdir(), "nmg-agent-verify-quiet-failure-"));
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "docs", "owner.md"), "# Owner\n");
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "fixture",
      version: "1.0.0",
      scripts: {
        boom: `node -e "for (let i = 1; i <= 14; i++) console.log('check output line ' + i); console.error('the detail that matters'); process.exit(3)"`,
      },
    }),
  );
  writeFileSync(
    join(root, "agent-context.yaml"),
    "version: 1\nroutes:\n  - id: fixture\n    paths: [src/**]\n    owners: [docs/owner.md]\n    tests: []\n    verify:\n      blocking: [boom]\n      advisory: []\n",
  );

  const script = fileURLToPath(new URL("../../scripts/ci/agent-verify.ts", import.meta.url));
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", script, "--root", root, "--scope", "src/file.ts"],
    { encoding: "utf8", windowsHide: true },
  );
  assert.notEqual(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /npm run boom: failed/);
  // The summary restates the failing command's own words, so a reader who lost the streamed
  // output above it (scrolled away, or piped through a filter) still sees them in one place.
  assert.match(result.stdout, /^ {2}\| the detail that matters$/m);
  assert.match(result.stdout, /^ {2}\| check output line 14$/m);
  // ...bounded: a failing check cannot flood the summary.
  assert.doesNotMatch(result.stdout, /^ {2}\| check output line 1$/m);
  assert.match(result.stdout, /last 10 lines; full output in the evidence file/);
  assert.match(result.stdout, /Evidence: .*\.nmg[\\/]verification[\\/]latest\.json/);
});

test("narrow mode restates the failing check's last lines too", () => {
  const root = narrowFixture({ failRouteTest: true, omitSharedChecks: true });
  const script = fileURLToPath(new URL("../../scripts/ci/agent-verify.ts", import.meta.url));
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", script, "--root", root, "--changed"],
    { encoding: "utf8", windowsHide: true },
  );
  assert.notEqual(result.status, 0, result.stderr || result.stdout);
  // The failing test's own TAP summary is what the reader needs, under its own check.
  assert.match(result.stdout, /^ {2}\| # fail 1$/m);
  assert.match(result.stdout, /^ {2}\| # tests 1$/m);
  assert.match(result.stdout, /Evidence: .*\.nmg[\\/]verification[\\/]latest\.json/);
});

test("a live mutation sweep makes the verifier refuse instead of reading the mutant", () => {
  const root = mkdtempSync(join(tmpdir(), "nmg-agent-verify-sweep-"));
  mkdirSync(join(root, "docs"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "docs", "owner.md"), "# Owner\n");
  writeFileSync(join(root, "src", "file.ts"), "export const value = 1;\n");
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", version: "1.0.0" }));
  writeFileSync(
    join(root, "agent-context.yaml"),
    "version: 1\nroutes:\n  - id: fixture\n    paths: [src/**]\n    owners: [docs/owner.md]\n    tests: []\n    verify:\n      blocking: []\n      advisory: []\n",
  );
  const lockPath = join(root, ".temp", "mutation-lock.json");
  mkdirSync(join(root, ".temp"), { recursive: true });
  // The test's own pid is alive, so the lock is honoured as live; a lock whose owner is gone is ignored.
  writeFileSync(
    lockPath,
    JSON.stringify({
      pid: process.pid,
      startedAt: new Date().toISOString(),
      target: "src/integration/ooo-execution.ts",
      live: true,
    }),
  );

  const script = fileURLToPath(new URL("../../scripts/ci/agent-verify.ts", import.meta.url));
  const run = () =>
    spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        script,
        "--root",
        root,
        // A scope, so the plan does not fall back to changed-file discovery and need a Git worktree...
        "--scope",
        "src/file.ts",
        // ...and no `--dry-run`: a dry run plans from the route config, so it is deliberately exempt from
        // the refusal (what it reads cannot be a mutant). The refusal guards a run that would record a
        // verdict, which is why this case exercises one.
        "--json",
      ],
      { encoding: "utf8", windowsHide: true },
    );

  const refused = run();
  assert.notEqual(refused.status, 0, refused.stdout);
  assert.match(refused.stderr, /refusing to verify/);
  assert.match(refused.stderr, /src\/integration\/ooo-execution\.ts/);

  rmSync(lockPath);
  assert.equal(run().status, 0, "a quiet tree verifies again");
});
