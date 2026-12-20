import { listenFetchLoopback } from "../helpers/fetch-loopback.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { httpCall } from "../../src/host/daemon/http-client.ts";
import { invokeDaemon } from "../../src/host/daemon/daemon-client.ts";
import type { NmgHelloResult, NmgLabResult } from "../../src/host/daemon/protocol.ts";
import { httpHandler, serveHttp } from "../../src/host/daemon/http-server.ts";
import type { ServerState } from "../../src/host/daemon/lifecycle.ts";
import {
  NMG_PROTOCOL_VERSION,
  NMG_RPC_CATALOG_FINGERPRINT,
} from "../../src/host/daemon/protocol.ts";
import { NmgService } from "../../src/host/daemon/service.ts";
import { stripProviderEnv } from "../helpers/test-env.ts";

// In-process NmgService inherits process.env; keep recall lexical (test-env.ts).
stripProviderEnv();

test("daemon idle timeout waits for requests and backfill and refreshes on activity", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const service = new NmgService({ databasePath: ":memory:" });
  let enterRequest!: () => void;
  const entered = new Promise<void>((resolve) => {
    enterRequest = resolve;
  });
  let finishRequest!: () => void;
  const finish = new Promise<void>((resolve) => {
    finishRequest = resolve;
  });
  let publishState!: (state: Partial<ServerState>) => void;
  const ready = new Promise<Partial<ServerState>>((resolve) => {
    publishState = resolve;
  });
  const invoke = service.invoke.bind(service);
  let pending: Promise<void> | undefined;
  t.mock.method(service, "pendingBackfill", () => pending);
  t.mock.method(service, "invoke", async (...args: Parameters<typeof invoke>) => {
    if (args[0] === "status") {
      enterRequest();
      await finish;
      return { running: true };
    }
    return invoke(...args);
  });
  const stopped = serveHttp(
    service,
    { statePath: "unused", update: publishState, release() {} },
    { idleTimeoutMs: 200 },
  );
  try {
    const state = await ready;
    const call = httpCall(state as ServerState, "status");
    const response = Promise.allSettled([call]);
    await Promise.race([entered, call]);
    t.mock.timers.tick(350);
    finishRequest();
    assert.deepEqual(await response, [{ status: "fulfilled", value: { running: true } }]);
    // Cross the first deadline while staying just inside each refreshed deadline.
    for (let i = 0; i < 2; i++) {
      t.mock.timers.tick(199);
      assert.deepEqual(await httpCall(state as ServerState, "status"), { running: true });
    }
    // Hold the daemon's backfill dependency without mocking timers in the real scheduler.
    let complete!: () => void;
    pending = new Promise<void>((resolve) => {
      complete = resolve;
    });
    await httpCall(state as ServerState, "status");
    t.mock.timers.tick(350);
    const job = pending;
    pending = undefined;
    complete();
    await job;
    t.mock.timers.tick(199);
    assert.deepEqual(await httpCall(state as ServerState, "status"), { running: true });
  } finally {
    finishRequest();
    t.mock.timers.tick(200);
    await stopped;
    await service.close();
  }
});

type EphemeralServer = { state: ServerState };

async function startServer(
  service: NmgService,
  token: string,
): Promise<EphemeralServer & { server: Server }> {
  const server = createServer(httpHandler(service, token));
  const port = await listenFetchLoopback(server);
  return {
    server,
    state: {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      transport: "http",
      host: "127.0.0.1",
      port,
      token,
    },
  };
}

