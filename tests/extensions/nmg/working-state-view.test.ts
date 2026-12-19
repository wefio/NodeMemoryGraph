import assert from "node:assert/strict";
import test from "node:test";
import { SessionActiveGraphRuntime } from "../../../src/engine/session-active-graph.ts";
import { PI_WORKING_STATE_INPUT_CAPABILITY } from "../../../src/scheduler/orchestration/working-state-input.ts";
import nmgExtension from "../../../plugins/pi/index.ts";
import { workingStateHarness } from "./working-state-harness.ts";

test("Pi registers no per-inference state hook and no extra top-level command", () => {
  const hooks: string[] = [];
  const commands: string[] = [];
  nmgExtension({
    on(name: string) {
      hooks.push(name);
    },
    registerTool() {},
    registerMessageRenderer() {},
    registerCommand(name: string) {
      commands.push(name);
    },
  } as never);
  assert.equal(
    hooks.includes("context"),
    false,
    "a mid-turn state injection would re-send the body and move its position",
  );
  assert.equal(commands.includes("nmg"), true, "the menu owns the state sub-command");
  assert.equal(
    commands.includes("nmg-state"),
    false,
    "the read-only view belongs to the existing menu, not a new top-level command",
  );
  assert.deepEqual(PI_WORKING_STATE_INPUT_CAPABILITY, {
    carriage: "per-user-turn",
    confirmation: "unsupported",
  });
});

test("the view owns startup, session and state-write refreshes without touching model input", async () => {
  const runtime = new SessionActiveGraphRuntime();
  const binding = runtime.bindWorkingState("view-session");
  runtime.replaceWorkingState(binding, "Current plan; exact limit=123");
  const h = workingStateHarness("view-session", async (id) => runtime.snapshot(id));
  assert.deepEqual([...h.hooks.keys()].sort(), [
    "session_shutdown",
    "session_start",
    "tool_result",
  ]);
  await h.fire("session_start");
  assert.match(
    (h.widgets.at(-1) ?? []).join("\n"),
    /Current plan; exact limit=123/u,
    "the user sees the current state after startup",
  );
  runtime.clearWorkingState(binding);
  await h.fire("tool_result", { toolName: "nmg_lab", input: { capability: "working_state" } });
  assert.equal(h.widgets.at(-1), undefined, "a cleared state removes the user view");
});

test("owner failure and foreign snapshots show an explicit unavailable view", async () => {
  const runtime = new SessionActiveGraphRuntime();
  const binding = runtime.bindWorkingState("view-session");
  runtime.replaceWorkingState(binding, "Current plan");
  for (const failure of ["throw", "foreign"] as const) {
    let fail = false;
    const h = workingStateHarness("view-session", async (id) => {
      if (fail && failure === "throw") throw new Error("owner unavailable");
      if (fail) return { ...runtime.snapshot("view-session")!, sessionId: "foreign" };
      return runtime.snapshot(id);
    });
    await h.fire("session_start");
    assert.match((h.widgets.at(-1) ?? []).join("\n"), /Current plan/u);
    fail = true;
    await h.fire("tool_result", { toolName: "nmg_lab", input: { capability: "working_state" } });
    assert.match((h.widgets.at(-1) ?? []).join("\n"), /不可用/u);
    assert.doesNotMatch((h.widgets.at(-1) ?? []).join("\n"), /Current plan/u);
  }
});
