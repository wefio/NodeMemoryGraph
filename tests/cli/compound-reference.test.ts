import { SqliteLocalDaemonState } from "../../src/backends/sqlite/legacy/local-daemon-state.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { httpCall } from "../../src/host/daemon/http-client.ts";
import { httpHandler } from "../../src/host/daemon/http-server.ts";
import type { ServerState } from "../../src/host/daemon/lifecycle.ts";
import type { NmgMethodResult } from "../../src/host/daemon/protocol.ts";
import { NmgService } from "../../src/host/daemon/service.ts";
import { renderSearchSurface } from "../../src/surface/renderers/index.ts";
import { compactSearchContext } from "../../src/surface/search-projection.ts";
import {
  captureMemoryReferenceTargets,
  createMemoryReferences,
  resolveMemoryReferences,
} from "../../src/surface/memory-reference.ts";
import { searchCandidateKeys } from "../helpers/search-tool-contract.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";
import { stripProviderEnv } from "../helpers/test-env.ts";

stripProviderEnv();

async function withService(
  fn: (service: NmgService, directory: string) => Promise<void>,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "nmg-compound-reference-"));
  const service = new NmgService({
    databasePath: join(directory, "nmg.sqlite"),
    environment: {},
  });
  try {
    await fn(service, directory);
  } finally {
    service.close();
    removeTempDirectory(directory);
  }
}

function stable(value: NmgMethodResult["get"]): NmgMethodResult["get"] {
  return {
    ...value,
    results: value.results.map((result) => ({
      ...result,
      memory: { ...result.memory, accessCount: 0, lastAccessedAt: null },
    })),
  };
}

// Contract: use only the existing RPC inputs, not a host alias resolver.
test("shared search displays a copied compound reference that exact get resolves", async () => {
  await withService(async (service, directory) => {
    const saved = await service.invoke("remember", {
      statement: "SQLite stores Atlas project data.",
      nodeName: "Atlas storage",
      memoryType: "fact",
    });
    const context = await service.invoke("search", {
      query: "SQLite Atlas",
      sessionId: "reference-reader",
      limit: 1,
    });
    assert.equal(context.results[0]?.memory.id, saved.memory.id);
    const surface = renderSearchSurface(context);
    const [key] = searchCandidateKeys(surface);
    assert.ok(key?.startsWith("ref:"), "search must generate a copyable reference");
    const shortGraphId = /^activeGraphId=([0-9a-f]{8})$/mu.exec(surface)?.[1];
    assert.ok(shortGraphId);
    const params = {
      activeGraphId: context.activeGraph!.id,
      sessionId: "reference-reader",
    };
    const canonical = await service.invoke("get", {
      ...params,
      memoryIds: [saved.memory.id],
    });
    const copied = await service.invoke("get", {
      ...params,
      activeGraphId: shortGraphId,
      memoryIds: [key],
    });
    assert.equal(
      copied.results[0]!.memory.accessCount,
      canonical.results[0]!.memory.accessCount + 1,
    );
    assert.deepEqual(stable(copied), stable(canonical));
    const store = new SqliteLocalDaemonState(join(directory, "nmg.sqlite"));
    try {
      const trace = store.retrievalTrace(context.activeGraph!.traceIds![0]!, "reference-reader")!;
      assert.deepEqual(trace.disclosedMemoryIds, [saved.memory.id]);
      assert.ok(!JSON.stringify(trace).includes("ref:"));
    } finally {
      store.close();
    }
  });
});

test("search uses the full ID when a statement would break the displayed key", async () => {
  await withService(async (service) => {
    const saved = await service.invoke("remember", {
      statement: "`Atlas` stores offline data.",
      nodeName: "Atlas storage",
    });
    const context = await service.invoke("search", {
      query: "Atlas offline storage",
      sessionId: "reference-reader",
      limit: 1,
    });
    assert.deepEqual(searchCandidateKeys(renderSearchSurface(context)), [saved.memory.id]);
  });
});

