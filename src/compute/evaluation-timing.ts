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
