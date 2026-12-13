import { mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  assembleAdapterCapabilities,
  type AdapterCapability,
  type CapabilityServices,
} from "../../src/adapters/adapter-capability-assembly.ts";
import { contextNoticeRows } from "../../src/scheduler/orchestration/context-information.ts";
import {
  prepareContextSurface,
  prepareInformationOutput,
} from "../../src/surface/information-output.ts";
import { compactSearchContext } from "../../src/surface/search-projection.ts";
import { RecallBudget } from "../../src/scheduler/orchestration/recall-budget.ts";
import { SessionTaskWindow } from "../../src/scheduler/orchestration/session-task-window.ts";
import {
  configuredAutoRecallLimit,
  coordinationEnabled,
} from "../../src/scheduler/config/config.ts";
import {
  loadWakeState,
  readWakeConfig,
  saveWakeState,
  wakeBudgetGate,
  type WakeCandidate,
} from "../../src/coordination/board/board-wake.ts";
import type { SurfaceRow } from "../../src/surface/surface-frame.ts";
import type { MemoryContext } from "../../src/engine/types.ts";
import type {
  NmgSessionActiveGraphResult,
  NmgStateResult,
} from "../../src/host/daemon/protocol.ts";
import { normalizeAntigravityToolResult, readLastAssistantMessage } from "./tool-result.ts";
import { AntigravitySessionStore } from "./session-store.ts";
import { AntigravityTurnTraces } from "./turn-traces.ts";
import { antigravityHookBinding, type AntigravityBinding } from "./session.ts";

export type AntigravityInvoke = (
  method: string,
  params: unknown,
  signal?: AbortSignal,
) => Promise<unknown>;

export interface AntigravityHookOptions {
  dataDirectory: string;
  invoke: AntigravityInvoke;
  writeOutput: (text: string) => Promise<void>;
  environment?: NodeJS.ProcessEnv;
}

function resolveProjectDir(payload: Record<string, unknown>): string | undefined {
  if (typeof payload.cwd === "string" && isAbsolute(payload.cwd)) return payload.cwd;
  if (Array.isArray(payload.workspacePaths)) {
    for (const candidate of payload.workspacePaths) {
      if (typeof candidate === "string" && isAbsolute(candidate)) return candidate;
    }
  }
  return undefined;
}

function systemMessagePayload(text: string): string {
  if (!text) return "{}";
  return JSON.stringify({
    injectSteps: [{ systemMessage: { systemMessage: text } }],
  });
}

function boardWakeDir(dataDirectory: string, binding: AntigravityBinding): string {
  return join(dataDirectory, "antigravity-sessions", `wake-${binding.nativeId ?? "default"}`);
}

function filterAdmittedBoardRows(
  rows: readonly SurfaceRow[],
  entries: readonly WakeCandidate[],
): SurfaceRow[] {
  const admitted = new Set(entries.map((entry) => entry.id));
  return rows.filter((view) => view.source?.kind !== "board" || admitted.has(view.source.entryId));
}

/** Antigravity lifecycle hook adapter. Emits strict camelCase protojson payloads. */
export class AntigravityHook {
  private readonly store: AntigravitySessionStore;
  private readonly traces: AntigravityTurnTraces;
  private recall!: CapabilityServices["automatic-recall"];
  private state!: CapabilityServices["state-context"];
  private observation!: CapabilityServices["tool-observation"];
  private completion!: CapabilityServices["completion-nudge"];
  private board!: CapabilityServices["board-delivery"];
  private attribution!: CapabilityServices["answer-attribution"];
  private readonly assembly;
  private readonly options: AntigravityHookOptions;

  constructor(options: AntigravityHookOptions, capabilities: readonly AdapterCapability[]) {
    this.options = options;
    this.store = new AntigravitySessionStore(options.dataDirectory);
    this.traces = new AntigravityTurnTraces(options.dataDirectory);
    this.assembly = assembleAdapterCapabilities(capabilities, {
      "automatic-recall": (service) => {
        this.recall = service;
      },
      "state-context": (service) => {
        this.state = service;
      },
      "tool-observation": (service) => {
        this.observation = service;
      },
      "completion-nudge": (service) => {
        this.completion = service;
      },
      "board-delivery": (service) => {
        this.board = service;
      },
      "answer-attribution": (service) => {
        this.attribution = service;
      },
    });
  }

  async run(payload: Record<string, unknown>): Promise<void> {
    await this.assembly.ready;
    const native = antigravityHookBinding(payload);
    const event = String(payload.hookEventName ?? "");
    if (event === "SessionStart") return this.sessionStart(native);
    if (event === "PreInvocation") return this.preInvocation(payload, native);
    const binding = await this.store.resolve(native);
    if (event === "PostToolUse") return this.postToolUse(payload, binding);
    if (event === "Stop") return this.stop(payload, binding);
    await this.options.writeOutput("{}");
  }

