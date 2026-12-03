import assert from "node:assert/strict";
import test from "node:test";
import { emitJson } from "../../src/surface/emitters/json.ts";
import { emitText } from "../../src/surface/emitters/text/index.ts";
import { composeFrame } from "../../src/surface/layout-engine.ts";
import { projectEvidenceRows, projectRememberRows } from "../../src/surface/renderers/evidence.ts";
import { searchResultFixture } from "../helpers/search-result.ts";

test("the evidence frame preserves exact records and redacts withdrawn source material in both formats", () => {
  const exact = searchResultFixture("current", "Current statement.");
  const withdrawn = searchResultFixture("withdrawn", "Hidden statement.");
  withdrawn.memory.markers = [{ kind: "forget" }];
  withdrawn.evidence.content = "Hidden original.";
  withdrawn.profileEvidence = [{ evidenceId: "hidden-id", profileMemoryIds: ["hidden-profile"] }];
  const context = { results: [exact, withdrawn], relations: [] };
  const frame = composeFrame(projectEvidenceRows(context, {}, true), { maxCharacters: null });
  const json = emitJson(frame).filter((row) => row.kind === "evidence_record");
  const text = emitText(frame);
  assert.deepEqual(
    json.map(({ memoryId }) => memoryId),
    ["current", "withdrawn"],
  );
  assert.deepEqual(
    [...text.matchAll(/memory=(\w+)/gu)].map((match) => match[1]),
    ["current", "withdrawn"],
  );
  assert.equal(json[0]?.statement, exact.memory.statement);
  assert.deepEqual(json[1]?.sources, []);
  assert.doesNotMatch(JSON.stringify(json), /hidden|combinedScore|storage/iu);
  assert.doesNotMatch(text, /hidden/iu);
  assert.deepEqual(
    frame.included.map(({ disclosure }) => disclosure),
    ["full", "preview"],
  );
});

test("evidence excerpts and remember follow-ups stay within their disclosure modes", () => {
  const result = searchResultFixture("saved", "A precise statement.");
  result.evidence.content = "Very long source. ".repeat(22) + "EXACT SOURCE END";
  const context = { results: [result], relations: [] };
  const composable = composeFrame(projectEvidenceRows(context), { maxCharacters: null });
  const exact = composeFrame(projectEvidenceRows(context, {}, true), { maxCharacters: null });
  assert.doesNotMatch(JSON.stringify(emitJson(composable)), /EXACT SOURCE END/u);
  assert.match(JSON.stringify(emitJson(exact)), /EXACT SOURCE END/u);
  const followUp = {
    memoryId: "older",
    nodeId: "node-older",
    statement: "An older value.",
    similarity: 0.9,
    eventTime: null,
  };
  const rows = projectRememberRows({ memory: result.memory, supersedeCandidates: [followUp] });
  const small = composeFrame(rows, { maxCharacters: 32 });
  assert.match(emitText(small), /^Saved saved\.\nomitted=1$/u);
  assert.deepEqual(small.included, []);
  assert.equal(small.omitted[0]?.kind, "remember_ack");
  assert.doesNotMatch(JSON.stringify(emitJson(composeFrame(rows))), /similarity|node-older/u);
});
