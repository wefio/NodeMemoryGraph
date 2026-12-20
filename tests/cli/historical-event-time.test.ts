import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { invokeDaemon } from "../../src/host/daemon/daemon-client.ts";
import { NMG_CAPABILITIES } from "../../src/host/daemon/protocol.ts";
import { rpcCall } from "../../src/adapters/lease-transport.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";
import { stripProviderEnv } from "../helpers/test-env.ts";

stripProviderEnv();

test("old daemon owners refuse source clocks before receiving single or batch writes", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-old-clock-owner-"));
  const sent: string[] = [];
  const capabilities = NMG_CAPABILITIES.filter(
    (capability) => capability !== "event-time-reference",
  );
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const request = JSON.parse(String(init.body)) as { method: string };
    sent.push(request.method);
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: request.method === "hello" ? { capabilities } : "legacy-write",
      }),
    );
  });
  const state = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    transport: "http" as const,
    host: "127.0.0.1",
    port: 12345,
    token: "private-clock-fixture-token",
  };
  const connection = {
    state,
    databasePath: join(directory, "memory.sqlite"),
    startedByCaller: false,
    capabilities: new Set<string>(capabilities),
  };
  const item = {
    statement: "car",
    nodeName: "history",
    eventTime: "昨天",
    referenceTime: "2025-05-10T12:00:00Z",
  };
  try {
    for (const method of ["remember", "rememberBatch"] as const) {
      const params = method === "remember" ? item : { items: [item] };
      await assert.rejects(invokeDaemon(connection, method, params), /event-time-reference/);
      assert.deepEqual(sent, []);
      await assert.rejects(rpcCall(state, method, params), /event-time-reference/);
      assert.deepEqual(sent.splice(0), ["hello"]);
    }
    assert.equal(
      await invokeDaemon(connection, "remember", { statement: "ordinary", nodeName: "history" }),
      "legacy-write",
    );
    assert.deepEqual(sent, ["remember"]);
  } finally {
    removeTempDirectory(directory);
  }
});