  private async sessionStart(native: AntigravityBinding): Promise<void> {
    const binding = await this.store.current(native);
    const state = (await this.options
      .invoke("state", { action: "read", space: "ag", sessionId: binding.sessionId })
      .catch(() => null)) as NmgStateResult | null;
    if (!state || state.space !== "ag" || state.result.action !== "snapshot") {
      await this.options.writeOutput("{}");
      return;
    }
    const output = prepareInformationOutput(
      this.state.views(state.result.snapshot, binding.sessionId),
      { format: "context" },
    );
    await this.options.writeOutput(systemMessagePayload(output.text));
  }

  private async preInvocation(
    payload: Record<string, unknown>,
    native: AntigravityBinding,
  ): Promise<void> {
    if (payload.invocationNum !== 0) {
      await this.options.writeOutput("{}");
      return;
    }
    const projectDir = resolveProjectDir(payload);
    const binding = await this.store.admit(native, projectDir);
    const prompt = typeof payload.lastUserInput === "string" ? payload.lastUserInput : "";
    const views = await this.context(binding, prompt);
    const pending = await this.collectPromptBoard(binding, views);
    this.appendCommitNudge(views, prompt, await this.store.nudge(binding, true));
    const output = prepareContextSurface(views);
    await this.options.writeOutput(systemMessagePayload(output.text));
    if (pending && output.text) await this.receiptBoard(binding, pending.entries, output.included);
    if (this.coordination()) {
      await this.board.activity(this.options.invoke, binding.agentId, binding.sessionId, "busy", [
        "prompt-delivery",
      ]);
    }
  }

  private async collectPromptBoard(binding: AntigravityBinding, views: SurfaceRow[]) {
    if (!this.coordination()) return null;
    const pending = await this.pendingBoard(binding).catch(() => null);
    if (!pending?.entries.length) return null;
    views.push(...filterAdmittedBoardRows(pending.information.projectedRows, pending.entries));
    return pending;
  }

  private appendCommitNudge(views: SurfaceRow[], prompt: string, storeNudge: boolean): void {
    const nudge = this.completion.prepare({ prompt });
    if (nudge) views.push(...contextNoticeRows(nudge));
    if (storeNudge) {
      views.push(
        ...contextNoticeRows(
          "A commit just landed — if it includes a durable decision or lesson worth keeping across sessions, save it with nmg_remember.",
        ),
      );
    }
  }

  private async postToolUse(
    payload: Record<string, unknown>,
    binding: AntigravityBinding,
  ): Promise<void> {
    await this.observe(payload, binding);
    await this.options.writeOutput("{}");
  }

  private async stop(payload: Record<string, unknown>, binding: AntigravityBinding): Promise<void> {
    const reason = String(payload.terminationReason ?? "");
    if (reason === "USER_CANCELED" || reason === "ERROR") {
      await this.traces.cancel(binding);
      await this.setBoardIdle(binding);
      await this.options.writeOutput("{}");
      return;
    }
    await this.finishTurnAttribution(payload, binding);
    if (!this.coordination()) {
      await this.options.writeOutput("{}");
      return;
    }
    await this.setBoardIdle(binding);
    const continued = payload.continuationActive !== true && (await this.completionBoard(binding));
    if (!continued) {
      await this.options.writeOutput("{}");
      return;
    }
    await this.board.activity(this.options.invoke, binding.agentId, binding.sessionId, "busy", [
      "prompt-delivery",
    ]);
  }

  private async finishTurnAttribution(
    payload: Record<string, unknown>,
    binding: AntigravityBinding,
  ): Promise<void> {
    if (!binding.turnId) return;
    const answerText = await readLastAssistantMessage(payload.transcriptPath);
    if (!answerText.trim()) return;
    await this.traces
      .finish(binding, (trace) =>
        this.attribution.record({
          ...trace,
          answerText,
          sessionId: binding.sessionId,
          projectDir: binding.projectDir,
          invoke: this.options.invoke,
        }),
      )
      .catch(() => undefined);
  }

  private async setBoardIdle(binding: AntigravityBinding): Promise<void> {
    if (!this.coordination()) return;
    await this.board.activity(this.options.invoke, binding.agentId, binding.sessionId, "unknown", [
      "prompt-delivery",
      "completion-delivery",
    ]);
  }

  private async completionBoard(binding: AntigravityBinding): Promise<boolean> {
    if (await this.traces.continued(binding)) return false;
    const pending = await this.pendingBoard(binding).catch(() => null);
    if (!pending?.entries.length) return false;
    const output = pending.information;
    if (!output.text) return false;
    await this.options.writeOutput(JSON.stringify({ decision: "continue", reason: output.text }));
    await this.traces.continued(binding, true);
    await this.receiptBoard(binding, pending.entries, output.included);
    return true;
  }

  private coordination(): boolean {
    return coordinationEnabled(this.options.environment);
  }

  private async context(binding: AntigravityBinding, prompt: string): Promise<SurfaceRow[]> {
    const budget = new RecallBudget(1500);
    const views: SurfaceRow[] = [];
    try {
      await this.collectStateAndRecall(binding, prompt, budget, views);
    } catch {
      views.push(
        ...contextNoticeRows("NMG optional context preparation is unavailable.", "diagnostic"),
      );
    } finally {
      budget.close();
    }
    return views;
  }

