import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  HEADLINE_BUDGET_POINTS,
  runProblemSolvingEvaluation,
} from "../../evals/associative-gnn/agent-problem-solving.ts";
import { buildRealisticEngineeringWorlds } from "../../evals/associative-gnn/problem-solving-realistic.ts";
import {
  buildProblemSolvingWorld,
  HELDOUT_WORLD_PROFILES,
  TRAIN_WORLD_PROFILES,
  verifyRemediationSubmission,
} from "../../evals/associative-gnn/problem-solving-worlds.ts";
import { createSnapshotPort } from "../../src/core/memory/hydration.ts";
import { EVAL_PROBLEM_NOW } from "../../evals/associative-gnn/problem-solving-worlds.ts";

describe("associative agent problem-solving benchmark", () => {
  it("contains zero synthetic recall triggers or eval markers across worlds", async () => {
    const trainNames = new Set<string>(TRAIN_WORLD_PROFILES.map((p) => p.domain));
    const heldoutNames = new Set<string>(HELDOUT_WORLD_PROFILES.map((p) => p.domain));
    for (const d of heldoutNames) assert.equal(trainNames.has(d), false);

    const sampleWorld = await buildProblemSolvingWorld(
      HELDOUT_WORLD_PROFILES[0]!,
      "track_a_controlled",
    );
    try {
      const view = await sampleWorld.backend.openRead();
      try {
        const port = createSnapshotPort(sampleWorld.backend, view, EVAL_PROBLEM_NOW);
        const entities = await port.scan({ kind: "memory", limit: 500 });
        for (const ent of entities) {
          if (ent.kind !== "memory") continue;
          assert.equal(
            ent.value.markers.some(
              (m) => m.kind === "eval_applicability" || m.kind === "recall_trigger",
            ),
            false,
          );
          assert.equal(ent.value.statement.includes("Lookup:"), false);
        }
      } finally {
        await sampleWorld.backend.closeRead(view);
      }
      const c2Pair = sampleWorld.tasks.find((t) => t.archetype === "C2_conjunctive_pair")!;
      const good = verifyRemediationSubmission(
        {
          rootCause: "joint interaction",
          toolOrMethod: "config_apply",
          arguments: [],
          configUpdates: c2Pair.expectation.requiredConfig,
        },
        c2Pair,
      );
      const wrong = verifyRemediationSubmission(
        {
          rootCause: "single",
          toolOrMethod: "config_apply",
          arguments: [],
          configUpdates: c2Pair.expectation.forbiddenConfig ?? {},
        },
        c2Pair,
      );
      assert.equal(good.solved, true);
      assert.equal(wrong.solved, false);
      assert.equal(wrong.interferenceTriggered, true);
    } finally {
      await sampleWorld.cleanup();
    }
  });

  it("verifies realistic worlds and 7-arm execution preserves durable store state without API calls", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "nmg-eval-prob-test-"));
    try {
      const realWorlds = await buildRealisticEngineeringWorlds();
      try {
        assert.equal(realWorlds.length, 2);
        assert.equal(
          realWorlds.reduce((s, w) => s + w.tasks.length, 0),
          8,
        );
      } finally {
        await Promise.all(realWorlds.map((w) => w.cleanup()));
      }

      const rootDir = resolve(import.meta.dirname, "../..");
      const result = await runProblemSolvingEvaluation({
        rootDir,
        useLlm: false,
        useBge: false,
        concurrency: 2,
        budgetPoints: [HEADLINE_BUDGET_POINTS.find((p) => p.id === "extra_260")!],
      });
      assert.equal(result.heldoutTasks, 44);
      const fingerprints = new Map<string, string>();
      for (const row of result.results) {
        const prev = fingerprints.get(row.taskId);
        if (prev) assert.equal(row.primaryFingerprint, prev);
        else fingerprints.set(row.taskId, row.primaryFingerprint);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
