import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { writeJsonAtomic } from "../../tools/parts/fs.ts";
import { requirePositiveInteger } from "../../tools/parts/numbers.ts";
import { mean, percentileNearestRank } from "../../tools/parts/stats.ts";
import {
  LOCOMO_ADJACENCY,
  maskedGroups,
  PERSONA_ADJACENCY,
  PRIMARY,
  READS,
  WINDOW,
  type AdjacencyStudy,
  type Conversation,
} from "./adjacency-data.ts";
import { fitRelationTypes, loadLocomoInputs } from "./adjacency-discovery.ts";
import { fitBinary, scoreBinary, type BinaryModel } from "./adjacency-model.ts";
import { loadPersonaConversations, PERSONA_QUESTION_LIMIT } from "./adjacency-personamem.ts";
import { openLocalBgeEmbedder } from "./bge-embedder.ts";
import {
  makeArena,
  ordered,
  RULE_ARMS,
  selectWithRules,
  selectWithState,
  STATE_ARMS,
  trainingRows,
  type RuleArm,
  type Selection,
  type StartingPoint,
  type StateArm,
  type TaskArena,
} from "./task-state-selection.ts";

const STARTS = ["actual", "known_anchor"] as const;
type Arm = RuleArm | StateArm;

interface Prepared {
  readonly id: string;
  readonly arenas: readonly TaskArena[];
  readonly masked: ReturnType<typeof maskedGroups>;
}

function prepare(conversation: Conversation, study: AdjacencyStudy): Prepared {
  return {
    id: conversation.id,
    arenas: conversation.questions.flatMap((question) =>
      STARTS.map((point) => makeArena(conversation, question, study, point)),
    ),
    masked: maskedGroups(conversation),
  };
}

function train(groups: readonly Prepared[], study: AdjacencyStudy) {
  const rows = groups.flatMap(({ arenas }) => arenas.flatMap(trainingRows));
  const { models: links } = fitRelationTypes(
    groups.flatMap(({ masked }) => masked),
    study,
  );
  return {
    utility: fitBinary(rows),
    links,
    states: rows.length,
    positiveStates: rows.filter(({ positive }) => positive).length,
  };
}

type Models = ReturnType<typeof train>;

function outcome(arena: TaskArena, arm: Arm, run: () => Selection) {
  const start = performance.now();
  const selection = run();
  const rankMs = performance.now() - start;
  const pool = new Map(arena.pool.map((row) => [row.doc.id, row]));
  const primaryIds = new Set(arena.primary.map(({ id }) => id));
  assert.ok(selection.ids.length <= READS && new Set(selection.ids).size === selection.ids.length);
  assert.ok(selection.ids.every((id) => pool.has(id) && !primaryIds.has(id)));
  const hitIds = selection.ids.filter((id) => arena.question.evidence.includes(id));
  return {
    arm,
    reads: selection.ids,
    states: selection.stateIds,
    rankMs,
    hitIds,
    firstHit: selection.ids.length > 0 && hitIds.includes(selection.ids[0]!),
    complete: arena.question.evidence.every((id) => primaryIds.has(id) || hitIds.includes(id)),
    outsideRules: hitIds.filter((id) => pool.get(id)!.rule === 0).length,
    forgetHit: arena.question.forgetEvidence?.some((id) => hitIds.includes(id)),
  };
}

type Outcome = ReturnType<typeof outcome>;

function evaluateState(arena: TaskArena, model: BinaryModel) {
  const score = (features: readonly number[]) => scoreBinary(model, features);
  const rows = STATE_ARMS.map((arm) =>
    outcome(arena, arm, () => selectWithState(arena, arm, score)),
  );
  const original = ordered(arena.pool, ({ query }) => query).slice(0, READS);
  assert.deepEqual(
    rows[0]!.reads,
    original.map(({ doc }) => doc.id),
    "The query-only mask must preserve the original vector ranking",
  );
  assert.equal(
    rows[2]!.reads[0],
    rows[3]!.reads[0],
    "Frozen and updated states must agree before the first read",
  );
  return rows;
}

