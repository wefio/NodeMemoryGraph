import { stripProviderEnv } from "../helpers/test-env.ts";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AntigravityHook } from "../../plugins/antigravity/hook.ts";
import { ADAPTER_CAPABILITY_CATALOG } from "../../src/adapters/adapter-capability-catalog.ts";
import { adapterToolCapability } from "../../src/adapters/adapter-capability-assembly.ts";
import type { NmgMethod } from "../../src/host/daemon/protocol.ts";
import { NmgService } from "../../src/host/daemon/service.ts";
import { captureStateInvocation } from "../../src/surface/state.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";

stripProviderEnv();

const convId = "00000000-0000-7000-8000-000000000011";
const capabilities = ADAPTER_CAPABILITY_CATALOG.antigravity.capabilities.filter(
  (capability) => !adapterToolCapability(capability),
);

test("Antigravity SessionStart injects carried ag state and PreInvocation gates on invocationNum === 0", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-ag-hook-"));
  const service = new NmgService({ dataDirectory: directory, environment: {} });
  const output: string[] = [];
  const methods: string[] = [];
  const sessionId = `antigravity-${convId}`;
  const invoke = (method: string, params: unknown) => {
    methods.push(method);
    return service.invoke(method as NmgMethod, params);
  };
  try {
    await invoke("state", {
      action: "write",
      space: "ag",
      operation: "enable",
      reason: "Test",
      requester: "test",
      sessionId,
    });
    const replace = await captureStateInvocation(
      {
        action: "write",
        space: "ag",
        operation: "replace",
        text: "AntigravityCarriedMarker\nPreserve full invariant.",
        sessionId,
      },
      (id) => invoke("state", { action: "read", space: "ag", operation: "status", sessionId: id }),
    );
    await invoke("state", replace);
    await invoke("remember", {
      statement: "Antigravity recalls FocusQueryMarker via PreInvocation",
      nodeName: "FocusQueryMarker",
      sessionId,
      projectDir: directory,
    });
    methods.length = 0;

    const hook = new AntigravityHook(
      {
        dataDirectory: directory,
        environment: { NMG_ENABLE_COORDINATION: "0" },
        invoke,
        writeOutput: async (text) => {
          output.push(text);
        },
      },
      capabilities,
    );

    await hook.run({ hookEventName: "SessionStart", conversationId: convId });
    const startPayload = JSON.parse(output[0]!);
    assert.match(
      startPayload.injectSteps[0].systemMessage.systemMessage,
      /AntigravityCarriedMarker/,
    );

    output.length = 0;
    methods.length = 0;
    await hook.run({
      hookEventName: "PreInvocation",
      conversationId: convId,
      invocationNum: 0,
      initialNumSteps: 0,
      cwd: directory,
      lastUserInput: "What did we note about FocusQueryMarker?",
    });
    assert.deepEqual(methods.slice(0, 3), ["state", "sessionActiveGraph", "search"]);
    const prePayload = JSON.parse(output[0]!);
    const injectedText = prePayload.injectSteps[0].systemMessage.systemMessage;
    assert.match(injectedText, /AntigravityCarriedMarker/);
    assert.match(injectedText, /FocusQueryMarker/);

    output.length = 0;
    methods.length = 0;
    await hook.run({
      hookEventName: "PreInvocation",
      conversationId: convId,
      invocationNum: 1,
      initialNumSteps: 0,
      cwd: directory,
      lastUserInput: "What did we note about FocusQueryMarker?",
    });
    assert.equal(methods.length, 0);
    assert.deepEqual(JSON.parse(output[0]!), {});
  } finally {
    await service.close();
    removeTempDirectory(directory);
  }
});

test("Antigravity PostToolUse observes tools and Stop handles attribution, board continuation, and cancellation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-ag-stop-"));
  const service = new NmgService({ dataDirectory: directory, environment: {} });
  const output: string[] = [];
  const recorded: string[] = [];
  const invoke = (method: string, params: unknown) => {
    recorded.push(method);
    return service.invoke(method as NmgMethod, params);
  };
  try {
    const hook = new AntigravityHook(
      {
        dataDirectory: directory,
        environment: { NMG_ENABLE_COORDINATION: "1" },
        invoke,
        writeOutput: async (text) => {
          output.push(text);
        },
      },
      capabilities,
    );

    await hook.run({
      hookEventName: "PreInvocation",
      conversationId: convId,
      invocationNum: 0,
      cwd: directory,
      lastUserInput: "Run tests and verify",
    });
    assert.doesNotMatch(output.join("\n"), /New board replies arrived|NMG board reply batch/u);

    output.length = 0;
    await hook.run({
      hookEventName: "PostToolUse",
      conversationId: convId,
      toolCall: { id: "call-1", name: "run_command", args: { CommandLine: "npm test" } },
      error: "exit status 1",
    });
    assert.deepEqual(JSON.parse(output[0]!), {});

    const transcript = join(directory, "transcript.jsonl");
    writeFileSync(
      transcript,
      `${JSON.stringify({ role: "assistant", content: "Tests failed in unit suite." })}\n`,
      "utf8",
    );

    await invoke("taskBoard", {
      action: "put",
      taskId: "ag-board-task",
      agentId: "peer-agent",
      kind: "note",
      to: `antigravity-${convId}`,
      notification: {
        key: "ag-note-1",
        scopes: ["direct"],
        recipients: [`antigravity-${convId}`],
      },
      content: "Review pending Antigravity board notice",
      ttlSeconds: 600,
    });

    output.length = 0;
    await hook.run({
      hookEventName: "Stop",
      conversationId: convId,
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false,
      transcriptPath: transcript,
    });
    const stopOut = JSON.parse(output[0]!);
    assert.equal(stopOut.decision, "continue");
    assert.match(stopOut.reason, /ag-board-task/);

    output.length = 0;
    await hook.run({
      hookEventName: "Stop",
      conversationId: convId,
      terminationReason: "NO_TOOL_CALL",
      continuationActive: true,
      transcriptPath: transcript,
    });
    assert.deepEqual(JSON.parse(output[0]!), {});

    output.length = 0;
    await hook.run({
      hookEventName: "Stop",
      conversationId: convId,
      terminationReason: "USER_CANCELED",
      continuationActive: false,
      transcriptPath: transcript,
    });
    assert.deepEqual(JSON.parse(output[0]!), {});
  } finally {
    await service.close();
    removeTempDirectory(directory);
  }
});

test("Antigravity PreInvocation omits noisy diagnostic banner when optional recall fails", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-ag-silent-"));
  const output: string[] = [];
  try {
    const hook = new AntigravityHook(
      {
        dataDirectory: directory,
        environment: { NMG_ENABLE_COORDINATION: "0" },
        invoke: async () => {
          throw new Error("daemon offline");
        },
        writeOutput: async (text) => {
          output.push(text);
        },
      },
      capabilities,
    );

    await hook.run({
      hookEventName: "PreInvocation",
      conversationId: convId,
      invocationNum: 0,
      cwd: directory,
      lastUserInput: "What did we decide earlier?",
    });
    assert.deepEqual(JSON.parse(output[0]!), {});
    assert.doesNotMatch(output.join("\n"), /nmg_diagnostics|optional context preparation/u);
  } finally {
    removeTempDirectory(directory);
  }
});
