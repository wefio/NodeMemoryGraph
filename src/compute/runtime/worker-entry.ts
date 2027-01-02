import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { parentPort, workerData } from "node:worker_threads";
import { extractWorkerTransferables, localWorkerOperator } from "./worker-pool.ts";

interface WorkerMessage {
  readonly op: string;
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly context: unknown;
  readonly params: Readonly<Record<string, unknown>>;
  readonly background?: boolean;
  readonly moduleUrl?: string;
  readonly sentEpochMs?: number;
}

const loadedModules = new Map<
  string,
  (
    inputs: Readonly<Record<string, unknown>>,
    context: unknown,
    params: Readonly<Record<string, unknown>>,
  ) => unknown
>();

async function loadModule(moduleUrl: string) {
  let fn = loadedModules.get(moduleUrl);
  if (!fn) {
    const mod = (await import(pathToFileURL(moduleUrl).href)) as {
      default?: typeof fn;
      execute?: typeof fn;
    };
    fn = mod.execute ?? mod.default;
    if (typeof fn !== "function") throw new Error(`Worker module missing execute(): ${moduleUrl}`);
    loadedModules.set(moduleUrl, fn);
  }
  return fn;
}

if (parentPort) {
  const port = parentPort;
  const preload = (workerData as { preloadModules?: unknown } | undefined)?.preloadModules;
  const preloadModules = Array.isArray(preload)
    ? preload.filter((value): value is string => typeof value === "string")
    : [];
  void (async () => {
    await Promise.all(preloadModules.map((url) => import(url)));
    port.on("message", async (msg: WorkerMessage) => {
      const recvEpochMs = performance.timeOrigin + performance.now();
      const sendIpcMs =
        typeof msg.sentEpochMs === "number"
          ? Math.max(0, recvEpochMs - msg.sentEpochMs)
          : undefined;
      try {
        const fn = msg.moduleUrl ? await loadModule(msg.moduleUrl) : localWorkerOperator(msg.op);
        if (!fn) throw new Error(`Unknown worker operator: ${msg.op}`);
        const start = performance.now();
        const cpuStart = process.threadCpuUsage();
        const work = fn(msg.inputs, msg.context, msg.params);
        const cpu = process.threadCpuUsage(cpuStart);
        const value = await work;
        const reply = {
          ok: true,
          value,
          cpuMs: (cpu.user + cpu.system) / 1000,
          executionMs: performance.now() - start,
          ...(sendIpcMs !== undefined ? { sendIpcMs } : {}),
        };
        const transfers = extractWorkerTransferables(value);
        if (transfers?.length) port.postMessage(reply, transfers);
        else port.postMessage(reply);
      } catch (error) {
        port.postMessage({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
    port.postMessage({ ready: true });
  })();
}