function evaluate(arena: TaskArena, models: Models, group: string) {
  const state = evaluateState(arena, models.utility);
  const rules =
    arena.startingPoint === "actual"
      ? RULE_ARMS.map((arm) => outcome(arena, arm, () => selectWithRules(arena, arm, models.links)))
      : [];
  const primary = arena.primary.map(({ id }) => id);
  const pool = arena.pool.map(({ doc, rule }) => ({ id: doc.id, rule }));
  const gold = arena.question.evidence;
  const missing = gold.filter((id) => !primary.includes(id));
  return {
    group,
    id: arena.question.id,
    category: arena.question.category,
    updated: arena.question.updated,
    start: arena.startingPoint,
    primary,
    gold,
    missing,
    pool,
    missingInPool: missing.filter((id) => pool.some((candidate) => candidate.id === id)),
    outsideRulesInPool: missing.filter((id) =>
      pool.some((candidate) => candidate.id === id && candidate.rule === 0),
    ),
    poolCeiling: Math.min(
      READS,
      missing.filter((id) => pool.some((candidate) => candidate.id === id)).length,
    ),
    prepMs: arena.prepareMs,
    state,
    rules,
  };
}

type Trial = ReturnType<typeof evaluate>;
type Family = "state" | "rules";

function metrics(outcomes: readonly Outcome[], baseline: readonly Outcome[]) {
  const counts = outcomes.map(({ hitIds }) => hitIds.length);
  return {
    questions: outcomes.length,
    hit1: outcomes.filter(({ firstHit }) => firstHit).length,
    hit3: counts.filter((count) => count > 0).length,
    gold: counts.reduce((sum, hits) => sum + hits, 0),
    complete: outcomes.filter(({ complete }) => complete).length,
    outsideRules: outcomes.reduce((sum, { outsideRules }) => sum + outsideRules, 0),
    forgetHits: outcomes.filter(({ forgetHit }) => forgetHit).length,
    meanReads: mean(outcomes.map(({ reads }) => reads.length)),
    wins: counts.filter((count, index) => count > baseline[index]!.hitIds.length).length,
    losses: counts.filter((count, index) => count < baseline[index]!.hitIds.length).length,
    p95RankMs: percentileNearestRank(
      outcomes.map(({ rankMs }) => rankMs),
      0.95,
    ),
  };
}

function groupedOutcomes(trials: readonly Trial[], family: Family) {
  const arms = family === "state" ? STATE_ARMS : RULE_ARMS;
  const baseline = trials.map((row) => row[family].find(({ arm }) => arm === arms[1])!);
  return Object.fromEntries(
    arms.map((arm) => [
      arm,
      metrics(
        trials.map((row) => row[family].find((item) => item.arm === arm)!),
        baseline,
      ),
    ]),
  );
}

function summarize(trials: readonly Trial[], family: Family) {
  return {
    questions: trials.length,
    poolWithGold: trials.filter(({ missingInPool }) => missingInPool.length > 0).length,
    goldCeiling: trials.reduce((sum, { poolCeiling }) => sum + poolCeiling, 0),
    p95PrepMs: percentileNearestRank(
      trials.map(({ prepMs }) => prepMs),
      0.95,
    ),
    arms: groupedOutcomes(trials, family),
  };
}

function summaries(trials: readonly Trial[]) {
  const actual = trials.filter(({ start }) => start === "actual");
  const byStart = (start: StartingPoint) => {
    const rows = trials.filter((trial) => trial.start === start && trial.missing.length > 0);
    return summarize(rows, "state");
  };
  const actualNoAnchor = actual.filter(({ gold, missing }) => gold.length === missing.length);
  const changedByRead = actual.filter(
    ({ state }) => state[2]!.reads.slice(1).join(",") !== state[3]!.reads.slice(1).join(","),
  );
  return {
    tables: {
      rules_actual: summarize(actual, "rules"),
      state_actual_missing: byStart("actual"),
      state_known_anchor_missing: byStart("known_anchor"),
      state_no_annotated_primary: summarize(actualNoAnchor, "state"),
    },
    dynamicChanges: {
      actual: actual.length,
      changed: changedByRead.length,
      improved: changedByRead.filter(
        ({ state }) => state[3]!.hitIds.length > state[2]!.hitIds.length,
      ).length,
      regressed: changedByRead.filter(
        ({ state }) => state[3]!.hitIds.length < state[2]!.hitIds.length,
      ).length,
    },
  };
}

