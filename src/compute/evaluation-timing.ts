import type { ComputeExecutionDiagnostics } from "./compute-graph.ts";

export type EvaluationTrace = {
  (phase: string, milliseconds: number): void;
  count?: (name: string, value: number) => void;
};

export function measureEvaluation<T>(
  trace: EvaluationTrace | undefined,
  phase: string,
  evaluate: () => T,
): T {
  if (!trace) return evaluate();
  const started = performance.now();
  try {
    return evaluate();
  } finally {
    trace(phase, performance.now() - started);
  }
}

export async function measureEvaluationAsync<T>(
  trace: EvaluationTrace | undefined,
  phase: string,
  evaluate: () => Promise<T>,
): Promise<T> {
  if (!trace) return evaluate();
  const started = performance.now();
  try {
    return await evaluate();
  } finally {
    trace(phase, performance.now() - started);
  }
}

// One accumulator per traced graph. Node times may overlap, so never add
// them to request latency. The scheduler currently aliases async and I/O wait.
export function traceGraphExecution(trace: EvaluationTrace, prefix = "scheduler.") {
  const runtime = {
    queueMs: 0,
    resourceWaitMs: 0,
    inlineCpuMs: 0,
    asyncWallMs: 0,
    ioWaitMs: 0,
    workerCpuMs: 0,
    workerQueueMs: 0,
    communicationMs: 0,
    workerNodes: 0,
    coalescedNodes: 0,
  };
  const diagnostics: ComputeExecutionDiagnostics = {
    peakLiveOutputs: 0,
    cacheHits: 0,
    executedNodes: 0,
    cacheSkips: 0,
    runtime,
  };
  return {
    diagnostics,
    report() {
      trace.count?.(prefix + "executedNodes", diagnostics.executedNodes);
      trace.count?.(prefix + "cacheHits", diagnostics.cacheHits);
      trace.count?.(prefix + "workerNodes", runtime.workerNodes);
      trace.count?.(prefix + "coalescedNodes", runtime.coalescedNodes);
      for (const key of [
        "queueMs",
        "resourceWaitMs",
        "inlineCpuMs",
        "asyncWallMs",
        "workerCpuMs",
        "workerQueueMs",
        "communicationMs",
      ] as const)
        trace(prefix + key, runtime[key]);
    },
  };
}
