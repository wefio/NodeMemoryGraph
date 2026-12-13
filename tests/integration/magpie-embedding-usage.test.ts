import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { MagpiePageService } from "../../plugins/magpie/service.ts";
import { OperatorStore } from "../../src/host/ops/operator-store.ts";
import { NmgService } from "../../src/host/daemon/service.ts";
import { readLocalEmbeddingUsage } from "../../src/host/ops/embedding-usage.ts";
import { stripProviderEnv } from "../helpers/test-env.ts";

stripProviderEnv();

test("Magpie reads aggregate usage from independent databases while their daemons are offline", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nmg-shared-embedding-usage-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const publicationDirectory = join(directory, "usage");
  const firstDb = join(directory, "first", "first.sqlite");
  const secondDb = join(directory, "second", "second.sqlite");
  await mkdir(join(directory, "second"), { recursive: true });

  // Historical counters from a daemon that pre-dates global publication.
  const old = new OperatorStore(firstDb + ".operator.sqlite");
  old.recordEmbedding("openai", { model: "vec", outcome: "success", durationMs: 20 });
  old.close();
  assert.deepEqual((await readLocalEmbeddingUsage(publicationDirectory)).rows, []);
  const first = new NmgService({
    databasePath: firstDb,
    environment: {},
  });
  await first.prepareMemory(publicationDirectory);
  await first.close();
  assert.equal((await readLocalEmbeddingUsage(publicationDirectory)).databaseCount, 1);

  const restarted = new OperatorStore(firstDb + ".operator.sqlite", publicationDirectory);
  const second = new OperatorStore(secondDb + ".operator.sqlite", publicationDirectory);
  restarted.recordEmbedding("openai", { model: "vec", outcome: "success", durationMs: 40 });
  second.recordEmbedding("openai", { model: "vec", outcome: "success", durationMs: 90 });
  second.recordEmbedding("openai", { model: "vec", outcome: "failure", durationMs: 999 });
  second.recordEmbedding("gemini", { model: "vec", outcome: "cancelled", durationMs: 5 });
  second.close();
  restarted.close();

  const reservation = createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const { port } = reservation.address() as AddressInfo;
  await new Promise<void>((done) => reservation.close(() => done()));
  let rpcCalls = 0;
  const page = new MagpiePageService(
    () => {
      rpcCalls++;
      return Promise.reject(new Error("No daemon running"));
    },
    resolve(import.meta.dirname, "../../plugins/magpie/ui"),
    port,
    publicationDirectory,
  );
  await page.start();
  t.after(() => page.close());
  const origin = `http://127.0.0.1:${port}`;
  const endpoint = `${origin}/api/embedding-usage`;
  assert.equal((await fetch(endpoint)).status, 403);
  const markup = await fetch(origin).then((response) => response.text());
  const token = /NMG_OPERATOR_TOKEN\s*=\s*"([^"]+)"/u.exec(markup)?.[1];
  assert.ok(token);
  const response = await fetch(endpoint, { headers: { "x-nmg-operator": token } });
  assert.equal(response.status, 200);
  const usage = await response.json();
  assert.equal(rpcCalls, 0);
  assert.equal(usage.databaseCount, 2);
  assert.equal(usage.unreadable, 0);
  assert.deepEqual(usage.rows, [
    {
      provider: "openai",
      model: "vec",
      requests: 4,
      succeeded: 3,
      failed: 1,
      cancelled: 0,
      averageMs: 50,
      maxMs: 90,
    },
    {
      provider: "gemini",
      model: "vec",
      requests: 1,
      succeeded: 0,
      failed: 0,
      cancelled: 1,
      averageMs: null,
      maxMs: null,
    },
  ]);
});
