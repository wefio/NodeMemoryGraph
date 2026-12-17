import assert from "node:assert/strict";
import { once } from "node:events";
import type { Server } from "node:net";

// Windows can assign a dynamic port forbidden by fetch. Rebind before timing.
export async function listenFetchLoopback(server: Server) {
  for (let attempt = 0; attempt < 8; attempt++) {
    server.listen(attempt ? 20000 + Math.floor(Math.random() * 40000) : 0, "127.0.0.1");
    try {
      await once(server, "listening");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EADDRINUSE" || (attempt > 0 && code === "EACCES")) continue;
      throw error;
    }
    const address = server.address();
    assert(address && typeof address !== "string");
    if (address.port > 10080) return address.port;
    server.close();
    await once(server, "close");
  }
  throw new Error("No usable loopback port");
}
