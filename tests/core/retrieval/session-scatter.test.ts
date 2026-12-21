import assert from "node:assert/strict";
import test from "node:test";

import { CONVERGED_BIDIR_CROSS_V2_GRAPH } from "../../../src/engine/operators/converged-rerank.ts";
import { rerankCandidatesWithGraph } from "../../../src/engine/operators/piecewise-rerank.ts";
import type { RerankCandidate } from "../../../src/engine/operators/rerank-types.ts";
import {
  SESSION_SCATTER_WEIGHT,
  computeSessionScatter,
} from "../../../src/engine/operators/session-scatter.ts";

function candidate(
  id: string,
  statement: string,
  sessionId: string | null,
  score: number,
  markerSessionId?: string,
): RerankCandidate {
  return {
    id,
    statement,
    combinedScore: score,
    vectorScore: score,
    bm25: score,
    eventTime: "2026-01-01T00:00:00.000Z",
    sessionId,
    nodeId: "n1",
    turnOrdinal: 0,
    ...(markerSessionId
      ? { markers: [{ kind: "aml_session", attributes: { session_id: markerSessionId } }] }
      : {}),
  };
}

test("computeSessionScatter lifts weaker turn in stronger session without altering session max", () => {
  const candidates = [
    { sessionId: "s1" },
    { sessionId: "s1" },
    { sessionId: "s2" },
    { sessionId: null },
  ];
  const anchors = Float64Array.from([3.0, 1.0, 1.4, 2.0]);
  const boost = computeSessionScatter(candidates, anchors);
  assert.ok(boost instanceof Float64Array);
  assert.equal(boost[0], 0);
  assert.equal(boost[1], SESSION_SCATTER_WEIGHT * (3.0 - 1.0));
  assert.equal(boost[2], 0);
  assert.equal(boost[3], 0);
});

test("computeSessionScatter returns undefined on single-session pools", () => {
  const single = [{ sessionId: "s1" }, { sessionId: "s1" }, { sessionId: "s1" }];
  assert.equal(computeSessionScatter(single, Float64Array.from([2, 1, 0.5])), undefined);
});

test("computeSessionScatter falls back to aml_session marker when sessionId is null", () => {
  const candidates = [
    { sessionId: null, markers: [{ kind: "aml_session", attributes: { session_id: "a" } }] },
    { sessionId: null, markers: [{ kind: "aml_session", attributes: { session_id: "a" } }] },
    { sessionId: null, markers: [{ kind: "aml_session", attributes: { session_id: "b" } }] },
  ];
  const boost = computeSessionScatter(candidates, Float64Array.from([4.0, 2.0, 1.0]));
  assert.ok(boost instanceof Float64Array);
  assert.equal(boost[0], 0);
  assert.equal(boost[1], SESSION_SCATTER_WEIGHT * 2.0);
  assert.equal(boost[2], 0);
});

test("CONVERGED_BIDIR_CROSS_V2_GRAPH promotes same-session support via scatter_max", () => {
  const candidates: RerankCandidate[] = [
    candidate("s1-top", "We moved to Seattle for the new marine biology role.", "s1", 0.99),
    candidate("s2-mid", "The weather looked mild this week.", "s2", 0.52),
    candidate("s1-sup", "Packing took two weekends before driving north.", "s1", 0.5),
    candidate("s3-low", "Another unrelated note about groceries.", "s3", 0.2),
    candidate("s4-low", "A separate reminder about library hours.", "s4", 0.15),
    candidate("s5-low", "Checking the bus schedule for Monday morning.", "s5", 0.1),
  ];
  const out = rerankCandidatesWithGraph(
    candidates,
    "When did they relocate to Seattle?",
    CONVERGED_BIDIR_CROSS_V2_GRAPH,
    undefined,
    undefined,
    6,
  );
  assert.equal(out[0]?.id, "s1-top");
  assert.ok(out.findIndex((c) => c.id === "s1-sup") < out.findIndex((c) => c.id === "s2-mid"));
});
