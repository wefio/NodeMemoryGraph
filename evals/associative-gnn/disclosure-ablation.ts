import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import {
  ASSOCIATIVE_GNN_SEARCH_GRAPH,
  ASSOCIATIVE_OUTLET_SLOTTED_SEARCH_GRAPH,
  ASSOCIATIVE_TAVERN_RESIDUAL_SEARCH_GRAPH,
  type AssociativeScorerLike,
} from "../../src/core/memory/associative-activation.ts";
import type { ComputeGraphSpec } from "../../src/compute/compute-graph.ts";
import { MemoryEngine } from "../../src/core/memory/engine.ts";
import { openMemoryBackend } from "../../src/core/memory/open.ts";
import { DEFAULT_ENGINE_SEARCH_GRAPH } from "../../src/core/memory/search-compute-graph.ts";
import type { AssociativeCueItem, MemoryContext } from "../../src/core/types.ts";
import { renderSearchSurface } from "../../src/integration/renderers/index.ts";
import { removeTempDirectory } from "../../tests/helpers/temp-directory.ts";
import { mean, percentileNearestRank } from "../../scripts/lib/stats.ts";
import { buildBgeQueryVector, indexBackendWithBge, type LocalBgeHandle } from "./bge-embedder.ts";
import type { LongMemCase } from "./real-corpus-slice.ts";
import { EVAL_NOW, type BenchmarkTask, type BuiltDomainWorld } from "./worlds.ts";

export interface DisclosureStructuredSummary {
  readonly armId: string;
  readonly tasks: number;
  readonly firstTrySuccessRate: number;
  readonly primaryPreservedRate: number;
  readonly combinedRecallAtK: number;
  readonly interferenceRate: number;
  readonly avgDisclosedCueChars: number;
  readonly avgUsefulGets: number;
  readonly avgWastedGets: number;
  readonly avgFallbackSearches: number;
  readonly avgTotalTokens: number;
  readonly p50Ms: number;
}

export interface DisclosureConversationSummary {
  readonly armId: string;
  readonly cases: number;
  readonly answerSessionRecallAt8: number;
  readonly multiEvidenceCoverage: number;
  readonly avgDisclosedCueChars: number;
  readonly avgUsefulGets: number;
  readonly avgWastedGets: number;
  readonly avgTotalTokens: number;
  readonly p50Ms: number;
}

export interface DisclosureExperimentResult {
  readonly structuredOperational: readonly DisclosureStructuredSummary[];
  readonly realLongMemDense: readonly DisclosureConversationSummary[];
}

interface DisclosureArmSpec {
  readonly armId: string;
  readonly graph: ComputeGraphSpec;
  readonly model?: AssociativeScorerLike;
  readonly params?: Readonly<Record<string, unknown>>;
}

function approxTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

function cueLookupStatement(ctx: MemoryContext, memoryId: string): string {
  const hit = ctx.results.find((r) => r.memory.id === memoryId);
  return hit ? hit.memory.statement : "";
}

