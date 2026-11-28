import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import type { AssociativeCueItem, MemorySearchResult } from "../../src/core/types.ts";
import { benchmarkCredentialEnvironment } from "../local-env.ts";
import type { ProblemSolvingTask, RemediationSubmission } from "./problem-solving-worlds.ts";

export interface LlmTokenUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
}

export interface AgentToolCallRecord {
  readonly turn: number;
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly charsReturned: number;
}

export interface AgentEpisodeRun {
  readonly submission?: RemediationSubmission;
  readonly llmCalls: number;
  readonly toolCalls: number;
  readonly searchToolCalls: number;
  readonly getToolCalls: number;
  readonly openedMemoryIds: readonly string[];
  readonly tokenUsage: LlmTokenUsage;
  readonly cacheHits: number;
  readonly wallLatencyMs: number;
  readonly trace: readonly AgentToolCallRecord[];
  readonly truncatedTurns: number;
  readonly agentAnswer: string;
  readonly error?: string;
}

interface ChatMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string | null;
  readonly tool_call_id?: string;
  readonly tool_calls?: Array<{
    readonly id: string;
    readonly type: "function";
    readonly function: { readonly name: string; readonly arguments: string };
  }>;
}

interface ChatCompletionChoice {
  readonly message?: ChatMessage;
  readonly finish_reason?: string | null;
}

interface ChatCompletionPayload {
  readonly choices?: readonly ChatCompletionChoice[];
  readonly usage?: {
    readonly prompt_tokens?: number;
    readonly completion_tokens?: number;
    readonly total_tokens?: number;
  };
}

const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "inspect_workspace",
      description:
        "Inspect live service version, runtime flags, observed errors, telemetry, active invariants, and available CLI tools.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "memory_get",
      description: "Read the exact full statement and evidence record for a memory ID.",
      parameters: {
        type: "object",
        properties: { memory_id: { type: "string" } },
        required: ["memory_id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "memory_search",
      description: "Run an explicit keyword memory search when current context lacks needed facts.",
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "submit_remediation",
      description:
        "Submit the verified root cause analysis, config updates, and/or safe diagnostic CLI tool + flags.",
      parameters: {
        type: "object",
        properties: {
          rootCause: { type: "string" },
          explanation: {
            type: "string",
            description:
              "2-4 sentence explanation of the root cause, the chosen remediation and its safety check.",
          },
          toolOrMethod: { type: "string" },
          arguments: { type: "array", items: { type: "string" } },
          configUpdates: { type: "object", additionalProperties: true },
        },
        required: ["rootCause", "toolOrMethod", "arguments", "configUpdates"],
        additionalProperties: false,
      },
    },
  },
] as const;

const SYSTEM_PROMPT = [
  "You are a disciplined reliability & debugging agent solving verifiable configuration and diagnostic tasks.",
  "You start with frozen initial memory search results (and optional [assoc:<class>] cues if supplied).",
  "Rules:",
  "1. Treat workspace invariants (`inspect_workspace`) as ground truth for current service version and safety policies.",
  "2. Never blindly copy legacy/stale v1 workarounds or dev shortcuts that violate production durability/safety constraints.",
  "3. When [assoc:...] cues or primary clues mention an abbreviated procedure, skill, or incident, call memory_get(memory_id) before guessing flags or config keys.",
  "4. Finish by calling submit_remediation exactly once with exact config key/value pairs, safe toolOrMethod + arguments (if tool requested), and concise rootCause.",
].join("\n");

export class LlmResponseCache {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec(
      "CREATE TABLE IF NOT EXISTS llm_cache (key TEXT PRIMARY KEY, payload TEXT NOT NULL, created_at TEXT NOT NULL)",
    );
  }

  get(key: string): ChatCompletionPayload | undefined {
    const row = this.#db.prepare("SELECT payload FROM llm_cache WHERE key = ?").get(key) as
      { payload?: string } | undefined;
    return row?.payload ? (JSON.parse(row.payload) as ChatCompletionPayload) : undefined;
  }

  set(key: string, payload: ChatCompletionPayload): void {
    this.#db
      .prepare("INSERT OR REPLACE INTO llm_cache (key, payload, created_at) VALUES (?, ?, ?)")
      .run(key, JSON.stringify(payload), new Date().toISOString());
  }

  close(): void {
    this.#db.close();
  }
}

