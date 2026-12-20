import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NmgService } from "../../src/host/daemon/service.ts";
import { removeTempDirectory } from "./temp-directory.ts";
import { stripProviderEnv } from "./test-env.ts";

export async function fixture(run: (service: NmgService, directory: string) => Promise<void>) {
  stripProviderEnv();
  const directory = mkdtempSync(join(tmpdir(), "nmg-session-recall-rpc-"));
  const service = new NmgService({ databasePath: join(directory, "nmg.sqlite"), environment: {} });
  try {
    await run(service, directory);
  } finally {
    await service.close();
    removeTempDirectory(directory);
  }
}

export async function enable(service: NmgService, sessionId = "trial") {
  return service.invoke("lab", {
    action: "enable",
    capability: "recall_gate",
    sessionId,
    requester: "agent:fixture",
    reason: "session-only pilot",
    ttlSeconds: 60,
  });
}

export async function nativeTurn(service: NmgService, projectDir: string, sessionId = "trial") {
  const result = await service.invoke("sessionActiveGraph", {
    action: "beginDisclosureTurn",
    sessionId,
    projectDir,
  });
  assert.ok(result.action === "beginDisclosureTurn");
  return result.recallGate;
}

// Admission-fence tests inspect learned entries; seed membership has its own checks.
export async function inspectPool(
  service: NmgService,
  operation: "list" | "events" = "list",
  includeSeeds = false,
) {
  const result = await service.invoke("lab", {
    action: "invoke",
    capability: "recall_gate",
    sessionId: "trial",
    operation,
  });
  assert.ok(result.action === "invoke");
  const rows = result.output as Array<{
    phrase: string;
    kind?: string;
    sourceTurn?: number;
    origin?: string;
  }>;
  return includeSeeds ? rows : rows.filter((row) => row.origin !== "seed");
}
