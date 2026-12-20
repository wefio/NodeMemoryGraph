import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";

import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

import { jsonDecoder, jsonResponse } from "../http/json-utf8.ts";
import { requireReloadTicket, type ServerLease } from "./lifecycle.ts";
import type { NmgMethod } from "./protocol.ts";
import { NMG_METHODS, NMG_PROTOCOL_VERSION, NmgProtocolError } from "./protocol.ts";
import { NmgService } from "./service.ts";

const MAX_REQUEST_BYTES = 1_048_576;
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;

/**
 * The NMG daemon's JSON-RPC-over-HTTP transport (Hono on Node).
 *
 * Endpoint: `POST /` with a JSON-RPC 2.0 body `{ jsonrpc, method, params, id }`,
 * protected by a per-launch bearer token. Responds `{ jsonrpc, result, id }` on
 * success or `{ jsonrpc, error, id }` on failure.
 *
 * This module imports `service.ts` (and, via it, the core store) and therefore
 * must only ever be loaded by the daemon process — never by the Pi extension.
 * Clients use the thin `http-client.ts` (built-in fetch, no deps).
 */
export async function serveHttp(
  service: NmgService,
  lease: ServerLease,
  options: { idleTimeoutMs?: number; overrideGlobalObjects?: boolean } = {},
): Promise<void> {
  const idleTimeoutMs = options.idleTimeoutMs ?? daemonIdleTimeoutMs();
  const token = randomBytes(32).toString("base64url");
  let resolveClosed!: (reason: "idle" | "shutdown") => void;
  const closed = new Promise<"idle" | "shutdown">((resolve) => {
    resolveClosed = resolve;
  });

  let idleTimer: NodeJS.Timeout | undefined;
  let closing = false;
  let activeRequests = 0;
  let waitingForBackfill = false;
  const close = (reason: "idle" | "shutdown") => {
    if (closing) return;
    closing = true;
    if (idleTimer) clearTimeout(idleTimer);
    server.close(() => resolveClosed(reason));
    if (reason === "shutdown") server.closeAllConnections();
  };
  const armIdleTimer = () => {
    if (closing || activeRequests || waitingForBackfill || idleTimeoutMs <= 0) return;
    const backfill = service.pendingBackfill();
    if (backfill) {
      waitingForBackfill = true;
      void backfill.then(() => {
        waitingForBackfill = false;
        armIdleTimer();
      });
      return;
    }
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => close("idle"), idleTimeoutMs);
  };

  const handle = httpHandler(
    service,
    token,
    () => close("shutdown"),
    options.overrideGlobalObjects,
  );
  const server = createServer((req, res) => {
    if (idleTimer) clearTimeout(idleTimer);
    activeRequests += 1;
    void handle(req, res).finally(() => {
      activeRequests -= 1;
      armIdleTimer();
    });
  });

  await listen(server);
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const { methods, searchParameters } = await service.invoke("hello");
  lease.update({
    transport: "http",
    host: "127.0.0.1",
    port,
    token,
    protocol: NMG_PROTOCOL_VERSION,
    endpoint: { methods, searchParameters },
  });

  armIdleTimer();
  const reason = await closed;
  try {
    if (reason === "idle") await service.close();
  } finally {
    lease.release();
  }
}

/**
 * Idle 超时（毫秒）：无请求超过该值即自动退出；<= 0 表示禁用。
 * 默认 5 分钟；评测等短生命周期场景可调低以快速回收内存。
 */
function daemonIdleTimeoutMs(): number {
  const raw = process.env.NMG_DAEMON_IDLE_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_IDLE_TIMEOUT_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isNaN(parsed) ? DEFAULT_IDLE_TIMEOUT_MS : parsed;
}

export function httpHandler(
  service: NmgService,
  token: string,
  onShutdown: () => void = () => {},
  overrideGlobalObjects = false,
) {
  const app = new Hono();
  const tooLarge = () => rpcFailure(413, -32600, "request too large");
  const limitStream = bodyLimit({ maxSize: MAX_REQUEST_BYTES, onError: tooLarge });
  // The RPC method is in the envelope. Preserve the path-independent POST endpoint.
  app.all(
    "*",
    async (c, next) => {
      if (c.req.method !== "POST") return rpcFailure(405, -32600, "method not allowed");
      if (c.req.header("authorization") !== `Bearer ${token}`)
        return rpcFailure(401, -32001, "unauthenticated");
      // Keep the adapter's direct body reader for requests with a known length.
      const size = c.req.header("content-length");
      if (size === undefined || c.req.header("transfer-encoding")) return limitStream(c, next);
      if (Number(size) > MAX_REQUEST_BYTES) return tooLarge();
      await next();
    },
    async (c) => {
      const decoder = jsonDecoder(c.req.header("content-type"));
      if (!decoder) return rpcFailure(415, -32700, "Unsupported JSON charset");
      let request: { method?: unknown; params?: unknown; id?: unknown };
      try {
        request = JSON.parse(decoder.decode(await c.req.arrayBuffer())) ?? {};
      } catch {
        return rpcFailure(400, -32700, "parse error");
      }
      const { method, params, id } = request;
      if (typeof method !== "string" || !isKnownMethod(method)) {
        service.recordUnknownRpcMethod();
        return rpcFailure(400, -32601, `method not found: ${String(method)}`, id);
      }
      try {
        validateReloadShutdown(service.databasePath, method, params);
        const signal = method === "search" ? c.req.raw.signal : undefined;
        const result = await service.invoke(method as NmgMethod, params, signal);
        if (method === "shutdown") await prepareReloadIfRequested(service, params);
        const response = jsonResponse({ jsonrpc: "2.0", result, id: id ?? null });
        if (method === "shutdown") setImmediate(onShutdown);
        return response;
      } catch (error) {
        const protocol = error instanceof NmgProtocolError;
        return rpcFailure(
          protocol ? 400 : 500,
          protocol ? -32602 : -32603,
          errorMessage(error),
          id,
        );
      }
    },
  );
  return getRequestListener(app.fetch, { overrideGlobalObjects });
}

function rpcFailure(status: number, code: number, message: string, id?: unknown) {
  return jsonResponse({ jsonrpc: "2.0", error: { code, message }, id: id ?? null }, status);
}

async function prepareReloadIfRequested(service: NmgService, params: unknown): Promise<void> {
  if (isReloadShutdown(params)) await service.prepareReload();
}

function validateReloadShutdown(databasePath: string, method: string, params: unknown): void {
  if (method === "shutdown" && isReloadShutdown(params))
    requireReloadTicket(databasePath, (params as { ticket?: unknown }).ticket);
}

function isReloadShutdown(params: unknown): boolean {
  return (
    typeof params === "object" &&
    params !== null &&
    (params as { reload?: unknown }).reload === true
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isKnownMethod(value: string): boolean {
  return (NMG_METHODS as readonly string[]).includes(value);
}

function listen(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
}
