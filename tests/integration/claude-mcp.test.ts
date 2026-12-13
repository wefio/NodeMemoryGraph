import { openLocalMemory } from "../../src/host/http/local-memory-migration.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  connectDaemon,
  invokeDaemon,
  shutdownOwnedDaemon,
} from "../../src/host/daemon/daemon-client.ts";
import type { NmgMethodResult } from "../../src/host/daemon/protocol.ts";
import { LegacySqliteFixture } from "../helpers/legacy-sqlite-fixture.ts";
import { SEARCH_TOOL_PARAMETERS } from "../../src/surface/tool-contract.ts";
import {
  assertAgentActivityContract,
  mcpToolContractText,
} from "../helpers/agent-activity-contract.ts";
import { assertGetToolContract } from "../helpers/get-tool-contract.ts";
import { assertRememberToolContract } from "../helpers/remember-tool-contract.ts";
import { assertSearchToolContract, searchCandidateKeys } from "../helpers/search-tool-contract.ts";
import { assertLabToolContract } from "../helpers/lab-tool-contract.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";
import { stripProviderEnv } from "../helpers/test-env.ts";

// The spawned MCP server inherits this process's environment; drop any ambient
// embedding/summary/judge provider so recall does not depend on an external
// service.
stripProviderEnv();

const serverPath = resolve(import.meta.dirname, "../../plugins/claude/agents/memory-copilot.ts");

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  return (result.content as Array<{ type: string; text?: string }>)
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n");
}

test("MCP adapter permits coordination to be explicitly disabled", async () => {
  const dataDir = mkdtempSync(resolve(tmpdir(), "nmg-claude-mcp-default-"));
  const owner = await connectDaemon(resolve(dataDir, "nmg.sqlite"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--experimental-strip-types", serverPath],
    env: {
      ...process.env,
      NMG_DATA_DIR: dataDir,
      NMG_ENABLE_COORDINATION: "0",
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "nmg-mcp-default-test", version: "1.0.0" });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    const state = tools.tools.find((tool) => tool.name === "nmg_state");
    assert.ok(state);
    const space = state.inputSchema.properties?.space as
      { const?: string; enum?: string[] } | undefined;
    assert.deepEqual(space?.enum ?? [space?.const], ["ag"]);
    assert.equal(Object.hasOwn(state.inputSchema.properties ?? {}, "activity"), false);
    assert.equal(
      tools.tools.some((tool) => tool.name === "nmg_search"),
      true,
    );
    for (const expected of ["nmg_daemon", "nmg_reason", "nmg_session"]) {
      assert.equal(
        tools.tools.some((tool) => tool.name === expected),
        true,
        `expected ${expected} in standalone MCP tool list`,
      );
    }
  } finally {
    await client.close().catch(() => undefined);
    await shutdownOwnedDaemon(owner);
    removeTempDirectory(dataDir);
  }
});

