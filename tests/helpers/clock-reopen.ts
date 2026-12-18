import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { removeTempDirectory } from "./temp-directory.ts";
import { stripProviderEnv } from "./test-env.ts";

export async function checkClockReopen(
  clock: { referenceTime: string; timeZone: string; expected: string },
  t: TestContext,
) {
  stripProviderEnv();
  const { NMG_CLI_COMMANDS } = await import("../../src/cli/commands.ts");
  const { NmgService } = await import("../../src/host/daemon/service.ts");
  for (const portable of [false, true]) {
    await t.test(portable ? "portable reopen" : "store reopen", async () => {
      const directory = mkdtempSync(join(tmpdir(), "nmg-history-clock-"));
      const options = {
        dataDirectory: directory,
        environment: {},
        ...(portable ? { memoryBackend: { kind: "sqlite" as const, namespace: "history" } } : {}),
      };
      let service = new NmgService(options);
      try {
        const command = NMG_CLI_COMMANDS.find((spec) => spec.words.join(" ") === "remember")!;
        const params = command.buildParams({
          flags: new Set(),
          positionals: ["ReplayCarMarker 我昨天买了辆车"],
          options: new Map([
            ["node", ["历史"]],
            ["event-time", ["昨天"]],
            ["reference-time", [clock.referenceTime]],
            ["time-zone", [clock.timeZone]],
          ]),
        });
        const before = Date.now();
        const first = await service.invoke("remember", params);
        assert.equal(first.memory.eventTime, clock.expected);
        assert.ok(Date.parse(first.memory.createdAt) >= before);
        assert.ok(Date.parse(first.history.createdAt) >= before);
        const batch = await service.invoke("rememberBatch", {
          items: [
            {
              statement: "HistoricFlightMarker",
              nodeName: "历史",
              eventTime: "昨天",
              referenceTime: "2024-01-01T00:30:00+09:00",
            },
            {
              statement: "HistoricBoatMarker",
              nodeName: "历史",
              eventTime: "昨天",
              referenceTime: "2025-05-10T00:30:00Z",
              timeZone: "America/Los_Angeles",
            },
          ],
        });
        assert.deepEqual(
          batch.results.map((row) => row.memory.eventTime),
          ["2023-12-31T00:00:00.000Z", "2025-05-08T00:00:00.000Z"],
        );
        for (const patch of [
          { referenceTime: "昨天" },
          { referenceTime: "2025-05-10" },
          { timeZone: "Invalid/Zone" },
        ]) {
          await assert.rejects(service.invoke("remember", { ...(params as object), ...patch }), {
            code: "INVALID_PARAMS",
          });
        }
        await service.close();
        service = new NmgService(options);
        const result = await service.invoke("get", {
          memoryIds: [first.memory.id, ...batch.results.map((row) => row.memory.id)],
        });
        assert.deepEqual(
          new Set(result.results.map((row) => row.memory.eventTime)),
          new Set([clock.expected, "2023-12-31T00:00:00.000Z", "2025-05-08T00:00:00.000Z"]),
        );
        assert.equal(
          result.results.find((row) => row.memory.id === first.memory.id)?.evidence.content,
          "ReplayCarMarker 我昨天买了辆车",
        );
      } finally {
        await service.close();
        removeTempDirectory(directory);
      }
    });
  }
}
