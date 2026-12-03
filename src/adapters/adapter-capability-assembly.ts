import {
  prepareAutomaticRecallSurface,
  prepareEvidenceSurface,
  projectAutomaticRecallRows,
  projectEvidenceRows,
} from "../surface/renderers/index.ts";
import type { NmgHelloResult, NmgMethod } from "../host/daemon/protocol.ts";
import { contextStateRows } from "../scheduler/orchestration/context-information.ts";
import { promptCompletionNudge } from "../scheduler/orchestration/completion-nudge.ts";
import { createGetTool, type SharedGetTool } from "../surface/get-tool.ts";
import {
  createDaemonHealthTool,
  type SharedDaemonHealthTool,
} from "../surface/daemon-health-tool.ts";
import {
  createLabTool,
  createReasonTool,
  type SharedLabTool,
  type SharedReasonTool,
} from "../surface/lab-tool.ts";
import {
  createRememberTool,
  type RememberToolOptions,
  type SharedRememberTool,
} from "../surface/remember-tool.ts";
import { createSearchTool, type SharedSearchTool } from "../surface/search-tool.ts";
import {
  createStateTool,
  type SharedStateTool,
  type StateToolSpace,
} from "../surface/state-tool.ts";
import {
  AgentAttributionFlow,
  recordVersionedAnswerAttribution,
} from "../host/ops/agent-attribution.ts";
import { collectWakeCandidates } from "../coordination/board/board-wake.ts";
import {
  deliverBoardWakeBatch,
  enqueueBoardWakeBatch,
  preparePendingBoardWake,
  recordBoardWakeBatchDelivery,
  reportHarnessActivity,
} from "../coordination/board/board-wake-batch.ts";
import {
  isMemorableToolResult,
  isSuccessfulCommit,
  summarizeToolResult,
} from "../scheduler/orchestration/tool-observation.ts";

export type CapabilityCleanup = () => void | Promise<void>;
type Installation = void | CapabilityCleanup | Promise<void | CapabilityCleanup>;
export type AdapterEndpoint = Pick<NmgHelloResult, "methods" | "searchParameters">;
export function endpointSupports(method: NmgMethod, endpoint?: AdapterEndpoint): boolean {
  return endpoint?.methods?.includes(method) ?? true;
}

export interface ToolObservationInput {
  sessionId: string;
  event: Parameters<typeof isMemorableToolResult>[0];
  invoke: (method: "sessionActiveGraph", params: Record<string, unknown>) => Promise<unknown>;
  onCommit?: () => void;
}

/** Native event normalization, queuing and liveness fences belong to the host. */
export async function observeAdapterToolResult(input: ToolObservationInput): Promise<void> {
  const { sessionId, event, invoke, onCommit } = input;
  if (!sessionId || event.toolName.startsWith("nmg_")) return;
  if (isSuccessfulCommit(event)) onCommit?.();
  if (!isMemorableToolResult(event)) return;
  const observation = summarizeToolResult(event);
  await invoke("sessionActiveGraph", {
    action: "observe",
    sessionId,
    sourceId: event.toolName,
    sourceKind: event.isError ? "tool_error" : "tool_result",
    nodeId: observation.nodeName,
    statement: observation.statement,
  });
}

export interface CapabilityServices {
  "automatic-recall": {
    prepare: typeof prepareAutomaticRecallSurface;
    evidence: typeof prepareEvidenceSurface;
    project: typeof projectAutomaticRecallRows;
    evidenceRows: typeof projectEvidenceRows;
  };
  "state-context": { views: typeof contextStateRows };
  "tool-observation": { observe: typeof observeAdapterToolResult };
  "completion-nudge": { prepare: typeof promptCompletionNudge };
  "answer-attribution": {
    create: (maxPending?: number) => AgentAttributionFlow;
    record: typeof recordVersionedAnswerAttribution;
  };
  "board-delivery": {
    collect: typeof collectWakeCandidates;
    deliver: typeof deliverBoardWakeBatch;
    enqueue: typeof enqueueBoardWakeBatch;
    prepare: typeof preparePendingBoardWake;
    record: typeof recordBoardWakeBatchDelivery;
    activity: typeof reportHarnessActivity;
  };
}

