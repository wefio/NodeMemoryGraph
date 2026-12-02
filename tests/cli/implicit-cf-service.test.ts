import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { NmgService } from "../../src/host/daemon/service.ts";
import { removeTempDirectory } from "../helpers/temp-directory.ts";
import { stripProviderEnv } from "../helpers/test-env.ts";

stripProviderEnv();

const SYMPTOM = "Gateway ingress drops intermittent keepalive sockets under burst traffic";
const FIX = "Rotate the trust bundle then restart the listener pool";
const QUERY = "keepalive sockets";

function openService(t: TestContext, name: string): NmgService {
  const directory = mkdtempSync(join(tmpdir(), `nmg-cf-service-${name}-`));
  const service = new NmgService({
    databasePath: join(directory, "nmg.sqlite"),
    dataDirectory: directory,
    environment: {},
  });
  t.after(() => {
    service.close();
    removeTempDirectory(directory);
  });
  return service;
}

async function seed(service: NmgService) {
  const symptom = await service.invoke("remember", { statement: SYMPTOM, nodeName: "Ingress" });
  const fix = await service.invoke("remember", {
    statement: FIX,
    nodeName: "TLS Runbook",
    memoryType: "strategy",
  });
  return { symptomId: symptom.memory.id, fixId: fix.memory.id };
}

async function cues(service: NmgService, sessionId: string) {
  const context = await service.invoke("search", { query: QUERY, sessionId });
  return {
    ids: (context.associativeCues ?? []).map((cue) => cue.memoryId),
    graphId: context.activeGraph?.id,
  };
}

async function readTogether(service: NmgService, ids: string[], sessionId: string) {
  await service.invoke("get", { memoryIds: ids, sessionId });
}

test("search, get, then remember in one session closes the loop for the next session", async (t) => {
  const service = openService(t, "closure");
  const symptom = await service.invoke("remember", { statement: SYMPTOM, nodeName: "Ingress" });
  await readTogether(service, [symptom.memory.id], "s-close");
  const fix = await service.invoke("remember", {
    statement: FIX,
    nodeName: "TLS Runbook",
    memoryType: "strategy",
    sessionId: "s-close",
  });
  const next = await cues(service, "s-next");
  assert.deepEqual(next.ids, [fix.memory.id]);
});

test("a write without prior reads in its session never creates an association", async (t) => {
  const service = openService(t, "cold-write");
  await service.invoke("remember", { statement: SYMPTOM, nodeName: "Ingress" });
  await service.invoke("remember", {
    statement: FIX,
    nodeName: "TLS Runbook",
    memoryType: "strategy",
    sessionId: "s-cold",
  });
  assert.deepEqual((await cues(service, "s-next")).ids, []);
});

test("helpful feedback promotes and misleading feedback demotes an association", async (t) => {
  const service = openService(t, "feedback");
  const { symptomId, fixId } = await seed(service);
  await readTogether(service, [symptomId, fixId], "s-fb-1");
  const before = await cues(service, "s-fb-1");
  assert.deepEqual(before.ids, [], "one co-read session is still cold");
  const helpful = await service.invoke("recordFeedback", {
    activeGraphId: before.graphId,
    sessionId: "s-fb-1",
    evidenceSufficient: true,
    taskSuccess: true,
  });
  assert.equal(helpful.activeGraphId, before.graphId);
  const warmed = await cues(service, "s-fb-2");
  assert.deepEqual(warmed.ids, [fixId]);
  const bad = await service.invoke("recordFeedback", {
    activeGraphId: warmed.graphId,
    sessionId: "s-fb-2",
    memoryMisleading: true,
  });
  assert.equal(bad.activeGraphId, warmed.graphId);
  assert.deepEqual((await cues(service, "s-fb-3")).ids, []);
});

test("claim outcome votes feed the association graph", async (t) => {
  const service = openService(t, "claims");
  const { symptomId, fixId } = await seed(service);
  await readTogether(service, [symptomId, fixId], "claim-1");
  const first = await cues(service, "claim-1");
  assert.deepEqual(first.ids, []);
  await service.invoke("recordClaimOutcomes", {
    activeGraphId: first.graphId,
    semanticTaskId: "task-supported",
    sessionId: "claim-1",
    votes: [
      { memoryId: symptomId, outcome: "supported", source: "task", sourceLineage: "lineage-1" },
    ],
  });
  const warmed = await cues(service, "claim-2");
  assert.deepEqual(warmed.ids, [fixId]);
  await service.invoke("recordClaimOutcomes", {
    activeGraphId: warmed.graphId,
    semanticTaskId: "task-contradicted",
    sessionId: "claim-2",
    votes: [
      { memoryId: fixId, outcome: "contradicted", source: "task", sourceLineage: "lineage-2" },
    ],
  });
  assert.deepEqual((await cues(service, "claim-3")).ids, []);
});
