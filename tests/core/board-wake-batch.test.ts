import assert from "node:assert/strict";
import test from "node:test";
import {
  prepareBoardWakeBatch,
  enqueueBoardWakeBatch,
} from "../../src/coordination/board/board-wake-batch.ts";
import { latch } from "../helpers/latch.ts";
import { candidates } from "../helpers/wake-candidates.ts";

test("one wake admits many authors with scope fairness and per-entry budget accounting", () => {
  const entries = candidates(64);
  const prepared = prepareBoardWakeBatch(entries, { maxCharacters: 2400 });
  assert.ok(prepared.entries.length > 2);
  assert.ok(prepared.entries.length < entries.length);
  assert.ok(prepared.entries.some((entry) => entry.notificationChannelId === "other"));
  assert.ok(prepared.information.text.length <= 2400);
  assert.equal(prepared.information.included.length, prepared.entries.length);
  assert.ok(prepared.information.omitted.length > 0);
});

test("overlapping ticks and arrivals preserve the accepted batch boundary", async () => {
  const accepted = latch();
  const blocked = latch();
  const entries = candidates(8);
  const receipts: string[][] = [];
  const invoke = async (method: string, params: unknown) => {
    const p = params as { action?: string; entryIds?: string[] };
    if (method === "state")
      return { result: { agentActivity: { state: "unknown", reports: [], capabilities: [] } } };
    if (method === "hello") return { capabilities: ["board-wake-batches"] };
    if (p.action === "deliveryCheck") return { delivered: [], acked: [], inactive: [] };
    if (p.action === "recordDelivery") receipts.push(p.entryIds!);
    return {};
  };
  const input = {
    entries,
    invoke,
    agentId: "receiver",
    sessionId: "concurrent",
    dataDir: "fixture",
    sendWake: async () => {
      accepted.resolve();
      await blocked.promise;
    },
  };
  const first = enqueueBoardWakeBatch(input);
  try {
    await accepted.promise;
    entries.push({ ...entries[0]!, id: "late", content: "Arrived after snapshot" });
    assert.deepEqual(await enqueueBoardWakeBatch(input), []);
  } finally {
    blocked.resolve();
  }
  const delivered = await first;
  assert.equal(delivered.length, 8);
  assert.equal(receipts.length, 1);
  assert.ok(!receipts[0]!.includes("late"));
});

test("wake pages cap the number of sources even with spare characters", () => {
  const page = prepareBoardWakeBatch(candidates(300), { maxCharacters: 1_000_000 });
  assert.equal(page.entries.length, 200);
  assert.match(page.information.text, /100 additional sources remain pending/);
});
