import { spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";

import {
  type NmgGetParams,
  type NmgDeleteMemoryParams,
  type NmgMergeNodesParams,
  type NmgMethod,
  type NmgPerfParams,
  type NmgRememberParams,
  type NmgRetentionCandidatesParams,
  type NmgSearchParams,
  type NmgSetStorageStateParams,
  type NmgSplitNodeParams,
  type NmgSyncStgParams,
  type NmgHelloResult,
  NMG_PROTOCOL_VERSION,
} from "../host/daemon/protocol.ts";
import {
  assertSpecOptions,
  cliCommandGroup,
  cliCommandUsage,
  cliUsage,
  firstOption,
  optionalResolvedPath,
  rejectPositionals,
  CLI_KNOWN_FLAGS,
  CLI_KNOWN_OPTIONS,
  type OptionValues,
} from "./commands.ts";
import { httpCall } from "../host/daemon/http-client.ts";
import { serveHttp } from "../host/daemon/http-server.ts";
import {
  acquireServerLease,
  isProcessAlive,
  readServerState,
  serverStatePath,
  stopServer,
  waitForReload,
} from "../host/daemon/lifecycle.ts";
import { reloadDaemon } from "../host/daemon/daemon-reload.ts";
import { NmgService } from "../host/daemon/service.ts";
import { openLocalMemory } from "../host/http/local-memory-migration.ts";
import { activatedLocalMemory, LOCAL_MEMORY_NAMESPACE } from "../backends/sqlite/sqlite-backend.ts";
import { stgStorePath } from "../engine/stg-projection.ts";
import { histogramQuantile } from "../host/ops/perf.ts";
import type { MemoryContext } from "../engine/types.ts";
import { renderSearchHeaders } from "../surface/search-tool.ts";
import { renderEvidenceSurface, renderUserProfile } from "../surface/renderers/index.ts";
import { compactSearchContext } from "../surface/search-projection.ts";
import { captureStateInvocation, renderStateOutput } from "../surface/state.ts";
import { captureWorkingStateInvocation, renderLabOutput } from "../surface/lab-capabilities.ts";
import {
  assertDaemonCapability,
  assertDaemonProtocol,
  DAEMON_READY_TIMEOUT_MS,
  parseDaemonHello,
} from "../host/daemon/daemon-client.ts";

// The CLI surface (synopsis, option details, known options/flags) is
// assembled from the command registry in commands.ts; only the daemon
// synopsis line is local because daemon commands are not RPC methods.
const USAGE = cliUsage([
  "nmg daemon start|restart|reload|status|stop [--data-dir DIR | --db FILE] [--json]",
  "nmg daemon migrate [--data-dir DIR | --db FILE] [--project-dir DIR]... [--json]",
]);

export async function runCli(
  argv: readonly string[],
  io: {
    stdout: Pick<NodeJS.WriteStream, "write">;
    stderr: Pick<NodeJS.WriteStream, "write">;
  } = { stdout: process.stdout, stderr: process.stderr },
): Promise<number> {
  let parsed: ParsedArguments;
  try {
    parsed = parseArguments(argv);
  } catch (error) {
    io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 2;
  }
  if (parsed.command === "help") {
    if (parsed.helpTopic) {
      io.stdout.write(cliCommandUsage(parsed.helpTopic) ?? USAGE);
    } else {
      io.stdout.write(USAGE);
    }
    return 0;
  }

  if (parsed.command === "http") {
    try {
      const { serveLocalMemoryHttp } = await import("../host/http/local-memory-http.ts");
      await serveLocalMemoryHttp(parsed.httpConfigPath!, io.stdout);
      return 0;
    } catch (error) {
      io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  }

  const service = new NmgService({
    dataDirectory: parsed.dataDirectory,
    databasePath: parsed.databasePath,
  });
  try {
    const output = await runServiceCommand(parsed.command, service, parsed);
    if (output !== undefined) io.stdout.write(output);
    return 0;
  } catch (error) {
    io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    await service.close();
  }
}

async function runServiceCommand(
  command: Exclude<ParsedArguments["command"], "help" | "http">,
  service: NmgService,
  parsed: ParsedArguments,
): Promise<string | undefined> {
  if (isDaemonCommand(command)) {
    const result = await runDaemonAction(command, service, parsed);
    return parsed.json ? `${JSON.stringify(result, null, 2)}\n` : humanDaemonResult(result);
  }
  if (command === "graph") {
    const { exportGraphHtml } = await import("../host/ops/graph-render.ts");
    const outputPath = exportGraphHtml(service.databasePath, parsed.outPath ?? "nmg-graph.html");
    return `Wrote memory graph to ${outputPath}\n`;
  }
  if (command === "inspect") {
    const { runInspectTui } = await import("../host/ops/inspect-tui.ts");
    await runInspectTui(service.databasePath);
    return;
  }

  const result = await invokeCliMethod(service, command, parsed);
  const output =
    parsed.compactJson && command === "search"
      ? compactSearchContext(result as MemoryContext)
      : result;
  return parsed.json || parsed.compactJson
    ? `${JSON.stringify(output, null, 2)}\n`
    : renderCliHumanResult(result);
}

async function invokeCliMethod(
  service: NmgService,
  method: NmgMethod,
  parsed: ParsedArguments,
): Promise<unknown> {
  await waitForReload(service.databasePath);
  const state = readServerState(serverStatePath(service.databasePath));
  if (state?.transport === "http" && isProcessAlive(state.pid)) {
    if (parsed.requiresResident) {
      const hello = parseDaemonHello(await httpCall(state, "hello"));
      assertDaemonCapability(
        new Set(hello.capabilities),
        method,
        hello.methods ? new Set(hello.methods) : undefined,
      );
    } else if (state.protocol !== NMG_PROTOCOL_VERSION) {
      assertDaemonProtocol((await httpCall(state, "hello")) as NmgHelloResult);
    }
    const params =
      method === "lab"
        ? await captureWorkingStateInvocation({ ...parsed.params }, (sessionId) =>
            httpCall(state, "lab", {
              action: "status",
              capability: "working_state",
              sessionId,
            }),
          )
        : method === "state"
          ? await captureStateInvocation({ ...parsed.params }, (sessionId) =>
              httpCall(state, "state", {
                action: "read",
                space: "ag",
                operation: "status",
                sessionId,
              }),
            )
          : (parsed.params ?? {});
    return httpCall(state, method, params);
  }
  if (parsed.requiresResident) throw new Error("session observations require a running NMG daemon");
  return service.invoke(method, parsed.params);
}

async function runDaemonAction(
  command: DaemonCommand,
  service: NmgService,
  parsed: ParsedArguments,
) {
  if (command === "daemon-reload") {
    return reloadDaemon(service.databasePath, resolve(import.meta.dirname, "../../bin/nmg.mjs"));
  }
  if (command !== "daemon-run") await waitForReload(service.databasePath);
  if (command === "daemon-migrate")
    return migrateDaemonMemory(service.databasePath, undefined, parsed.migrationProjects);
  return runDaemonCommand(command, service, parsed.reloadTicket);
}

export async function migrateDaemonMemory(
  path: string,
  reloadTicket?: string,
  projectDirs: readonly string[] = [],
): Promise<Record<string, unknown>> {
  const projects = [
    ...new Set(projectDirs.map((directory) => stgStorePath(resolve(directory)))),
  ].filter((database) => database !== path && existsSync(database));
  const leases: ReturnType<typeof acquireServerLease>[] = [];
  try {
    leases.push(acquireServerLease(path, reloadTicket));
    for (const database of projects) leases.push(acquireServerLease(database));
    const main = await migrateMemoryFile(path, LOCAL_MEMORY_NAMESPACE);
    const projectDatabases = [];
    for (const database of projects)
      projectDatabases.push(await migrateMemoryFile(database, main.namespace));
    return { migrated: true, ...main, projectDatabases };
  } finally {
    for (const lease of leases.reverse()) lease.release();
  }
}

async function migrateMemoryFile(path: string, fallbackNamespace: string) {
  const namespace = activatedLocalMemory(path) ?? fallbackNamespace;
  const { backend, backupPath } = await openLocalMemory(path, namespace);
  await backend.close();
  return { namespace, databasePath: path, backupPath };
}

async function runDaemonCommand(
  command: DaemonCommand,
  service: NmgService,
  reloadTicket?: string,
): Promise<Record<string, unknown>> {
  const statePath = serverStatePath(service.databasePath);
  const existing = readServerState(statePath);

  if (command === "daemon-status") {
    if (!existing || !isProcessAlive(existing.pid) || existing.transport !== "http") {
      return { running: false };
    }
    let status: unknown;
    try {
      status = await httpCall(existing, "status");
    } catch {
      rmSync(statePath, { force: true });
      return { running: false };
    }
    return {
      running: true,
      pid: existing.pid,
      endpoint: `${existing.host}:${existing.port}`,
      compatible:
        (status as Partial<NmgHelloResult> | undefined)?.protocol === NMG_PROTOCOL_VERSION,
      status,
    };
  }

  if (command === "daemon-stop") {
    if (existing?.transport === "http" && isProcessAlive(existing.pid)) {
      try {
        await httpCall(existing, "shutdown");
      } catch {
        rmSync(statePath, { force: true });
        return { stopped: false, reason: "stale-state", pid: existing.pid };
      }
      await waitForProcessExit(existing.pid);
      return { stopped: true, pid: existing.pid };
    }
    return stopServer(service.databasePath);
  }

  let restartedFrom: number | undefined;
  if (command === "daemon-restart") {
    if (existing?.transport === "http" && isProcessAlive(existing.pid)) {
      restartedFrom = existing.pid;
      await httpCall(existing, "shutdown");
      await waitForProcessExit(existing.pid);
    } else {
      await stopServer(service.databasePath);
    }
    rmSync(statePath, { force: true });
  }

  if (command === "daemon-start" || command === "daemon-restart") {
    if (existing && isProcessAlive(existing.pid)) {
      try {
        const hello = (await httpCall(existing, "hello")) as NmgHelloResult;
        return {
          started: false,
          alreadyRunning: true,
          pid: existing.pid,
          compatible: hello.protocol === NMG_PROTOCOL_VERSION,
          protocol: hello.protocol,
        };
      } catch {
        rmSync(statePath, { force: true });
      }
    }
    const entrypoint = process.argv[1];
    if (!entrypoint) throw new Error("cannot locate the NMG CLI entrypoint");
    const child = spawn(
      process.execPath,
      [...process.execArgv, entrypoint, "daemon", "run", "--db", service.databasePath],
      {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      },
    );
    child.unref();
    const state = await waitForState(statePath);
    assertDaemonProtocol((await httpCall(state, "hello")) as NmgHelloResult);
    return {
      started: true,
      restarted: command === "daemon-restart",
      restartedFrom,
      pid: state.pid,
      endpoint: `${state.host}:${state.port}`,
    };
  }

  const lease = acquireServerLease(service.databasePath, reloadTicket);
  const stopOnSignal = () => {
    void service
      .drain()
      .then(() => service.close())
      .then(
        () => {
          lease.release();
          process.exit(0);
        },
        () => {
          lease.release();
          process.exit(1);
        },
      );
  };
  process.once("SIGINT", stopOnSignal);
  process.once("SIGTERM", stopOnSignal);
  try {
    await service.prepareMemory();
    await serveHttp(service, lease);
    return { stopped: true };
  } finally {
    process.off("SIGINT", stopOnSignal);
    process.off("SIGTERM", stopOnSignal);
    // serveHttp resolves on the shutdown RPC or idle timeout, but it only
    // closes the HTTP server. Without service.close() the SQLite handle keeps
    // the event loop alive and the daemon silently lingers (observed as leaked
    // nmg.mjs daemon processes after tests). Release it so the process exits.
    try {
      await service.close();
    } finally {
      lease.release();
    }
  }
}

async function waitForState(statePath: string) {
  const deadline = Date.now() + DAEMON_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const state = readServerState(statePath);
    // 必须同时探活：stale lease（强杀残留）里也带着 transport/port/token，
    // 仅校验字段会把死进程端点当成活 daemon 去连接。
    if (state?.transport === "http" && state.port && state.token && isProcessAlive(state.pid)) {
      return state;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  throw new Error(`NMG daemon did not become ready within ${DAEMON_READY_TIMEOUT_MS}ms`);
}

async function waitForProcessExit(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 100 && isProcessAlive(pid); attempt += 1) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
  if (isProcessAlive(pid)) throw new Error(`NMG daemon pid ${pid} did not stop`);
}

type DaemonCommand =
  | "daemon-run"
  | "daemon-start"
  | "daemon-restart"
  | "daemon-reload"
  | "daemon-migrate"
  | "daemon-status"
  | "daemon-stop";

function isDaemonCommand(command: ParsedArguments["command"]): command is DaemonCommand {
  return command.startsWith("daemon-");
}

interface ParsedArguments {
  command: NmgMethod | DaemonCommand | "inspect" | "graph" | "http" | "help";
  /** When set, help is scoped to this top-level command instead of global. */
  helpTopic?: string;
  params?:
    | NmgRememberParams
    | NmgSearchParams
    | NmgGetParams
    | NmgRetentionCandidatesParams
    | NmgSetStorageStateParams
    | NmgDeleteMemoryParams
    | NmgMergeNodesParams
    | NmgSplitNodeParams
    | NmgSyncStgParams
    | NmgPerfParams;
  json: boolean;
  compactJson?: boolean;
  requiresResident?: boolean;
  reloadTicket?: string;
  migrationProjects?: string[];
  dataDirectory?: string;
  databasePath?: string;
  /** Local `graph` command: output HTML path. */
  outPath?: string;
  httpConfigPath?: string;
}

function parseArguments(argv: readonly string[]): ParsedArguments {
  if (argv.length === 0) {
    return { command: "help", json: false };
  }
  const [command, ...rest] = argv;
  // `nmg --help` prints the global synopsis; `nmg <command> --help` prints a
  // focused usage for that command so agents can discover real option names
  // without reading source.
  if (command === "--help" || command === "-h") {
    return { command: "help", json: false };
  }
  if (rest.includes("--help") || rest.includes("-h")) {
    return { command: "help", helpTopic: command, json: false };
  }
  if (command === "help") {
    if (rest.length > 0) throw new Error("help does not accept arguments");
    return { command: "help", json: false };
  }
  if (command === "daemon") return daemonArguments(rest);
  const group = cliCommandGroup(command!);
  if (group.length === 0) throw new Error(`unknown command: ${command}`);
  // Prefer the longest matching command prefix. The registry supports nested
  // administrative verbs such as `chain edge add`; matching only the second
  // word would silently route `chain edge remove` to the first `chain edge *`
  // entry.
  const fullWords = [command!, ...rest];
  const spec = [...group]
    .sort((left, right) => right.words.length - left.words.length)
    .find((entry) => entry.words.every((word, index) => fullWords[index] === word));
  if (!spec) {
    throw new Error(
      `${command} requires ${oxfordJoin(group.map((entry) => entry.words.slice(1).join(" ")))}`,
    );
  }
  const values = parseOptions(rest.slice(spec.words.length - 1));
  assertSpecOptions(spec, values);
  if (values.flags.has("json") && values.flags.has("compact-json")) {
    throw new Error("--json and --compact-json are mutually exclusive");
  }
  if (spec.local) {
    // Local commands validate through the registry but
    // dispatch directly — no RPC method, no params, no --json.
    spec.buildParams(values);
    return {
      command: spec.words[0] as "inspect" | "graph" | "http",
      json: false,
      dataDirectory: firstOption(values, "data-dir"),
      databasePath: optionalResolvedPath(firstOption(values, "db")),
      outPath: optionalResolvedPath(firstOption(values, "out")),
      httpConfigPath: optionalResolvedPath(firstOption(values, "config")),
    };
  }
  return {
    command: spec.method!,
    requiresResident: spec.requiresResident,
    params: spec.buildParams(values) as ParsedArguments["params"],
    json: values.flags.has("json"),
    compactJson: values.flags.has("compact-json"),
    dataDirectory: firstOption(values, "data-dir"),
    databasePath: optionalResolvedPath(firstOption(values, "db")),
  };
}

function daemonArguments(rest: readonly string[]): ParsedArguments {
  const action = rest[0];
  if (!["run", "start", "restart", "reload", "status", "stop", "migrate"].includes(action ?? "")) {
    throw new Error("daemon requires start, restart, reload, status, stop, or migrate");
  }
  const values = parseOptions(rest.slice(1));
  const allowedFlags = new Set(action === "run" ? [] : ["json"]);
  for (const name of values.options.keys()) {
    if (!daemonOptionAllowed(action, name)) throw new Error(`unknown option: --${name}`);
  }
  for (const name of values.flags) {
    if (!allowedFlags.has(name)) throw new Error(`unknown option: --${name}`);
  }
  rejectPositionals(values, "daemon");
  return {
    command: `daemon-${action}` as DaemonCommand,
    reloadTicket: firstOption(values, "reload-ticket"),
    migrationProjects: values.options.get("project-dir"),
    json: values.flags.has("json"),
    dataDirectory: firstOption(values, "data-dir"),
    databasePath: optionalResolvedPath(firstOption(values, "db")),
  };
}

function daemonOptionAllowed(action: string | undefined, name: string): boolean {
  return (
    ["data-dir", "db"].includes(name) ||
    (action === "run" && name === "reload-ticket") ||
    (action === "migrate" && name === "project-dir")
  );
}

/** "a" / "a or b" / "a, b, or c" — matches the historical error messages. */
function oxfordJoin(words: readonly string[]): string {
  if (words.length === 1) return words[0]!;
  if (words.length === 2) return `${words[0]} or ${words[1]}`;
  return `${words.slice(0, -1).join(", ")}, or ${words.at(-1)}`;
}

function isKnownCliOption(name: string): boolean {
  return CLI_KNOWN_FLAGS.has(name) || CLI_KNOWN_OPTIONS.has(name) || name === "reload-ticket";
}

function parseOptions(args: readonly string[]): OptionValues {
  const flags = new Set<string>();
  const options = new Map<string, string[]>();
  const positionals: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (!argument.startsWith("--")) {
      positionals.push(argument);
      continue;
    }
    const [rawName, inlineValue] = argument.slice(2).split("=", 2);
    if (!rawName) throw new Error("empty option name");
    if (!isKnownCliOption(rawName)) {
      throw new Error(`unknown option: --${rawName}`);
    }
    if (CLI_KNOWN_FLAGS.has(rawName)) {
      if (inlineValue !== undefined) throw new Error(`--${rawName} does not take a value`);
      flags.add(rawName);
      continue;
    }
    const value = inlineValue ?? args[++index];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`--${rawName} requires a value`);
    }
    const entries = options.get(rawName) ?? [];
    entries.push(value);
    options.set(rawName, entries);
  }
  return { flags, options, positionals };
}