function simulateStructuredTwoStageCost(
  ctx: MemoryContext,
  primaryIds: readonly string[],
  task: BenchmarkTask,
) {
  const surfaceText = renderSearchSurface(ctx);
  const stage1Tokens = approxTokens(surfaceText.length);
  const primarySet = new Set(ctx.results.map((r) => r.memory.id));
  const primaryPreserved =
    primaryIds.every((id) => primarySet.has(id)) && ctx.results.length >= primaryIds.length ? 1 : 0;

  const cues = ctx.associativeCues ?? [];
  const cueIdSet = new Set(cues.map((c) => c.memoryId));
  const exposedSet = new Set([...primarySet, ...cueIdSet]);
  const reqSet = new Set(task.requiredIds);
  const forbiddenSet = new Set(task.forbiddenIds);

  let usefulGets = 0;
  let wastedGets = 0;
  let getChars = 0;
  for (const cue of cues) {
    if (cue.previewComplete) continue;
    const estExactChars = Math.max(
      cue.cue.length * 2,
      cueLookupStatement(ctx, cue.memoryId).length,
      140,
    );
    if (reqSet.has(cue.memoryId)) {
      usefulGets += 1;
      getChars += estExactChars;
    } else if (cue.activation >= 0.4) {
      wastedGets += 1;
      getChars += estExactChars;
    }
  }

  const missingReq = task.requiredIds.filter((id) => !exposedSet.has(id)).length;
  const leakedForbidden = task.forbiddenIds.filter((id) => exposedSet.has(id)).length;
  const misleadingCue = cues.some(
    (c) =>
      forbiddenSet.has(c.memoryId) ||
      (c.activation >= 0.55 && !reqSet.has(c.memoryId) && task.irrelevantIds.includes(c.memoryId)),
  );
  const interference = leakedForbidden > 0 || misleadingCue ? 1 : 0;
  const fallbackSearches = missingReq > 0 ? 1 : 0;
  const firstTrySuccess = missingReq === 0 && leakedForbidden === 0 ? 1 : 0;
  const combinedRecall =
    (task.requiredIds.length - missingReq) / Math.max(1, task.requiredIds.length);
  const totalTokens =
    stage1Tokens + approxTokens(getChars) + fallbackSearches * 180 + wastedGets * 45;

  return {
    firstTrySuccess,
    primaryPreserved,
    combinedRecall,
    interference,
    disclosedCueChars: ctx.associative?.disclosedCueChars ?? 0,
    usefulGets,
    wastedGets,
    fallbackSearches,
    totalTokens,
  };
}

function summarizeStructuredArm(
  armId: string,
  rows: ReadonlyArray<ReturnType<typeof simulateStructuredTwoStageCost> & { dt: number }>,
): DisclosureStructuredSummary {
  const f = (n: number) => Number(n.toFixed(4));
  return {
    armId,
    tasks: rows.length,
    firstTrySuccessRate: f(mean(rows.map((r) => r.firstTrySuccess))),
    primaryPreservedRate: f(mean(rows.map((r) => r.primaryPreserved))),
    combinedRecallAtK: f(mean(rows.map((r) => r.combinedRecall))),
    interferenceRate: f(mean(rows.map((r) => r.interference))),
    avgDisclosedCueChars: Number(mean(rows.map((r) => r.disclosedCueChars)).toFixed(1)),
    avgUsefulGets: f(mean(rows.map((r) => r.usefulGets))),
    avgWastedGets: f(mean(rows.map((r) => r.wastedGets))),
    avgFallbackSearches: f(mean(rows.map((r) => r.fallbackSearches))),
    avgTotalTokens: Math.round(mean(rows.map((r) => r.totalTokens))),
    p50Ms: Number(
      percentileNearestRank(
        rows.map((r) => r.dt),
        0.5,
      ).toFixed(3),
    ),
  };
}

async function evaluateStructuredDisclosure(
  worlds: readonly BuiltDomainWorld[],
  gnnTrained: AssociativeScorerLike,
): Promise<DisclosureStructuredSummary[]> {
  const arms: DisclosureArmSpec[] = [
    { armId: "A:baseline-primary-only", graph: DEFAULT_ENGINE_SEARCH_GRAPH },
    {
      armId: "B:tavern-residual-spread",
      graph: ASSOCIATIVE_TAVERN_RESIDUAL_SEARCH_GRAPH,
    },
    {
      armId: "C1:outlet-slotted-160c-spread",
      graph: ASSOCIATIVE_OUTLET_SLOTTED_SEARCH_GRAPH,
      params: { disclosureMode: "dedicated_outlet", outletMaxChars: 160 },
    },
    {
      armId: "C2:outlet-slotted-320c-gnn",
      graph: ASSOCIATIVE_OUTLET_SLOTTED_SEARCH_GRAPH,
      model: gnnTrained,
      params: { disclosureMode: "dedicated_outlet", outletMaxChars: 320 },
    },
    {
      armId: "R0:global-pool-rerank-gnn",
      graph: ASSOCIATIVE_GNN_SEARCH_GRAPH,
      model: gnnTrained,
    },
  ];

  const primaryByTask = new Map<string, string[]>();
  for (const world of worlds) {
    for (const task of world.tasks) {
      const base = await world.engine.search(task.query, {
        scope: { world: world.domain },
        limit: 6,
        searchGraph: DEFAULT_ENGINE_SEARCH_GRAPH,
      });
      primaryByTask.set(
        task.taskId,
        base.results.map((r) => r.memory.id),
      );
    }
  }

  const summaries: DisclosureStructuredSummary[] = [];
  for (const arm of arms) {
    const rows = [];
    for (const world of worlds) {
      for (const task of world.tasks) {
        const t0 = performance.now();
        const ctx = await world.engine.search(task.query, {
          scope: { world: world.domain },
          limit: 6,
          searchGraph: arm.graph,
          ...(arm.model ? { associativeModel: arm.model } : {}),
          ...(arm.params ? { associativeParams: arm.params } : {}),
        });
        const dt = performance.now() - t0;
        const sim = simulateStructuredTwoStageCost(ctx, primaryByTask.get(task.taskId)!, task);
        rows.push({ ...sim, dt });
      }
    }
    summaries.push(summarizeStructuredArm(arm.armId, rows));
  }
  return summaries;
}

