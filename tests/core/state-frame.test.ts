import assert from "node:assert/strict";
import test from "node:test";
import { SessionActiveGraphRuntime } from "../../src/engine/session-active-graph.ts";
import { emitJson } from "../../src/surface/emitters/json.ts";
import { emitText } from "../../src/surface/emitters/text/index.ts";
import { prepareInformationOutput } from "../../src/surface/information-output.ts";
import { composeFrame } from "../../src/surface/layout-engine.ts";
import {
  projectSessionActiveGraphRows,
  projectTaskBoardRows,
} from "../../src/surface/renderers/state.ts";

test("TaskBoard frame JSON and text share admitted rows and withhold an incomplete page cursor", () => {
  const rows = projectTaskBoardRows(
    {
      action: "read",
      nextCursor: "after-page",
      entries: [
        { id: "first", taskId: "owner", content: "Admitted entry.", agentId: "author" },
        { id: "second", taskId: "owner", content: "Omitted entry ".repeat(28), agentId: "author" },
      ],
    },
    { taskId: "owner" },
  );
  const bounded = composeFrame(rows, { maxCharacters: 115 });
  const json = emitJson(bounded).filter((row) => row.kind === "board_entry");
  assert.deepEqual(
    json.map(({ id }) => id),
    ["first"],
  );
  assert.match(emitText(bounded), /Admitted entry/u);
  assert.doesNotMatch(emitText(bounded), /Omitted entry|nextCursor/u);
  assert.deepEqual(
    bounded.included.map(({ source }) => source),
    [{ kind: "board", taskId: "owner", entryId: "first" }],
  );
  const complete = composeFrame(rows, { maxCharacters: null });
  assert.match(emitText(complete), /nextCursor=after-page/u);
});

test("AG rows stay typed when host context is composed and preserve the compatibility wire shape", () => {
  const runtime = new SessionActiveGraphRuntime();
  runtime.observe({ sessionId: "owner", statement: "Check the parser." });
  const snapshot = runtime.activateTemporaryProjection("owner");
  const rows = projectSessionActiveGraphRows(snapshot);
  const prepared = prepareInformationOutput(rows);
  const frame = composeFrame(prepared.projectedRows, { format: "context" });
  const [json] = emitJson(frame);
  assert.equal(json?.kind, "ag_item");
  assert.match(emitText(frame), /\[temporary\] Check the parser\./u);
  assert.doesNotMatch(JSON.stringify(prepared), /projectedRows/u);
  assert.equal(prepared.views[0]?.body, "Check the parser.");
  assert.equal(frame.included[0]?.contentHash, prepared.included[0]?.contentHash);
});
