import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AntigravitySessionStore } from "../../plugins/antigravity/session-store.ts";
import {
  antigravityHookBinding,
  antigravityMcpBinding,
} from "../../plugins/antigravity/session.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";

const a = "00000000-0000-7000-8000-000000000001";
const b = "00000000-0000-7000-8000-000000000002";

test("Antigravity hook and MCP metadata identifiers bind to the same durable session", () => {
  const hook = antigravityHookBinding({ conversationId: a });
  const mcp = antigravityMcpBinding({ conversationId: a }, "antigravity-mcp-fallback");
  assert.equal(mcp.sessionId, hook.sessionId);
  assert.equal(mcp.sessionId, `antigravity-${a}`);
  assert.notEqual(
    antigravityMcpBinding({ conversationId: a }, "f").sessionId,
    antigravityMcpBinding({ conversationId: b }, "f").sessionId,
  );
});

test("Antigravity rejects invalid hook identifiers and falls back safely for stdio MCP", () => {
  assert.throws(() => antigravityHookBinding({ conversationId: "../escape" }), /identifier/);
  assert.throws(() => antigravityHookBinding({ conversationId: a, turnId: "../bad" }), /turn/);
  const previous = process.env.NMG_SESSION_ID;
  delete process.env.NMG_SESSION_ID;
  try {
    const bound = antigravityMcpBinding(undefined, "antigravity-mcp-fallback");
    assert.equal(bound.sessionId, "antigravity-mcp-fallback");
    assert.equal(bound.agentId, "antigravity-mcp-fallback");
  } finally {
    if (previous !== undefined) process.env.NMG_SESSION_ID = previous;
  }
});

test("AntigravitySessionStore admits turns, resolves current turn scope, and consumes commit nudges", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-ag-store-"));
  const project = join(dir, "workspace");
  try {
    const store = new AntigravitySessionStore(dir);
    const native = antigravityHookBinding({ conversationId: a });
    const admitted = await store.admit(native, project);
    assert.ok(admitted.turnId);
    assert.equal(admitted.projectDir, project);
    const resolved = await store.resolve(native);
    assert.equal(resolved.turnId, admitted.turnId);
    assert.equal(resolved.projectDir, project);
    assert.equal(await store.nudge(admitted), false);
    assert.equal(await store.nudge(admitted, true), true);
    assert.equal(await store.nudge(admitted, true), false);
  } finally {
    removeTempDirectory(dir);
  }
});
