import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import test from "node:test";
import { createHttpOverload } from "../../src/host/http/http-overload.ts";

const request = new Request("http://localhost/search", {
  headers: { "accept-encoding": "identity" },
});

test("disabled HTTP limits allocate no controller and never read the clock", () => {
  for (const limits of [{}, { maxInFlightRequests: 0, egressBytesPerSecond: 0 }]) {
    assert.equal(
      createHttpOverload(limits, () => assert.fail("clock read")),
      undefined,
    );
  }
});

test("a slot spans the response write and is released only once on finish or disconnect", () => {
  const guard = createHttpOverload({ maxInFlightRequests: 1 }, () => assert.fail("clock read"))!;
  for (const event of ["finish", "close"]) {
    const outgoing = new ServerResponse(new IncomingMessage(new Socket()));
    const first = guard.admit(request, true);
    assert.ok(!(first instanceof Response));
    first.finish(outgoing);
    assert.ok(guard.admit(request, false) instanceof Response);
    outgoing.emit(event);
    const second = guard.admit(request, false);
    assert.ok(!(second instanceof Response));
    outgoing.emit("close");
    assert.ok(guard.admit(request, true) instanceof Response);
    second.finish();
  }
});

test("an outstanding search holds its reservation until settlement, even across a refill", async () => {
  let now = 0;
  const guard = createHttpOverload({ egressBytesPerSecond: 10, egressBurstBytes: 20 }, () => now)!;
  const hold = guard.admit(request, true);
  assert.ok(!(hold instanceof Response));
  now += 10_000;
  const blocked = guard.admit(request, true);
  assert.ok(blocked instanceof Response);
  assert.equal(blocked.status, 503);
  hold.finish();
  const retry = guard.admit(request, true);
  assert.ok(!(retry instanceof Response));
  // Exactly ten UTF-8 bytes. Two more such responses cannot both spend the remaining ten.
  const response = await retry.encode!({ x: "é" });
  assert.equal((await response.arrayBuffer()).byteLength, 10);
  retry.finish();
  const next = guard.admit(request, true);
  assert.ok(!(next instanceof Response));
  assert.ok(guard.admit(request, true) instanceof Response);
  next.finish();
  const snapshot = guard.snapshot();
  assert.deepEqual(snapshot, { inflight: 0, egress: 2 });
  snapshot.egress = 0;
  assert.equal(guard.snapshot().egress, 2);
});

test("oversize responses retain their full debt and the bucket recovers at the exact boundary", async () => {
  let now = 1000;
  const guard = createHttpOverload({ egressBytesPerSecond: 10 }, () => now)!;
  const first = guard.admit(request, true);
  assert.ok(!(first instanceof Response));
  await first.encode!({ x: "a".repeat(17) }); // 25 bytes with a ten-byte burst
  first.finish();
  const blocked = guard.admit(request, true);
  assert.ok(blocked instanceof Response);
  assert.equal(blocked.headers.get("retry-after"), "3");
  now = 3499;
  assert.ok(guard.admit(request, true) instanceof Response);
  now = 3500;
  const allowed = guard.admit(request, true);
  assert.ok(!(allowed instanceof Response));
  allowed.finish();
});
