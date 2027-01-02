import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { setImmediate as yieldIO, setTimeout as sleep } from "node:timers/promises";
import { estimateEmbeddingTokens } from "../../src/providers/embedding-model-cards.ts";

export const model = "text-embedding-v4";
export const dimensions = 1024;
export const queryPrefix = "Q:";

// Independent upstream quota. Refill all 30 permits at a one-second boundary, with no carry.
export class SecondBucket {
  private start?: number;
  private left = 30;

  take(now: number) {
    this.start ??= now;
    const elapsed = Math.floor((now - this.start) / 1000);
    if (elapsed > 0) {
      this.left = 30;
      this.start += elapsed * 1000;
    }
    if (!this.left) return false;
    this.left--;
    return true;
  }
}

// Only the three knots are observations. Interpolate by document tokens for partial/mixed calls.
export function serviceMs(tokens: number) {
  return Math.round(tokens <= 400 ? 52 + (22 * tokens) / 400 : 74 + (286 * (tokens - 400)) / 4600);
}

export function upstreamPolicy(ordinal: number, shock: boolean, admitted: boolean) {
  if (!admitted) return { status: 429, cause: "bucket", factor: 0 };
  if (!shock || ordinal < 4 || ordinal > 48) return { status: 200, cause: "ok", factor: 1 };
  if ([5, 27].includes(ordinal)) return { status: 429, cause: "injected", factor: 2 };
  if ([14, 39].includes(ordinal)) return { status: 503, cause: "injected", factor: 2 };
  return { status: 200, cause: "ok", factor: 2 };
}

function vector(text: string) {
  const values = new Array<number>(dimensions).fill(0);
  const digest = createHash("sha256").update(text).digest();
  for (let i = 0; i < digest.length; i++) values[i * 32 + (digest[i]! % 32)] = 1;
  return values;
}

// Windows timers can overshoot by a whole 15.6 ms tick. Yield to pending sockets until
// the monotonic deadline for the final tick, without blocking the mock's other requests.
export async function respondAt(deadline: number) {
  const early = deadline - performance.now() - (process.platform === "win32" ? 16 : 1);
  if (early > 0) await sleep(early);
  while (performance.now() < deadline) await yieldIO();
}

async function readInputs(request: IncomingMessage): Promise<string[]> {
  assert.equal(request.method, "POST");
  assert.equal(request.url, "/v1/embeddings");
  let body = "";
  for await (const part of request.setEncoding("utf8")) body += part;
  const payload = JSON.parse(body);
  assert.equal(payload.model, model);
  assert.equal(payload.dimensions, dimensions);
  const inputs = payload.input;
  assert.ok(Array.isArray(inputs) && inputs.length > 0 && inputs.length <= 10);
  assert.ok(inputs.every((s) => typeof s === "string" && s.length > 0));
  assert.ok(!inputs.slice(1).some((s: string) => s.startsWith(queryPrefix)));
  return inputs;
}

export type Attempt = ReturnType<typeof upstreamPolicy> & {
  start: number;
  elapsedMs?: number;
  query?: string;
  docs: string[];
  tokens: number;
  delayMs: number;
};

export async function mockProvider(shock = false, quotaClock = () => performance.now()) {
  const attempts: Attempt[] = [];
  const bucket = new SecondBucket();
  const errors: string[] = [];
  const server = createServer(async (request, response) => {
    try {
      const docs = await readInputs(request);
      const query = docs[0]!.startsWith(queryPrefix) ? docs.shift() : undefined;
      const tokens = estimateEmbeddingTokens(docs);
      const start = performance.now();
      const policy = upstreamPolicy(attempts.length + 1, shock, bucket.take(quotaClock()));
      const delayMs = serviceMs(tokens) * policy.factor;
      const call: Attempt = { ...policy, start, docs, tokens, query, delayMs };
      attempts.push(call);
      response.setHeader("Content-Type", "application/json");
      response.statusCode = call.status;
      if (call.status === 429) response.setHeader("Retry-After", "1");
      const inputs = query ? [query, ...docs] : docs;
      const payload = JSON.stringify(
        call.status === 200
          ? { data: inputs.map((text, index) => ({ index, embedding: vector(text) })) }
          : { error: { message: call.cause } },
      );
      await respondAt(start + delayMs);
      response.end(payload);
      call.elapsedMs = performance.now() - start;
    } catch (error) {
      errors.push(String(error));
      response.writeHead(400).end(String(error));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    attempts,
    errors,
    close: () => server[Symbol.asyncDispose](),
  };
}
