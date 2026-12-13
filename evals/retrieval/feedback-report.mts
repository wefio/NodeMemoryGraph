/** Summarize aligned HTTP exports without publishing user text or query identifiers. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DATASET_NAMES, loadDataset, type DatasetName } from "./datasets.ts";
import { aggregate, scoreQuestion } from "./score.ts";

type Ranks = (number | null)[];
type Row = [string, string, Ranks, Ranks[], number, number, unknown, Ranks?, Ranks?, Ranks?];
type File = { budget: number; arms: string[]; corpora: Record<string, Row[][]> };
const [dir, root] = process.argv.slice(2);
if (!dir || !root) throw Error("Expected results directory and benchmark root");
const hit = (rank: number | null | undefined) => rank != null && rank <= 20;

function sourceRanks(name: DatasetName, rows: Row[]) {
  const ds = loadDataset(name, {}, join(root!, "official/OmniMemEval/data"));
  const messages = new Map<string, string[][]>();
  for (const c of ds.conversations) {
    const texts = messages.get(c.userId) ?? [];
    for (const m of c.messages) texts.push([m.content]);
    messages.set(c.userId, texts);
  }
  const questions = Array.from(
    Map.groupBy(
      ds.questions.filter((q) => q.golds.length),
      (q) => q.userId,
    ).values(),
  ).flat();
  assert.equal(questions.length, rows.length);
  return questions.map((q, i) => {
    assert.equal(q.id, rows[i]![0]);
    const ranks = scoreQuestion(
      { ...q, candidates: messages.get(q.userId) ?? [] },
      ds.direction,
    ).rankedGoldRanks;
    assert.equal(ranks.length, rows[i]![2].length);
    return ranks;
  });
}

function describe(rows: Row[], base: Row[], source: Ranks[]) {
  const metrics = aggregate(
    rows.map(([, category, ranks, , , contextChars]) => ({
      category,
      rankedGoldRanks: ranks,
      goldRanks: ranks,
      legacyHits: ranks.map(hit),
      contextChars,
    })),
    [5, 10, 20],
  );
  const times = rows.map((r) => r[4]).sort((a, b) => a - b);
  const changes = {
    gained: 0,
    lost: 0,
    up: 0,
    down: 0,
    multi: 0,
    complete: 0,
    completed: 0,
    broken: 0,
  };
  const audit = {
    outsideBoth: 0,
    gainedOutside: 0,
    lostOutside: 0,
    unobserved: 0,
    engineOnly: 0,
    renderOnly: 0,
    missingSource: 0,
    missedWithSource: 0,
  };
  function auditChannels(old: Row, j: number, gain: boolean, loss: boolean) {
    const d = old[8]?.[j],
      l = old[9]?.[j];
    if (d == null && l == null) audit.unobserved++;
    else if (!hit(d) && !hit(l)) {
      audit.outsideBoth++;
      if (gain) audit.gainedOutside++;
      if (loss) audit.lostOutside++;
    }
  }
  rows.forEach((row, i) => {
    const old = base[i]!;
    assert.deepEqual(row.slice(0, 2), old.slice(0, 2));
    assert.equal(row[2].length, old[2].length);
    assert.deepEqual(row[2], row[3][0]);
    if (row[2].length >= 2) {
      changes.multi++;
      const complete = row[2].every(hit),
        was = old[2].every(hit);
      if (complete) changes.complete++;
      if (complete && !was) changes.completed++;
      if (!complete && was) changes.broken++;
    }
    row[2].forEach((rank, j) => {
      const before = old[2][j];
      const gain = hit(rank) && !hit(before),
        loss = !hit(rank) && hit(before);
      if (gain) changes.gained++;
      if (loss) changes.lost++;
      if (hit(rank) && hit(before)) {
        if (rank! < before!) changes.up++;
        if (rank! > before!) changes.down++;
      }
      if (!source.length) return;
      if (source[i]![j] == null) audit.missingSource++;
      else if (!hit(rank)) audit.missedWithSource++;
      auditChannels(old, j, gain, loss);
      const engine = hit(row[7]?.[j]);
      if (engine !== hit(rank)) audit[engine ? "engineOnly" : "renderOnly"]++;
    });
  });
  const { questions, golds, recallAt, ndcgAt, mrrQuestion, meanContextChars } = metrics;
  return {
    questions,
    golds,
    recallAt,
    ndcgAt,
    mrrQuestion,
    meanContextChars,
    ms: [0.5, 0.95, 0.99].map((p) => times[Math.ceil(p * times.length) - 1]),
    ...changes,
    ...(source.length ? audit : {}),
  };
}

function summarize(files: readonly string[], english: boolean, visible = false) {
  const reference = visible ? "http-prefix" : "http-baseline";
  const all = new Map<string, Row[]>(),
    source: Ranks[] = [];
  for (const file of files) {
    const data: File = JSON.parse(
      readFileSync(join(dir!, (visible ? "visible-" : "pairs-") + file + ".json"), "utf8"),
    );
    assert.equal(data.budget, 4096);
    const b = data.arms.indexOf(reference);
    assert.ok(b >= 0);
    for (const [name, groups] of Object.entries(data.corpora)) {
      if (english) {
        assert.equal(name, file);
        source.push(...sourceRanks(name as DatasetName, groups[b]!));
      }
      data.arms.forEach((id, i) => all.set(id, (all.get(id) ?? []).concat(groups[i]!)));
    }
  }
  const base = all.get(reference)!;
  return Object.fromEntries(
    Array.from(all, ([id, rows]) => {
      assert.equal(rows.length, base.length);
      return [id, describe(rows, base, source)];
    }),
  );
}
process.stdout.write(
  JSON.stringify(
    {
      en: summarize(DATASET_NAMES, true),
      ...(process.argv.includes("--visible")
        ? { visible: summarize(DATASET_NAMES, false, true) }
        : {}),
      ...(process.argv.includes("--zh") ? { zh: summarize(["zh"], false) } : {}),
    },
    null,
    2,
  ),
);