/** Append the TESSERAE source-section lines of a search result. Kept as its
 *  own helper so humanResult's branching stays under the complexity gate. */
function sourceSectionLines(
  tesserae: Array<{ path: string; label: string; line?: number; stale?: boolean }> | undefined,
): string[] {
  const lines: string[] = [];
  if (tesserae && tesserae.length > 0) {
    lines.push("TESSERAE:");
    for (const tessera of tesserae) {
      const position = tessera.stale ? "(stale)" : tessera.line ? `:${tessera.line}` : "";
      lines.push(`${tessera.path}${position}\t${tessera.label}`);
    }
  }
  return lines;
}

function renderCliHumanResult(value: unknown): string {
  if (value && typeof value === "object" && "space" in value)
    return renderStateOutput(value as import("../host/daemon/protocol.ts").NmgStateResult);
  if (value && typeof value === "object" && "userProfile" in value) {
    const profile = (value as MemoryContext).userProfile;
    if (profile) return `${renderUserProfile(profile)}\n`;
  }
  if (value && typeof value === "object" && "searchPreviewCodePoints" in value) {
    const context = value as MemoryContext;
    return `${[renderSearchHeaders(context), ...searchTimingLines(context.timings)].join("\n")}\n`;
  }
  const lab = value as { action?: string; capability?: string } | null;
  if (lab?.action === "invoke" && lab.capability === "working_state")
    return `${renderLabOutput(value)}\n`;
  return humanResult(value);
}