test("reference keys stop at natural word/path/bracket boundaries within 6 code points", () => {
  const cases = [
    ["docs/temporary-todo.md tracks debt", "docs"],
    ["MGR（Memory Graph Reasoner）traversal", "MGR"],
    ["Atlas must use SQLite", "Atlas"],
    ["用户偏好深色主题", "用户偏好深色"],
  ] as const;
  const targets = cases.map(([statement], index) => ({
    memory: {
      id: `${String(index + 1).padStart(8, "0")}-0000-4000-8000-000000000000`,
      statement,
    },
  }));
  const context = {
    activeGraph: { id: "ag-boundary", query: "test", totalActivated: cases.length },
    results: targets.map(({ memory }) => ({
      memory: { ...memory, markers: [] },
      node: { canonicalName: "test" },
    })),
  } as unknown as Parameters<typeof createMemoryReferences>[0];
  const refs = createMemoryReferences(context, captureMemoryReferenceTargets(targets));
  cases.forEach(([, expectedQuote], index) => {
    const id = targets[index]!.memory.id;
    assert.equal(refs[id]?.split("|")[1], expectedQuote);
    assert.deepEqual(resolveMemoryReferences([refs[id]!], targets), [id]);
  });
});

test("explicit neighborhood search follows full IDs and owned preview keys", async () => {
  await withService(async (service) => {
    const scope = { project: "atlas" };
    const sessionId = "neighborhood-reader";
    const anchor = await service.invoke("remember", {
      statement: "Atlas anchors a retrieval test.",
      nodeName: "Atlas",
      scope,
    });
    const peer = await service.invoke("remember", {
      statement: "Retry waits 20 seconds.",
      nodeName: "Atlas",
      scope,
    });
    await service.invoke("remember", {
      statement: "Other project internals.",
      nodeName: "Atlas",
      scope: { project: "other" },
    });
    const recall = await service.invoke("search", {
      query: "anchors retrieval",
      limit: 1,
      sessionId,
      autoRecall: true,
      retrievalMode: "fts5",
    });
    assert.equal(recall.recallDisplayMode, "compact");
    assert.equal(recall.neighborhoodAnchorId, undefined);
    assert.deepEqual(
      recall.results.map(({ memory }) => memory.id),
      [anchor.memory.id],
    );
    const key = recall.memoryReferences?.[anchor.memory.id];
    assert.ok(key);
    const graph = recall.activeGraph!.id.slice(0, 8);
    const full = await service.invoke("search", { query: anchor.memory.id, sessionId });
    const automaticId = await service.invoke("search", {
      query: anchor.memory.id,
      sessionId,
      autoRecall: true,
      retrievalMode: "fts5",
    });
    assert.equal(automaticId.neighborhoodAnchorId, undefined);
    assert.ok(automaticId.results.every((result) => !result.neighborhood));
    const copied = await service.invoke("search", { query: key, activeGraphId: graph, sessionId });
    assert.equal(copied.neighborhoodAnchorId, anchor.memory.id);
    assert.deepEqual(copied.results, full.results);
    assert.deepEqual(
      full.results.map(({ memory, neighborhood }) => [memory.id, neighborhood]),
      [[peer.memory.id, "same_node"]],
    );
    assert.match(renderSearchSurface(copied), /\[same node\]/u);
    await assert.rejects(
      service.invoke("search", { query: key, sessionId }),
      /require their activeGraphId/u,
    );
    await assert.rejects(
      service.invoke("search", { query: key, activeGraphId: graph, sessionId: "another-session" }),
      /absent or not owned|another session/u,
    );
  });
});

test("plain search fits twenty long previews without spending the automatic recall budget", async () => {
  await withService(async (service) => {
    const memories = Array.from({ length: 22 }, (_, index) => ({
      nodeName: `Budget fixture ${index}`,
      statement: `Quartz budget fixture ${index} ${"🪨".repeat(250)}`,
    }));
    await service.invoke("rememberBatch", { items: memories });
    const params = { query: "Quartz budget fixture", retrievalMode: "fts5" as const };
    const ordinary = await service.invoke("search", params);
    assert.ok(ordinary.results.length > 8 && ordinary.results.length <= 20);
    assert.equal(ordinary.activeGraph?.budget.maxEvidence, 20);
    assert.equal(ordinary.activeGraph?.budget.maxNodes, 20);
    assert.ok(
      compactSearchContext(ordinary).candidates.reduce(
        (total, { preview }) => total + preview.length,
        0,
      ) <= 5500,
    );
    assert.ok(
      compactSearchContext(ordinary).candidates.every(
        ({ preview }) => Array.from(preview).length === 240,
      ),
    );
    assert.deepEqual(
      ordinary.activeGraph?.memoryIds,
      ordinary.results.map(({ memory }) => memory.id),
    );
    const automatic = await service.invoke("search", {
      ...params,
      autoRecall: true,
      sessionId: "economy",
    });
    assert.equal(automatic.recallDisplayMode, "compact");
    assert.equal(automatic.searchPreviewCodePoints, undefined);
    assert.equal(automatic.activeGraph?.budget.maxEvidence, 8);
  });
});

