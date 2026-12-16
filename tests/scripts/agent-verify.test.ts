import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  buildVerificationPlan,
  discoverApplicableRcpContract,
  executeVerificationPlan,
  narrowReason,
  type VerificationCommandResult,
} from "../../scripts/ci/agent-verify.ts";
import type { AgentContextReport } from "../../scripts/check/repo-context.ts";
import { npmCommandRunner } from "../../src/rcp/verification.ts";

function report(): AgentContextReport {
  return {
    project: "fixture",
    version: "1.0.0",
    root: "/fixture",
    scopes: ["src/store/rows.ts", "docs/guide.md"],
    git: { available: true, branch: "main", dirtyFiles: [] },
    engines: {},
    routes: [
      {
        id: "store",
        paths: ["src/store/**"],
        owners: [],
        tests: ["tests/store/**"],
        verify: {
          blocking: ["check", "test:product"],
          advisory: ["test:research"],
        },
      },
      {
        id: "docs",
        paths: ["docs/**"],
        owners: [],
        tests: [],
        verify: {
          blocking: ["docs:check", "check"],
          advisory: ["test:research"],
        },
      },
    ],
    availableRoutes: ["store", "docs"],
    capabilities: [],
    availableCapabilities: [],
    guardrails: [],
    canonical: { design: "design.md", completion: "audit.md", todo: "todo.md" },
    state: { desiredRevision: "desired", observedRevision: "observed" },
    reconciliation: {
      status: "unknown",
      conditions: [],
      drifts: [],
    },
    warnings: [],
  };
}

test("verification plan deduplicates exact scripts and preserves route reasons", () => {
  const plan = buildVerificationPlan(report());
  assert.deepEqual(
    plan.blocking.map(({ command, routes }) => ({ command, routes })),
    [
      { command: "check", routes: ["store", "docs"] },
      { command: "test:product", routes: ["store"] },
      { command: "docs:check", routes: ["docs"] },
    ],
  );
  assert.deepEqual(
    plan.advisory.map(({ command, routes }) => ({ command, routes })),
    [{ command: "test:research", routes: ["store", "docs"] }],
  );
});

test("default execution runs every blocking check and leaves advisory work explicit", async () => {
  const seen: string[] = [];
  const results = await executeVerificationPlan(buildVerificationPlan(report()), {
    run: async (command): Promise<VerificationCommandResult> => {
      seen.push(command);
      return {
        command,
        classification: "blocking",
        routes: [],
        status: command === "test:product" ? "failed" : "passed",
        exitCode: command === "test:product" ? 1 : 0,
        durationMs: 1,
      };
    },
  });

  assert.deepEqual(seen, ["check", "test:product", "docs:check"]);
  assert.equal(results.ok, false);
  assert.equal(results.results.at(-1)?.command, "test:research");
  assert.equal(results.results.at(-1)?.status, "skipped");
  assert.equal(results.results.at(-1)?.reason, "advisory checks require --include-advisory");
});

test("parallel static checks preserve barriers, result order, and individual failures", async () => {
  const commands = ["build", "check", "lint", "format:check", "test:product"];
  const plan = {
    blocking: commands.map((command) => ({
      command,
      classification: "blocking" as const,
      routes: [],
    })),
    advisory: [],
  };
  const started: string[] = [];
  const events: string[] = [];
  let active = 0;
  let peak = 0;
  let signalFormat!: () => void;
  const formatStarted = new Promise<void>((resolve) => {
    signalFormat = resolve;
  });
  const result = await executeVerificationPlan(plan, {
    parallel: { commands: new Set(["check", "lint", "format:check"]), concurrency: 2 },
    run: async (command, classification, routes) => {
      started.push(command);
      events.push(`start:${command}`);
      active += 1;
      peak = Math.max(peak, active);
      if (command === "check") await formatStarted;
      if (command === "format:check") signalFormat();
      active -= 1;
      events.push(`end:${command}`);
      return {
        command,
        classification,
        routes,
        status: command === "lint" ? "failed" : "passed",
        durationMs: 1,
      };
    },
  });
  assert.equal(peak, 2);
  assert.deepEqual(started.slice(0, 3), ["build", "check", "lint"]);
  assert.ok(events.indexOf("end:build") < events.indexOf("start:check"));
  assert.ok(events.indexOf("end:format:check") < events.indexOf("start:test:product"));
  assert.equal(started.at(-1), "test:product");
  assert.deepEqual(
    result.results.map(({ command }) => command),
    commands,
  );
  assert.equal(result.results.find(({ command }) => command === "lint")?.status, "failed");
  assert.equal(result.ok, false);
});

