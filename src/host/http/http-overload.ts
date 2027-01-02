import type { ServerResponse } from "node:http";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { parseAccept } from "hono/utils/accept";
import { JSON_UTF8, jsonResponse } from "./json-utf8.ts";
import type { LocalMemoryHttpConfig } from "./local-memory-http-config.ts";

type Limits = Pick<
  LocalMemoryHttpConfig,
  "maxInFlightRequests" | "egressBytesPerSecond" | "egressBurstBytes"
>;
type Encoding = "identity" | "gzip";
const compress = promisify(gzip);

function searchEncoding(request: Request): Encoding {
  const accepted = parseAccept(request.headers.get("accept-encoding")?.toLowerCase() ?? "");
  const quality = (name: string) => accepted.find((entry) => entry.type === name)?.q;
  const gzipQuality = quality("gzip") ?? quality("*") ?? 0;
  return gzipQuality > 0 && gzipQuality >= (quality("identity") ?? 0) ? "gzip" : "identity";
}

// Match the deployment proxy's gzip threshold and level. Encode once so the
// bytes charged are the same bytes handed to the HTTP adapter.
async function encodeSearch(body: object, encoding: Encoding) {
  const text = JSON.stringify(body);
  const gzip = encoding === "gzip" && Buffer.byteLength(text) >= 1024;
  const bytes = gzip ? await compress(text, { level: 1 }) : Buffer.from(text);
  const response = new Response(bytes, {
    headers: {
      "content-type": JSON_UTF8,
      "cache-control": "no-store",
      "content-length": String(bytes.byteLength),
      vary: "Accept-Encoding",
      ...(gzip ? { "content-encoding": "gzip" } : {}),
    },
  });
  return { response, size: bytes.byteLength };
}

function searchBucket(rate: number, burst: number, now: () => number) {
  let tokens = burst;
  let at = now();
  let reserved = 0;
  // Allow one cold probe per encoding. Never retain a request or a tenant key.
  const estimate = { identity: burst, gzip: burst };
  // Rebase only when spending. Refused probes cannot accumulate refill rounding errors.
  const balance = (time: number) => Math.min(burst, tokens + ((time - at) * rate) / 1000);
  return (request: Request) => {
    const encoding = searchEncoding(request);
    const cost = estimate[encoding];
    const deficit = reserved + cost - balance(now());
    if (deficit > 0) return Math.ceil(deficit / rate);
    reserved += cost;
    let actual = 0;
    return {
      async encode(body: object) {
        const { response, size } = await encodeSearch(body, encoding);
        actual = size;
        return response;
      },
      settle() {
        reserved -= cost;
        if (!actual) return; // Invalid body, tenant refusal or failed operation.
        const time = now();
        // Oversize pages can always start from a full bucket. Carry the entire
        // debt into subsequent admissions instead of clipping it at zero.
        tokens = balance(time) - actual;
        at = time;
        estimate[encoding] = Math.min(burst, actual);
      },
    };
  };
}

function releaseAfterWrite(outgoing: ServerResponse | undefined, release: () => void) {
  // Direct Hono calls have no socket. A peer may also have left during retrieval.
  if (!outgoing || outgoing.destroyed || outgoing.writableFinished) return release();
  const done = () => {
    outgoing.off("finish", done);
    outgoing.off("close", done);
    release();
  };
  outgoing.once("finish", done);
  outgoing.once("close", done);
}

export function createHttpOverload(
  { maxInFlightRequests: limit, egressBytesPerSecond: rate, egressBurstBytes }: Limits,
  now = () => performance.now(),
) {
  if (!limit && !rate) return;
  const reserve = rate ? searchBucket(rate, egressBurstBytes ?? rate, now) : undefined;
  let active = 0;
  const shed = { inflight: 0, egress: 0 };
  function reject(reason: keyof typeof shed, seconds: number) {
    shed[reason]++;
    const response = jsonResponse(
      { error: { code: "service_overloaded", message: "Service unavailable", reason } },
      503,
    );
    response.headers.set("Retry-After", String(seconds));
    return response;
  }
  return {
    snapshot: () => ({ ...shed }),
    admit(request: Request, search: boolean) {
      if (limit && active >= limit) return reject("inflight", 1 + Math.round(Math.random()));
      const ticket = search ? reserve?.(request) : undefined;
      if (typeof ticket === "number") return reject("egress", ticket);
      if (limit) active++;
      return {
        encode: ticket?.encode,
        finish(outgoing?: ServerResponse) {
          ticket?.settle();
          if (limit) releaseAfterWrite(outgoing, () => active--);
        },
      };
    },
  };
}
