import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export function assertPluginTools(tools: readonly { name: string }[]) {
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    "nmg_get",
    "nmg_lab",
    "nmg_remember",
    "nmg_search",
    "nmg_state",
  ]);
}

export async function assertUnmanagedOutputPreserved(
  t: TestContext,
  build: (options: { output: string }) => Promise<unknown>,
) {
  const output = await mkdtemp(join(tmpdir(), "nmg-plugin-unmanaged-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  await mkdir(join(output, "plugin"));
  const userFile = join(output, "plugin/user-file");
  await writeFile(userFile, "keep");
  await assert.rejects(build({ output }), /unmanaged/);
  assert.equal(await readFile(userFile, "utf8"), "keep");
}