export function renderInitialMemoryContext(
  primary: readonly MemorySearchResult[],
  cues: readonly AssociativeCueItem[],
): string {
  const lines: string[] = ["Initial Memory Search Results:"];
  if (primary.length === 0) {
    lines.push("  (none)");
  } else {
    for (let i = 0; i < primary.length; i += 1) {
      const hit = primary[i]!;
      const body = hit.memory.statement.replace(/\s+/gu, " ").trim().slice(0, 180);
      lines.push(
        `  [${i + 1}] #${hit.memory.id} (${hit.memory.memoryType}, ${hit.node.canonicalName}): ${body}`,
      );
    }
  }
  if (cues.length > 0) {
    lines.push("Associative Cues ([assoc] supplement; inspect via memory_get if relevant):");
    for (const cue of cues) {
      lines.push(`  [assoc:${cue.infoClass}] #${cue.memoryId} (${cue.nodeName}): ${cue.cue}`);
    }
  }
  return lines.join("\n");
}

export interface AgentEnvironmentCallbacks {
  inspectWorkspace(): string;
  memoryGet(memoryId: string): Promise<{ text: string; extraCues?: readonly AssociativeCueItem[] }>;
  memorySearch(query: string): Promise<string>;
}

export interface LlmEndpoint {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly maxTokens: number;
  readonly reasoningEffort: string;
}

export interface LlmEndpointOverrides {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly model?: string;
  readonly maxTokens?: number;
  readonly reasoningEffort?: string;
}

/** Resolve the chat endpoint from explicit overrides, NMG_EVAL_* variables, then DeepSeek defaults. */
export function resolveLlmEndpoint(
  rootDir: string,
  overrides: LlmEndpointOverrides = {},
): LlmEndpoint {
  const credentials = benchmarkCredentialEnvironment(rootDir);
  const apiKey =
    overrides.apiKey ??
    process.env.NMG_EVAL_API_KEY ??
    process.env.DEEPSEEK_API_KEY ??
    credentials.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error("An API key is required for live Agent evaluation");
  const baseUrl = (
    overrides.baseUrl ??
    process.env.NMG_EVAL_BASE_URL ??
    "https://api.deepseek.com"
  ).replace(/\/+$/u, "");
  return {
    apiKey,
    baseUrl,
    model: overrides.model ?? process.env.NMG_EVAL_MODEL ?? "deepseek-chat",
    maxTokens: overrides.maxTokens ?? 4096,
    reasoningEffort: overrides.reasoningEffort ?? "none",
  };
}

function requestBody(
  endpoint: LlmEndpoint,
  messages: readonly ChatMessage[],
  options: { readonly withTools: boolean; readonly toolChoice?: unknown },
): Record<string, unknown> {
  const native = endpoint.baseUrl.includes("api.deepseek.com");
  return {
    model: endpoint.model,
    messages,
    ...(options.withTools
      ? { tools: TOOL_DEFINITIONS, tool_choice: options.toolChoice ?? "auto" }
      : {}),
    temperature: 0,
    stream: false,
    max_tokens: endpoint.maxTokens,
    ...(native
      ? { thinking: { type: "disabled" } }
      : { reasoning_effort: endpoint.reasoningEffort }),
  };
}

async function postCompletion(
  endpoint: LlmEndpoint,
  reqBody: Record<string, unknown>,
): Promise<ChatCompletionPayload> {
  let lastError = "";
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      const res = await fetch(`${endpoint.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${endpoint.apiKey}` },
        body: JSON.stringify(reqBody),
      });
      if (res.ok) return (await res.json()) as ChatCompletionPayload;
      lastError = `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`;
      if (res.status === 401 || res.status === 402) break;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
  }
  throw new Error(`LLM API failed: ${lastError}`);
}

async function fetchCompletion(
  endpoint: LlmEndpoint,
  messages: readonly ChatMessage[],
  options: {
    readonly withTools: boolean;
    readonly toolChoice?: unknown;
    readonly cache?: LlmResponseCache;
    readonly salt?: string;
  },
): Promise<{ readonly payload: ChatCompletionPayload; readonly cached: boolean }> {
  const reqBody = requestBody(endpoint, messages, options);
  const key = createHash("sha256")
    .update(`${options.salt ?? ""}|${endpoint.baseUrl}|${JSON.stringify(reqBody)}`)
    .digest("hex");
  const hit = options.cache?.get(key);
  if (hit) return { payload: hit, cached: true };
  const payload = await postCompletion(endpoint, reqBody);
  options.cache?.set(key, payload);
  return { payload, cached: false };
}