const SERVICES: CapabilityServices = {
  "automatic-recall": {
    prepare: prepareAutomaticRecallSurface,
    evidence: prepareEvidenceSurface,
    project: projectAutomaticRecallRows,
    evidenceRows: projectEvidenceRows,
  },
  "state-context": { views: contextStateRows },
  "tool-observation": { observe: observeAdapterToolResult },
  "completion-nudge": { prepare: promptCompletionNudge },
  "answer-attribution": {
    create: (maxPending) => new AgentAttributionFlow(maxPending),
    record: recordVersionedAnswerAttribution,
  },
  "board-delivery": {
    collect: collectWakeCandidates,
    deliver: deliverBoardWakeBatch,
    enqueue: enqueueBoardWakeBatch,
    prepare: preparePendingBoardWake,
    record: recordBoardWakeBatchDelivery,
    activity: reportHarnessActivity,
  },
};

const SHARED_TOOLS = {
  "daemon-health": { method: "status", create: createDaemonHealthTool },
  "reasoning-workspace": { method: "lab", create: createReasonTool },
  remember: {
    method: "remember",
    create: (endpoint?: AdapterEndpoint, options?: RememberToolOptions) =>
      createRememberTool(endpoint?.methods, options),
  },
  search: {
    method: "search",
    create: (endpoint?: AdapterEndpoint) =>
      createSearchTool(
        endpointSupports("sessionActiveGraph", endpoint),
        endpoint?.searchParameters,
      ),
  },
  get: {
    method: "get",
    create: (endpoint?: AdapterEndpoint) =>
      createGetTool(endpointSupports("sessionActiveGraph", endpoint)),
  },
  lab: { method: "lab", create: createLabTool },
} as const;
const STATE_CAPABILITIES = { "state.ag": "ag", "state.board": "board" } as const;
type StateCapability = keyof typeof STATE_CAPABILITIES;

export type AdapterCapability =
  keyof typeof SHARED_TOOLS | keyof CapabilityServices | StateCapability;
export const ADAPTER_CAPABILITY_IDS = [
  ...Object.keys(SHARED_TOOLS),
  ...Object.keys(SERVICES),
  ...Object.keys(STATE_CAPABILITIES),
] as readonly AdapterCapability[];
export function adapterToolCapability(capability: AdapterCapability): boolean {
  return Object.hasOwn(SHARED_TOOLS, capability) || isStateCapability(capability);
}

export function disabledBoardCapability(enabled: boolean): readonly AdapterCapability[] {
  return enabled ? [] : ["state.board"];
}

export type AdapterCapabilityBindings = {
  rememberOptions?: RememberToolOptions;
  registerTool?: (tool: SharedAdapterTool) => Installation;
} & { [K in keyof CapabilityServices]?: (services: CapabilityServices[K]) => Installation };
export type SharedAdapterTool =
  | SharedStateTool
  | SharedLabTool
  | SharedGetTool
  | SharedSearchTool
  | SharedRememberTool
  | SharedDaemonHealthTool
  | SharedReasonTool;

export interface CapabilityAssembly {
  ready: Promise<void>;
  describe(): Array<{
    capability: AdapterCapability;
    state: "assembled" | "pending" | "disabled" | "failed" | "disposed";
  }>;
  dispose(): Promise<void>;
}

function isStateCapability(capability: AdapterCapability): capability is StateCapability {
  return Object.hasOwn(STATE_CAPABILITIES, capability);
}

function withEndpoint(
  method: NmgMethod,
  endpoint: AdapterEndpoint | Promise<AdapterEndpoint | undefined> | undefined,
  bind: (discovered?: AdapterEndpoint) => Installation,
): () => Installation {
  const install = (discovered?: AdapterEndpoint) =>
    endpointSupports(method, discovered) ? bind(discovered) : undefined;
  return () => (endpoint instanceof Promise ? endpoint.then(install) : install(endpoint));
}

function capabilityInstaller(
  capability: AdapterCapability,
  bindings: AdapterCapabilityBindings,
  endpoint: AdapterEndpoint | Promise<AdapterEndpoint | undefined> | undefined,
  state: readonly StateCapability[],
): () => Installation {
  const shared = Object.hasOwn(SHARED_TOOLS, capability)
    ? SHARED_TOOLS[capability as keyof typeof SHARED_TOOLS]
    : undefined;
  if (isStateCapability(capability) || shared) {
    const register = bindings.registerTool;
    if (!register) throw new Error(`${capability}: missing native tool registration`);
    if (shared)
      return withEndpoint(shared.method, endpoint, (discovered) =>
        register(shared.create(discovered, bindings.rememberOptions)),
      );
    const spaces: StateToolSpace[] = state.map((id) => STATE_CAPABILITIES[id]);
    return withEndpoint("state", endpoint, () => register(createStateTool(spaces)));
  }
  return serviceInstaller(capability as keyof CapabilityServices, bindings);
}