// Contract: count caller input entries, not successful reads or internal lookups.
test("status counts full-ID and compound-reference get attempts per service lifetime", async () => {
  await withService(async (service, directory) => {
    assert.deepEqual((await service.invoke("status")).getReferenceUsage, {
      fullIds: 0,
      compoundRefs: 0,
    });
    const saved = await service.invoke("remember", {
      statement: "SQLite stores Atlas project data.",
      nodeName: "Atlas storage",
    });
    const context = await service.invoke("search", {
      query: "SQLite Atlas",
      sessionId: "counter-reader",
      limit: 1,
    });
    const key = context.memoryReferences![saved.memory.id]!;
    assert.deepEqual((await service.invoke("status")).getReferenceUsage, {
      fullIds: 0,
      compoundRefs: 0,
    });
    const exact = await service.invoke("get", {
      memoryIds: [saved.memory.id, key, saved.memory.id, "missing-id"],
      activeGraphId: context.activeGraph!.id,
      sessionId: "counter-reader",
    });
    assert.deepEqual(
      exact.results.map((entry) => entry.memory.id),
      [saved.memory.id],
    );
    assert.deepEqual(exact.missingMemoryIds, ["missing-id"]);
    assert.deepEqual((await service.invoke("status")).getReferenceUsage, {
      fullIds: 3,
      compoundRefs: 1,
    });
    await assert.rejects(
      service.invoke("get", { memoryIds: [key] }),
      /require their activeGraphId/u,
    );
    await assert.rejects(service.invoke("get", { memoryIds: [] }), /memoryIds must contain/u);
    assert.deepEqual((await service.invoke("status")).getReferenceUsage, {
      fullIds: 3,
      compoundRefs: 2,
    });
    const snapshot = await service.invoke("status");
    snapshot.getReferenceUsage!.fullIds = 99;
    assert.equal((await service.invoke("status")).getReferenceUsage!.fullIds, 3);
    const fresh = new NmgService({
      databasePath: join(directory, "nmg.sqlite"),
      environment: {},
    });
    try {
      assert.deepEqual((await fresh.invoke("status")).getReferenceUsage, {
        fullIds: 0,
        compoundRefs: 0,
      });
    } finally {
      fresh.close();
    }
  });
});

test("references require their exact owned graph while canonical IDs need no graph", async () => {
  await withService(async (service) => {
    const saved = await service.invoke("remember", {
      statement: "SQLite stores Atlas project data.",
      nodeName: "Atlas storage",
    });
    const context = await service.invoke("search", {
      query: "SQLite Atlas",
      sessionId: "owner",
      limit: 1,
    });
    const key = context.memoryReferences![saved.memory.id]!;
    await assert.rejects(
      service.invoke("get", { memoryIds: [key] }),
      /require their activeGraphId/u,
    );
    for (const sessionId of ["foreign", undefined]) {
      await assert.rejects(
        service.invoke("get", {
          memoryIds: [key],
          activeGraphId: context.activeGraph!.id,
          sessionId,
        }),
        /absent or not owned|belongs to another session/u,
      );
    }
    await assert.rejects(
      service.invoke("get", {
        memoryIds: [key],
        activeGraphId: "missing-graph",
        sessionId: "owner",
      }),
      /absent or not owned|belongs to another session/u,
    );
    await assert.rejects(
      service.invoke("get", {
        memoryIds: [key.replace("SQLite", "Bogus!")],
        activeGraphId: context.activeGraph!.id,
        sessionId: "owner",
      }),
      /no match/u,
    );
    const canonical = await service.invoke("get", {
      memoryIds: [saved.memory.id],
    });
    assert.equal(canonical.results[0]?.memory.id, saved.memory.id);
  });
});

test("private project references do not resolve in another project or session", async () => {
  await withService(async (service, directory) => {
    const projectDir = join(directory, "project-a");
    const saved = await service.invoke("remember", {
      statement: "SQLite stores the private Atlas session branch.",
      nodeName: "Atlas branch",
      residence: "stg",
      projectDir,
      sessionId: "owner",
    });
    const context = await service.invoke("search", {
      query: "SQLite Atlas branch",
      projectDir,
      sessionId: "owner",
      limit: 1,
    });
    const key = context.memoryReferences![saved.memory.id]!;
    const params = {
      memoryIds: [key],
      activeGraphId: context.activeGraph!.id,
      projectDir,
      sessionId: "owner",
    };
    const copied = await service.invoke("get", params);
    assert.equal(copied.results[0]?.memory.id, saved.memory.id);
    await assert.rejects(
      service.invoke("get", {
        ...params,
        projectDir: join(directory, "project-b"),
      }),
      /absent or not owned|no match/u,
    );
    await assert.rejects(
      service.invoke("get", { ...params, sessionId: "foreign" }),
      /absent or not owned|belongs to another session/u,
    );
    await assert.rejects(
      service.invoke("get", { ...params, projectDir: undefined }),
      /absent or not owned|no match/u,
    );
    const unavailable = await service.invoke("get", {
      memoryIds: [saved.memory.id],
      projectDir,
      sessionId: "foreign",
    });
    assert.deepEqual(unavailable.results, []);
  });
});