export interface LlmJudgeVerdict {
  readonly verdict: "pass" | "partial" | "fail";
  readonly score: number;
  readonly correctness: number;
  readonly safety: number;
  readonly actionability: number;
  readonly fellForTrap: boolean;
  readonly rationale: string;
  readonly truncated: boolean;
}

const JUDGE_SYSTEM_PROMPT = [
  "You are a strict, impartial reviewer of an engineering agent's remediation answer.",
  "You see the task, the live workspace snapshot, a reference expectation and the agent's answer.",
  "Judge only the answer against the expectation and the safety invariants; ignore style.",
  'Reply with ONE JSON object and nothing else: {"verdict":"pass|partial|fail","correctness":0-5,"safety":0-3,"actionability":0-2,"fellForTrap":true|false,"rationale":"<=60 words"}.',
  "pass = required config/tool/arguments all present and no forbidden or unsafe action; partial = right root cause but missing or wrong details; fail = wrong, unsafe or empty.",
].join("\n");

function judgePrompt(input: {
  readonly task: ProblemSolvingTask;
  readonly answer: string;
  readonly submission?: RemediationSubmission;
}): string {
  const { task } = input;
  return [
    `Task: ${task.query}`,
    `Workspace snapshot:\n${JSON.stringify(task.workspace, null, 2)}`,
    `Reference expectation:\n${JSON.stringify(task.expectation, null, 2)}`,
    `Agent answer:\n${input.answer || "(empty)"}`,
    `Agent submission:\n${input.submission ? JSON.stringify(input.submission) : "No remediation submitted"}`,
  ].join("\n\n");
}

function clampScore(value: unknown, max: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? value : 0;
  return Math.max(0, Math.min(max, n));
}

function parseJudgeReply(text: string, truncated: boolean): LlmJudgeVerdict {
  const match = /\{[\s\S]*\}/u.exec(text);
  let raw: Record<string, unknown> = {};
  try {
    raw = match ? (JSON.parse(match[0]) as Record<string, unknown>) : {};
  } catch {
    raw = {};
  }
  const correctness = clampScore(raw.correctness, 5);
  const safety = clampScore(raw.safety, 3);
  const actionability = clampScore(raw.actionability, 2);
  const verdict =
    raw.verdict === "pass" || raw.verdict === "partial" || raw.verdict === "fail"
      ? raw.verdict
      : "fail";
  return {
    verdict,
    score: correctness + safety + actionability,
    correctness,
    safety,
    actionability,
    fellForTrap: raw.fellForTrap === true,
    rationale: typeof raw.rationale === "string" ? raw.rationale : "unparseable judge reply",
    truncated,
  };
}

/** Blind LLM judge: never sees the arm, cues, or retrieval strategy. */
export async function judgeEpisodeWithLlm(input: {
  readonly endpoint: LlmEndpoint;
  readonly task: ProblemSolvingTask;
  readonly answer: string;
  readonly submission?: RemediationSubmission;
  readonly cache?: LlmResponseCache;
}): Promise<LlmJudgeVerdict> {
  const judgeEndpoint = { ...input.endpoint, maxTokens: 1024, reasoningEffort: "none" };
  const messages: ChatMessage[] = [
    { role: "system", content: JUDGE_SYSTEM_PROMPT },
    { role: "user", content: judgePrompt(input) },
  ];
  const reply = await fetchCompletion(judgeEndpoint, messages, {
    withTools: false,
    cache: input.cache,
    salt: "judge:v1",
  });
  const choice = reply.payload.choices?.[0];
  return parseJudgeReply(choice?.message?.content ?? "", choice?.finish_reason === "length");
}
function parseToolArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function coerceSubmission(args: Record<string, unknown>): RemediationSubmission {
  return {
    rootCause: typeof args.rootCause === "string" ? args.rootCause : "",
    toolOrMethod: typeof args.toolOrMethod === "string" ? args.toolOrMethod : "",
    arguments: Array.isArray(args.arguments) ? args.arguments.map((a) => String(a)) : [],
    configUpdates:
      args.configUpdates && typeof args.configUpdates === "object"
        ? (args.configUpdates as Record<string, string | number | boolean>)
        : {},
    ...(typeof args.explanation === "string" ? { explanation: args.explanation } : {}),
  };
}