test("asynchronous npm checks attribute their own exit status", async () => {
  const root = mkdtempSync(join(tmpdir(), "nmg-agent-verify-async-"));
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ scripts: { fail: 'node -e "process.exit(7)"' } }),
  );
  const run = npmCommandRunner(root, true, 5_000, () => 5_000, new Set(["fail"]));
  const result = await run("fail", "blocking", ["fixture"]);
  assert.equal(result.status, "failed");
  assert.equal(result.exitCode, 7);
  assert.equal(result.errorKind, "exit");
  assert.deepEqual(result.routes, ["fixture"]);
});

test("asynchronous npm checks respect the shared remaining budget", async () => {
  const root = mkdtempSync(join(tmpdir(), "nmg-agent-verify-async-timeout-"));
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ scripts: { slow: 'node -e "setTimeout(() => {}, 250)"' } }),
  );
  const run = npmCommandRunner(root, true, 50, () => 50, new Set(["slow"]));
  const result = await run("slow", "blocking", ["fixture"]);
  assert.equal(result.status, "failed");
  assert.equal(result.errorKind, "timeout");
});

test("advisory failures are reported without failing the blocking result", async () => {
  const results = await executeVerificationPlan(buildVerificationPlan(report()), {
    includeAdvisory: true,
    run: async (command, classification): Promise<VerificationCommandResult> => ({
      command,
      classification,
      routes: [],
      status: classification === "advisory" ? "failed" : "passed",
      exitCode: classification === "advisory" ? 1 : 0,
      durationMs: 1,
    }),
  });

  assert.equal(results.ok, true);
  assert.equal(
    results.results.find((result) => result.command === "test:research")?.status,
    "failed",
  );
});

test("runner exceptions are attributed per command and do not stop later checks", async () => {
  const seen: string[] = [];
  const results = await executeVerificationPlan(buildVerificationPlan(report()), {
    run: async (command): Promise<VerificationCommandResult> => {
      seen.push(command);
      if (command === "check") throw new Error("runner exploded");
      return {
        command,
        classification: "blocking",
        routes: [],
        status: "passed",
        exitCode: 0,
        durationMs: 1,
      };
    },
  });

  assert.deepEqual(seen, ["check", "test:product", "docs:check"]);
  assert.equal(results.ok, false);
  assert.deepEqual(
    results.results.find((result) => result.command === "check"),
    {
      command: "check",
      classification: "blocking",
      routes: ["store", "docs"],
      status: "failed",
      durationMs: 0,
      errorKind: "runner",
      reason: "runner exploded",
      output: "runner exploded",
    },
  );
});

test("CLI dry-run emits a machine-readable plan without running checks", () => {
  const script = fileURLToPath(new URL("../../scripts/ci/agent-verify.ts", import.meta.url));
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      script,
      "--root",
      root,
      "--scope",
      "docs/README.md",
      "--dry-run",
      "--json",
    ],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout) as {
    ok: boolean;
    results: VerificationCommandResult[];
  };
  assert.equal(payload.ok, true);
  // docs/README.md is cleanly owned by the documentation route, so the default
  // is narrow: the always-run shared checks plus that route's own tests.
  assert.deepEqual(
    payload.results.map(({ command, status, reason }) => ({ command, status, reason })),
    [
      { command: "check", status: "skipped", reason: "dry run" },
      { command: "docs:check", status: "skipped", reason: "dry run" },
      { command: "format:check", status: "skipped", reason: "dry run" },
      { command: "glossary:check", status: "skipped", reason: "dry run" },
      { command: "lint", status: "skipped", reason: "dry run" },
      { command: "package:check", status: "skipped", reason: "dry run" },
      { command: "rtm:check", status: "skipped", reason: "dry run" },
      { command: "node --test (documentation)", status: "skipped", reason: "dry run" },
    ],
  );
});

