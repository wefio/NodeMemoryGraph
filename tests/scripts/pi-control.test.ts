import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { resolvePiControlPaths } from "../../scripts/lib/pi-paths.ts";
import { parsePiPromptTurns } from "../../scripts/lib/pi-turns.ts";
import { hardTimeout } from "../../scripts/lib/pi-timeout.ts";

test("headless Pi defaults every writable path to the project", () => {
  const root = resolve("C:/work/nmg");
  const paths = resolvePiControlPaths(root, {});
  assert.equal(paths.agentDirectory, resolve(root, ".nmg/pi-agent"));
  assert.equal(paths.dataDirectory, resolve(root, ".nmg"));
  assert.equal(paths.projectDirectory, root);
});

test("headless Pi respects explicit path overrides", () => {
  const root = resolve("C:/work/nmg");
  const paths = resolvePiControlPaths(root, {
    NMG_PI_AGENT_DIR: "C:/state/pi",
    NMG_DATA_DIR: "C:/state/nmg",
    NMG_PROJECT_DIR: "C:/project",
  });
  assert.equal(paths.agentDirectory, resolve("C:/state/pi"));
  assert.equal(paths.dataDirectory, resolve("C:/state/nmg"));
  assert.equal(paths.projectDirectory, resolve("C:/project"));
});

test("Pi prompt parser preserves the legacy free-form single turn", () => {
  assert.deepEqual(parsePiPromptTurns(["why", "ANN? "]), ["why ANN?"]);
});

test("Pi prompt parser accepts repeated conventional --turn flags", () => {
  assert.deepEqual(parsePiPromptTurns(["--turn", "first", "--turn", " second "]), [
    "first",
    "second",
  ]);
});

test("Pi prompt parser rejects missing values and mixed syntax", () => {
  assert.throws(() => parsePiPromptTurns([]), /must not be empty/u);
  assert.throws(() => parsePiPromptTurns(["--turn"]), /requires a non-empty message/u);
  assert.throws(
    () => parsePiPromptTurns(["--turn", "first", "extra", "second"]),
    /expected --turn/u,
  );
});

test("hardTimeout bounds an RPC that never settles", async () => {
  let timedOut = false;
  await assert.rejects(
    hardTimeout(new Promise<never>(() => undefined), 5, () => {
      timedOut = true;
    }),
    /Pi prompt exceeded the 5ms evaluation timeout/u,
  );
  assert.equal(timedOut, true);
});

test("hardTimeout clears its timer after an operation completes", async () => {
  let timedOut = false;
  const result = await hardTimeout(Promise.resolve("ok"), 5, () => {
    timedOut = true;
  });
  assert.equal(result, "ok");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(timedOut, false);
});
