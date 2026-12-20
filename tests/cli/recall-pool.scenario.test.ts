import assert from "node:assert/strict";
import { RecallPool } from "../../src/scheduler/orchestration/recall-pool.ts";
import { RECALL_VOCABULARY } from "../../src/scheduler/orchestration/recall-vocabulary.ts";
import { SessionTaskWindow } from "../../src/scheduler/orchestration/session-task-window.ts";
import { scenario } from "../helpers/scenario.ts";

scenario("removing a seed disables repeated recall through the host entry", {
  cases: ["previously"],
  unit(phrase) {
    const pool = new RecallPool();
    assert.equal(pool.observe(phrase, 1)?.mode, "retrieve");
    assert.equal(pool.remove(phrase), true);
    assert.equal(pool.observe(phrase, 2), undefined);
    assert.equal(pool.observe(phrase, 3), undefined);
  },
  async integration(phrase) {
    const { fixture, enable } = await import("../helpers/recall-service.ts");
    await fixture(async (service, directory) => {
      await enable(service, "s");
      const turn = async () => {
        const result = await service.invoke("sessionActiveGraph", {
          action: "beginDisclosureTurn",
          sessionId: "s",
          projectDir: directory,
          recall: { prompt: phrase, projectDir: directory, scheduled: false },
        });
        assert.equal(result.action, "beginDisclosureTurn");
        if (result.action !== "beginDisclosureTurn") throw Error("unexpected result");
        return result;
      };
      assert.equal((await turn()).sessionRecall?.decision.mode, "retrieve");
      const list = await service.invoke("lab", {
        action: "invoke",
        capability: "recall_gate",
        sessionId: "s",
        operation: "list",
      });
      assert.equal(list.action, "invoke");
      if (list.action === "invoke")
        assert.equal((list.output as unknown[]).length, RECALL_VOCABULARY.length);
      await service.invoke("lab", {
        action: "invoke",
        capability: "recall_gate",
        sessionId: "s",
        operation: "remove",
        input: { phrase },
      });
      const removed = await turn();
      assert.equal(removed.sessionRecall?.decision.mode, "none");
      const host = new SessionTaskWindow();
      assert.equal(host.prepare("s", phrase, removed.sessionRecall?.decision), null);
      assert.equal((await turn()).sessionRecall?.decision.mode, "none");
    });
  },
  e2e: {
    exempt: "The session decision and host preparation are both observable in process.",
    evidence:
      "Unit checks that the seed stays absent. Integration lists the vocabulary, removes the seed and verifies the host suppresses recall.",
  },
});
