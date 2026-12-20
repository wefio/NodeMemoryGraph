import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { matchesGlob, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const rootUrl = new URL("../../", import.meta.url);
const rootPath = fileURLToPath(rootUrl);

const packageJson = JSON.parse(readFileSync(new URL("package.json", rootUrl), "utf8")) as {
  scripts: Record<string, string>;
};

function bunJson(args: string[]) {
  return JSON.parse(
    execFileSync("bun", args, {
      cwd: rootPath,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    }),
  );
}

function lintedRoots(script: string): string[] {
  const args = script.split(/\s+/u).filter((token) => token.length > 0 && !token.startsWith("-"));
  assert.deepEqual(args.slice(0, 2), ["bun", "lint"]);
  assert.ok(script.includes("--no-script"));
  const roots = args.slice(2);
  for (const root of roots) {
    assert.ok(
      root.endsWith("/"),
      `lint argument "${root}" is not written as a directory (add a trailing slash) — the guard cannot tell which surface it names`,
    );
  }
  return roots;
}

test("lint and lint:fix scan the same surface", () => {
  const lint = lintedRoots(packageJson.scripts["lint"]!);
  const lintFix = lintedRoots(packageJson.scripts["lint:fix"]!);
  assert.ok(lint.length > 0, "the lint script names no directory");
  assert.deepEqual(lintFix, lint, "lint:fix and lint must scan the same directories");
});

// Check the files Bun actually linted, including its ignore rules.
test("every lint override reaches a file scanned by the package script", () => {
  const overrides: { files: string[] }[] = bunJson([
    "-p",
    "JSON.stringify(Bun.TOML.parse(await Bun.file('bunfig.toml').text()).lint.overrides)",
  ]);
  const reports: { filePath: string }[] = bunJson([
    "lint",
    "--no-script",
    "--format",
    "json",
    ...lintedRoots(packageJson.scripts.lint!),
  ]);
  const files = reports.map((r) => relative(rootPath, r.filePath).replaceAll("\\", "/"));
  assert.ok(overrides.length);
  for (const { files: patterns } of overrides)
    for (const pattern of patterns) {
      assert.ok(
        files.some((file) => matchesGlob(file, pattern)),
        pattern,
      );
    }
});

test("Bun applies liveness and console exemptions only on the intended surfaces", () => {
  function rules(file: string) {
    return bunJson(["lint", "--no-script", "--print-config", file]).rules as Record<
      string,
      [number]
    >;
  }
  const product = rules("src/cli/main.ts");
  assert.equal(product["no-console"]?.[0], 1);
  assert.equal(product["@typescript-eslint/no-unused-vars"]?.[0], 2);
  assert.equal(product["no-useless-assignment"]?.[0], 2);
  for (const file of [
    "tests/scripts/test-groups.test.ts",
    "evals/retrieval/run.ts",
    "scripts/check/verify-docs.mts",
  ]) {
    const dev = rules(file);
    assert.equal(dev["no-console"]?.[0], 0, file);
    assert.equal(dev["@typescript-eslint/no-unused-vars"]?.[0], 1, file);
    assert.equal(dev["no-useless-assignment"]?.[0], 1, file);
  }
});
