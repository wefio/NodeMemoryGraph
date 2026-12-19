import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { TestContext } from "node:test";

export async function listenEmbeddingServer(t: TestContext, server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}/v1`;
}

/** Keep the HTTP request observable. Reverse the reply to exercise index-based ordering. */
export async function recordEmbeddings(t: TestContext) {
  const requests: { url: string | undefined; model: string; input: string[] }[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const { model, input } = JSON.parse(body) as { model: string; input: string[] };
      requests.push({ url: request.url, model, input });
      const data = input.map((_, index) => ({ index, embedding: [index] })).reverse();
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ data }));
    });
  });
  return { baseUrl: await listenEmbeddingServer(t, server), requests };
}