export function runTaskStateExperiment(
  conversations: readonly Conversation[],
  study: AdjacencyStudy,
) {
  assert.ok(
    conversations.length >= 2 &&
      new Set(conversations.map(({ id }) => id)).size === conversations.length,
  );
  const prepared = conversations.map((conversation) => prepare(conversation, study));
  const foldCount = Math.min(prepared.length, 5);
  const trials: Trial[] = [];
  const folds = [];
  for (let fold = 0; fold < foldCount; fold += 1) {
    const training = prepared.filter((_, index) => index % foldCount !== fold);
    const heldOut = prepared.filter((_, index) => index % foldCount === fold);
    const models = train(training, study);
    for (const { id, arenas } of heldOut) {
      for (const arena of arenas) trials.push(evaluate(arena, models, id));
    }
    folds.push({
      train: training.map(({ id }) => id),
      heldOut: heldOut.map(({ id }) => id),
      models,
    });
  }
  const questions = conversations.reduce(
    (sum, conversation) => sum + conversation.questions.length,
    0,
  );
  assert.equal(trials.length, questions * STARTS.length);
  const byGroup = Object.fromEntries(
    conversations.map(({ id }) => [id, summaries(trials.filter(({ group }) => group === id))]),
  );
  return { folds, ...summaries(trials), byGroup, trials };
}

type Result = ReturnType<typeof runTaskStateExperiment>;

function renderSummary(result: Result, dataset: string) {
  return [
    `# Task-state evidence selection on ${dataset}`,
    "",
    `Whole-group holdout, common window ${WINDOW}, primary ${PRIMARY}, up to ${READS} supplementary reads. Results count annotated source turns. Timing covers shared in-memory preparation and scoring separately.`,
    "",
    ...Object.entries(result.tables).flatMap(([name, row]) => [
      `## ${name}`,
      "",
      `${row.questions} questions, ${row.poolWithGold} with a residual target in the shared window, ${row.goldCeiling} gold turns at the budget ceiling. Preparation p95 ${row.p95PrepMs.toFixed(2)} ms.`,
      "",
      "| Arm | Hit @1 | Hit @3 | New gold | All evidence | New gold outside rules | Mean reads | Paired wins / losses | Rank p95 ms |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
      ...Object.entries(row.arms).map(
        ([arm, value]) =>
          `| ${arm} | ${value.hit1} | ${value.hit3} | ${value.gold} | ${value.complete} | ${value.outsideRules} | ${value.meanReads.toFixed(2)} | ${value.wins} / ${value.losses} | ${value.p95RankMs.toFixed(3)} |`,
      ),
      "",
    ]),
    `Read updates changed ${result.dynamicChanges.changed}/${result.dynamicChanges.actual} actual trajectories after their common first read. On those trajectories, D added more gold than C in ${result.dynamicChanges.improved} cases and less in ${result.dynamicChanges.regressed} cases.`,
    "",
    "[Folds, frozen primary IDs, common windows, and read-state traces](report.json)",
    "",
  ].join("\n");
}

async function main() {
  const { values } = parseArgs({
    options: {
      dataset: { type: "string" },
      benchmark: { type: "string" },
      out: { type: "string" },
      conversations: { type: "string" },
    },
  });
  assert.ok(
    values.dataset === "locomo" || values.dataset === "personamem",
    "Use --dataset locomo|personamem",
  );
  assert.ok(values.benchmark && values.out, "Use --benchmark <root> --out <directory>");
  const root = resolve(values.benchmark);
  const out = resolve(values.out);
  const limit = values.conversations
    ? requirePositiveInteger(values.conversations, "conversations")
    : undefined;
  const persona = values.dataset === "personamem";
  const embedder = openLocalBgeEmbedder(join(root, "shared-embedding-cache.sqlite"), root);
  assert.ok(embedder);
  try {
    const data = persona
      ? await loadPersonaConversations(
          join(root, "official/OmniMemEval/data/personamem_v2"),
          embedder,
          PERSONA_QUESTION_LIMIT,
          limit,
        )
      : await loadLocomoInputs(root, embedder, limit ?? 10);
    const result = runTaskStateExperiment(
      data.conversations,
      persona ? PERSONA_ADJACENCY : LOCOMO_ADJACENCY,
    );
    const report = {
      generatedAt: new Date().toISOString(),
      revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
      dirty: execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim() !== "",
      dataset: values.dataset,
      source: { path: data.path, sha256: data.sha256, embedding: embedder.indexId },
      alignment: data.alignment,
      llmCalls: 0,
      budget: { window: WINDOW, primary: PRIMARY, reads: READS },
      ...result,
    };
    mkdirSync(out, { recursive: true });
    writeJsonAtomic(join(out, "report.json"), report);
    writeFileSync(
      join(out, "summary.md"),
      renderSummary(result, persona ? "PersonaMem v2" : "LoCoMo"),
      "utf8",
    );
    console.log(`Wrote ${result.trials.length} task-state evaluations to ${out}`);
  } finally {
    embedder.close();
  }
}

if (import.meta.main) await main();