test("a route that declines the shared checks plans only its own tests", () => {
  // `.gitignore` is the surface the repository-tooling route declares the always-run shared checks
  // not applicable to; its own tests still run, and they are where the one assertion that reads
  // ignore rules lives (`tests/scripts/complexity-gate-base.test.ts`).
  const script = fileURLToPath(new URL("../../scripts/ci/agent-verify.ts", import.meta.url));
  const root = fileURLToPath(new URL("../..", import.meta.url));
  // Evidence goes to a temp path: this case roots the CLI at the repository itself, and a
  // test must not overwrite the evidence a real verification left in `.nmg/verification`.
  const evidence = join(mkdtempSync(join(tmpdir(), "nmg-agent-verify-plan-")), "plan.json");
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      script,
      "--root",
      root,
      "--scope",
      ".gitignore",
      "--dry-run",
      "--output",
      evidence,
      "--json",
    ],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout) as {
    ok: boolean;
    results: VerificationCommandResult[];
  };
  assert.equal(payload.ok, true);
  assert.deepEqual(
    payload.results.map(({ command, status }) => ({ command, status })),
    [{ command: "node --test (repository-tooling)", status: "skipped" }],
  );
});

test("a declining route's narrow run verifies on its own tests and nothing else", () => {
  // The dry-run case above reads the printed plan; this one runs the whole path, so the claim is
  // about what executed. The fixture declares no shared script at all, so a run that touched the
  // floor would fail on a missing script rather than quietly pass, and the receipt is asserted to
  // record the declaration, which is the auditable half of it.
  const root = mkdtempSync(join(tmpdir(), "nmg-agent-verify-declined-"));
  mkdirSync(join(root, "docs"), { recursive: true });
  mkdirSync(join(root, "tests"), { recursive: true });
  writeFileSync(join(root, "docs", "owner.md"), "# Owner\n");
  writeFileSync(
    join(root, "tests", "fixture.test.ts"),
    'import test from "node:test";\ntest("the route can check its own surface", () => {});\n',
  );
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "fixture", version: "1.0.0", scripts: {} }),
  );
  writeFileSync(
    join(root, "agent-context.yaml"),
    [
      "version: 1",
      "routes:",
      "  - id: fixture",
      "    paths: [docs/**]",
      "    owners: [docs/owner.md]",
      "    tests: [tests/fixture.test.ts]",
      "    verify:",
      "      blocking: [check]",
      "      advisory: []",
      "      sharedChecks: none",
      "",
    ].join("\n"),
  );
  const git = (args: string[]) =>
    spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
  assert.equal(git(["init", "--quiet"]).status, 0);
  assert.equal(git(["config", "user.email", "verify@example.invalid"]).status, 0);
  assert.equal(git(["config", "user.name", "Verify Test"]).status, 0);
  assert.equal(git(["add", "."]).status, 0);
  assert.equal(git(["commit", "--quiet", "-m", "fixture"]).status, 0);
  writeFileSync(join(root, "docs", "owner.md"), "# Owner\n\nChanged.\n");

  const script = fileURLToPath(new URL("../../scripts/ci/agent-verify.ts", import.meta.url));
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", script, "--root", root, "--json"],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout) as {
    ok: boolean;
    results: VerificationCommandResult[];
    rcp?: { status: string; receiptPath?: string };
  };
  assert.equal(payload.ok, true);
  assert.equal(payload.rcp?.status, "verified");
  assert.deepEqual(
    payload.results.map(({ command, status }) => ({ command, status })),
    [{ command: "node-test:fixture", status: "passed" }],
    "the route's own tests ran, and the always-run shared checks did not",
  );
  const receipt = JSON.parse(readFileSync(payload.rcp!.receiptPath!, "utf8")) as {
    gate: { mode: string; reason?: string };
  };
  assert.equal(receipt.gate.mode, "narrow");
  assert.match(receipt.gate.reason!, /declares the always-run shared checks not applicable/);
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("the receipt reason records a route's decision to decline the shared checks", () => {
  assert.match(narrowReason("repository-tooling", 0), /declares the always-run shared checks/);
  assert.equal(narrowReason("documentation", 7), "cleanly owned by route documentation");
});

