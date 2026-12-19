import assert from "node:assert/strict";
import { SessionRecallTrial } from "../../src/scheduler/orchestration/session-recall.ts";
import { scenario } from "../helpers/scenario.ts";

// Deliberately replay the sequence in one session so a rejected proposal cannot leak into later turns.
scenario("invalid search proposals leave the learned cue pool and event history empty", {
  cases: [
    {
      cue: "老规矩",
      prompts: [
        'Output "老规矩"',
        "翻译老规矩",
        "不用记忆照老规矩",
        "Apply 老规矩 password=fixture-only",
        "你记得老规矩吗？",
      ],
    },
  ],
  unit({ cue, prompts }) {
    const trial = new SessionRecallTrial();
    for (const prompt of prompts) {
      assert.equal(trial.offerFromSearch("a", "/project", prompt, cue), false, prompt);
    }
    for (const phrase of ["ab", "unseen phrase", "a.*b", "x".repeat(81)]) {
      assert.equal(trial.offerFromSearch("a", "/project", "Apply 老规矩", phrase), false);
    }
    assert.deepEqual(
      trial.list("a").filter((entry) => entry.origin === "learned"),
      [],
    );
  },
  async integration({ cue, prompts }) {
    const { fixture, enable, nativeTurn, inspectPool } =
      await import("../helpers/recall-service.ts");
    await fixture(async (service, directory) => {
      await enable(service);
      const variants = [
        { autoRecall: true },
        { persistTrace: false },
        { recallSource: undefined },
        { sessionId: "other" },
        { recallCue: "not in the source" },
        { recallCue: 12 },
        { recallSource: { prompt: "Apply 老规矩", generation: -1, turn: 1 } },
      ];
      for (const variant of variants) {
        const gate = (await nativeTurn(service, directory))!;
        await service.invoke("search", {
          query: "palette",
          sessionId: "trial",
          projectDir: directory,
          retrievalMode: "fts5",
          recallCue: cue,
          recallSource: { prompt: "Apply 老规矩", generation: gate.generation, turn: gate.turn },
          ...variant,
        });
        assert.deepEqual(await inspectPool(service), []);
      }
      for (const prompt of prompts) {
        const gate = (await nativeTurn(service, directory))!;
        await service.invoke("search", {
          query: "palette",
          sessionId: "trial",
          projectDir: directory,
          retrievalMode: "fts5",
          recallCue: cue,
          recallSource: { prompt, generation: gate.generation, turn: gate.turn },
        });
        assert.deepEqual(await inspectPool(service), [], prompt);
      }
      assert.deepEqual(await inspectPool(service, "events"), []);
    });
  },
  e2e: {
    exempt: "These admission rules consume a typed search proposal after transport decoding.",
    evidence:
      "Unit checks rejection without learning. Integration completes the search and inspects both the service pool and the event log.",
  },
});
