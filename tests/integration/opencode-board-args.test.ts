import assert from "node:assert/strict";
import test from "node:test";

import { assembleBoardStateParams, stateToolDirection } from "../../src/integration/state-tool.ts";

const identity = { id: "sess_agent", agentName: "sess_agent" };

test("schema-shaped calls pass the concrete operation through and derive direction", () => {
  const read = assembleBoardStateParams(
    { space: "board", operation: "read" },
    "session-1",
    identity,
  );
  assert.equal(read.operation, "read");
  assert.equal(read.action, "read");
  assert.equal(read.agentId, identity.id);
  assert.equal(read.sourceSessionId, "session-1");

  const put = assembleBoardStateParams({ space: "board", operation: "put" }, "session-1", identity);
  assert.equal(put.operation, "put");
  assert.equal(put.action, "write");
});

test("dual-direction status derives write from payload and read when omitted", () => {
  const statusRead = assembleBoardStateParams({ operation: "agentStatus" }, "session-1", identity);
  assert.equal(statusRead.action, "read");
  const statusWrite = assembleBoardStateParams(
    { operation: "agentStatus", text: "Waiting" },
    "session-1",
    identity,
  );
  assert.equal(statusWrite.action, "write");
  assert.equal(stateToolDirection("board", "agentActivity", {}), "read");
  assert.equal(
    stateToolDirection("board", "agentActivity", { activity: { state: "busy" } }),
    "write",
  );
  const event = { expectedRevision: 1, kind: "close", text: "Ended" };
  const params = assembleBoardStateParams(
    { operation: "eventUpdate", eventId: "e", event, agentId: "spoofed" },
    "session-1",
    identity,
  );
  assert.equal(params.event, event);
  assert.equal(params.agentId, identity.id);
});

test("channel resolution keeps an explicit taskId and defaults to the world board", () => {
  const explicit = assembleBoardStateParams(
    { operation: "put", taskId: "  board-event-opencode-integration  " },
    "session-1",
    identity,
  );
  assert.equal(explicit.taskId, "board-event-opencode-integration");

  const fallback = assembleBoardStateParams(
    { operation: "put", taskId: "   " },
    "session-1",
    identity,
  );
  assert.equal(fallback.taskId, "default");
});

test("missing operation fails closed instead of falling back", () => {
  assert.throws(
    () => assembleBoardStateParams({ space: "board" }, "session-1", identity),
    /concrete operation/,
  );
});