test("CLI executes npm scripts through a cross-platform child process", () => {
  const root = mkdtempSync(join(tmpdir(), "nmg-agent-verify-"));
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "docs", "owner.md"), "# Owner\n");
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "fixture",
      version: "1.0.0",
      scripts: { pass: 'node -e "process.exit(0)"' },
    }),
  );
  writeFileSync(
    join(root, "agent-context.yaml"),
    [
      "version: 1",
      "routes:",
      "  - id: fixture",
      "    paths: [src/**]",
      "    owners: [docs/owner.md]",
      "    tests: []",
      "    verify:",
      "      blocking: [pass]",
      "      advisory: []",
      "",
    ].join("\n"),
  );

  const script = fileURLToPath(new URL("../../scripts/ci/agent-verify.ts", import.meta.url));
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", script, "--root", root, "--scope", "src/file.ts", "--json"],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout) as { results: VerificationCommandResult[] };
  assert.equal(payload.results[0]?.status, "passed");
  const evidencePath = join(root, ".nmg", "verification", "latest.json");
  assert.equal(existsSync(evidencePath), true);
  const evidence = JSON.parse(readFileSync(evidencePath, "utf8")) as {
    schemaVersion: number;
    runId: string;
    startedAt: string;
    finishedAt: string;
    runtime: { node: string; platform: string };
    result: { ok: boolean };
  };
  assert.equal(evidence.schemaVersion, 1);
  assert.ok(evidence.runId);
  assert.ok(evidence.startedAt);
  assert.ok(evidence.finishedAt);
  assert.ok(evidence.runtime.node);
  assert.ok(evidence.runtime.platform);
  assert.equal(evidence.result.ok, true);
});

test("CLI fails closed when --changed cannot inspect a Git worktree", () => {
  const root = mkdtempSync(join(tmpdir(), "nmg-agent-verify-no-git-"));
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "docs", "owner.md"), "# Owner\n");
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "fixture", version: "1.0.0", scripts: { pass: 'node -e ""' } }),
  );
  writeFileSync(
    join(root, "agent-context.yaml"),
    "version: 1\nroutes:\n  - id: fixture\n    paths: [src/**]\n    owners: [docs/owner.md]\n    tests: []\n    verify:\n      blocking: [pass]\n      advisory: []\n",
  );

  const script = fileURLToPath(new URL("../../scripts/ci/agent-verify.ts", import.meta.url));
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", script, "--root", root, "--changed", "--json"],
    { encoding: "utf8", windowsHide: true },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--changed requires an available Git worktree/);
  assert.match(result.stderr, /not a git repository|git inspection failed/i);
});

test("CLI accepts a positional scope without enabling changed-file discovery", () => {
  const root = mkdtempSync(join(tmpdir(), "nmg-agent-verify-positional-"));
  mkdirSync(join(root, "docs"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "docs", "owner.md"), "# Owner\n");
  writeFileSync(join(root, "src", "file.ts"), "export const value = 1;\n");
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "fixture", version: "1.0.0", scripts: { pass: 'node -e ""' } }),
  );
  writeFileSync(
    join(root, "agent-context.yaml"),
    "version: 1\nroutes:\n  - id: fixture\n    paths: [src/**]\n    owners: [docs/owner.md]\n    tests: []\n    verify:\n      blocking: [pass]\n      advisory: []\n",
  );

  const script = fileURLToPath(new URL("../../scripts/ci/agent-verify.ts", import.meta.url));
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", script, "--root", root, "src/file.ts", "--dry-run", "--json"],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout) as {
    report: { scopes: string[]; routes: Array<{ id: string }> };
  };
  assert.deepEqual(payload.report.scopes, ["src/file.ts"]);
  assert.deepEqual(
    payload.report.routes.map((route) => route.id),
    ["fixture"],
  );
});

test("CLI automatically routes dirty Git files when called without scope arguments", () => {
  const root = mkdtempSync(join(tmpdir(), "nmg-agent-verify-auto-"));
  mkdirSync(join(root, "docs"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "docs", "owner.md"), "# Owner\n");
  writeFileSync(join(root, "src", "file.ts"), "export const value = 1;\n");
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "fixture",
      version: "1.0.0",
      scripts: { pass: 'node -e "process.exit(0)"' },
    }),
  );
  writeFileSync(
    join(root, "agent-context.yaml"),
    "version: 1\nroutes:\n  - id: fixture\n    paths: [src/**]\n    owners: [docs/owner.md]\n    tests: []\n    verify:\n      blocking: [pass]\n      advisory: []\n",
  );
  const git = (args: string[]) =>
    spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
  assert.equal(git(["init", "--quiet"]).status, 0);

  const script = fileURLToPath(new URL("../../scripts/ci/agent-verify.ts", import.meta.url));
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", script, "--root", root, "--json"],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout) as {
    report: { routes: Array<{ id: string }> };
    results: VerificationCommandResult[];
  };
  assert.deepEqual(
    payload.report.routes.map((route) => route.id),
    ["fixture"],
  );
  assert.equal(payload.results[0]?.status, "passed");

  const cleanResult = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      script,
      "--root",
      root,
      "--scope",
      "src/file.ts",
      "--require-clean",
    ],
    { encoding: "utf8", windowsHide: true },
  );
  assert.notEqual(cleanResult.status, 0);
  assert.match(cleanResult.stderr, /--require-clean found \d+ dirty files/);
});

