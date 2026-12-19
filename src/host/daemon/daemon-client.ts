import { spawn } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { resolveNmgDataDir } from "../../cli/data-path.ts";
import { captureWorkingStateInvocation } from "../../surface/lab-capabilities.ts";
import { captureStateInvocation, stateRequiresBoardEvents } from "../../surface/state.ts";
import { httpCall, type HttpCallOptions } from "./http-client.ts";
import {
  isProcessAlive,
  readServerState,
  serverStatePath,
  waitForReload,
  type ServerState,
} from "./lifecycle.ts";
import {
  NMG_OPTIONAL_METHOD_CAPABILITIES,
  requiresEventTimeReference,
  NMG_PROTOCOL_VERSION,
  type NmgCapability,
  type NmgHelloResult,
  type NmgMethod,
} from "./protocol.ts";

const DEFAULT_DAEMON_LIMIT = 32;
const DAEMON_COUNT_MEMO_MS = 1_000;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "coverage", ".nmg", "build"]);
const SERVER_STATE_SUFFIX = ".server.json";

export interface DaemonConnection {
  state: ServerState;
  startedByCaller: boolean;
  /** Capabilities advertised by this exact daemon connection. */
  capabilities: ReadonlySet<string>;
  /** Methods advertised by this daemon. Absent only for an earlier same-epoch daemon. */
  methods?: ReadonlySet<string>;
  searchParameters?: readonly string[];
  /** Discovery/cache identity only; a mismatch never implies incompatibility. */
  catalogFingerprint?: string;
  /** 数据库路径，供连接失败重连时重新拉起同库 daemon。 */
  databasePath: string;
}

/** What is wrong with the paths the daemon is spawned from, or `null` when both exist.
 *
 *  The daemon runs through the tracked `bin/nmg.mjs`, which imports the built CLI. A
 *  checkout that has not been built has no `dist/`, and the child then exits before it
 *  can answer `hello`. Its startup error is not reachable — the daemon is detached and
 *  spawned with `stdio: "ignore"` so that it outlives this process — so without this
 *  check the only symptom is `waitForState` timing out, which reads like a daemon fault
 *  rather than a missing build. Both paths are passed in so this is testable. */
export function daemonBuildProblem(entrypoint: string, builtCli: string): string | null {
  if (!existsSync(entrypoint)) return `the daemon entrypoint is missing: ${entrypoint}`;
  if (!existsSync(builtCli)) {
    return (
      `the daemon CLI is not built: ${builtCli} does not exist.\n` +
      "  A fresh worktree has no dist/: run `npm run build` before starting a daemon from source."
    );
  }
  return null;
}

// Keep the nursery bounded across bursts of short-lived search objects.
// Auto-start and reload forward heap settings only, never parent scripts or debugger flags.
const heapOption =
  /^--(?:min[-_]semi[-_]space|max[-_](?:semi[-_]space|old[-_]space|heap))[-_]size(?:[-_]percentage)?(?:=|$)/;

