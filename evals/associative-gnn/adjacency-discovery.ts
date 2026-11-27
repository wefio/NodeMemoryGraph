import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { writeJsonAtomic } from "../../tools/parts/fs.ts";
import { requirePositiveInteger } from "../../tools/parts/numbers.ts";
import { mean, percentileNearestRank } from "../../tools/parts/stats.ts";
import {
  discoveryCases,
  loadConversations,
  maskedGroups,
  PAIR_FEATURES,
  PRIMARY,
  READS,
  TYPES,
  WINDOW,
  type Conversation,
  type DiscoveryCase,
  type PairCandidate,
  type TypedGroup,
} from "./adjacency-data.ts";
import {
  fitBinary,
  scoreBinary,
  sigmoid,
  type BinaryExample,
  type BinaryModel,
} from "./adjacency-model.ts";
import { openLocalBgeEmbedder } from "./bge-embedder.ts";

const ARMS = [
  "query_vector",
  "anchor_vector",
  "types_only",
  "utility_only",
  "utility_with_types",
] as const;
type Arm = (typeof ARMS)[number];
const TEST_MODES = ["frozen", "known_anchor"] as const;
type Mode = (typeof TEST_MODES)[number];

interface Prepared {
  readonly conversation: Conversation;
  readonly masked: readonly TypedGroup[];
  readonly train: readonly DiscoveryCase[];
  readonly test: Readonly<Record<Mode, readonly DiscoveryCase[]>>;
}

function prepare(conversation: Conversation): Prepared {
  const masked = maskedGroups(conversation);
  return {
    conversation,
    masked,
    train: discoveryCases(conversation, "training"),
    test: {
      frozen: discoveryCases(conversation, "frozen"),
      known_anchor: discoveryCases(conversation, "known_anchor"),
    },
  };
}

function typeScores(models: readonly BinaryModel[], candidate: Pick<PairCandidate, "features">) {
  return models.map((model) => sigmoid(scoreBinary(model, candidate.features)));
}

function utilityFeatures(candidate: PairCandidate, predicted: readonly number[] = []) {
  return [candidate.queryScore, candidate.vectorScore, ...candidate.features, ...predicted];
}

function hasPoolGold(item: DiscoveryCase) {
  return item.candidates.some(({ id }) => item.missedGold.includes(id));
}

function fitUtility(cases: readonly DiscoveryCase[], types?: readonly BinaryModel[]) {
  const rows: BinaryExample[] = [];
  for (const item of cases.filter(hasPoolGold)) {
    for (const candidate of item.candidates) {
      rows.push({
        features: utilityFeatures(candidate, types ? typeScores(types, candidate) : []),
        positive: item.missedGold.includes(candidate.id),
      });
    }
  }
  return fitBinary(rows);
}

function fit(train: readonly Prepared[]) {
  const typed = train.flatMap(({ masked }) => masked.flatMap(({ candidates }) => candidates));
  const types = TYPES.map((_, index) =>
    fitBinary(
      typed.map(({ features, labels }) => ({
        features,
        positive: labels[index]!,
      })),
    ),
  );
  const cases = train.flatMap(({ train }) => train);
  return {
    types,
    utility: fitUtility(cases),
    utilityWithTypes: fitUtility(cases, types),
    counts: { typed: typed.length, utilityCases: cases.filter(hasPoolGold).length },
  };
}

type Models = ReturnType<typeof fit>;

function rankMasked(group: TypedGroup, models: Models) {
  return TYPES.flatMap((type, index) => {
    const rows = group.candidates.map(({ id, features, labels }) => ({
      id,
      vector: features[0]!,
      model: scoreBinary(models.types[index]!, features),
      positive: labels[index]!,
    }));
    return (["vector", "model"] as const).map((arm) => ({
      conversation: group.conversation,
      source: group.source,
      type,
      arm,
      positives: group.ruleCounts[index]!,
      poolPositives: rows.filter(({ positive }) => positive).length,
      positions: rows
        .toSorted((a, b) => b[arm] - a[arm] || a.id.localeCompare(b.id))
        .flatMap(({ positive }, position) => (positive ? [position + 1] : [])),
    }));
  });
}

