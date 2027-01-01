import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";

export async function startLocalHttp(
  configPath: string,
  env: NodeJS.ProcessEnv,
  root = resolve(import.meta.dirname, "../.."),
  entrypoint: "src/cli/main.ts" | "bin/nmg.mjs" = "src/cli/main.ts",
) {
  // Windows can assign a dynamic port forbidden by fetch.
  for (let attempt = 0; attempt < 8; attempt++) {
    const server = await launchHttp(configPath, env, root, resolve(root, entrypoint));
    try {
      await fetch(server.endpoint + "/health", {
        method: "HEAD",
        signal: AbortSignal.timeout(5000),
      });
      return server;
    } catch (error) {
      await server.stop();
      if (!(
        error instanceof TypeError &&
        error.cause instanceof Error &&
        error.cause.message === "bad port"
      ))
        throw error;
    }
  }
  throw new Error("No usable HTTP fixture port");
}

async function launchHttp(
  configPath: string,
  env: NodeJS.ProcessEnv,
  root: string,
  entrypoint: string,
) {
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", entrypoint, "http", "--config", configPath],
    {
      env,
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const exited = once(child, "exit");
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (data: string) => (errors += data));
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    // Even a deadlocked HTTP loop must not outlive the test's deadline.
    const force = setTimeout(() => child.kill("SIGKILL"), 5000);
    try {
      await exited;
    } finally {
      clearTimeout(force);
    }
  }
  try {
    const [line] = await Promise.race([
      once(child.stdout, "data", { signal: AbortSignal.timeout(10_000) }),
      exited.then(() => {
        throw new Error(`HTTP listener exited before startup: ${errors}`);
      }),
    ]);
    const endpoint = /NMG HTTP listening at (http:\/\/127\.0\.0\.1:\d+)/u.exec(String(line))?.[1];
    assert.ok(endpoint, String(line));
    return { endpoint, stop, stderr: () => errors };
  } catch (error) {
    await stop();
    throw error;
  }
}
