import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { resolveWriteEventTime } from "../../src/engine/event-time.ts";
import { checkClockReopen } from "../helpers/clock-reopen.ts";
import { scenario } from "../helpers/scenario.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";
import { stripProviderEnv } from "../helpers/test-env.ts";

scenario("source clocks resolve historical writes independently of ingestion time", {
  cases: [
    {
      referenceTime: "2025-05-10T00:30:00+08:00",
      timeZone: "Asia/Shanghai",
      expected: "2025-05-09T00:00:00.000Z",
    },
  ],
  unit(clock) {
    assert.equal(resolveWriteEventTime("昨天", clock), clock.expected);
  },
  integration: (clock, t) => checkClockReopen(clock, t),
  async e2e(clock) {
    stripProviderEnv();
    const { runLauncher } = await import("../helpers/launcher.ts");

    const directory = mkdtempSync(resolve(tmpdir(), "nmg-cli-historical-"));
    try {
      const before = Date.now();
      const result = runLauncher([
        "remember",
        "HistoricalCliMarker 我昨天买了辆车",
        "--node",
        "历史",
        "--event-time",
        "昨天",
        "--reference-time",
        clock.referenceTime,
        "--time-zone",
        clock.timeZone,
        "--data-dir",
        directory,
        "--json",
      ]) as { memory: { eventTime: string; createdAt: string }; history: { createdAt: string } };
      assert.equal(result.memory.eventTime, clock.expected);
      assert.ok(Date.parse(result.memory.createdAt) >= before);
      assert.ok(Date.parse(result.history.createdAt) >= before);
    } finally {
      removeTempDirectory(directory);
    }
  },
});
