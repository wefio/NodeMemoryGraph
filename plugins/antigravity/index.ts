import { randomUUID } from "node:crypto";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createNmgMcpServer } from "../../src/adapters/mcp-tools.ts";
import { ADAPTER_CAPABILITY_CATALOG } from "../../src/adapters/adapter-capability-catalog.ts";
import { adapterToolCapability } from "../../src/adapters/adapter-capability-assembly.ts";
import {
  dropCompatibleLease,
  ensureCompatibleLease,
  probeAdapterEndpoint,
  rpcCall,
} from "../../src/adapters/lease-transport.ts";
import { resolveNmgDataDir } from "../../src/cli/data-path.ts";
import { AntigravitySessionStore } from "./session-store.ts";
import { antigravityMcpBinding } from "./session.ts";
import { AntigravityHook } from "./hook.ts";

const declared = ADAPTER_CAPABILITY_CATALOG.antigravity.capabilities;

export function createAntigravityAdapter(dataDirectory = resolveNmgDataDir()) {
  const sessions = new AntigravitySessionStore(dataDirectory);
  const fallbackSessionId = `antigravity-mcp-${randomUUID()}`;
  const invoke = async (method: string, params: unknown, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const lease = await ensureCompatibleLease(dataDirectory, { signal });
    if (!lease) {
      throw new Error(
        "NMG daemon is unavailable or incompatible; start the NMG daemon before using the Antigravity plugin",
      );
    }
    try {
      return await rpcCall(lease, method, params, signal);
    } catch (error) {
      dropCompatibleLease(dataDirectory);
      throw error;
    }
  };
  return {
    mcp: async () =>
      createNmgMcpServer({
        capabilities: declared.filter(adapterToolCapability),
        resolveBinding: async (metadata) => {
          const bound = antigravityMcpBinding(metadata, fallbackSessionId);
          return bound.nativeId ? sessions.current(bound).catch(() => bound) : bound;
        },
        invoke,
        endpoint: await probeAdapterEndpoint(dataDirectory),
      }),
    hook: (writeOutput: (text: string) => Promise<void>) => {
      const deadline = AbortSignal.timeout(4000);
      return new AntigravityHook(
        {
          dataDirectory,
          writeOutput,
          invoke: (method, params, signal) =>
            invoke(method, params, signal ? AbortSignal.any([signal, deadline]) : deadline),
        },
        declared.filter((capability) => !adapterToolCapability(capability)),
      );
    },
  };
}

function writeStdout(text: string): Promise<void> {
  return new Promise<void>((done, reject) =>
    process.stdout.write(text, (error) => (error ? reject(error) : done())),
  );
}

export async function main(
  mode = process.argv[2] ?? process.env.NMG_ANTIGRAVITY_MODE,
): Promise<void> {
  const adapter = createAntigravityAdapter();
  if (mode === "mcp") {
    const mcp = await adapter.mcp();
    await mcp.ready;
    await mcp.server.connect(new StdioServerTransport());
    return;
  }
  if (mode !== "hook") throw new Error("Usage: nmg.mjs mcp|hook");
  try {
    let input = "";
    for await (const chunk of process.stdin) {
      input += chunk;
      if (input.length > 8_000_000) throw new Error("Antigravity hook input exceeded its limit");
    }
    const hook = adapter.hook(writeStdout);
    await hook.run(JSON.parse(input || "{}") as Record<string, unknown>);
  } catch (error) {
    process.stderr.write(
      `NMG Antigravity hook skipped: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    await writeStdout("{}").catch(() => undefined);
  }
}