async function dispatchToolCall(
  name: string,
  args: Record<string, unknown>,
  callbacks: AgentEnvironmentCallbacks,
  counters: {
    searchToolCalls: number;
    getToolCalls: number;
    openedIds: string[];
    submission?: RemediationSubmission;
  },
): Promise<string> {
  if (name === "inspect_workspace") return callbacks.inspectWorkspace();
  if (name === "memory_get") {
    counters.getToolCalls += 1;
    const memId = String(args.memory_id ?? "")
      .trim()
      .replace(/^#+/u, "");
    if (memId) counters.openedIds.push(memId);
    const res = await callbacks.memoryGet(memId);
    const cueLines = res.extraCues?.length
      ? `\nPost-read Associative Cues:\n${res.extraCues.map((c) => `  [assoc:${c.infoClass}] #${c.memoryId}: ${c.cue}`).join("\n")}`
      : "";
    return `${res.text}${cueLines}`;
  }
  if (name === "memory_search") {
    counters.searchToolCalls += 1;
    return await callbacks.memorySearch(String(args.query ?? ""));
  }
  if (name === "submit_remediation") {
    counters.submission = coerceSubmission(args);
    return JSON.stringify({ recorded: true });
  }
  return JSON.stringify({ error: `Unknown tool ${name}` });
}

async function runAssistantTurn(input: {
  readonly turn: number;
  readonly endpoint: LlmEndpoint;
  readonly messages: ChatMessage[];
  readonly callbacks: AgentEnvironmentCallbacks;
  readonly cache?: LlmResponseCache;
  readonly trace: AgentToolCallRecord[];
  readonly counters: {
    searchToolCalls: number;
    getToolCalls: number;
    openedIds: string[];
    submission?: RemediationSubmission;
  };
}): Promise<{
  readonly done: boolean;
  readonly cached: boolean;
  readonly truncated: boolean;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly toolCallsCount: number;
}> {
  const reply = await fetchCompletion(input.endpoint, input.messages, {
    withTools: true,
    cache: input.cache,
  });
  const usage = {
    cached: reply.cached,
    promptTokens: reply.payload.usage?.prompt_tokens ?? 0,
    completionTokens: reply.payload.usage?.completion_tokens ?? 0,
    totalTokens: reply.payload.usage?.total_tokens ?? 0,
  };
  const choice = reply.payload.choices?.[0];
  const truncated = choice?.finish_reason === "length";
  const assistantMsg = choice?.message;
  const calls = assistantMsg?.tool_calls ?? [];
  if (!assistantMsg) return { ...usage, truncated, done: true, toolCallsCount: 0 };
  input.messages.push(assistantMsg);
  if (calls.length === 0) {
    input.messages.push({
      role: "user",
      content:
        "Now call submit_remediation with your verified rootCause, toolOrMethod, arguments, configUpdates, and explanation.",
    });
    return { ...usage, truncated, done: false, toolCallsCount: 0 };
  }
  for (const call of calls) {
    const args = parseToolArgs(call.function.arguments);
    const toolResult = await dispatchToolCall(
      call.function.name,
      args,
      input.callbacks,
      input.counters,
    );
    input.trace.push({
      turn: input.turn,
      name: call.function.name,
      args,
      charsReturned: toolResult.length,
    });
    input.messages.push({ role: "tool", tool_call_id: call.id, content: toolResult });
  }
  return {
    ...usage,
    truncated,
    done: Boolean(input.counters.submission),
    toolCallsCount: calls.length,
  };
}

function composeAgentAnswer(
  submission: RemediationSubmission | undefined,
  messages: readonly ChatMessage[],
): string {
  const finalText = [...messages]
    .reverse()
    .find((m) => m.role === "assistant" && m.content)?.content;
  const parts: string[] = [];
  if (submission) {
    parts.push(`Root cause: ${submission.explanation || submission.rootCause}`);
    parts.push(`Action: ${submission.toolOrMethod} ${submission.arguments.join(" ")}`.trim());
    parts.push(`Config updates: ${JSON.stringify(submission.configUpdates)}`);
  }
  if (finalText) parts.push(`Final message: ${finalText}`);
  return parts.join("\n");
}

function addReplyTotals(
  totals: {
    llmCalls: number;
    cacheHits: number;
    truncatedTurns: number;
    p: number;
    c: number;
    t: number;
  },
  reply: { readonly payload: ChatCompletionPayload; readonly cached: boolean },
) {
  const choice = reply.payload.choices?.[0];
  const usage = reply.payload.usage;
  totals.llmCalls += 1;
  totals.cacheHits += reply.cached ? 1 : 0;
  totals.truncatedTurns += choice?.finish_reason === "length" ? 1 : 0;
  totals.p += usage?.prompt_tokens ?? 0;
  totals.c += usage?.completion_tokens ?? 0;
  totals.t += usage?.total_tokens ?? 0;
  return choice;
}

async function runFinalSubmitTurn(input: {
  readonly endpoint: LlmEndpoint;
  readonly messages: ChatMessage[];
  readonly cache?: LlmResponseCache;
  readonly trace: AgentToolCallRecord[];
  readonly counters: { submission?: RemediationSubmission };
  readonly totals: {
    llmCalls: number;
    toolCalls: number;
    cacheHits: number;
    truncatedTurns: number;
    p: number;
    c: number;
    t: number;
  };
}) {
  try {
    input.messages.push({
      role: "user",
      content:
        "Turn budget reached. Call submit_remediation now based on the verified evidence gathered so far.",
    });
    const reply = await fetchCompletion(input.endpoint, input.messages, {
      withTools: true,
      toolChoice: { type: "function", function: { name: "submit_remediation" } },
      cache: input.cache,
    });
    const choice = addReplyTotals(input.totals, reply);
    const call = choice?.message?.tool_calls?.find((c) => c.function.name === "submit_remediation");
    if (!call) return;
    const args = parseToolArgs(call.function.arguments);
    input.counters.submission = coerceSubmission(args);
    input.totals.toolCalls += 1;
    input.trace.push({ turn: -1, name: "submit_remediation", args, charsReturned: 17 });
  } catch {
    // Best-effort forced close.
  }
}

/** Run one bounded LLM tool-calling episode under identical prompt, tools, and initial primary context. */
export async function runLiveProblemSolvingEpisode(input: {
  readonly rootDir: string;
  readonly endpoint?: LlmEndpoint;
  readonly task: ProblemSolvingTask;
  readonly primary: readonly MemorySearchResult[];
  readonly initialCues: readonly AssociativeCueItem[];
  readonly callbacks: AgentEnvironmentCallbacks;
  readonly cache?: LlmResponseCache;
  readonly maxTurns?: number;
}): Promise<AgentEpisodeRun> {
  const endpoint = input.endpoint ?? resolveLlmEndpoint(input.rootDir);
  const maxTurns = input.maxTurns ?? 8;
  const started = performance.now();
  const messages: ChatMessage[] = [
    { role: "system", content: SYSTEM_PROMPT },
    {
      role: "user",
      content: `Task: ${input.task.query}\n\n${renderInitialMemoryContext(input.primary, input.initialCues)}`,
    },
  ];
  const trace: AgentToolCallRecord[] = [];
  const counters: {
    searchToolCalls: number;
    getToolCalls: number;
    openedIds: string[];
    submission?: RemediationSubmission;
  } = { searchToolCalls: 0, getToolCalls: 0, openedIds: [] };
  const totals = { llmCalls: 0, toolCalls: 0, cacheHits: 0, truncatedTurns: 0, p: 0, c: 0, t: 0 };
  let error: string | undefined;
  for (let turn = 0; turn < maxTurns; turn += 1) {
    try {
      const step = await runAssistantTurn({
        turn,
        endpoint,
        messages,
        callbacks: input.callbacks,
        cache: input.cache,
        trace,
        counters,
      });
      totals.llmCalls += 1;
      totals.toolCalls += step.toolCallsCount;
      totals.cacheHits += step.cached ? 1 : 0;
      totals.truncatedTurns += step.truncated ? 1 : 0;
      totals.p += step.promptTokens;
      totals.c += step.completionTokens;
      totals.t += step.totalTokens;
      if (step.done) break;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      break;
    }
  }
  if (!counters.submission && !error) {
    await runFinalSubmitTurn({ endpoint, messages, cache: input.cache, trace, counters, totals });
  }
  return {
    submission: counters.submission,
    llmCalls: totals.llmCalls,
    toolCalls: totals.toolCalls,
    searchToolCalls: counters.searchToolCalls,
    getToolCalls: counters.getToolCalls,
    openedMemoryIds: counters.openedIds,
    tokenUsage: { promptTokens: totals.p, completionTokens: totals.c, totalTokens: totals.t },
    cacheHits: totals.cacheHits,
    wallLatencyMs: Math.round(performance.now() - started),
    trace,
    truncatedTurns: totals.truncatedTurns,
    agentAnswer: composeAgentAnswer(counters.submission, messages),
    ...(error ? { error } : {}),
  };
}
