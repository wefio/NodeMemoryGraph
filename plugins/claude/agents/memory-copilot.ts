import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  connectDaemon,
  invokeDaemon,
  shutdownOwnedDaemon,
} from "../../../src/host/daemon/daemon-client.ts";
import { resolveNmgDataDir } from "../../../src/cli/data-path.ts";
import { coordinationEnabled } from "../../../src/scheduler/config/config.ts";
import { createNmgMcpServer } from "../../../src/adapters/mcp-tools.ts";
import { ADAPTER_CAPABILITY_CATALOG } from "../../../src/adapters/adapter-capability-catalog.ts";
import { endpointSupports } from "../../../src/adapters/adapter-capability-assembly.ts";
import { SessionHandles } from "../../../src/adapters/session-handles.ts";

const dataDir = resolveNmgDataDir();
const sessionId = process.env.NMG_SESSION_ID?.trim() || `mcp:${process.pid}`;
const binding = { sessionId, agentId: process.env.NMG_AGENT_ID?.trim() || sessionId };
const connection = await connectDaemon(join(dataDir, "nmg.sqlite"));
const endpoint = {
  methods: connection.methods ? [...connection.methods] : undefined,
  searchParameters: connection.searchParameters,
};
const adapter = createNmgMcpServer({
  resolveBinding: () => binding,
  invoke: (method, params, signal) => invokeDaemon(connection, method, params, { signal }),
  capabilities: ADAPTER_CAPABILITY_CATALOG.mcp.capabilities,
  endpoint,
  sessionHandles: new SessionHandles(dataDir),
});
await adapter.ready;
if (coordinationEnabled() && endpointSupports("taskBoard", endpoint))
  await adapter.registerPresence(binding);
await adapter.server.connect(new StdioServerTransport());
const done = async () => {
  await invokeDaemon(connection, "sessionActiveGraph", { action: "release", sessionId }).catch(
    () => undefined,
  );
  await shutdownOwnedDaemon(connection);
  process.exit(0);
};
process.on("SIGINT", done);
process.on("SIGTERM", done);