function humanResult(value: unknown): string {
  const result = value as Record<string, unknown>;
  if (result.action === "discover" && Array.isArray(result.agents)) {
    const agents = result.agents as Array<{
      agentName: string;
      capabilities: string | null;
      lastSeenAt: string;
    }>;
    return agents.length === 0
      ? "No online NMG agents match.\n"
      : `${agents
          .map(
            (agent) =>
              `${agent.agentName}\t${agent.capabilities ?? "-"}\tlastSeen=${agent.lastSeenAt}`,
          )
          .join("\n")}\n`;
  }
  if (result.action === "read" && Array.isArray(result.entries)) {
    const entries = result.entries as Array<{
      id: string;
      agentId: string;
      kind: string;
      status: string;
      content: string;
    }>;
    return entries.length === 0
      ? "Task board has no matching entries.\n"
      : `${entries
          .map(
            (entry) =>
              `${entry.id}\t${entry.agentId}\t${entry.kind}\t${entry.status}\t${entry.content}`,
          )
          .join("\n")}\nnextCursor=${String(result.nextCursor)}\n`;
  }
  if ((result.action === "put" || result.action === "resolve") && result.entry) {
    const entry = result.entry as { id: string; status: string };
    return `Task board ${String(result.action)}: ${entry.id} (${entry.status}).\n`;
  }
  if ("pruned" in result && typeof result.pruned === "number") {
    return `Pruned ${String(result.pruned)} retrieval traces.\n`;
  }
  if (
    Array.isArray(result) &&
    result.every(
      (entry) =>
        typeof entry === "object" &&
        entry !== null &&
        "section" in entry &&
        "count" in entry &&
        "sum" in entry,
    )
  ) {
    const rows = (
      result as Array<{
        section: string;
        count: number;
        sum: number;
        sumSq: number;
        buckets?: number[];
      }>
    ).map((entry) => {
      const avg = entry.count > 0 ? entry.sum / entry.count : 0;
      const variance =
        entry.count > 1
          ? (entry.sumSq - (entry.sum * entry.sum) / entry.count) / (entry.count - 1)
          : 0;
      // Fewer than ~10 samples: histogram quantiles are unreliable (buckets
      // are logarithmic; a couple of outliers dominate the median). Fall back
      // to avg as the only meaningful location statistic.
      const fmtMs = (value: number) => (value >= 0 ? `${value.toFixed(2)}ms` : "n/a");
      const p50 =
        entry.count >= 10 && entry.buckets?.length ? histogramQuantile(entry.buckets, 0.5) : -1;
      const p90 =
        entry.count >= 10 && entry.buckets?.length ? histogramQuantile(entry.buckets, 0.9) : -1;
      const p95 =
        entry.count >= 10 && entry.buckets?.length ? histogramQuantile(entry.buckets, 0.95) : -1;
      return `${entry.section}\tcount=${entry.count}\tavg=${avg.toFixed(2)}ms\tp50=${fmtMs(p50)}\tp90=${fmtMs(p90)}\tp95=${fmtMs(p95)}\tσ=${Math.sqrt(Math.max(0, variance)).toFixed(2)}ms`;
    });
    return rows.length === 0 ? "No performance aggregates yet.\n" : `${rows.join("\n")}\n`;
  }
  if ("candidates" in result) {
    const candidates = result.candidates as Array<{
      memoryId: string;
      storageState: string;
      recommendedState: string;
      statement: string;
    }>;
    return candidates.length === 0
      ? "No retention candidates.\n"
      : `${candidates
          .map(
            (candidate) =>
              `${candidate.memoryId}\t${candidate.storageState}->${candidate.recommendedState}\t${candidate.statement}`,
          )
          .join("\n")}\n`;
  }
  if ("storageState" in result && "memoryId" in result) {
    return `${String(result.memoryId)} is now ${String(result.storageState)}.\n`;
  }
  if ("resolution" in result && "memoryId" in result) {
    return `${String(result.memoryId)} is now ${String(result.resolution)}.\n`;
  }
  if ("deleted" in result) {
    return result.deleted
      ? `Deleted semantic memory ${String((result.memory as { id: string }).id)}; source history was retained.\n`
      : "Memory not found.\n";
  }
  if ("sourceNodeIds" in result && "targetNodeIds" in result) {
    return `Applied ${String(result.type)} transform ${String(result.id)}: ${String(
      (result.sourceNodeIds as string[]).join(", "),
    )} -> ${String((result.targetNodeIds as string[]).join(", "))}.\n`;
  }
  if ("memory" in result) {
    const memory = result.memory as { id: string };
    const node = result.node as { canonicalName: string };
    return `Saved ${memory.id} under ${node.canonicalName}.\n`;
  }
  if ("storage" in result) {
    const storage = result.storage as {
      databasePath: string;
      exists: boolean;
      bytes: number;
      loaded: boolean;
    };
    return (
      `NMG ${String(result.version)} (${String(result.protocol)})\n` +
      `Database: ${storage.databasePath}\n` +
      `Exists: ${storage.exists}; loaded: ${storage.loaded}; bytes: ${storage.bytes}\n`
    );
  }
  if ("missingMemoryIds" in result) {
    return renderCliEvidence(result as unknown as MemoryContext & { missingMemoryIds: string[] });
  }
  if ("results" in result) {
    const context = result as unknown as {
      results: Array<{
        memory: {
          id: string;
          memoryType: string;
          tier: number;
          statement: string;
        };
        node: { canonicalName: string };
      }>;
      tesserae?: Array<{
        path: string;
        label: string;
        line?: number;
        stale?: boolean;
      }>;
      timings?: { timings?: Record<string, number>; totalMs?: number };
    };
    const lines = context.results.map(
      ({ memory, node }) =>
        `${memory.id}\t${memory.memoryType}\tL${memory.tier}\t${node.canonicalName}\t${memory.statement}`,
    );
    lines.push(...sourceSectionLines(context.tesserae));
    lines.push(...searchTimingLines(context.timings));
    return `${lines.join("\n")}\n`;
  }
  return `${JSON.stringify(value, null, 2)}\n`;
}