function scoreCandidate(candidate: PairCandidate, arm: Arm, models: Models) {
  switch (arm) {
    case "query_vector":
      return candidate.queryScore;
    case "anchor_vector":
      return candidate.vectorScore;
    case "types_only":
      return Math.max(...typeScores(models.types, candidate));
    case "utility_only":
      return scoreBinary(models.utility, utilityFeatures(candidate));
    case "utility_with_types":
      return scoreBinary(
        models.utilityWithTypes,
        utilityFeatures(candidate, typeScores(models.types, candidate)),
      );
  }
}

function rankDiscovery(item: DiscoveryCase, arm: Arm, models: Models) {
  const start = performance.now();
  const selected = item.candidates
    .map((candidate) => ({ candidate, score: scoreCandidate(candidate, arm, models) }))
    .sort((a, b) => b.score - a.score || a.candidate.id.localeCompare(b.candidate.id))
    .slice(0, READS);
  const rankMs = performance.now() - start;
  const links = selected.map(({ candidate, score }) => ({
    source: candidate.source,
    target: candidate.id,
    score,
    predictedTypes: typeScores(models.types, candidate),
    evidence: item.missedGold.includes(candidate.id),
    coEvidence:
      candidate.crossesSessions &&
      item.exposedGold.includes(candidate.source) &&
      item.missedGold.includes(candidate.id),
    annotated: item.question.evidence.includes(candidate.id),
  }));
  const gold = links.filter(({ evidence }) => evidence).length;
  return {
    arm,
    links,
    gold,
    top1: Number(links[0]?.evidence ?? false),
    coEvidence: links.filter(({ coEvidence }) => coEvidence).length,
    unconfirmed: links.filter(({ annotated }) => !annotated).length,
    fullEvidence: item.question.evidence.every(
      (id) => item.primary.includes(id) || links.some(({ target }) => target === id),
    ),
    rankMs,
  };
}

function withTexts(conversation: Conversation, ids: readonly string[]) {
  return [...new Set(ids)].map((id) => {
    const doc = conversation.byId.get(id)!;
    return { id, session: doc.sessionId, day: doc.eventTime, statement: doc.statement };
  });
}

function evaluateQuestion(
  item: DiscoveryCase,
  conversation: Conversation,
  mode: Mode,
  models: Models,
) {
  const eligible = item.missedGold.length > 0;
  const arms = eligible ? ARMS.map((arm) => rankDiscovery(item, arm, models)) : [];
  const referenced = arms.flatMap(({ links }) =>
    links.flatMap(({ source, target }) => [source, target]),
  );
  return {
    mode,
    conversation: item.conversation,
    id: item.question.id,
    question: item.question.question,
    category: item.question.category,
    evidence: item.question.evidence,
    primary: item.primary,
    exposedGold: item.exposedGold,
    missedGold: item.missedGold,
    pool: item.candidates.map(({ id }) => id),
    rulePositiveCount: item.rulePositiveCount,
    ruleMissedCount: item.ruleMissedCount,
    eligible,
    inPool: hasPoolGold(item),
    preparationMs: item.preparationMs,
    arms,
    sourceTurns: eligible
      ? withTexts(conversation, [...item.primary, ...item.question.evidence, ...referenced])
      : [],
  };
}

type Masked = ReturnType<typeof rankMasked>[number];
type Question = ReturnType<typeof evaluateQuestion>;

function evaluateHeldout(test: readonly Prepared[], models: Models) {
  return {
    masked: test.flatMap(({ masked }) => masked.flatMap((row) => rankMasked(row, models))),
    questions: test.flatMap(({ test, conversation }) =>
      TEST_MODES.flatMap((mode) =>
        test[mode].map((item) => evaluateQuestion(item, conversation, mode, models)),
      ),
    ),
  };
}