test("MCP adapter registers, discovers, and directs to a stable agent", async () => {
  const dataDir = mkdtempSync(resolve(tmpdir(), "nmg-claude-mcp-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--experimental-strip-types", serverPath],
    env: {
      ...process.env,
      NMG_DATA_DIR: dataDir,
      NMG_AGENT_ID: "claude-reviewer",
      NMG_AGENT_CAPABILITIES: "review,typescript",
      NMG_SESSION_ID: "claude-session",
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "nmg-mcp-test", version: "1.0.0" });

  try {
    await client.connect(transport);
    const tools = await client.listTools();
    const board = tools.tools.find((tool) => tool.name === "nmg_state");
    assert.equal(
      tools.tools.some((tool) => tool.name === "nmg_board"),
      false,
    );
    const lab = tools.tools.find((tool) => tool.name === "nmg_lab");
    const search = tools.tools.find((tool) => tool.name === "nmg_search");
    const get = tools.tools.find((tool) => tool.name === "nmg_get");
    const remember = tools.tools.find((tool) => tool.name === "nmg_remember");
    assert.ok(board);
    assert.ok(lab);
    assert.ok(search);
    assert.ok(get);
    assert.ok(remember);
    assert.match(JSON.stringify(board.inputSchema), /discover/u);
    assert.match(JSON.stringify(board.inputSchema), /capabilities/u);
    assert.match(JSON.stringify(board.inputSchema), /"to"/u);
    assert.match(JSON.stringify(search.inputSchema), /recallCue/u);
    assert.match(JSON.stringify(search.inputSchema), /recallRevision/u);
    assert.doesNotMatch(JSON.stringify(search.inputSchema), /recallSource/u);
    // The shared retrieval contract, projected into this host's schema.
    const searchProperties = Object.keys(
      (search.inputSchema as { properties?: Record<string, unknown> }).properties ?? {},
    );
    for (const parameter of SEARCH_TOOL_PARAMETERS) {
      assert.ok(
        searchProperties.includes(parameter.name),
        `nmg_search must expose ${parameter.name}`,
      );
    }
    assert.match(JSON.stringify(board.inputSchema), /eventId/u);
    const event = await client.callTool({
      name: "nmg_state",
      arguments: {
        space: "board",
        operation: "eventCreate",
        event: { title: "MCP cross-channel discussion" },
      },
    });
    assert.match(textOf(event), /MCP cross-channel discussion/u);
    const world = await client.callTool({
      name: "nmg_state",
      arguments: { operation: "read", space: "board" },
    });
    assert.match(textOf(world), /MCP cross-channel discussion/u);
    const note = await client.callTool({
      name: "nmg_state",
      arguments: {
        space: "board",
        operation: "agentStatus",
        text: "Waiting for review",
      },
    });
    assert.match(textOf(note), /Waiting for review/u);
    assert.match(textOf(note), /\[idle\]/u);
    assert.match(JSON.stringify(get.inputSchema), /activeGraphId/u);
    assert.match(JSON.stringify(remember.inputSchema), /claim_outcome/u);

    const saved = await client.callTool({
      name: "nmg_remember",
      arguments: {
        action: "save",
        statement: "The MCP adapter test uses a stable Active Graph session.",
        nodeName: "MCP adapter test",
        memoryType: "fact",
        eventTime: "昨天",
        referenceTime: "2025-05-10T00:30:00+08:00",
        timeZone: "Asia/Shanghai",
      },
    });
    const memoryId = /Saved ([0-9a-f-]+)/u.exec(textOf(saved))?.[1];
    assert.ok(memoryId);
    const clockOwner = await connectDaemon(resolve(dataDir, "nmg.sqlite"));
    const dated = (await invokeDaemon(clockOwner, "get", {
      memoryIds: [memoryId],
    })) as NmgMethodResult["get"];
    assert.equal(dated.results[0]?.memory.eventTime, "2025-05-09T00:00:00.000Z");
    const recalled = await assertSearchToolContract(
      async (args) =>
        mcpToolContractText(await client.callTool({ name: "nmg_search", arguments: args })),
      "stable Active Graph session",
      /stable Active Graph session/u,
    );
    const activeGraphId = /activeGraphId=([^\s]+)/u.exec(recalled)?.[1];
    assert.ok(activeGraphId);
    const [memoryReference] = searchCandidateKeys(recalled);
    assert.ok(memoryReference);
    assert.match(memoryReference, /^ref:/u);
    const repeated = await client.callTool({
      name: "nmg_search",
      arguments: { query: "stable Active Graph session", limit: 4 },
    });
    assert.match(textOf(repeated), /already_in_context=true/u);
    const exact = await assertGetToolContract(
      async (args) =>
        mcpToolContractText(await client.callTool({ name: "nmg_get", arguments: args })),
      memoryReference,
      /stable Active Graph session/u,
      activeGraphId,
    );
    assert.match(exact, new RegExp(memoryId, "u"));

    await assertRememberToolContract(async (args) =>
      mcpToolContractText(await client.callTool({ name: "nmg_remember", arguments: args })),
    );
    await assertAgentActivityContract(async (args) =>
      mcpToolContractText(await client.callTool({ name: "nmg_state", arguments: args })),
    );

    const roster = await client.callTool({
      name: "nmg_state",
      arguments: {
        space: "board",
        operation: "discover",
        capabilities: "typescript",
      },
    });
    assert.match(textOf(roster), /claude-reviewer/u);

    await client.callTool({
      name: "nmg_state",
      arguments: {
        space: "board",
        operation: "put",
        content: "Review the adapter boundary",
        kind: "handoff",
        to: "claude-reviewer",
      },
    });
    const read = await client.callTool({
      name: "nmg_state",
      arguments: { operation: "read", space: "board" },
    });
    assert.match(textOf(read), /Review the adapter boundary/u);

    await assertLabToolContract(async (args) =>
      mcpToolContractText(await client.callTool({ name: "nmg_lab", arguments: args })),
    );
    await client.callTool({
      name: "nmg_lab",
      arguments: { action: "enable", capability: "recall_gate", reason: "MCP session-only pilot" },
    });
    const preparedCue = await client.callTool({
      name: "nmg_lab",
      arguments: {
        action: "invoke",
        capability: "recall_gate",
        operation: "prepare",
        input: { prompt: "Apply 老规矩", projectDir: dataDir },
      },
    });
    const cueRevision = (JSON.parse(textOf(preparedCue)) as { output: { revision: number } }).output
      .revision;
    const cueSearch = await client.callTool({
      name: "nmg_search",
      arguments: {
        query: "stable Active Graph session",
        recallCue: "老规矩",
        recallRevision: cueRevision,
      },
    });
    assert.notEqual(cueSearch.isError, true);
    const events = await client.callTool({
      name: "nmg_lab",
      arguments: { action: "invoke", capability: "recall_gate", operation: "events" },
    });
    const admitted = (
      JSON.parse(textOf(events)) as {
        output: Array<{ phrase: string; sourceRevision: number; via: string }>;
      }
    ).output;
    assert.equal(admitted.length, 1);
    assert.equal(admitted[0]!.phrase, "老规矩");
    assert.equal(admitted[0]!.sourceRevision, cueRevision);
    assert.equal(admitted[0]!.via, "supplemental_search");
    await client.callTool({
      name: "nmg_state",
      arguments: {
        space: "ag",
        operation: "enable",
        reason: "Maintain MCP current state.",
      },
    });
    const stateWrite = await client.callTool({
      name: "nmg_state",
      arguments: {
        space: "ag",
        operation: "replace",
        text: "MCP current work.",
      },
    });
    assert.equal(textOf(stateWrite), "updated");
    const stateRead = await client.callTool({
      name: "nmg_state",
      arguments: { operation: "read", space: "ag" },
    });
    assert.equal(textOf(stateRead), "[temporary] MCP current work.");
    await client.callTool({
      name: "nmg_lab",
      arguments: {
        action: "enable",
        capability: "reasoning_workspace",
        reason: "preserve a cross-tool investigation",
      },
    });
    const added = await client.callTool({
      name: "nmg_lab",
      arguments: {
        action: "invoke",
        capability: "reasoning_workspace",
        operation: "add",
        input: {
          kind: "hypothesis",
          content: "The MCP adapter owns this scratch node.",
        },
      },
    });
    assert.match(textOf(added), /MCP adapter owns this scratch node/u);

    const forgotten = await client.callTool({
      name: "nmg_remember",
      arguments: { action: "forget", memoryId },
    });
    assert.match(textOf(forgotten), /withdrawn from normal retrieval/u);
  } finally {
    await client.close().catch(() => undefined);
    const daemon = await connectDaemon(resolve(dataDir, "nmg.sqlite")).catch(() => null);
    if (daemon) await invokeDaemon(daemon, "shutdown", {}).catch(() => undefined);
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    removeTempDirectory(dataDir);
  }
});

