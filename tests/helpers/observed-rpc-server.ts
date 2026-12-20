import { createServer } from "node:http";
import { httpHandler } from "../../src/host/daemon/http-server.ts";
import type { NmgService } from "../../src/host/daemon/service.ts";

export function observedRpcServer(
  service: NmgService,
  token: string,
  observe: (request: { method: string; params: Record<string, unknown> }) => void,
) {
  const handle = httpHandler(service, token);
  return createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => observe(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
    void handle(request, response);
  });
}