function withServer(fn: (state: EphemeralServer["state"]) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "nmg-http-"));
  const token = "test-token";
  const service = new NmgService({
    databasePath: join(directory, "nmg.sqlite"),
  });
  return startServer(service, token).then(async ({ server, state }) => {
    try {
      await fn(state);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      service.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

test("event capability is additive; older daemons cannot silently ignore new board fields", async () => {
  await withServer(async (state) => {
    const connection = {
      state,
      databasePath: "unused",
      startedByCaller: false,
      capabilities: new Set(["state-spaces"]),
      methods: new Set(["state"]),
    };
    await assert.rejects(
      invokeDaemon(connection, "state", {
        action: "write",
        space: "board",
        operation: "put",
        eventId: "event-1",
      }),
      /board-events/u,
    );
    await assert.rejects(
      invokeDaemon(connection, "state", { action: "read", space: "board", operation: "eventRead" }),
      /board-events/u,
    );
    const hello = (await httpCall(state, "hello")) as NmgHelloResult;
    assert.ok(hello.capabilities.includes("board-events"));
    const created = await httpCall(state, "state", {
      action: "write",
      space: "board",
      operation: "eventCreate",
      agentId: "http-agent",
      event: { title: "HTTP event" },
    });
    assert.match(JSON.stringify(created), /HTTP event/u);
  });
});

test("JSON-RPC over HTTP round-trips hello, remember, search, and get", async () => {
  await withServer(async (state) => {
    const hello = (await httpCall(state, "hello")) as {
      protocol: string;
      methods: string[];
      catalogFingerprint: string;
    };
    assert.equal(hello.protocol, NMG_PROTOCOL_VERSION);
    assert.ok(hello.methods.includes("search"));
    assert.equal(hello.catalogFingerprint, NMG_RPC_CATALOG_FINGERPRINT);

    const remembered = (await httpCall(state, "remember", {
      statement: "Atlas must use SQLite for offline operation.",
      nodeName: "Atlas storage",
      memoryType: "constraint",
      evidence: "Atlas must use SQLite for offline operation.",
    })) as { memory: { id: string } };

    const searched = (await httpCall(state, "search", {
      query: "Atlas offline",
    })) as { results: Array<{ memory: { id: string } }> };
    assert.equal(searched.results[0]?.memory.id, remembered.memory.id);

    const got = (await httpCall(state, "get", {
      memoryIds: [remembered.memory.id, "missing"],
    })) as { results: unknown[]; missingMemoryIds: string[] };
    assert.equal(got.missingMemoryIds.length, 1);
  });
});

test("ordinary daemon client captures working-state metadata across the JSON-RPC wire", async () => {
  await withServer(async (state) => {
    const hello = (await httpCall(state, "hello")) as NmgHelloResult;
    const connection = {
      state,
      startedByCaller: false,
      databasePath: "unused-working-state-client.sqlite",
      capabilities: new Set(hello.capabilities),
      methods: new Set(hello.methods),
    };
    const enable = {
      action: "enable",
      capability: "working_state",
      sessionId: "owner",
      requester: "agent:wire",
      reason: "current state",
    };
    const lease = (await invokeDaemon(connection, "lab", enable)) as NmgLabResult;
    assert.equal(lease.action, "enable");
    const invocation = {
      action: "invoke",
      capability: "working_state",
      sessionId: "owner",
      operation: "replace",
      input: { text: "Wire state." },
    };
    const result = (await invokeDaemon(connection, "lab", invocation)) as NmgLabResult;
    assert.equal(result.action === "invoke" && result.output, "updated");
    const old = lease.action === "enable" ? lease.activation?.workingStateBinding : undefined;
    assert.ok(old);
    await invokeDaemon(connection, "lab", enable);
    await assert.rejects(
      invokeDaemon(connection, "lab", {
        ...invocation,
        workingStateBinding: old,
      }),
      /binding/u,
    );
  });
});

test("JSON-RPC arrays survive the wire without wrapping", async () => {
  await withServer(async (state) => {
    await httpCall(state, "remember", {
      statement: "perf probe",
      nodeName: "perf",
    });
    // A search leaves a trace row; perfAggregates must surface it.
    await httpCall(state, "search", { query: "perf" });
    const aggregates = (await httpCall(state, "perfAggregates")) as Array<{
      section: string;
      count: number;
    }>;
    assert.ok(Array.isArray(aggregates), "perfAggregates returns a plain JSON array");
    assert.ok(
      aggregates.some((entry) => entry.section === "search.direct" && entry.count >= 1),
      `aggregates include search.direct (${aggregates.map((a) => a.section).join(", ")})`,
    );
  });
});

test("concurrent HTTP turns share one daemon writer without losing writes", async () => {
  await withServer(async (state) => {
    const writes = await Promise.all(
      Array.from(
        { length: 32 },
        (_, index) =>
          httpCall(state, "remember", {
            statement: `Concurrent daemon fact ${index}.`,
            nodeName: "Concurrent daemon writes",
            memoryType: "fact",
            evidence: `Concurrent daemon fact ${index}.`,
          }) as Promise<{ memory: { id: string } }>,
      ),
    );
    assert.equal(new Set(writes.map((result) => result.memory.id)).size, 32);

    const exported = (await httpCall(state, "exportMemories", {})) as {
      items: Array<{ memory: { statement: string } }>;
    };
    const retained = exported.items.filter((entry) =>
      entry.memory.statement.startsWith("Concurrent daemon fact "),
    );
    assert.equal(retained.length, 32, "the daemon serializes all SQLite write phases");
  });
});

test("JSON-RPC over HTTP rejects unauthenticated requests", async () => {
  await withServer(async (state) => {
    await assert.rejects(httpCall({ ...state, token: "wrong-token" }, "hello"), /unauthenticated/);
  });
});

test("JSON-RPC over HTTP rejects unknown methods", async () => {
  await withServer(async (state) => {
    await assert.rejects(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      httpCall(state, "doesNotExist" as any, {}),
      /method not found/,
    );
  });
});

test("JSON-RPC over HTTP surfaces protocol validation errors", async () => {
  await withServer(async (state) => {
    await assert.rejects(
      httpCall(state, "remember", { statement: "no node name" }),
      /nodeName is required/,
    );
  });
});

test("RPC client sends UTF-8, decodes declared encodings and rejects corrupt replies", async (t) => {
  const state: ServerState = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    transport: "http",
    host: "127.0.0.1",
    port: 1,
    token: "fixture",
  };
  const replies = [
    new Response('{"result":"中文 🧠"}', { headers: { "content-type": "application/json" } }),
    new Response(Buffer.from('{"result":"中文"}', "utf16le"), {
      headers: { "content-type": "application/json; charset=utf-16le" },
    }),
    new Response("{}", {
      headers: { "content-type": "application/json; charset=unknown-encoding" },
    }),
    new Response(new Uint8Array([123, 34, 120, 34, 58, 34, 255, 34, 125])),
  ];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("content-type"), "application/json; charset=utf-8");
    return replies.shift()!;
  });
  assert.equal(await httpCall(state, "hello"), "中文 🧠");
  assert.equal(await httpCall(state, "hello"), "中文");
  await assert.rejects(httpCall(state, "hello"), /Unsupported RPC JSON charset/);
  await assert.rejects(httpCall(state, "hello"), TypeError);
});