function summarizeMasked(rows: readonly Masked[]) {
  return Object.fromEntries(
    TYPES.map((type) => [
      type,
      Object.fromEntries(
        (["vector", "model"] as const).map((arm) => {
          const items = rows.filter(
            (row) => row.arm === arm && row.type === type && row.positives > 0,
          );
          const hit = (n: number) =>
            items.filter(({ positions }) => positions[0] !== undefined && positions[0] <= n).length;
          return [
            arm,
            {
              anchors: items.length,
              anchorsWithPoolPositive: items.filter(({ poolPositives }) => poolPositives > 0)
                .length,
              hit1: hit(1),
              hit3: hit(3),
              precision3: mean(
                items.map(({ positions }) => positions.filter((p) => p <= READS).length / READS),
              ),
              mrr50: mean(items.map(({ positions }) => (positions[0] ? 1 / positions[0] : 0))),
            },
          ];
        }),
      ),
    ]),
  );
}

function summarizeQuestionArms(eligible: readonly Question[]) {
  const baseline = eligible.map(({ arms }) => arms.find((row) => row.arm === "anchor_vector")!);
  return Object.fromEntries(
    ARMS.map((arm) => {
      const rows = eligible.map(({ arms }) => arms.find((row) => row.arm === arm)!);
      const count = (fn: (row: (typeof rows)[number], index: number) => boolean) =>
        rows.filter(fn).length;
      return [
        arm,
        {
          top1: rows.reduce((sum, row) => sum + row.top1, 0),
          hit3: count(({ gold }) => gold > 0),
          fullEvidence: count(({ fullEvidence }) => fullEvidence),
          gold: rows.reduce((sum, row) => sum + row.gold, 0),
          coEvidence: rows.reduce((sum, row) => sum + row.coEvidence, 0),
          reads: rows.reduce((sum, row) => sum + row.links.length, 0),
          unconfirmed: rows.reduce((sum, row) => sum + row.unconfirmed, 0),
          casesBeatingVector: count(({ gold }, index) => gold > baseline[index]!.gold),
          casesLosingToVector: count(({ gold }, index) => gold < baseline[index]!.gold),
          p95RankMs: percentileNearestRank(
            rows.map(({ rankMs }) => rankMs),
            0.95,
          ),
        },
      ];
    }),
  );
}

function summarizeQuestions(rows: readonly Question[]) {
  const eligible = rows.filter(({ eligible }) => eligible);
  const candidateCeiling = eligible.reduce(
    (sum, { missedGold, pool }) =>
      sum + Math.min(READS, missedGold.filter((id) => pool.includes(id)).length),
    0,
  );
  return {
    crossSessionQuestions: rows.length,
    questionsWithExposedEvidence: rows.filter(({ exposedGold }) => exposedGold.length > 0).length,
    eligible: eligible.length,
    inPool: eligible.filter(({ inPool }) => inPool).length,
    ceiling: candidateCeiling,
    p95PrepareMs: percentileNearestRank(
      eligible.map(({ preparationMs }) => preparationMs),
      0.95,
    ),
    methods: summarizeQuestionArms(eligible),
  };
}

export function runAdjacency(conversations: readonly Conversation[]) {
  assert.ok(conversations.length >= 2);
  assert.equal(new Set(conversations.map(({ id }) => id)).size, conversations.length);
  const prepared = conversations.map(prepare);
  const folds = Math.min(5, prepared.length);
  const masked: Masked[] = [];
  const questions: Question[] = [];
  const foldNotes = [];
  for (let fold = 0; fold < folds; fold += 1) {
    const train = prepared.filter((_, index) => index % folds !== fold);
    const test = prepared.filter((_, index) => index % folds === fold);
    const models = fit(train);
    const results = evaluateHeldout(test, models);
    masked.push(...results.masked);
    questions.push(...results.questions);
    foldNotes.push({
      train: train.map(({ conversation }) => conversation.id),
      test: test.map(({ conversation }) => conversation.id),
      models,
    });
  }
  assert.equal(
    questions.length,
    TEST_MODES.length * conversations.reduce((sum, { questions }) => sum + questions.length, 0),
  );
  return {
    folds: foldNotes,
    masked: summarizeMasked(masked),
    maskedTrials: masked,
    discovery: Object.fromEntries(
      TEST_MODES.map((mode) => [
        mode,
        summarizeQuestions(questions.filter((row) => row.mode === mode)),
      ]),
    ),
    byConversation: Object.fromEntries(
      conversations.map(({ id }) => [
        id,
        Object.fromEntries(
          TEST_MODES.map((mode) => [
            mode,
            summarizeQuestions(
              questions.filter((row) => row.mode === mode && row.conversation === id),
            ),
          ]),
        ),
      ]),
    ),
    questions,
  };
}

