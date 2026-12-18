// The layer a test belongs to decides what a developer runs and what a failure means, so the
// classifier has to be checkable without trusting its own output: a synthetic tree proves the
// three decisions, and the real tree proves nothing fell outside them.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  LAYERS,
  checkLayers,
  classifyTest,
  collectTestFiles,
  partitionTests,
  type TestLayer,
} from "../../scripts/ci/test-layers.ts";

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "nmg-test-layers-"));
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), source, "utf8");
  }
  return root;
}

test("each file runs once per applicable layer and ordinary files belong to one layer", () => {
  const files = collectTestFiles();
  const report = partitionTests();
  const seen = new Set<string>();
  for (const layer of LAYERS) {
    const group = report.get(layer)!.files;
    assert.equal(new Set(group).size, group.length);
    for (const file of group) {
      if (!file.endsWith(".scenario.test.ts"))
        assert.ok(!seen.has(file), `${file} appears in more than one layer`);
      seen.add(file);
    }
  }
  assert.deepEqual([...seen].sort(), files, "a test file outside every layer would never run");
});

test("the real tree passes its own check", () => {
  assert.deepEqual(checkLayers(), []);
});

test("the classifier reads the boundary the test crosses, not its folder", () => {
  // Assembled so this guard file does not itself look like a daemon-spawning test.
  const daemonClient = ["../../../src/host/daemon/daemon", "-client.ts"].join("");
  const cases: Array<[string, TestLayer]> = [
    ["const child = spawn(node, [script]);", "e2e"],
    [`import { start } from '${daemonClient}';`, "e2e"],
    ["const db = new DatabaseSync(join(dir, 'store.db'));", "integration"],
    ["const state = new SqliteLocalDaemonState(':memory:');", "integration"],
    ["assert.equal(rank(a), 2);", "unit"],
  ];
  for (const [source, expected] of cases) {
    assert.equal(classifyTest("tests/core/probe.test.ts", source), expected, source);
  }
});

test("an override moves a file, and the check reports one that stopped mattering", () => {
  const root = fixture({
    "tests/core/spawning.test.ts": "spawn(node, ['--version']);",
    "tests/core/pure.test.ts": "assert.equal(1, 1);",
  });
  try {
    const overrides = new Map([
      ["tests/core/spawning.test.ts", { layer: "integration" as const, reason: "fixture" }],
    ]);
    assert.equal(
      classifyTest("tests/core/spawning.test.ts", "spawn(node, []);", overrides),
      "integration",
    );
    assert.deepEqual(checkLayers(root, overrides), []);

    const redundant = new Map([
      ["tests/core/pure.test.ts", { layer: "unit" as const, reason: "fixture" }],
    ]);
    assert.match(checkLayers(root, redundant).join("\n"), /redundant/);

    const stale = new Map([
      ["tests/core/gone.test.ts", { layer: "unit" as const, reason: "fixture" }],
    ]);
    assert.match(checkLayers(root, stale).join("\n"), /no longer exists/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
