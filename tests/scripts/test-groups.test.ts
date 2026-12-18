import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";
import { parse as parseYaml } from "yaml";
import { throughPlan } from "../../scripts/ci/test-layers.ts";
import { testCoverage } from "../../scripts/ci/ci-uncovered-tests.ts";

const packageJson = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
) as { scripts: Record<string, string> };
const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
const preCommitHook = readFileSync(new URL("../../.githooks/pre-commit", import.meta.url), "utf8");

test("product and coverage tests exclude research and chaos suites", async () => {
  for (const name of ["test:product", "test:coverage"]) {
    const script = packageJson.scripts[name];
    assert.ok(script.includes("tests/core/**/*.test.ts"));
    assert.ok(script.includes("tests/guardrails/**/*.test.ts"));
    assert.doesNotMatch(script, /tests\/(benchmarks|evals|official|chaos)/);
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const all = await throughPlan(root, "e2e", []);
  assert.deepEqual(
    all.map((group) => group.layer),
    ["unit", "integration", "e2e"],
  );
  const files = all.flatMap((group) => group.files);
  for (const group of all) assert.equal(new Set(group.files).size, group.files.length);
  assert.ok(files.every((file) => !/^tests\/(benchmarks|evals|official|chaos)\//.test(file)));
  // The broad route already covers core. Adding core cannot duplicate files or exceed the depth.
  assert.deepEqual(
    await throughPlan(root, "integration", ["ci-and-tests", "core-memory"]),
    all.slice(0, 2),
  );
  await assert.rejects(
    throughPlan(root, "unit", ["ci-and-tests", "evaluation"]),
    /no product tests/,
  );
  await assert.rejects(throughPlan(root, "unit", ["unknown-route"]), /unknown route/);
});

test("product file concurrency is bounded without changing the coverage test scope", () => {
  const product = packageJson.scripts["test:product"]!;
  const coverage = packageJson.scripts["test:coverage"]!;
  const scopes = (script: string) =>
    [...script.matchAll(/"(tests\/[^"]+)"/gu)].map((match) => match[1]);
  assert.match(product, /--test-concurrency=8(?:\s|$)/u);
  assert.match(coverage, /--test-concurrency=2(?:\s|$)/u);
  assert.deepEqual(scopes(product), scopes(coverage));
  assert.match(product, /--experimental-strip-types --test /u);
});

test("research and chaos suites remain explicit execution groups", () => {
  assert.match(packageJson.scripts["test:research"], /tests\/benchmarks/);
  assert.match(packageJson.scripts["test:research"], /tests\/evals/);
  assert.match(packageJson.scripts["test:research"], /tests\/official/);
  assert.match(packageJson.scripts["test:chaos"], /tests\/chaos/);
});

test("repeated static checks isolate compiler projects and key file results by content", () => {
  const scripts = packageJson.scripts;
  const files = ["check", "check:tests"].map((name) => {
    assert.match(scripts[name]!, /--incremental\b/u);
    const path = /--tsBuildInfoFile (node_modules\/\.cache\/[^ ]+\.tsbuildinfo)/u.exec(
      scripts[name]!,
    )?.[1];
    assert.ok(path);
    return path;
  });
  assert.notEqual(files[0], files[1]);
  for (const name of ["lint", "format:check"]) {
    assert.match(scripts[name]!, /--cache(?:\s|$)/u);
    assert.match(scripts[name]!, /--cache-strategy=content(?:\s|$)/u);
  }
});

test("format and format:check cover the same declared developer TypeScript surfaces", () => {
  const expected = ["src", ".pi", "plugins", "tests", "evals", "scripts"].sort();
  for (const name of ["format", "format:check"]) {
    const surfaces = [...packageJson.scripts[name]!.matchAll(/"([^"]+)\/\*\*\/\*\.ts"/gu)]
      .map((match) => match[1]!)
      .sort();
    assert.deepEqual(surfaces, expected, `${name} must cover the declared surface`);
  }
});

test("the pre-commit formatter surface is the format:check surface", () => {
  // Two surfaces decide which TypeScript Prettier rewrites: the commit hook (staged
  // files, so drift cannot land) and `format:check` (the whole tree, so CI can report
  // it). They disagreed once — the hook took every staged `.ts` while the check took
  // three directories — and the hook then reformatted files CI could never report on
  // again. This asserts they are the same set, instead of a comment claiming so.
  const strip = (value: string) => value.replaceAll("\\", "");
  const fromCheck = [
    ...packageJson.scripts["format:check"]!.matchAll(/"([^"]+)\/\*\*\/\*\.ts"/gu),
  ].map((match) => match[1]!);
  assert.ok(fromCheck.length > 0, "format:check names no TypeScript surface");
  const alternation = /grep -E '\^\(([^']+)\)\/'/u.exec(preCommitHook)?.[1];
  assert.ok(alternation, "the pre-commit hook has no top-level path filter to compare");
  assert.deepEqual(
    alternation.split("|").map(strip).sort(),
    fromCheck.map(strip).sort(),
    "the pre-commit hook and format:check must cover the same top-level directories",
  );
  assert.match(preCommitHook, /--diff-filter=ACM/u);
  assert.match(preCommitHook, /'\*\.ts'/u, "the hook must stay limited to TypeScript");
});