function classifyCueGetCost(cues: readonly AssociativeCueItem[], answerIds: ReadonlySet<string>) {
  let usefulGets = 0;
  let wastedGets = 0;
  let extraChars = 0;
  for (const cue of cues) {
    if (cue.previewComplete) continue;
    if (answerIds.has(cue.memoryId)) {
      usefulGets += 1;
      extraChars += 160;
    } else if (cue.activation >= 0.45) {
      wastedGets += 1;
      extraChars += 160;
    }
  }
  return { usefulGets, wastedGets, extraChars };
}

async function seedLongMemForDisclosure(
  engine: MemoryEngine,
  item: LongMemCase,
): Promise<Set<string>> {
  const answerSet = new Set(item.answer_session_ids);
  const answerIds = new Set<string>();
  const inserted: Array<{ id: string; sessionId: string }> = [];
  for (let i = 0; i < Math.min(14, item.haystack_session_ids.length); i += 1) {
    const sessId = item.haystack_session_ids[i]!;
    const isAns = answerSet.has(sessId);
    const turns = item.haystack_sessions[i] ?? [];
    let prevId: string | null = null;
    for (const t of turns) {
      if (t.role !== "user" || !t.content.trim()) continue;
      const w = await engine.remember({
        statement: t.content.trim().slice(0, 220),
        scope: { qid: item.question_id },
        supersedeScan: false,
      });
      if (t.has_answer || isAns) answerIds.add(w.memory.id);
      if (prevId && prevId !== w.memory.id) {
        await engine.linkMemories({
          sourceMemoryId: prevId,
          targetMemoryId: w.memory.id,
          type: "supports",
          weight: 0.72,
          direction: "both",
        });
      }
      prevId = w.memory.id;
      inserted.push({ id: w.memory.id, sessionId: sessId });
    }
  }
  return answerIds;
}