export function daemonLaunchArgs(
  entrypoint: string,
  databasePath: string,
  {
    execArgv = process.execArgv,
    nodeOptions = process.env.NODE_OPTIONS ?? "",
    inheritAll = false,
  }: { execArgv?: readonly string[]; nodeOptions?: string; inheritAll?: boolean } = {},
): string[] {
  const heapArgs = execArgv.filter(
    (arg, i) =>
      heapOption.test(arg) ||
      (i > 0 &&
        /^\d+$/.test(arg) &&
        !execArgv[i - 1]!.includes("=") &&
        heapOption.test(execArgv[i - 1]!)),
  );
  const flags = inheritAll ? [...execArgv] : heapArgs;
  if (!heapArgs.length && !nodeOptions.split(/[\s"]+/).some((arg) => heapOption.test(arg))) {
    flags.push("--max-semi-space-size=8");
  }
  return [...flags, entrypoint, "daemon", "run", "--db", databasePath];
}

export async function connectDaemon(databasePath: string): Promise<DaemonConnection> {
  await waitForReload(databasePath);
  const statePath = serverStatePath(databasePath);
  const existing = readyState(statePath);
  if (existing) {
    try {
      const hello = parseDaemonHello(await httpCall(existing, "hello"));
      return {
        startedByCaller: false,
        state: existing,
        databasePath,
        capabilities: new Set(hello.capabilities),
        methods: hello.methods ? new Set(hello.methods) : undefined,
        searchParameters: hello.searchParameters,
        catalogFingerprint: hello.catalogFingerprint,
      };
    } catch (error) {
      if (error instanceof NmgDaemonCompatibilityError) throw error;
      if (await endpointReplacedDuringConnect(databasePath, existing))
        return connectDaemon(databasePath);
      // The OS may have reused a stale descriptor's PID for an unrelated
      // process. Only an authenticated endpoint proves daemon identity.
      rmSync(statePath, { force: true });
    }
  }

  await waitForReload(databasePath);
  await warnIfDaemonLimitExceeded();

  const entrypoint = resolve(import.meta.dirname, "../../../bin/nmg.mjs");
  const builtCli = resolve(import.meta.dirname, "../../../dist/cli/main.js");
  const buildProblem = daemonBuildProblem(entrypoint, builtCli);
  if (buildProblem) throw new Error(`NMG daemon cannot start: ${buildProblem}`);
  const child = spawn(process.execPath, daemonLaunchArgs(entrypoint, databasePath), {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();

  const state = await waitForState(statePath);
  const hello = parseDaemonHello(await httpCall(state, "hello"));
  return {
    startedByCaller: true,
    state,
    databasePath,
    capabilities: new Set(hello.capabilities),
    methods: hello.methods ? new Set(hello.methods) : undefined,
    searchParameters: hello.searchParameters,
    catalogFingerprint: hello.catalogFingerprint,
  };
}

export class NmgDaemonCompatibilityError extends Error {
  constructor(actualProtocol: unknown) {
    super(
      `NMG daemon protocol ${String(actualProtocol ?? "unknown")} is incompatible with client ` +
        `${NMG_PROTOCOL_VERSION}; run \`nmg daemon restart\` when active agents can reconnect`,
    );
    this.name = "NmgDaemonCompatibilityError";
  }
}

export class NmgDaemonHandshakeError extends Error {
  constructor(message: string) {
    super(`invalid NMG daemon hello: ${message}`);
    this.name = "NmgDaemonHandshakeError";
  }
}

export function assertDaemonProtocol(hello: Pick<NmgHelloResult, "protocol">): void {
  if (hello.protocol !== NMG_PROTOCOL_VERSION) {
    throw new NmgDaemonCompatibilityError(hello.protocol);
  }
}

export function parseDaemonHello(value: unknown): NmgHelloResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new NmgDaemonHandshakeError("result must be an object");
  }
  const hello = value as Record<string, unknown>;
  assertDaemonProtocol({
    protocol: typeof hello.protocol === "string" ? hello.protocol : "",
  });
  if (hello.service !== "node-memory-graph")
    throw new NmgDaemonHandshakeError("service identity is not node-memory-graph");
  if (typeof hello.version !== "string")
    throw new NmgDaemonHandshakeError("version must be a string");
  if (!stringArray(hello.capabilities))
    throw new NmgDaemonHandshakeError("capabilities must be a string array");
  if (hello.methods !== undefined && !stringArray(hello.methods))
    throw new NmgDaemonHandshakeError("methods must be a string array when present");
  if (hello.searchParameters !== undefined && !stringArray(hello.searchParameters))
    throw new NmgDaemonHandshakeError("searchParameters must be a string array when present");
  if (
    hello.catalogFingerprint !== undefined &&
    (typeof hello.catalogFingerprint !== "string" ||
      !/^sha256:[0-9a-f]{64}$/u.test(hello.catalogFingerprint))
  )
    throw new NmgDaemonHandshakeError("catalogFingerprint must be a sha256 digest when present");
  return hello as unknown as NmgHelloResult;
}

export class NmgDaemonCapabilityError extends Error {
  constructor(method: NmgMethod, capability: NmgCapability) {
    super(
      `NMG daemon does not advertise capability ${capability} required by ${method}; ` +
        "upgrade or enable that feature before calling it",
    );
    this.name = "NmgDaemonCapabilityError";
  }
}

export class NmgDaemonMethodError extends Error {
  constructor(method: NmgMethod) {
    super(`NMG daemon does not advertise method ${method}; upgrade or enable it before calling`);
    this.name = "NmgDaemonMethodError";
  }
}

export function assertDaemonCapability(
  capabilities: ReadonlySet<string>,
  method: NmgMethod,
  methods?: ReadonlySet<string>,
): void {
  if (methods && !methods.has(method)) throw new NmgDaemonMethodError(method);
  const required =
    NMG_OPTIONAL_METHOD_CAPABILITIES[method as keyof typeof NMG_OPTIONAL_METHOD_CAPABILITIES];
  if (required && !capabilities.has(required)) {
    throw new NmgDaemonCapabilityError(method, required);
  }
}

/** Use for optional parameters or behavior that share an existing RPC method. */
export function daemonSupportsCapability(
  connection: Pick<DaemonConnection, "capabilities">,
  capability: string,
): boolean {
  return connection.capabilities.has(capability);
}

export async function shutdownOwnedDaemon(connection: DaemonConnection): Promise<void> {
  if (!connection.startedByCaller || !isProcessAlive(connection.state.pid)) return;
  try {
    await httpCall(connection.state, "shutdown");
  } catch {
    // The daemon may already be gone.
  }
  try {
    await waitForProcessExit(connection.state.pid);
  } catch {
    // Graceful shutdown can stall on Windows (keep-alive socket teardown or
    // SQLite handle release). Force-exit the survivor so an owned daemon
    // never lingers after its client is done.
    try {
      process.kill(connection.state.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
    await waitForProcessExit(connection.state.pid);
  }
}

/**
 * 调用 daemon；连接级失败（fetch 网络层的 TypeError，如 daemon 空闲超时
 * 退出后的 ECONNREFUSED）时自动重连一次并重试。HTTP 层 4xx/5xx 与协议
 * 错误是普通 Error，不重试；owner 换代后只自动重试读取，写入结果不确定时显式拒绝重放。
 */
function requiresBoardEvents(method: NmgMethod, params: Record<string, unknown>): boolean {
  return method === "state"
    ? stateRequiresBoardEvents(params)
    : method === "taskBoard" && (params.eventId !== undefined || params.notification !== undefined);
}

function assertParameterCapabilities(
  connection: DaemonConnection,
  method: NmgMethod,
  params: Record<string, unknown>,
): void {
  if (
    requiresEventTimeReference(method, params) &&
    !connection.capabilities.has("event-time-reference")
  )
    throw new NmgDaemonCapabilityError(method, "event-time-reference");
  if (requiresBoardEvents(method, params) && !connection.capabilities.has("board-events"))
    throw new NmgDaemonCapabilityError(method, "board-events");
}

export async function invokeDaemon(
  connection: DaemonConnection,
  method: NmgMethod,
  params: Record<string, unknown> = {},
  options: HttpCallOptions = {},
): Promise<unknown> {
  options.signal?.throwIfAborted();
  // Reload awareness at the call boundary: wait out an in-progress handover,
  // adopt a replacement endpoint through one authenticated hello (never spawn,
  // probe or re-dial), and always let an aborted call fail with its deadline.
  await waitForReload(connection.databasePath);
  await adoptReplacedEndpoint(connection, options.signal);
  options.signal?.throwIfAborted();
  assertDaemonCapability(connection.capabilities, method, connection.methods);
  assertParameterCapabilities(connection, method, params);
  const captured =
    method === "lab"
      ? await captureWorkingStateInvocation(params, (sessionId) =>
          invokeDaemon(
            connection,
            "lab",
            {
              action: "status",
              capability: "working_state",
              sessionId,
            },
            options,
          ),
        )
      : method === "state"
        ? await captureStateInvocation(params, (sessionId) =>
            invokeDaemon(
              connection,
              "state",
              {
                action: "read",
                space: "ag",
                operation: "status",
                sessionId,
              },
              options,
            ),
          )
        : params;
  try {
    return await httpCall(connection.state, method, captured, options);
  } catch (error) {
    if (options.signal?.aborted || !(error instanceof TypeError)) throw error;
    // A live owner with a transiently broken endpoint must not cause a second
    // daemon to be spawned for the same database. Let the caller retry after
    // the fault window; reconnect is reserved for an owner that has exited.
    if (isProcessAlive(connection.state.pid)) throw error;
    const reconnected = await connectDaemon(connection.databasePath);
    replaceConnection(connection, reconnected);
    if (!readRetryAllowed(method))
      throw new Error(
        "NMG daemon owner changed; the operation was not replayed because its outcome is unknown",
        { cause: error },
      );
    assertDaemonCapability(connection.capabilities, method, connection.methods);
    return await httpCall(connection.state, method, captured, options);
  }
}

async function endpointReplacedDuringConnect(
  databasePath: string,
  previous: ServerState,
): Promise<boolean> {
  await waitForReload(databasePath);
  const current = readServerState(serverStatePath(databasePath));
  // Replacement needs evidence that a different owner wrote the endpoint
  // (reload handover rewrites the state file). A dead owner with the same
  // stale descriptor is not a replacement; dialing again belongs after the
  // call's fetch-level failure.
  return !!current && (current.pid !== previous.pid || current.token !== previous.token);
}

/** Mid-call handover pickup: exactly one authenticated hello against the
 * current state file - no probes, no recursion and never a spawn, so a call
 * cannot claim ownership of a replacement. An unreachable replacement is left
 * to the fetch-failure path; an incompatible hello is surfaced like hello
 * protocol trouble; and an aborted call fails with its deadline, never with
 * reconnect noise. */
async function adoptReplacedEndpoint(
  connection: DaemonConnection,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (!(await endpointReplacedDuringConnect(connection.databasePath, connection.state))) return;
  signal?.throwIfAborted();
  const candidate = readyState(serverStatePath(connection.databasePath));
  if (!candidate) return;
  try {
    const hello = parseDaemonHello(await httpCall(candidate, "hello", {}, { signal }));
    // An adopted replacement was never spawned by this call: the endpoint
    // belongs to its starter (operator or reload controller), not to us.
    connection.state = candidate;
    connection.startedByCaller = false;
    connection.capabilities = new Set(hello.capabilities);
    connection.methods = hello.methods ? new Set(hello.methods) : undefined;
    connection.searchParameters = hello.searchParameters;
    connection.catalogFingerprint = hello.catalogFingerprint;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof NmgDaemonCompatibilityError) throw error;
  }
}

function replaceConnection(connection: DaemonConnection, next: DaemonConnection): void {
  Object.assign(connection, next);
}

function readRetryAllowed(method: NmgMethod): boolean {
  return [
    "hello",
    "status",
    "search",
    "get",
    "perfAggregates",
    "retentionCandidates",
    "exportMemories",
  ].includes(method);
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

/**
 * 统计当前存活的 NMG daemon 数量：扫描 NMG_DATA_DIR（默认 ~/.nmg）与
 * cwd 下所有 `*.server.json`，按 pid 和 authenticated hello 探活计数。1 秒 memo 摊销扫描成本
 * （评测多进程、每 arm 一次 spawn 场景）。
 */
export async function countRunningDaemons(roots: string[] = daemonScanRoots()): Promise<number> {
  const key = roots.join("|");
  const now = Date.now();
  if (memoizedDaemonCount?.key === key && now - memoizedDaemonCount.at < DAEMON_COUNT_MEMO_MS) {
    return memoizedDaemonCount.count;
  }
  const states = new Map<string, ServerState>();
  const seenPaths = new Set<string>();
  for (const root of roots) {
    if (!root) continue;
    collectDaemonStates(root, seenPaths, states);
  }
  const alive = await Promise.all([...states.values()].map(authenticatedDaemonAlive));
  const count = alive.filter(Boolean).length;
  memoizedDaemonCount = { key, at: now, count };
  return count;
}

function daemonScanRoots(): string[] {
  return [resolveNmgDataDir()];
}

function collectDaemonStates(
  directory: string,
  seenPaths: Set<string>,
  states: Map<string, ServerState>,
): void {
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return; // 目录不存在或不可读
  }
  for (const entry of entries) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      collectDaemonStates(full, seenPaths, states);
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(SERVER_STATE_SUFFIX)) continue;
    const path = resolve(full);
    if (seenPaths.has(path)) continue;
    seenPaths.add(path);
    const state = readServerState(full);
    if (
      state?.transport === "http" &&
      state.host &&
      state.port &&
      state.token &&
      isProcessAlive(state.pid)
    ) {
      states.set(`${state.host}:${state.port}:${state.token}`, state);
    }
  }
}

/** 拉起新 daemon 前检查数量上限；越限向 stderr 警告一次（每进程），不阻断。 */
async function warnIfDaemonLimitExceeded(): Promise<void> {
  const limit = daemonLimit();
  if (limit <= 0 || daemonLimitWarningIssued) return;
  const count = await countRunningDaemons();
  if (count <= limit) return;
  daemonLimitWarningIssued = true;
  process.stderr.write(
    `NMG: warning: ${count} NMG daemons running (limit ${limit}); ` +
      "raise NMG_DAEMON_LIMIT or stop stale daemons (`nmg daemon stop --data-dir <dir>`)\n",
  );
}

async function authenticatedDaemonAlive(state: ServerState): Promise<boolean> {
  return await new Promise<boolean>((resolveAlive) => {
    const timeout = setTimeout(() => resolveAlive(false), 250);
    void httpCall(state, "hello").then(
      () => {
        clearTimeout(timeout);
        resolveAlive(true);
      },
      () => {
        clearTimeout(timeout);
        resolveAlive(false);
      },
    );
  });
}

function daemonLimit(): number {
  return integerEnvironment("NMG_DAEMON_LIMIT", DEFAULT_DAEMON_LIMIT);
}

function integerEnvironment(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isNaN(parsed) ? fallback : parsed;
}

let memoizedDaemonCount: { key: string; at: number; count: number } | undefined;
let daemonLimitWarningIssued = false;
const DAEMON_READY_POLL_MS = 25;
// Env-tunable: hosted CI Windows runners start node cold (Defender scan, cold
// pnpm/node cache) and can exceed the 10s default before the daemon answers.
export const DAEMON_READY_TIMEOUT_MS = integerEnvironment("NMG_DAEMON_READY_TIMEOUT_MS", 10_000);

function readyState(statePath: string): ServerState | undefined {
  const state = readServerState(statePath);
  return state?.transport === "http" && state.port && state.token && isProcessAlive(state.pid)
    ? state
    : undefined;
}

async function waitForState(statePath: string): Promise<ServerState> {
  const attempts = Math.ceil(DAEMON_READY_TIMEOUT_MS / DAEMON_READY_POLL_MS);
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const state = readyState(statePath);
    if (state) return state;
    await new Promise((resolveWait) => setTimeout(resolveWait, DAEMON_READY_POLL_MS));
  }
  throw new Error(`NMG daemon did not become ready within ${DAEMON_READY_TIMEOUT_MS}ms`);
}

async function waitForProcessExit(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 100 && isProcessAlive(pid); attempt += 1) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
  if (isProcessAlive(pid)) throw new Error(`NMG daemon pid ${pid} did not stop`);
}