test("CLI automatically reconciles the unique RCP contract covering dirty scopes", () => {
  const root = mkdtempSync(join(tmpdir(), "nmg-agent-verify-rcp-"));
  mkdirSync(join(root, "docs"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, ".rcp", "contracts"), { recursive: true });
  writeFileSync(join(root, "docs", "owner.md"), "# Owner\n");
  writeFileSync(join(root, "src", "file.ts"), "export const value = 1;\n");
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "fixture",
      version: "1.0.0",
      scripts: { pass: 'node -e "process.exit(0)"' },
    }),
  );
  writeFileSync(
    join(root, "agent-context.yaml"),
    "version: 1\nroutes:\n  - id: fixture\n    paths: [src/**]\n    owners: [docs/owner.md]\n    tests: []\n    verify:\n      blocking: [pass]\n      advisory: []\n",
  );
  writeFileSync(
    join(root, ".rcp", "contracts", "fixture.yaml"),
    [
      "apiVersion: repository.nmg.dev/v1alpha1",
      "kind: AgentChange",
      "metadata:",
      "  id: fixture-change",
      "spec:",
      "  intent: Verify fixture changes",
      "  scope:",
      "    include: [src/**]",
      "    exclude: []",
      "  preserve: [owner remains authoritative]",
      "  assertions:",
      "    - id: scope-discipline",
      "      statement: Changes stay in scope",
      "      domain: every fixture change",
      "      assumes: []",
      "      check: check",
      "      kind: test",
      "      stage: unit",
      "  verification:",
      "    routes: [fixture]",
      "    checks: [pass]",
      "    forgeChecks: []",
      "  authority:",
      "    mode: apply",
      "",
    ].join("\n"),
  );
  const git = (args: string[]) =>
    spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
  assert.equal(git(["init", "--quiet"]).status, 0);
  assert.equal(git(["config", "user.email", "verify@example.invalid"]).status, 0);
  assert.equal(git(["config", "user.name", "Verify Test"]).status, 0);
  assert.equal(git(["add", "."]).status, 0);
  assert.equal(git(["commit", "--quiet", "-m", "fixture"]).status, 0);
  writeFileSync(join(root, "src", "file.ts"), "export const value = 2;\n");

  const script = fileURLToPath(new URL("../../scripts/ci/agent-verify.ts", import.meta.url));
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", script, "--root", root, "--json"],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout) as {
    rcp?: { status: string; contractId: string; receiptPath?: string };
  };
  assert.equal(payload.rcp?.status, "verified");
  assert.equal(payload.rcp?.contractId, "fixture-change");
  assert.ok(payload.rcp?.receiptPath);
  assert.equal(existsSync(payload.rcp!.receiptPath!), true);
  const receipt = JSON.parse(readFileSync(payload.rcp!.receiptPath!, "utf8")) as {
    gate: { mode: string; fullGateRun: boolean };
  };
  assert.equal(receipt.gate.mode, "full");
  assert.equal(receipt.gate.fullGateRun, true);

  const evidence = JSON.parse(
    readFileSync(join(root, ".nmg", "verification", "latest.json"), "utf8"),
  ) as { rcp?: { status: string; receiptPath?: string }; result?: { ok: boolean } };
  assert.equal(evidence.rcp?.status, "verified");
  assert.equal(evidence.result?.ok, true);
});

test("RCP auto-discovery refuses to choose between overlapping contracts", () => {
  const root = mkdtempSync(join(tmpdir(), "nmg-agent-verify-rcp-ambiguous-"));
  const directory = join(root, ".rcp", "contracts");
  mkdirSync(directory, { recursive: true });
  const contract = (id: string) =>
    [
      "apiVersion: repository.nmg.dev/v1alpha1",
      "kind: AgentChange",
      "metadata:",
      `  id: ${id}`,
      "spec:",
      "  intent: Verify fixture changes",
      "  scope:",
      "    include: [src/**]",
      "    exclude: []",
      "  preserve: [owner remains authoritative]",
      "  assertions:",
      "    - id: scope-discipline",
      "      statement: Changes stay in scope",
      "      domain: every fixture change",
      "      assumes: []",
      "      check: check",
      "      kind: test",
      "      stage: unit",
      "  verification:",
      "    routes: [fixture]",
      "    checks: [pass]",
      "    forgeChecks: []",
      "  authority:",
      "    mode: apply",
      "",
    ].join("\n");
  writeFileSync(join(directory, "first.yaml"), contract("first"));
  writeFileSync(join(directory, "second.yaml"), contract("second"));

  assert.throws(
    () => discoverApplicableRcpContract(root, ["src/file.ts"]),
    /multiple RCP contracts cover the selected scope: first, second/,
  );
});

