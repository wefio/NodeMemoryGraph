import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function writeLease(directory: string, overrides: Record<string, unknown> = {}): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "nmg.sqlite.server.json"),
    JSON.stringify({
      transport: "http",
      host: "127.0.0.1",
      port: 28_926,
      token: "0123456789abcdef0123456789abcdef",
      pid: process.pid,
      protocol: "nmg.v9",
      ...overrides,
    }),
  );
}

export function jsonRpc(result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}