type Result = ReturnType<typeof runAdjacency>;

function formatMasked(result: Result) {
  return [
    "| Type | Arm | Positive in window | Hit@1 | Hit@3 | Precision@3 | MRR@50 |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: |",
    ...Object.entries(result.masked).flatMap(([type, arms]) =>
      Object.entries(arms).map(
        ([arm, row]) =>
          `| ${type} | ${arm} | ${row.anchorsWithPoolPositive}/${row.anchors} | ${row.hit1} | ${row.hit3} | ${row.precision3.toFixed(3)} | ${row.mrr50.toFixed(3)} |`,
      ),
    ),
  ];
}

function formatDiscovery(mode: string, row: Result["discovery"][string]) {
  return [
    `## ${mode}`,
    "",
    `${row.eligible} of ${row.crossSessionQuestions} cross-session questions have a missed target after an exposed gold turn. ${row.inPool} have one in the shared candidate window. The budgeted gold ceiling is ${row.ceiling}. Shared preparation p95 is ${row.p95PrepareMs.toFixed(2)} ms.`,
    "",
    "| Arm | Hits@1 | Hits@3 | New gold | Cross-session gold pairs | Exact reads | Unconfirmed | Wins / losses vs anchor vector | Rank p95 ms |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...Object.entries(row.methods).map(
      ([arm, metric]) =>
        `| ${arm} | ${metric.top1} | ${metric.hit3} | ${metric.gold} | ${metric.coEvidence} | ${metric.reads} | ${metric.unconfirmed} | ${metric.casesBeatingVector} / ${metric.casesLosingToVector} | ${metric.p95RankMs.toFixed(3)} |`,
    ),
    "",
  ];
}

function summary(result: Result) {
  return [
    "# Learned adjacency on LoCoMo",
    "",
    `Conversation-disjoint folds. Candidate window ${WINDOW}, frozen primary ${PRIMARY}, supplementary read cap ${READS}. Exact evidence is counted by official source turn IDs. Unconfirmed reads include records without a positive annotation.`,
    "",
    "## Masked rule links",
    "",
    ...formatMasked(result),
    "",
    ...Object.entries(result.discovery).flatMap(([mode, row]) => formatDiscovery(mode, row)),
    "[Per-conversation results, model weights, and original evidence turns](report.json)",
    "",
  ].join("\n");
}

async function main() {
  const { values } = parseArgs({
    options: {
      benchmark: { type: "string" },
      out: { type: "string" },
      conversations: { type: "string" },
    },
  });
  if (!values.benchmark || !values.out)
    throw new Error(
      "Usage: adjacency-discovery.ts --benchmark <root> --out <dir> [--conversations N]",
    );
  const root = resolve(values.benchmark);
  const out = resolve(values.out);
  const path = join(root, "official/LoCoMo/data/locomo10.json");
  const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
  const embedder = openLocalBgeEmbedder(join(root, "shared-embedding-cache.sqlite"), root);
  assert.ok(embedder, "Local BGE model or a populated cache is required");
  try {
    const conversations = await loadConversations(
      path,
      embedder,
      requirePositiveInteger(values.conversations ?? 10, "conversations"),
    );
    const result = runAdjacency(conversations);
    const report = {
      generatedAt: new Date().toISOString(),
      revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
      dirty: execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim() !== "",
      llmCalls: 0,
      source: { path, sha256: digest, embedding: embedder.indexId },
      options: {
        primary: PRIMARY,
        window: WINDOW,
        reads: READS,
        pairFeatures: PAIR_FEATURES,
        types: TYPES,
      },
      ...result,
    };
    mkdirSync(out, { recursive: true });
    writeJsonAtomic(join(out, "report.json"), report);
    writeFileSync(join(out, "summary.md"), summary(result), "utf8");
    console.log(`Wrote ${result.questions.length} question evaluations to ${out}`);
  } finally {
    embedder.close();
  }
}

if (import.meta.main) await main();