test("MCP adapter exposes shared logical-chain structure", async () => {
  const dataDir = mkdtempSync(resolve(tmpdir(), "nmg-claude-mcp-chains-"));
  const databasePath = resolve(dataDir, "nmg.sqlite");
  const store = new LegacySqliteFixture(databasePath);
  const ids = [
    "Claude chain anchor input A.",
    "Claude chain combines both inputs.",
    "Claude chain input C is available.",
  ].map(
    (statement, index) =>
      store.insertMemory({
        nodeName: `Claude chain ${index}`,
        nodeKind: "topic",
        nodeSummary: "Claude shared projection",
        statement,
        sourceActor: "user",
      }).memory.id,
  );
  const chain = store.insertChain("logical", "Claude shared projection");
  store.insertChainEdge(chain, ids[0]!, ids[1]!);
  store.insertChainEdge(chain, ids[2]!, ids[1]!);
  store.close();
  const { backend } = await openLocalMemory(databasePath, "claude-chain-contract");
  await backend.close();

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--experimental-strip-types", serverPath],
    env: {
      ...process.env,
      NMG_DATA_DIR: dataDir,
      NMG_ENABLE_COORDINATION: "0",
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "nmg-mcp-chain-test", version: "1.0.0" });
  try {
    await client.connect(transport);
    const recalled = await client.callTool({
      name: "nmg_search",
      arguments: { query: "Claude chain anchor", limit: 4 },
    });
    assert.match(textOf(recalled), /chains=Claude shared projection/u);
    assert.match(textOf(recalled), /logical_chains=1/u);
    const windowed = await client.callTool({
      name: "nmg_search",
      arguments: { query: "Claude chain anchor", eventTimeFrom: "2025-01-01", secondPass: false },
    });
    assert.match(textOf(windowed), /No NMG match/u);
    const lab = await client.callTool({ name: "nmg_lab", arguments: { action: "list" } });
    assert.match(textOf(lab), /recall_gate/u);

    const exact = await client.callTool({
      name: "nmg_get",
      arguments: { memoryIds: ids },
    });
    const exactText = textOf(exact);
    assert.match(exactText, /<nmg_logical_chains>/u);
    assert.match(exactText, /A & C --> B/u);
    for (const statement of [
      "Claude chain anchor input A.",
      "Claude chain combines both inputs.",
      "Claude chain input C is available.",
    ]) {
      assert.equal(exactText.split(statement).length - 1, 1, `${statement} is emitted once`);
    }
    const retired = await client.callTool({
      name: "nmg_remember",
      arguments: { action: "forget", memoryId: ids[0] },
    });
    assert.match(textOf(retired), /withdrawn/u);
  } finally {
    await client.close().catch(() => undefined);
    const daemon = await connectDaemon(databasePath).catch(() => null);
    if (daemon) await invokeDaemon(daemon, "shutdown", {}).catch(() => undefined);
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    removeTempDirectory(dataDir);
  }
});

