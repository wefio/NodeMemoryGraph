import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
  BoardAdmission,
  type PatchTaskSpec,
  type ProbePlan,
} from "../../../src/coordination/tasks/ooo-board.ts";
import { removeTempDirectory } from "../../helpers/temp-directory.ts";

export function openTestRound(t: TestContext, prefix: string, runId: string) {
  const plan: ProbePlan = [
    ["A", "", [], "isolated-artifact", null, null],
    ["B", "", [], "isolated-artifact", null, null],
  ];
  const specs: Record<string, PatchTaskSpec> = {
    A: {
      instruction: "A.",
      files: { "a.ts": "export const a = 1;\n" },
      editable: ["a.ts"],
      verify: async () => "accept",
    },
    B: {
      instruction: "B.",
      files: { "b.ts": "export const b = 1;\n" },
      editable: ["b.ts"],
      verify: async () => "accept",
    },
  };

  const directory = mkdtempSync(prefix);
  const database = join(directory, "round.sqlite");
  const round: { gate?: BoardAdmission } = {};
  // Windows requires the SQLite handle to close before removing the directory.
  t.after(() => {
    round.gate?.close();
    removeTempDirectory(directory);
  });
  round.gate = new BoardAdmission(database, plan, specs, { runId });
  return { database, gate: round.gate, specs };
}