async function evaluateConversationDisclosure(
  cases: readonly LongMemCase[],
  gnnStruct: AssociativeScorerLike,
  embedder: LocalBgeHandle | undefined,
): Promise<DisclosureConversationSummary[]> {
  if (!embedder || cases.length === 0) return [];
  const arms: DisclosureArmSpec[] = [
    { armId: "A:baseline-hybrid-bge", graph: DEFAULT_ENGINE_SEARCH_GRAPH },
    { armId: "B:tavern-residual-900c", graph: ASSOCIATIVE_TAVERN_RESIDUAL_SEARCH_GRAPH },
    {
      armId: "C1:outlet-slotted-160c",
      graph: ASSOCIATIVE_OUTLET_SLOTTED_SEARCH_GRAPH,
      params: { disclosureMode: "dedicated_outlet", outletMaxChars: 160 },
    },
    {
      armId: "C2:outlet-slotted-320c",
      graph: ASSOCIATIVE_OUTLET_SLOTTED_SEARCH_GRAPH,
      params: { disclosureMode: "dedicated_outlet", outletMaxChars: 320 },
    },
    { armId: "R0:global-rerank-struct-ood", graph: ASSOCIATIVE_GNN_SEARCH_GRAPH, model: gnnStruct },
  ];
  const buckets = new Map<
    string,
    Array<{
      recall: number;
      cov: number;
      cueChars: number;
      usefulGets: number;
      wastedGets: number;
      tokens: number;
      dt: number;
    }>
  >(arms.map((a) => [a.armId, []]));

  for (const item of cases) {
    const dir = mkdtempSync(join(tmpdir(), "nmg-disc-lme-"));
    const backend = await openMemoryBackend({
      kind: "sqlite",
      path: join(dir, "mem.sqlite"),
      namespace: "lme-disc",
    });
    try {
      const engine = new MemoryEngine(backend, () => EVAL_NOW);
      const answerIds = await seedLongMemForDisclosure(engine, item);
      if (answerIds.size === 0) continue;
      await indexBackendWithBge(backend, embedder);
      const semantic = await buildBgeQueryVector(embedder, item.question);
      for (const arm of arms) {
        const t0 = performance.now();
        const ctx = await engine.search(
          item.question,
          {
            scope: { qid: item.question_id },
            limit: 8,
            searchGraph: arm.graph,
            ...(arm.model ? { associativeModel: arm.model } : {}),
            ...(arm.params ? { associativeParams: arm.params } : {}),
          },
          semantic,
        );
        const dt = performance.now() - t0;
        const cues = ctx.associativeCues ?? [];
        const exposed = new Set([
          ...ctx.results.map((r) => r.memory.id),
          ...cues.map((c) => c.memoryId),
        ]);
        const hits = [...answerIds].filter((id) => exposed.has(id)).length;
        const getCost = classifyCueGetCost(cues, answerIds);
        const surfaceTokens = approxTokens(renderSearchSurface(ctx).length);
        buckets.get(arm.armId)!.push({
          recall: hits > 0 ? 1 : 0,
          cov: hits / answerIds.size,
          cueChars: ctx.associative?.disclosedCueChars ?? 0,
          usefulGets: getCost.usefulGets,
          wastedGets: getCost.wastedGets,
          tokens: surfaceTokens + approxTokens(getCost.extraChars) + getCost.wastedGets * 45,
          dt,
        });
      }
    } finally {
      await backend.close();
      removeTempDirectory(dir);
    }
  }

  return arms.map((arm) => {
    const rows = buckets.get(arm.armId)!;
    const f = (n: number) => Number(n.toFixed(4));
    return {
      armId: arm.armId,
      cases: rows.length,
      answerSessionRecallAt8: f(mean(rows.map((r) => r.recall))),
      multiEvidenceCoverage: f(mean(rows.map((r) => r.cov))),
      avgDisclosedCueChars: Number(mean(rows.map((r) => r.cueChars)).toFixed(1)),
      avgUsefulGets: f(mean(rows.map((r) => r.usefulGets))),
      avgWastedGets: f(mean(rows.map((r) => r.wastedGets))),
      avgTotalTokens: Math.round(mean(rows.map((r) => r.tokens))),
      p50Ms: Number(
        percentileNearestRank(
          rows.map((r) => r.dt),
          0.5,
        ).toFixed(3),
      ),
    };
  });
}

export async function evaluateDisclosureBudgetExperiment(input: {
  readonly heldoutWorlds: readonly BuiltDomainWorld[];
  readonly realHeldoutCases: readonly LongMemCase[];
  readonly gnnTrained: AssociativeScorerLike;
  readonly embedder?: LocalBgeHandle;
}): Promise<DisclosureExperimentResult> {
  return {
    structuredOperational: await evaluateStructuredDisclosure(
      input.heldoutWorlds,
      input.gnnTrained,
    ),
    realLongMemDense: await evaluateConversationDisclosure(
      input.realHeldoutCases,
      input.gnnTrained,
      input.embedder,
    ),
  };
}