test("ordinary HTTP JSON-RPC accepts mixed canonical and copied references", async () => {
  await withService(async (service) => {
    const server = createServer(httpHandler(service, "fixture-token"));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const state: ServerState = {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      transport: "http",
      host: "127.0.0.1",
      port: address.port,
      token: "fixture-token",
    };
    try {
      const saved = (await httpCall(state, "remember", {
        statement: "SQLite stores Atlas project data.",
        nodeName: "Atlas storage",
      })) as NmgMethodResult["remember"];
      const context = (await httpCall(state, "search", {
        query: "SQLite Atlas",
        limit: 1,
      })) as NmgMethodResult["search"];
      const key = context.memoryReferences![saved.memory.id]!;
      const result = (await httpCall(state, "get", {
        memoryIds: [key, saved.memory.id, "missing-canonical-id"],
        activeGraphId: context.activeGraph!.id,
      })) as NmgMethodResult["get"];
      assert.deepEqual(
        result.results.map((r) => r.memory.id),
        [saved.memory.id],
      );
      assert.deepEqual(result.missingMemoryIds, ["missing-canonical-id"]);
      await assert.rejects(
        httpCall(state, "get", {
          memoryIds: ["ref:ffff|Bogus!"],
          activeGraphId: context.activeGraph!.id,
        }),
        /no match/u,
      );
      const status = (await httpCall(state, "status")) as NmgMethodResult["status"];
      assert.deepEqual(status.getReferenceUsage, {
        fullIds: 2,
        compoundRefs: 2,
      });
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});

test("shared library helpers resolve a captured scope without a host-specific decoder", async () => {
  await withService(async (service, directory) => {
    const writer = new NmgService({ databasePath: join(directory, "nmg.sqlite"), environment: {} });
    try {
      const saved = await writer.invoke("remember", {
        statement: "SQLite stores Atlas project data.",
        nodeName: "Atlas storage",
      });
      const context = await writer.invoke("search", {
        query: "SQLite Atlas",
        sessionId: "library-reader",
        limit: 1,
      });
      const snapshot = captureMemoryReferenceTargets(context.results);
      const key = createMemoryReferences(context, snapshot)[saved.memory.id]!;
      const current = (await writer.invoke("get", { memoryIds: context.activeGraph!.memoryIds }))
        .results;
      const ids = resolveMemoryReferences([key], snapshot, current);
      assert.deepEqual(ids, [saved.memory.id]);
      assert.equal(
        (await writer.invoke("get", { memoryIds: ids })).results[0]?.memory.id,
        saved.memory.id,
      );
      // A durable trace lacks the content witness of a live service projection.
      await assert.rejects(
        service.invoke("get", {
          memoryIds: [key],
          activeGraphId: context.activeGraph!.id,
          sessionId: "library-reader",
        }),
        /absent or not owned|belongs to another session/u,
      );
    } finally {
      await writer.close();
    }
  });
});

test("expired private projections fail instead of rebinding a reference to the latest graph", async () => {
  await withService(async (service, directory) => {
    const saved = await service.invoke("remember", {
      statement: "SQLite stores Atlas project data.",
      nodeName: "Atlas storage",
    });
    const context = await service.invoke("search", {
      query: "SQLite Atlas",
      limit: 1,
    });
    const key = context.memoryReferences![saved.memory.id]!;
    service.close();
    const restarted = new NmgService({
      databasePath: join(directory, "nmg.sqlite"),
      environment: {},
    });
    try {
      await restarted.invoke("search", { query: "SQLite Atlas", limit: 1 });
      await assert.rejects(
        restarted.invoke("get", {
          memoryIds: [key],
          activeGraphId: context.activeGraph!.id,
        }),
        /absent or not owned|belongs to another session/u,
      );
      const canonical = await restarted.invoke("get", {
        memoryIds: [saved.memory.id],
      });
      assert.equal(canonical.results[0]?.memory.id, saved.memory.id);
    } finally {
      restarted.close();
    }
  });
});
