import { AsyncLocalStorage } from "node:async_hooks";
import type { AdapterCapability, AdapterEndpoint } from "./adapter-capability-assembly.ts";
import type { NmgMethod } from "../host/daemon/protocol.ts";
import type { SessionHandles } from "./session-handles.ts";

export interface McpSessionBinding {
  sessionId: string;
  agentId: string;
  projectDir?: string;
}
export interface NmgMcpOptions {
  resolveBinding: (
    metadata: Record<string, unknown> | undefined,
  ) => McpSessionBinding | Promise<McpSessionBinding>;
  invoke: (
    method: NmgMethod,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  capabilities?: readonly AdapterCapability[];
  endpoint?: AdapterEndpoint;
  onContext?: (binding: McpSessionBinding, context: MemoryContext) => Promise<void>;
  sessionHandles?: SessionHandles;
}
import {
  assembleAdapterCapabilities,
  disabledBoardCapability,
  type SharedAdapterTool,
} from "./adapter-capability-assembly.ts";
import { ADAPTER_CAPABILITY_CATALOG } from "./adapter-capability-catalog.ts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { loadPrompts } from "../surface/prompts/load.ts";
import { coordinationEnabled } from "../scheduler/config/config.ts";
import type { MemoryContext } from "../engine/types.ts";

const nmgPrompts = loadPrompts();

export function createNmgMcpServer(options: NmgMcpOptions) {
  const scope = new AsyncLocalStorage<{ binding: McpSessionBinding; signal?: AbortSignal }>();
  const binding = () => {
    const active = scope.getStore()?.binding;
    if (!active) throw new Error("NMG MCP request has no host session binding");
    return active;
  };
  const invoke = (method: NmgMethod, params: Record<string, unknown>) => {
    scope.getStore()?.signal?.throwIfAborted();
    const projectDir = scope.getStore()?.binding.projectDir;
    const scoped =
      projectDir &&
      ["search", "get", "remember", "resolveRemember", "recordClaimOutcomes"].includes(method) &&
      (options.endpoint?.searchParameters?.includes("projectDir") ?? true)
        ? { ...params, projectDir }
        : params;
    return options.invoke(method, scoped, scope.getStore()?.signal);
  };
  const withBinding = async <T>(
    extra: { _meta?: Record<string, unknown>; signal: AbortSignal },
    rawHandle: unknown,
    run: () => Promise<T>,
  ) => {
    const bound =
      options.sessionHandles && typeof rawHandle === "string" && rawHandle.trim().length > 0
        ? await options.sessionHandles.resolve(rawHandle.trim())
        : await options.resolveBinding(extra._meta);
    extra.signal.throwIfAborted();
    return scope.run({ binding: bound, signal: extra.signal }, run);
  };
  const server = new McpServer(
    { name: "nmg-memory", version: "0.1.0" },
    {
      instructions: nmgPrompts.memory_policy,
    },
  );

  // Presence follows the adapter-supplied request binding, including multiplexed hosts.
  const BOARD_AGENT_CAPABILITIES = process.env.NMG_AGENT_CAPABILITIES?.trim() || undefined;
  const lastBoardHeartbeatAt = new Map<string, number>();

  async function registerBoardAgent(): Promise<void> {
    await invoke("taskBoard", {
      action: "registerAgent",
      id: binding().agentId,
      agentName: binding().agentId,
      capabilities: BOARD_AGENT_CAPABILITIES,
      supportedInterfaces: "mcp",
    });
    lastBoardHeartbeatAt.set(binding().agentId, Date.now());
  }

  async function heartbeatBoardAgent(): Promise<void> {
    const previous = lastBoardHeartbeatAt.get(binding().agentId);
    if (previous === undefined) return registerBoardAgent();
    if (Date.now() - previous < 60_000) return;
    await invoke("taskBoard", {
      action: "heartbeat",
      id: binding().agentId,
    });
    lastBoardHeartbeatAt.set(binding().agentId, Date.now());
  }

  function toolSchemaWithSession(inputSchema: Record<string, unknown>): Record<string, unknown> {
    if (!options.sessionHandles) return inputSchema;
    const properties = (inputSchema.properties as Record<string, unknown> | undefined) ?? {};
    return {
      ...inputSchema,
      properties: {
        ...properties,
        binding: {
          type: "string",
          description:
            "Optional sealed session handle from nmg_session open for shared or sessionless MCP transports.",
        },
      },
    };
  }

  function registerSessionTool(sessionHandles: SessionHandles): void {
    const schema = z.fromJSONSchema({
      type: "object",
      properties: {
        action: { type: "string", enum: ["open", "inspect"] },
        binding: { type: "string" },
        projectDir: { type: "string" },
      },
      required: ["action"],
      additionalProperties: false,
    });
    server.registerTool(
      "nmg_session",
      {
        description:
          "Open an independent NMG session handle on shared or sessionless MCP transports. Pass the returned `handle` as `binding` to other NMG tools in this conversation; `inspect` validates an existing handle.",
        inputSchema: schema,
      },
      async (params) => {
        const args = params as { action?: string; binding?: string; projectDir?: string };
        const result =
          args.action === "inspect"
            ? await sessionHandles.resolve(args.binding)
            : await sessionHandles.open(args.projectDir);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      },
    );
  }

  const agentNames = new Map<string, string>();
  function registerTool(tool: SharedAdapterTool) {
    const schema = z.fromJSONSchema(
      toolSchemaWithSession(tool.inputSchema as unknown as Record<string, unknown>) as Parameters<
        typeof z.fromJSONSchema
      >[0],
    );
    const registered = server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: schema },
      async (params, extra) => {
        const { binding: handle, ...toolArgs } = params as Record<string, unknown>;
        return withBinding(extra, handle, async () => {
          const { sessionId, agentId } = binding();
          const output = await tool.execute(toolArgs, {
            sessionId,
            requester: `agent:mcp:${agentId}`,
            invoke,
            memory: {
              search: {
                beginDisclosureTurn: true,
                onSearch: async ({ disclosed }) => {
                  await options.onContext?.(binding(), disclosed).catch(() => undefined);
                },
              },
              onEvidenceDisclosed: async (_request, context) => {
                await options.onContext?.(binding(), context).catch(() => undefined);
              },
            },
            boardReads: "receipt",
            boardIdentity: async () => {
              await heartbeatBoardAgent();
              return {
                id: agentId,
                agentName: agentNames.get(agentId) ?? agentId,
                saveName: (name) => {
                  agentNames.set(agentId, name);
                },
              };
            },
          });
          return { content: [{ type: "text" as const, text: output.text }] };
        });
      },
    );
    return () => registered.remove();
  }

  if (options.sessionHandles) registerSessionTool(options.sessionHandles);

  const assembly = assembleAdapterCapabilities(
    options.capabilities ?? ADAPTER_CAPABILITY_CATALOG.mcp.capabilities,
    { registerTool },
    { endpoint: options.endpoint, disabled: disabledBoardCapability(coordinationEnabled()) },
  );
  return {
    server,
    ready: assembly.ready,
    dispose: () => assembly.dispose(),
    registerPresence: (bound: McpSessionBinding) =>
      scope.run({ binding: bound }, registerBoardAgent),
  };
}
