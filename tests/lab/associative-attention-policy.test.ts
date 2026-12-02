import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ATTENTION_OBS_DIM } from "../../src/engine/operators/associative-attention.ts";
import { LearnedAttentionController } from "../../src/lab/associative-attention-policy.ts";

describe("LearnedAttentionController", () => {
  it("learns counterfactual stop vs continuation and preserves weights across export/import", () => {
    const controller = new LearnedAttentionController({ hiddenDim: 8, seed: 42 });
    const zeroObs = (overrides: Record<number, number>): number[] => {
      const vec = new Array<number>(ATTENTION_OBS_DIM).fill(0.1);
      for (const [idx, val] of Object.entries(overrides)) vec[Number(idx)] = val;
      return vec;
    };

    const stopObs = zeroObs({ 0: 0.9, 2: 0.12, 8: 0.85 });
    const expandObs = zeroObs({ 0: 0.45, 2: 0.4, 5: 0.95, 6: 0.8, 10: 0.9 });
    const losses = controller.trainStepPolicy(
      [
        {
          obsVector: stopObs,
          legalActions: ["stop", "disclose_local", "propagate_topology", "expand_post_read"],
          counterfactualAdvantage: {
            stop: 0,
            disclose_local: -0.6,
            propagate_topology: -0.7,
            expand_post_read: -0.8,
          },
        },
        {
          obsVector: expandObs,
          legalActions: ["stop", "disclose_local", "propagate_topology", "expand_post_read"],
          counterfactualAdvantage: {
            stop: 0,
            disclose_local: 0.25,
            propagate_topology: 0.4,
            expand_post_read: 1.15,
          },
        },
      ],
      { epochs: 35, learningRate: 0.05 },
    );

    assert.ok(losses[losses.length - 1]! < losses[0]!);
    const stopPred = controller.predictStepValues(stopObs);
    const expPred = controller.predictStepValues(expandObs);
    assert.ok(stopPred.disclose_local < 0);
    assert.ok(stopPred.expand_post_read < 0);
    assert.ok(expPred.expand_post_read > expPred.disclose_local);

    const restored = new LearnedAttentionController({}, controller.exportState());
    assert.deepEqual(restored.predictStepValues(expandObs), expPred);
  });
});