  private async collectStateAndRecall(
    binding: AntigravityBinding,
    prompt: string,
    budget: RecallBudget,
    views: SurfaceRow[],
  ): Promise<void> {
    const state = (await budget.run("state.read", (signal) =>
      this.options.invoke(
        "state",
        { action: "read", space: "ag", sessionId: binding.sessionId },
        signal,
      ),
    )) as NmgStateResult;
    if (state.space !== "ag" || state.result.action !== "snapshot") {
      throw new Error("Invalid Antigravity owner state");
    }
    views.push(...this.state.views(state.result.snapshot, binding.sessionId));
    const handshake = (await budget.run("turn.begin", (signal) =>
      this.options.invoke(
        "sessionActiveGraph",
        {
          action: "beginDisclosureTurn",
          sessionId: binding.sessionId,
          recall: {
            prompt,
            scheduled: true,
            ...(binding.projectDir ? { projectDir: binding.projectDir } : {}),
          },
        },
        signal,
      ),
    )) as NmgSessionActiveGraphResult;
    const decision =
      handshake.action === "beginDisclosureTurn" ? handshake.sessionRecall?.decision : undefined;
    const request = new SessionTaskWindow().prepare(binding.sessionId, prompt, decision);
    if (!request) return;
    await this.runAutoRecall(binding, request, budget, views);
  }

  private async runAutoRecall(
    binding: AntigravityBinding,
    request: NonNullable<ReturnType<SessionTaskWindow["prepare"]>>,
    budget: RecallBudget,
    views: SurfaceRow[],
  ): Promise<void> {
    const context = (await budget.run("recall.search", (signal) =>
      this.options.invoke(
        "search",
        {
          ...request,
          limit: Math.min(request.limit, configuredAutoRecallLimit()),
          autoRecall: true,
          autoRecallBudgetMs: budget.searchBudgetMs(),
          tieredDisclosure: true,
          sessionId: binding.sessionId,
          ...(binding.projectDir ? { projectDir: binding.projectDir } : {}),
        },
        signal,
      ),
    )) as MemoryContext;
    await this.traces.note(binding, context).catch(() => undefined);
    views.push(...this.recall.project(compactSearchContext(context)));
  }

  private async pendingBoard(binding: AntigravityBinding) {
    const invoke = this.options.invoke;
    await invoke("taskBoard", {
      action: "registerAgent",
      id: binding.agentId,
      agentName: binding.agentId,
      supportedInterfaces: "antigravity",
    });
    const directory = boardWakeDir(this.options.dataDirectory, binding);
    await mkdir(directory, { recursive: true });
    if (
      !wakeBudgetGate(
        readWakeConfig(this.options.dataDirectory),
        loadWakeState(directory),
        Date.now(),
      )
    ) {
      return null;
    }
    const entries = await this.board.collect(invoke, {
      agentId: binding.agentId,
      agentName: binding.agentId,
      sessionId: binding.sessionId,
    });
    return this.board.prepare({
      invoke,
      entries,
      dataDir: directory,
      agentId: binding.agentId,
      sessionId: binding.sessionId,
      maxCharacters: 4000,
    });
  }

  private async receiptBoard(
    binding: AntigravityBinding,
    entries: readonly WakeCandidate[],
    included: readonly { source: unknown }[],
  ): Promise<void> {
    const ids = new Set(
      included.flatMap(({ source }) => {
        const item = source as { kind?: string; entryId?: string };
        return item.kind === "board" && item.entryId ? [item.entryId] : [];
      }),
    );
    const admitted = entries.filter((entry) => ids.has(entry.id));
    await this.board.record(this.options.invoke, admitted, binding.agentId, binding.sessionId);
    if (!admitted.length) return;
    const directory = boardWakeDir(this.options.dataDirectory, binding);
    const state = loadWakeState(directory);
    state.budgetUsed++;
    state.lastWakeAt = Date.now();
    saveWakeState(state, directory);
  }

  private async observe(
    payload: Record<string, unknown>,
    binding: AntigravityBinding,
  ): Promise<void> {
    const event = normalizeAntigravityToolResult(payload);
    if (!event) return;
    const toolCall = payload.toolCall as { id?: unknown } | undefined;
    const callId = typeof toolCall?.id === "string" ? toolCall.id : undefined;
    const observe = () => this.recordObservation(event, binding);
    if (callId) return this.traces.observeOnce(binding, callId, observe);
    await observe();
  }

  private async recordObservation(
    event: Parameters<CapabilityServices["tool-observation"]["observe"]>[0]["event"],
    binding: AntigravityBinding,
  ): Promise<void> {
    let committed = false;
    await this.observation.observe({
      sessionId: binding.sessionId,
      event,
      invoke: this.options.invoke,
      onCommit: () => {
        committed = true;
      },
    });
    if (committed) await this.store.nudge(binding);
  }
}
