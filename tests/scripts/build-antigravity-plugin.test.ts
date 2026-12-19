import { stripProviderEnv } from "../helpers/test-env.ts";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildAntigravityPlugin } from "../../scripts/build/build-antigravity-plugin.ts";
import { assertPluginTools, assertUnmanagedOutputPreserved } from "./plugin-distribution.ts";

stripProviderEnv();

test("Antigravity distribution bundles MCP + hooks + rules + skill without source dependencies", async (t) => {
  const output = await mkdtemp(join(tmpdir(), "nmg-antigravity-package-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const result = await buildAntigravityPlugin({ output, revision: "test-revision" });
  assert.equal(result.sha256.length, 64);
  const files = await readdir(result.directory);
  assert.ok(!files.includes("node_modules"));

  const pluginJson = JSON.parse(await readFile(join(result.directory, "plugin.json"), "utf8"));
  assert.equal(pluginJson.name, "nmg");
  const hooksJson = JSON.parse(await readFile(join(result.directory, "hooks.json"), "utf8"));
  assert.equal(hooksJson["nmg-memory"].PreInvocation[0].command, "node ./scripts/nmg.mjs hook");
  assert.equal(hooksJson["nmg-memory"].PostToolUse[0].matcher, "*");

  const mcp = JSON.parse(await readFile(join(result.directory, "mcp_config.json"), "utf8"));
  assert.equal(mcp.mcpServers.nmg.env.NMG_ANTIGRAVITY_MODE, "mcp");

  assert.ok(
    (await readFile(join(result.directory, "rules/AGENTS.md"), "utf8")).includes("nmg_search"),
  );
  assert.ok(
    (await readFile(join(result.directory, "skills/nmg-memory/SKILL.md"), "utf8")).includes(
      "# NMG Memory",
    ),
  );
  assert.ok(
    JSON.parse(await readFile(join(output, "build-receipt.json"), "utf8")).sha256 === result.sha256,
  );

  const client = new Client({ name: "antigravity-distribution-contract", version: "1" });
  const transport = new StdioClientTransport({
    command: mcp.mcpServers.nmg.command,
    args: mcp.mcpServers.nmg.args,
    cwd: result.directory,
    env: {
      ...process.env,
      ...mcp.mcpServers.nmg.env,
      NMG_DATA_DIR: join(output, "no-daemon"),
    } as Record<string, string>,
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assertPluginTools(tools);
  } finally {
    await client.close();
  }
});

test("Antigravity build refuses existing unmanaged output", async (t) => {
  await assertUnmanagedOutputPreserved(t, buildAntigravityPlugin);
});