test(
  "an operation deadline aborts HTTP response-body consumption after headers arrive",
  { timeout: 10_000 },
  async (t) => {
    let bodyStarted!: () => void;
    const atBody = new Promise<void>((resolve) => {
      bodyStarted = resolve;
    });
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
      const response = await realFetch(...args);
      bodyStarted();
      return response;
    });
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"jsonrpc":"2.0","id":1,"result":');
    });
    const port = await listenFetchLoopback(server);
    const state: ServerState = {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      transport: "http",
      host: "127.0.0.1",
      port,
      token: "test-token",
    };
    const controller = new AbortController();
    const pending = httpCall(state, "hello", {}, { signal: controller.signal });
    try {
      await atBody;
      const rejected = assert.rejects(pending, /whole-operation deadline/u);
      controller.abort(new Error("whole-operation deadline"));
      await rejected;
    } finally {
      controller.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

test("JSON-RPC over HTTP rejects oversized request bodies", async () => {
  await withServer(async (state) => {
    await assert.rejects(
      httpCall(state, "hello", { payload: "x".repeat(1_048_576) }),
      /request too large/,
    );
  });
});

test("RPC checks method and credentials before accepting a bounded JSON body", async () => {
  await withServer(async ({ host, port, token }) => {
    const url = `http://${host}:${port}/`;
    const headers = { authorization: `Bearer ${token}` };
    const legacy = await fetch(url, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json; charset=utf-16le" },
      body: Buffer.from(JSON.stringify({ method: "hello", id: "中文 🧠" }), "utf16le"),
    });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal((await legacy.json()).id, "中文 🧠");
    const chunked = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(524288));
        controller.enqueue(new Uint8Array(524289));
        controller.close();
      },
    });
    const cases: [RequestInit & { duplex?: "half" }, number, number][] = [
      [{ method: "GET" }, 405, -32600],
      [{ method: "POST", body: "{" }, 401, -32001],
      [{ method: "POST", headers, body: "{" }, 400, -32700],
      [
        {
          method: "POST",
          headers: { ...headers, "content-type": "application/json; charset=unknown-encoding" },
          body: "{}",
        },
        415,
        -32700,
      ],
      [
        { method: "POST", headers, body: new Uint8Array([123, 34, 120, 34, 58, 34, 255, 34, 125]) },
        400,
        -32700,
      ],
      [{ method: "POST", headers, body: chunked, duplex: "half" }, 413, -32600],
    ];
    for (const [init, status, code] of cases) {
      const response = await fetch(url, init);
      assert.equal(response.status, status);
      assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
      const error = await response.json();
      assert.equal(error.jsonrpc, "2.0");
      assert.equal(error.id, null);
      assert.equal(error.error.code, code);
    }
  });
});

test("disconnecting an RPC search aborts the service operation", { timeout: 10000 }, async (t) => {
  const service = new NmgService({ databasePath: ":memory:" });
  let start!: (signal: AbortSignal) => void;
  const started = new Promise<AbortSignal>((resolve) => {
    start = resolve;
  });
  t.mock.method(
    service,
    "invoke",
    async (method: string, _params: unknown, signal: AbortSignal) => {
      assert.equal(method, "search");
      start(signal);
      await once(signal, "abort");
      return {};
    },
  );
  const { server, state } = await startServer(service, "fixture");
  const controller = new AbortController();
  try {
    const pending = fetch(`http://${state.host}:${state.port}/`, {
      method: "POST",
      headers: { authorization: "Bearer fixture" },
      signal: controller.signal,
      body: JSON.stringify({ method: "search", id: 7 }),
    });
    const signal = await Promise.race([
      started,
      pending.then(() => assert.fail("search returned before disconnect")),
    ]);
    const aborted = once(signal, "abort");
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    await aborted;
  } finally {
    controller.abort();
    server.closeAllConnections();
    server.close();
    await service.close();
  }
});
