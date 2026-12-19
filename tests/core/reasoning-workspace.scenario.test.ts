import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReasoningWorkspace } from "../../src/lab/reasoning-workspace.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";
import { scenario } from "../helpers/scenario.ts";

scenario("whitespace-only reasoning retries preserve node identity and persist once", {
  cases: [
    { kind: "observation", content: "  A test   failed. ", retry: "A test failed." },
    { kind: "next_action", content: "Run the tests", retry: " Run   the tests " },
  ] as const,
  unit({ kind, content, retry }) {
    const workspace = new ReasoningWorkspace("session-idempotent-add");
    const first = workspace.addNode({ kind, content });
    const replay = workspace.addNode({
      kind,
      content: retry,
      importance: 1,
      evidenceRefs: ["tool:retry-must-not-mutate"],
    });
    const hypothesis = workspace.addNode({ kind: "hypothesis", content: retry });
    assert.equal(replay.id, first.id);
    assert.deepEqual(replay, first);
    assert.notEqual(hypothesis.id, first.id);
    assert.equal(workspace.toJSON().nodes.length, 2);
  },
  integration: {
    // Both kinds use the same checkpoint writer. Unit checks normalization in both directions.
    cases: (xs) => xs.filter((x) => x.kind === "next_action"),
    async run({ kind, content, retry }, t) {
      const { ReasoningWorkspaces } = await import("../../src/surface/reasoning-workspaces.ts");
      const directory = mkdtempSync(join(tmpdir(), "nmg-pi-reasoning-idempotent-"));
      t.after(() => removeTempDirectory(directory));
      const manager = new ReasoningWorkspaces(directory);
      const first = manager.add("session-a", { kind, content });
      const replay = manager.add("session-a", { kind, content: retry });
      assert.equal(replay.id, first.id);
      assert.equal(manager.checkpoint("session-a").nodes.length, 1);
      const disk = JSON.parse(readFileSync(manager.statePath("session-a"), "utf8")) as {
        nodes: unknown[];
      };
      assert.equal(disk.nodes.length, 1);
    },
  },
  e2e: {
    exempt: "The manager writes a local checkpoint without invoking a host command.",
    evidence:
      "Unit compares identities and metadata. Integration reads the checkpoint file and counts one node.",
  },
});