function renderCliEvidence(context: MemoryContext & { missingMemoryIds: string[] }): string {
  if (context.results.some((result) => result.profileEvidence?.length))
    return `${renderEvidenceSurface(context, { missingMemoryIds: context.missingMemoryIds })}\n`;
  const lines = context.results.map(({ memory }) => `${memory.id}\t${memory.statement}`);
  if (context.missingMemoryIds.length > 0)
    lines.push(`Missing: ${context.missingMemoryIds.join(", ")}`);
  return `${lines.join("\n")}\n`;
}

function searchTimingLines(timings?: {
  timings?: Record<string, number>;
  totalMs?: number;
}): string[] {
  if (!timings) return [];
  const sections = Object.entries(timings.timings ?? {})
    .sort((left, right) => right[1] - left[1])
    .map(([section, ms]) => `${section}=${ms.toFixed(1)}ms`);
  return [`perf\t${sections.join(" ")} total=${(timings.totalMs ?? 0).toFixed(1)}ms`];
}

function humanDaemonResult(result: Record<string, unknown>): string {
  if (result.migrated)
    return `Activated unified SQLite memory at ${String(result.databasePath)}.\n`;
  if (result.reloaded)
    return `Reloaded NMG daemon from pid ${String(result.reloadedFrom)} to pid ${String(result.pid)} at ${String(result.endpoint)}; transient AG and leases cleared.\n`;
  if (result.restarted)
    return `Restarted NMG daemon from pid ${String(result.restartedFrom)} to pid ${String(result.pid)} at ${String(result.endpoint)}.\n`;
  if (result.started)
    return `Started NMG daemon pid ${String(result.pid)} at ${String(result.endpoint)}.\n`;
  if (result.alreadyRunning && result.compatible === false)
    return `NMG daemon pid ${String(result.pid)} uses incompatible protocol ${String(result.protocol ?? "unknown")}; run \`nmg daemon restart\` when active agents can reconnect.\n`;
  if (result.alreadyRunning) return `NMG daemon is already running (pid ${String(result.pid)}).\n`;
  if (result.running)
    return `NMG daemon pid ${String(result.pid)} is running at ${String(result.endpoint)}.\n`;
  if (result.stopped) return `Stopped NMG daemon pid ${String(result.pid ?? "")}.\n`;
  return "NMG daemon is not running.\n";
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  process.exitCode = await runCli(process.argv.slice(2));
}