function serviceInstaller<K extends keyof CapabilityServices>(
  capability: K,
  bindings: AdapterCapabilityBindings,
): () => Installation {
  const bind = bindings[capability] as
    ((services: CapabilityServices[K]) => Installation) | undefined;
  if (typeof bind !== "function") throw new Error(`${capability}: missing native binding`);
  return () => bind(SERVICES[capability]);
}

/** Validate the complete declaration before any host mutation. Native schema
 * libraries and event shapes stay in the binding; feature selection is shared.
 * Assembly proves registration/preparation only, not live hook activation or
 * endpoint authority. Callers must await ready for asynchronous host APIs.
 */
export function assembleAdapterCapabilities(
  capabilities: readonly AdapterCapability[],
  bindings: AdapterCapabilityBindings,
  options: {
    disabled?: readonly AdapterCapability[];
    endpoint?: AdapterEndpoint | Promise<AdapterEndpoint | undefined>;
  } = {},
): CapabilityAssembly {
  const disabled = new Set(options.disabled);
  if (new Set(capabilities).size !== capabilities.length) throw new Error("Duplicate capability");
  const state = capabilities.filter(isStateCapability).filter((id) => !disabled.has(id));
  const plans: CapabilityPlan[] = [];
  for (const capability of capabilities) {
    if (disabled.has(capability)) {
      plans.push({ capabilities: [capability], state: "disabled" });
      continue;
    }
    const isState = isStateCapability(capability);
    if (isState && state[0] !== capability) continue;
    plans.push({
      capabilities: isState ? state : [capability],
      state: "pending",
      install: capabilityInstaller(capability, bindings, options.endpoint, state),
    });
  }
  return installCapabilities(plans);
}

type CapabilityPlan = {
  capabilities: readonly AdapterCapability[];
  state: "assembled" | "pending" | "disabled" | "failed" | "disposed";
  install?: () => Installation;
};

class InstallationScope {
  readonly cleanups: Array<CapabilityCleanup | undefined> = [];
  readonly pending: Promise<void>[] = [];
  closed = false;
  closing: Promise<void> | undefined;

  install(plan: CapabilityPlan): void {
    const slot = this.cleanups.length;
    this.cleanups.push(undefined);
    const result = plan.install?.();
    if (!(result instanceof Promise)) {
      this.cleanups[slot] = result || undefined;
      plan.state = "assembled";
      return;
    }
    this.pending.push(
      result
        .then((cleanup) => this.accept(slot, cleanup))
        .then(
          () => {
            plan.state = this.closed ? "disposed" : "assembled";
          },
          (error) => {
            plan.state = "failed";
            throw error;
          },
        ),
    );
  }

  async accept(slot: number, cleanup: void | CapabilityCleanup): Promise<void> {
    if (typeof cleanup !== "function") return;
    if (this.closed) await cleanup();
    else this.cleanups[slot] = cleanup;
  }

  close(): Promise<void> {
    this.closed = true;
    this.closing ??= this.release();
    return this.closing;
  }

  private async release(): Promise<void> {
    const errors: unknown[] = [];
    for (const cleanup of this.cleanups.splice(0).reverse()) {
      if (!cleanup) continue;
      try {
        await cleanup();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, "Capability cleanup failed");
  }
}

function installCapabilities(plans: CapabilityPlan[]): CapabilityAssembly {
  const scope = new InstallationScope();
  try {
    for (const plan of plans) {
      if (plan.state !== "disabled") scope.install(plan);
    }
  } catch (error) {
    // Release synchronous registrations now; late accepted registrations see
    // closed=true and release themselves rather than leaking after failure.
    void scope.close().catch(() => undefined);
    void Promise.allSettled(scope.pending);
    throw error;
  }
  const ready = Promise.allSettled(scope.pending).then(async (outcomes) => {
    const failures = outcomes.filter((result) => result.status === "rejected");
    if (failures.length === 0) return;
    try {
      await scope.close();
    } catch (error) {
      failures.push({ status: "rejected", reason: error });
    }
    throw new AggregateError(
      failures.map((result) => result.reason),
      "Capability assembly failed",
      { cause: failures[0]?.reason },
    );
  });
  // Synchronous hosts register immediately; asynchronous hosts await readiness.
  void ready.catch(() => undefined);
  return {
    ready,
    describe: () =>
      plans.flatMap(({ capabilities, state }) =>
        capabilities.map((capability) => ({ capability, state })),
      ),
    dispose: async () => {
      scope.closed = true;
      await Promise.allSettled(scope.pending);
      await scope.close();
      for (const plan of plans) if (plan.state === "assembled") plan.state = "disposed";
    },
  };
}
