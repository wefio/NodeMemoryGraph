import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { MemoryContext } from "../../src/engine/types.ts";
import { NmgService } from "../../src/host/daemon/service.ts";
import type { NmgMethod } from "../../src/host/daemon/protocol.ts";
import { liveLease, runHook } from "../../plugins/workbuddy/nmg-hook.ts";
import { stripProviderEnv } from "../helpers/test-env.ts";

stripProviderEnv();

function writeLease(directory: string, overrides: Record<string, unknown> = {}): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "nmg.sqlite.server.json"),
    JSON.stringify({
      transport: "http",
      host: "127.0.0.1",
      port: 28_926,
      token: "0123456789abcdef0123456789abcdef",
      pid: process.pid,
      protocol: "nmg.v9",
      ...overrides,
    }),
  );
}

function searchContext(): MemoryContext {
  return {
    results: [
      {
        memory: {
          id: "memory-atlas",
          statement: "Atlas uses SQLite offline.",
          memoryType: "constraint",
          resolution: "resolved",
          markers: [],
          eventTime: null,
          expiresAt: null,
          validUntil: null,
        },
        node: { canonicalName: "Atlas storage" },
        chainMemberships: [
          {
            chainId: "chain-atlas",
            chainType: "logical",
            topic: "Atlas portability",
          },
        ],
      },
    ],
    activeGraph: { id: "projection-hook" },
    progressiveDisclosure: { deferredMemoryIds: [] },
  } as unknown as MemoryContext;
}

function jsonRpc(result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

test("WorkBuddy recall verifies v9 and never commits disclosure before stdout is consumed", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-workbuddy-hook-"));
  writeLease(directory);
  const originalFetch = globalThis.fetch;
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  globalThis.fetch = (async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as {
      method: string;
      params: Record<string, unknown>;
    };
    calls.push(body);
    if (body.method === "hello") {
      return jsonRpc({
        protocol: "nmg.v9",
        service: "node-memory-graph",
        version: "test",
        capabilities: ["session-active-graph"],
      });
    }
    if (body.method === "search") return jsonRpc(searchContext());
    if (body.method === "sessionActiveGraph") {
      if (body.params.action === "beginDisclosureTurn") {
        return jsonRpc({ action: "beginDisclosureTurn", turn: 1 });
      }
      if (body.params.action === "disclose") {
        return jsonRpc({
          action: "disclose",
          freshMemoryIds: ["memory-atlas"],
          foldedMemoryIds: [],
        });
      }
    }
    throw new Error(`unexpected RPC ${body.method}`);
  }) as typeof fetch;
  try {
    const output = await runHook(
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "workbuddy-session",
        cwd: "C:/workspace/atlas",
        prompt: "Which database does Atlas use offline?",
      },
      { dir: directory, environment: { NMG_ENABLE_COORDINATION: "0" } },
    );
    assert.match(output, /Atlas uses SQLite offline/u);
    assert.match(output, /call nmg_search through/u);
    assert.match(output, /activeGraphId=/u);
    assert.match(output, /logical_chains=1/u);
    assert.equal(calls.filter((call) => call.method === "hello").length, 1);
    assert.equal(calls.filter((call) => call.method === "taskBoard").length, 0);
    const search = calls.find((call) => call.method === "search")!;
    assert.equal(search.params.projectDir, "C:/workspace/atlas");
    assert.equal(search.params.sessionId, "workbuddy-hook:workbuddy-session");
    const agCalls = calls.filter((call) => call.method === "sessionActiveGraph");
    assert.deepEqual(
      agCalls.map((call) => call.params.action),
      ["beginDisclosureTurn"],
    );
    assert.ok(agCalls.every((call) => call.params.sessionId === search.params.sessionId));
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("WorkBuddy hook rejects incompatible and non-loopback leases before recall", async () => {
  const incompatible = mkdtempSync(join(tmpdir(), "nmg-workbuddy-v8-"));
  const nonLoopback = mkdtempSync(join(tmpdir(), "nmg-workbuddy-host-"));
  writeLease(incompatible);
  writeLease(nonLoopback, { host: "example.com" });
  assert.equal(liveLease(nonLoopback), null);
  const originalFetch = globalThis.fetch;
  const methods: string[] = [];
  globalThis.fetch = (async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { method: string };
    methods.push(body.method);
    return jsonRpc({
      protocol: "nmg.v8",
      service: "node-memory-graph",
      version: "old",
      capabilities: [],
    });
  }) as typeof fetch;
  try {
    const output = await runHook(
      { hook_event_name: "UserPromptSubmit", session_id: "s", prompt: "recall this" },
      { dir: incompatible, environment: { NMG_ENABLE_COORDINATION: "0" } },
    );
    assert.equal(output, "");
    assert.deepEqual(methods, ["hello"]);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(incompatible, { recursive: true, force: true });
    rmSync(nonLoopback, { recursive: true, force: true });
  }
});

test("WorkBuddy confirms a reply batch only after the output sink accepts it", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-workbuddy-batch-"));
  writeLease(directory);
  writeFileSync(join(directory, "board-wake.json"), JSON.stringify({ cooldownMs: 0, budget: 0 }));
  const service = new NmgService({
    databasePath: join(directory, "fixture.sqlite"),
    environment: {},
    memoryBackend: { kind: "sqlite", namespace: "workbuddy-contract", local: true },
  });
  const originalFetch = globalThis.fetch;
  const receipts: unknown[] = [];
  globalThis.fetch = (async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as {
      method: NmgMethod;
      params: Record<string, unknown>;
    };
    const result = await service.invoke(body.method, body.params);
    if (body.method === "taskBoard" && body.params.action === "recordDelivery")
      receipts.push(body.params);
    return jsonRpc(result);
  }) as typeof fetch;
  const payload = {
    hook_event_name: "UserPromptSubmit",
    session_id: "receiver",
    prompt: "",
    cwd: directory,
  };
  const options = { dir: directory, environment: { NMG_AGENT_ID: "receiver" } };
  try {
    for (let i = 0; i < 8; i++)
      await service.invoke("taskBoard", {
        action: "put",
        taskId: "discussion",
        kind: "question",
        agentId: `author-${i}`,
        to: "receiver",
        content: `Reply ${i}`,
      });
    const preview = await runHook(payload, options);
    assert.match(preview, /Reply 0/);
    assert.equal(receipts.length, 0);
    await assert.rejects(
      runHook(payload, {
        ...options,
        writeOutput: async () => {
          throw Error("stdout failed");
        },
      }),
      /stdout failed/,
    );
    assert.equal(receipts.length, 0);
    const sent: string[] = [];
    await runHook(payload, {
      ...options,
      writeOutput: async (text) => {
        assert.equal(receipts.length, 0);
        sent.push(text);
      },
    });
    assert.deepEqual(sent, [preview]);
    assert.equal(receipts.length, 1);
    assert.equal((receipts[0] as { entryIds: string[] }).entryIds.length, 8);
    assert.equal(await runHook(payload, options), "");
    await service.invoke("remember", {
      statement: "Atlas uses SQLite for field operations",
      nodeName: "Atlas",
    });
    const recalled = await runHook(
      { ...payload, prompt: "What did we decide for Atlas SQLite field operations?" },
      options,
    );
    assert.match(recalled, /SQLite for field operations/u);
    assert.equal((await service.invoke("status")).rpcRejections?.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
    await service.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
