import { performance } from "node:perf_hooks";
import type { ComputeCostModel } from "../../compute/runtime/cost-model.ts";

export interface StageTimerSnapshot {
  readonly stages: Readonly<Record<string, number>>;
  readonly totalMs: number;
  readonly overlapSavedMs: number;
}

const DEFAULT_STAGE_OPS: Readonly<Record<string, string>> = {
  lexical: "recall.lexical",
  embedding: "recall.embedding",
  hybrid: "recall.hybrid",
  graph_expand: "recall.graph_expand",
};

const WAIT_STAGES = new Set(["embedding", "wait", "bubble"]);

/**
 * Per-stage latency and overlap recorder (inspired by DeepInfer cpu_timer).
 * Feeds observed stage timings into ComputeCostModel for adaptive tier selection.
 */
export class StageTimer {
  readonly #stages = new Map<string, number>();
  #overlapSavedMs = 0;

  record(stage: string, elapsedMs: number): void {
    const safe = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
    this.#stages.set(stage, (this.#stages.get(stage) ?? 0) + safe);
  }

  recordOverlapSaved(savedMs: number): void {
    if (!Number.isFinite(savedMs)) return;
    this.#overlapSavedMs += Math.max(0, savedMs);
  }

  async measure<T>(stage: string, fn: () => Promise<T> | T): Promise<T> {
    const started = performance.now();
    try {
      return await fn();
    } finally {
      this.record(stage, performance.now() - started);
    }
  }

  snapshot(): StageTimerSnapshot {
    const stages: Record<string, number> = {};
    let totalMs = 0;
    for (const [stage, elapsedMs] of this.#stages) {
      stages[stage] = elapsedMs;
      totalMs += elapsedMs;
    }
    return {
      stages,
      totalMs: Math.max(0, totalMs - this.#overlapSavedMs),
      overlapSavedMs: this.#overlapSavedMs,
    };
  }

  feedCostModel(
    costModel: ComputeCostModel,
    stageOpMap: Readonly<Record<string, string>> = DEFAULT_STAGE_OPS,
  ): void {
    for (const [stage, elapsedMs] of this.#stages) {
      const op = stageOpMap[stage] ?? `recall.${stage}`;
      if (WAIT_STAGES.has(stage)) costModel.observeWait(op, elapsedMs);
      else costModel.observe(op, { cpuMs: elapsedMs });
    }
  }
}

export interface OverlappedRecallOptions<TEmbedding, TResult, TLexical = TResult> {
  readonly overlapLexical: boolean;
  readonly embed: () => Promise<TEmbedding>;
  readonly hasSemantic: (embedding: TEmbedding) => boolean;
  readonly lexicalSearch: () => Promise<TLexical>;
  readonly hybridSearch: (embedding: TEmbedding, lexical?: TLexical) => Promise<TResult>;
  readonly onFallback?: (
    lexicalResult: TLexical,
    embedding: TEmbedding,
  ) => Promise<TResult> | TResult;
  readonly timer?: StageTimer;
  readonly costModel?: ComputeCostModel;
}

async function finalizeFallback<TEmbedding, TResult, TLexical>(
  lexicalResult: TLexical,
  embedding: TEmbedding,
  onFallback?: (lexicalResult: TLexical, embedding: TEmbedding) => Promise<TResult> | TResult,
): Promise<TResult> {
  return onFallback
    ? await onFallback(lexicalResult, embedding)
    : (lexicalResult as unknown as TResult);
}

/**
 * Overlaps external embedding lookup with speculative local lexical preparation (inspired by
 * DeepInfer async step overlap). When embedding succeeds, precomputed lexical candidates are
 * passed into hybridSearch so downstream fusion skips a duplicate lexical scan; when embedding
 * fails or times out, fallback completes without extra wait.
 */
export async function executeOverlappedRecall<TEmbedding, TResult, TLexical = TResult>(
  options: OverlappedRecallOptions<TEmbedding, TResult, TLexical>,
): Promise<TResult> {
  const timer = options.timer ?? new StageTimer();
  if (!options.overlapLexical) {
    const embedding = await timer.measure("embedding", options.embed);
    const result = options.hasSemantic(embedding)
      ? await timer.measure("hybrid", () => options.hybridSearch(embedding))
      : await finalizeFallback(
          await timer.measure("lexical", options.lexicalSearch),
          embedding,
          options.onFallback,
        );
    if (options.costModel) timer.feedCostModel(options.costModel);
    return result;
  }

  const wallStarted = performance.now();
  const [embedding, lexicalResult] = await Promise.all([
    timer.measure("embedding", options.embed),
    timer.measure("lexical", options.lexicalSearch),
  ]);
  const wallElapsed = performance.now() - wallStarted;
  const snap = timer.snapshot();
  timer.recordOverlapSaved(
    Math.max(0, (snap.stages.embedding ?? 0) + (snap.stages.lexical ?? 0) - wallElapsed),
  );

  const result = options.hasSemantic(embedding)
    ? await timer.measure("hybrid", () => options.hybridSearch(embedding, lexicalResult))
    : await finalizeFallback(lexicalResult, embedding, options.onFallback);
  if (options.costModel) timer.feedCostModel(options.costModel);
  return result;
}
