import { stripProviderEnv } from "../helpers/test-env.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { NmgService } from "../../src/cli/service.ts";
import { createNmgMcpServer } from "../../src/integration/mcp-tools.ts";
import { codexMcpBinding } from "../../plugins/codex/session.ts";
import {
  assertAgentActivityContract,
  mcpToolContractText,
} from "../helpers/agent-activity-contract.ts";
import { assertGetToolContract } from "../helpers/get-tool-contract.ts";
import { assertRememberToolContract } from "../helpers/remember-tool-contract.ts";
import { assertSearchToolContract } from "../helpers/search-tool-contract.ts";
import { assertLabToolContract } from "../helpers/lab-tool-contract.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";

stripProviderEnv();

test("one MCP connection isolates concurrent native sessions and refuses a foreign projection", async () => {
  const directory = mkdtempSync(join(tmpdir(), "nmg-mcp-scope-"));
  const service = new NmgService({ dataDirectory: directory, environment: {} });
  const adapter = createNmgMcpServer({
    resolveBinding: codexMcpBinding,
    invoke: async (method, params) => {
      await Promise.resolve();
      return service.invoke(method, params);
    },
  });
  const client = new Client({ name: "native-scope-test", version: "1" });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const a = "00000000-0000-7000-8000-000000000001";
  const b = "00000000-0000-7000-8000-000000000002";
  const call = (id: string, name: string, args: Record<string, unknown>) =>
    client.callTool({
      name,
      arguments: args,
      _meta: { "x-codex-turn-metadata": { thread_id: id, session_id: id, turn_id: id } },
    });
  try {
    await adapter.ready;
    await adapter.server.connect(serverTransport);
    await client.connect(clientTransport);
    await assertRememberToolContract(async (args) =>
      mcpToolContractText(await call(a, "nmg_remember", args)),
    );
    await assertAgentActivityContract(async (args) =>
      mcpToolContractText(await call(a, "nmg_state", args)),
    );
    await assertLabToolContract(async (args) =>
      mcpToolContractText(await call(a, "nmg_lab", args)),
    );
    await Promise.all(
      [a, b].map((id) =>
        call(id, "nmg_state", {
          action: "write",
          space: "ag",
          operation: "enable",
          reason: "Concurrent test",
        }),
      ),
    );
    await Promise.all(
      [a, b].map((id) =>
        call(id, "nmg_state", {
          action: "write",
          space: "ag",
          operation: "replace",
          text: `private-${id}`,
        }),
      ),
    );
    const states = await Promise.all(
      [a, b].map((id) => call(id, "nmg_state", { action: "read", space: "ag" })),
    );
    assert.match(JSON.stringify(states[0]), new RegExp(`private-${a}`));
    assert.doesNotMatch(JSON.stringify(states[0]), new RegExp(`private-${b}`));
    assert.match(JSON.stringify(states[1]), new RegExp(`private-${b}`));
    await service.invoke("remember", {
      statement: "ScopeFixture SQLite storage",
      nodeName: "scope",
    });
    const text = await assertSearchToolContract(
      async (args) => mcpToolContractText(await call(a, "nmg_search", args)),
      "ScopeFixture SQLite",
      /ScopeFixture SQLite storage/u,
    );
    const projection = text.match(/activeGraphId=([0-9a-f-]+)/)?.[1];
    assert.ok(projection);
    const memoryId = (await service.invoke("search", { query: "ScopeFixture" })).results[0]!.memory
      .id;
    await assertGetToolContract(
      async (args) => mcpToolContractText(await call(a, "nmg_get", args)),
      memoryId,
      /ScopeFixture SQLite storage/u,
      projection,
    );
    const refused = await call(b, "nmg_get", { memoryIds: [memoryId], activeGraphId: projection });
    assert.equal(refused.isError, true);
    assert.match(JSON.stringify(refused), /another session/);
    const missing = await client.callTool({
      name: "nmg_search",
      arguments: { query: "ScopeFixture" },
    });
    assert.equal(missing.isError, true);
    assert.match(JSON.stringify(missing), /metadata/);
    const forged = await call(b, "nmg_search", { query: "ScopeFixture", sessionId: a });
    assert.equal(forged.isError, true);
    assert.match(JSON.stringify(forged), /sessionId/);
  } finally {
    await client.close();
    await adapter.server.close();
    await service.close();
    removeTempDirectory(directory);
  }
});