test("local and CI verification groups share named package contracts", () => {
  const contracts = [
    "verify:static",
    "verify:product-ci",
    "verify:research",
    "verify:node-compat",
    "verify:chaos",
  ];
  for (const name of contracts) {
    assert.ok(packageJson.scripts[name], `missing package script ${name}`);
    assert.match(workflow, new RegExp(`npm run ${name.replace(":", "\\:")}`));
  }
  assert.match(packageJson.scripts["verify:static"], /agent:context:check/);
  assert.match(packageJson.scripts["verify:product-ci"], /test:coverage/);
});

test("tests-surface type checking is blocking in the shared static contract", () => {
  const checks = [...packageJson.scripts["verify:static"]!.matchAll(/npm run ([\w:-]+)/gu)].map(
    (match) => match[1]!,
  );
  assert.equal(checks.filter((name) => name === "check:tests").length, 1);
  const ci = parseYaml(workflow) as {
    jobs: { static: { steps: { run?: string; "continue-on-error"?: boolean }[] } };
  };
  const staticStep = ci.jobs.static.steps.find((step) => step.run === "npm run verify:static");
  assert.ok(staticStep);
  assert.notEqual(staticStep["continue-on-error"], true);
  assert.ok(
    !ci.jobs.static.steps.some((step) => step.run === "npm run check:tests"),
    "CI uses the shared contract, not a duplicate advisory type-check step",
  );
});

test("runnable OoO harnesses are covered by the blocking tests type-check surface", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const path = fileURLToPath(new URL("../../tsconfig.tests.json", import.meta.url));
  const config = ts.readConfigFile(path, ts.sys.readFile);
  assert.equal(config.error, undefined);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root, undefined, path);
  assert.deepEqual(parsed.errors, []);
  const compilerRoots = new Set(
    parsed.fileNames.map((file) => relative(root, file).replaceAll("\\", "/")),
  );
  const runnable = testCoverage(root).onDemand.filter((file) =>
    file.startsWith("evals/ooo-execution/"),
  );
  assert.ok(runnable.length > 0, "there must be runnable OoO harnesses to check");
  for (const file of runnable)
    assert.ok(compilerRoots.has(file), `${file} is outside the blocking type-check surface`);
  for (const file of compilerRoots) {
    assert.ok(
      !file.startsWith("evals/ooo-execution/fixtures/"),
      `${file} is a frozen fixture root`,
    );
    assert.ok(
      !file.startsWith("docs/experiments/execution/archive/"),
      `${file} is an archived evidence root`,
    );
  }
});

test("the maintained policy-word check blocks the shared static contract exactly once", () => {
  const checks = [...packageJson.scripts["verify:static"]!.matchAll(/npm run ([\w:-]+)/gu)].map(
    (match) => match[1]!,
  );
  assert.equal(checks.filter((name) => name === "check:policy-words").length, 1);
  assert.equal(
    packageJson.scripts["check:policy-words"],
    "node --experimental-strip-types scripts/check/policy-word-check.ts",
  );
});

test("agent checks cover the CI static contract and sealed unit layer without duplicates", () => {
  const context = parseYaml(
    readFileSync(new URL("../../agent-context.yaml", import.meta.url), "utf8"),
  ) as { routes: { id: string; verify: { blocking: string[] } }[] };
  for (const { id, verify } of context.routes) {
    const pack = verify.blocking.indexOf("package:check:built");
    if (pack >= 0) assert.ok(verify.blocking.slice(0, pack).includes("build"), id);
  }
  const route = context.routes.find(({ id }) => id === "ci-and-tests");
  assert.ok(route);
  const staticChecks = [
    ...packageJson.scripts["verify:static"]!.matchAll(/npm run ([\w:-]+)/gu),
  ].map((match) => match[1]!);
  assert.deepEqual(route.verify.blocking, [...staticChecks, "test:unit", "test:product"]);
  assert.equal(new Set(route.verify.blocking).size, route.verify.blocking.length);
});
