import assert from "node:assert/strict";
import type { SessionActiveGraphSnapshot } from "../../../src/engine/session-active-graph.ts";
import { registerWorkingStateView } from "../../../plugins/pi/working-state-view.ts";

type Handler = (event: never, context: never) => Promise<unknown>;
export function workingStateHarness(
  sessionId: string,
  read: (id: string) => Promise<SessionActiveGraphSnapshot | null>,
) {
  const hooks = new Map<string, Handler>();
  const widgets: Array<string[] | undefined> = [];
  const notices: string[] = [];
  const ctx = {
    mode: "tui",
    hasUI: true,
    sessionManager: { getSessionId: () => sessionId },
    ui: {
      setWidget(_key: string, lines: string[] | undefined) {
        widgets.push(lines);
      },
      notify(text: string) {
        notices.push(text);
      },
    },
  };
  const view = registerWorkingStateView(
    {
      on(name: string, handler: Handler) {
        hooks.set(name, handler);
      },
      registerCommand(name: string) {
        throw new Error(`the state view must not add a top-level command: ${name}`);
      },
    } as never,
    read,
  );
  return {
    hooks,
    ctx,
    widgets,
    notices,
    view,
    switchSession(id: string) {
      sessionId = id;
    },
    fire(name: string, event: unknown = {}) {
      assert.ok(hooks.has(name), `missing ${name} hook`);
      return hooks.get(name)!(event as never, ctx as never);
    },
    show() {
      return view.readForUser(ctx as never);
    },
  };
}