test("Standalone MCP exposes nmg_session handles that isolate concurrent sessions", async () => {
  const dataDir = mkdtempSync(resolve(tmpdir(), "nmg-claude-mcp-handles-"));
  const owner = await connectDaemon(resolve(dataDir, "nmg.sqlite"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--experimental-strip-types", serverPath],
    env: {
      ...process.env,
      NMG_DATA_DIR: dataDir,
      NMG_ENABLE_COORDINATION: "0",
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "nmg-mcp-handles-test", version: "1.0.0" });
  try {
    await client.connect(transport);
    const first = JSON.parse(
      textOf(await client.callTool({ name: "nmg_session", arguments: { action: "open" } })),
    ) as { sessionId: string; handle: string };
    const second = JSON.parse(
      textOf(await client.callTool({ name: "nmg_session", arguments: { action: "open" } })),
    ) as { sessionId: string; handle: string };
    assert.notEqual(first.sessionId, second.sessionId);

    const inspected = JSON.parse(
      textOf(
        await client.callTool({
          name: "nmg_session",
          arguments: { action: "inspect", binding: first.handle },
        }),
      ),
    ) as { sessionId: string };
    assert.equal(inspected.sessionId, first.sessionId);

    await client.callTool({
      name: "nmg_state",
      arguments: {
        space: "ag",
        operation: "enable",
        reason: "Handle isolation test",
        binding: first.handle,
      },
    });
    const replaced = await client.callTool({
      name: "nmg_state",
      arguments: {
        space: "ag",
        operation: "replace",
        text: "SealedSessionOneMarker",
        binding: first.handle,
      },
    });
    assert.equal(textOf(replaced), "updated");

    const readFirst = textOf(
      await client.callTool({
        name: "nmg_state",
        arguments: { operation: "read", space: "ag", binding: first.handle },
      }),
    );
    const readSecond = textOf(
      await client.callTool({
        name: "nmg_state",
        arguments: { operation: "read", space: "ag", binding: second.handle },
      }),
    );
    assert.match(readFirst, /SealedSessionOneMarker/u);
    assert.doesNotMatch(readSecond, /SealedSessionOneMarker/u);
  } finally {
    await client.close().catch(() => undefined);
    await shutdownOwnedDaemon(owner);
    removeTempDirectory(dataDir);
  }
});