test("CLI attributes command timeout and persists the failure", () => {
  const root = mkdtempSync(join(tmpdir(), "nmg-agent-verify-timeout-"));
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "docs", "owner.md"), "# Owner\n");
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "fixture",
      version: "1.0.0",
      scripts: { slow: 'node -e "setTimeout(() => {}, 10000)"' },
    }),
  );
  writeFileSync(
    join(root, "agent-context.yaml"),
    "version: 1\nroutes:\n  - id: fixture\n    paths: [src/**]\n    owners: [docs/owner.md]\n    tests: []\n    verify:\n      blocking: [slow]\n      advisory: []\n",
  );

  const script = fileURLToPath(new URL("../../scripts/ci/agent-verify.ts", import.meta.url));
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      script,
      "--root",
      root,
      "--scope",
      "src/file.ts",
      "--timeout-ms",
      "50",
      "--json",
    ],
    { encoding: "utf8", windowsHide: true, timeout: 5_000 },
  );
  assert.notEqual(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout) as { results: VerificationCommandResult[] };
  assert.equal(payload.results[0]?.status, "failed");
  assert.equal(payload.results[0]?.errorKind, "timeout");
});

test("CLI spends one timeout budget across all blocking checks", () => {
  const root = mkdtempSync(join(tmpdir(), "nmg-agent-verify-total-timeout-"));
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "docs", "owner.md"), "# Owner\n");
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "fixture",
      version: "1.0.0",
      scripts: {
        slow: 'node -e "setTimeout(() => {}, 10000)"',
        after: 'node -e "process.exit(0)"',
      },
    }),
  );
  writeFileSync(
    join(root, "agent-context.yaml"),
    "version: 1\nroutes:\n  - id: fixture\n    paths: [src/**]\n    owners: [docs/owner.md]\n    tests: []\n    verify:\n      blocking: [slow, after]\n      advisory: []\n",
  );

  const script = fileURLToPath(new URL("../../scripts/ci/agent-verify.ts", import.meta.url));
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      script,
      "--root",
      root,
      "--scope",
      "src/file.ts",
      "--timeout-ms",
      "50",
      "--json",
    ],
    { encoding: "utf8", windowsHide: true, timeout: 5_000 },
  );
  assert.notEqual(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout) as { results: VerificationCommandResult[] };
  assert.equal(payload.results.length, 2);
  assert.equal(payload.results[1]?.status, "failed");
  assert.equal(payload.results[1]?.durationMs, 0);
  assert.match(payload.results[1]?.reason ?? "", /overall deadline/);
});

test("official verifier entry returns an incomplete failure when the worker exceeds its deadline", () => {
  const root = mkdtempSync(join(tmpdir(), "nmg-agent-verify-watchdog-"));
  const script = fileURLToPath(
    new URL("../../scripts/ci/agent-verify-watchdog.ts", import.meta.url),
  );
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", script, "--root", root, "--timeout-ms", "1", "--json"],
    { encoding: "utf8", windowsHide: true, timeout: 5_000 },
  );
  assert.notEqual(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout) as {
    ok: boolean;
    incomplete: boolean;
    evidencePath: string;
  };
  assert.equal(payload.ok, false);
  assert.equal(payload.incomplete, true);
  const evidence = JSON.parse(readFileSync(payload.evidencePath, "utf8")) as {
    result: { ok: boolean };
    incomplete: boolean;
  };
  assert.equal(evidence.result.ok, false);
  assert.equal(evidence.incomplete, true);
});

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
  const git = (args: string[]) =>
    spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
  assert.equal(git(["init", "--quiet"]).status, 0);
  assert.equal(git(["config", "user.email", "verify@example.invalid"]).status, 0);
  assert.equal(git(["config", "user.name", "Verify Test"]).status, 0);
  assert.equal(git(["add", "."]).status, 0);
  assert.equal(git(["commit", "--quiet", "-m", "fixture"]).status, 0);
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
