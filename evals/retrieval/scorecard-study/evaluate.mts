/** Aggregate exact R@20 comparisons using NMG's retrieval evaluator. */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { aggregate } from "../score.ts";

const { values } = parseArgs({
  options: {
    input: { type: "string" },
    out: { type: "string" },
    report: { type: "string" },
  },
});
assert(values.input && values.out && values.report);
const input = JSON.parse(readFileSync(values.input, "utf8"));
const capture = JSON.parse(readFileSync(input.capture, "utf8"));
assert.equal(capture.revision, input.revision);
const arms = input.arms;
const cutoffs = [20, input.window];
const labels = {
  fixed: "生产固定配方",
  "whole-global": "整池训练·全局",
  "whole-query": "整池训练·按查询",
  "r20-global": "R@20 专训·全局",
  "r20-query": "R@20 专训·按查询",
};

function question(row, arm) {
  const goldRanks = row.scores[arm];
  return {
    category: row.category,
    goldRanks,
    rankedGoldRanks: goldRanks.map((rank) => (rank !== null && rank <= input.window ? rank : null)),
    legacyHits: goldRanks.map((rank) => rank !== null),
    contextChars: 0,
  };
}
function measure(rows, arm) {
  const m = aggregate(
    rows.map((r) => question(r, arm)),
    cutoffs,
  );
  assert.equal(m.questionsWithGolds, rows.length);
  return {
    r20: m.recallAt[20],
    n20: m.ndcgAt[20],
    all20: m.allAt[20],
    n100: m.ndcgAt[100],
    r100: m.recallAt[100],
  };
}
const mean = (values) => values.reduce((sum, x) => sum + x, 0) / values.length;
const hit = (rank) => rank !== null && rank <= 20;
function compare(rows, datasets, test, control, macro) {
  const byDataset = new Map(datasets.map((name) => [name, new Map()]));
  let entered = 0;
  let left = 0;
  for (const row of rows) {
    const userGroups = byDataset.get(row.dataset);
    const g = userGroups.get(row.userId) ?? { gain: 0, golds: 0 };
    const first = row.scores[control];
    const next = row.scores[test];
    g.golds += row.goldCount;
    for (let i = 0; i < row.goldCount; i += 1) {
      if (hit(first[i]) === hit(next[i])) continue;
      if (hit(next[i])) {
        entered += 1;
        g.gain += 1;
      } else {
        left += 1;
        g.gain -= 1;
      }
    }
    userGroups.set(row.userId, g);
  }
  const groups = [...byDataset.values()].map((group) => [...group.values()]);
  let seed = 2113;
  function draw(size) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 4294967296) * size);
  }
  const boot = Array.from({ length: 3000 }, () =>
    mean(
      groups.map((g) => {
        let gain = 0;
        let golds = 0;
        for (let i = 0; i < g.length; i += 1) {
          const item = g[draw(g.length)];
          gain += item.gain;
          golds += item.golds;
        }
        return gain / golds;
      }),
    ),
  ).sort((a, b) => a - b);
  return {
    test,
    control,
    entered,
    left,
    delta: macro[test].r20 - macro[control].r20,
    ci95: [boot[75], boot[2924]],
  };
}
const summaries = input.results.map(({ seed, rows }) => {
  assert.equal(rows.length, input.questions);
  const byDataset = Object.fromEntries(
    [...new Set(rows.map((r) => r.dataset))].map((dataset) => {
      const subset = rows.filter((r) => r.dataset === dataset);
      return [dataset, Object.fromEntries(arms.map((arm) => [arm, measure(subset, arm)]))];
    }),
  );
  const datasets = Object.keys(byDataset);
  const macro = Object.fromEntries(
    arms.map((arm) => [
      arm,
      Object.fromEntries(
        ["r20", "n20", "all20", "n100", "r100"].map((metric) => [
          metric,
          mean(datasets.map((dataset) => byDataset[dataset][arm][metric])),
        ]),
      ),
    ]),
  );
  for (const { dataset, metrics } of capture.datasets) {
    assert.equal(byDataset[dataset].fixed.r20, metrics.recallAt[20], "Fixed R@20 parity");
    assert.equal(byDataset[dataset].fixed.n100, metrics.ndcgAt[100], "Fixed nDCG@100 parity");
  }
  const comparisons = [
    compare(rows, datasets, "r20-global", "fixed", macro),
    compare(rows, datasets, "r20-query", "fixed", macro),
    compare(rows, datasets, "r20-query", "whole-query", macro),
    compare(rows, datasets, "r20-query", "r20-global", macro),
  ];
  return { seed, macro, byDataset, comparisons };
});
writeFileSync(
  values.out,
  JSON.stringify(
    {
      questions: input.questions,
      cutoffCouldChangeQuestions: input.cutoffCouldChangeQuestions,
      revision: input.revision,
      indexId: capture.indexId,
      datasets: capture.datasets.map(({ dataset, sha256, rows }) => ({
        dataset,
        sha256,
        questions: rows.length,
      })),
      labels,
      summaries,
      oracle: input.oracle,
    },
    null,
    2,
  ) + "\n",
);

const first = summaries[0];
const p = (x) => (x * 100).toFixed(3);
const d = (x) => (x >= 0 ? "+" : "") + p(x);
const table = (parts) => "| " + parts.join(" | ") + " |";
const md = [
  "# 针对 R@20 训练重排评分卡组合",
  "",
  "复用 " +
    input.questions +
    " 题的冻结候选池和上一轮按会话或用户分组的五折划分。主指标为五套数据等权平均的证据级 R@20。",
  "固定基础分和所有位置曲线。对词法精确性、近因性、轮次和会话各取 0.5、1 或 1.5 倍，共 81 组权重。",
  "",
  "逐题逐组运行与生产一致的贪心选择，记录真实进入前 20 的标注证据数。一条标注证据在同一题内只计一次。",
  "全局组直接在训练折选 R@20 最高的权重。按查询组用 12 单元的小网络预测各组相对生产配方的证据命中数变化，",
  "输入沿用上一轮的查询特征及候选池统计。每题仅用其他折训练得到的权重预测。三次复测只改变网络的随机种子。",
  "所有训练都在冻结候选池上离线进行。",
  "",
  "## 主实验（种子 4317）",
  "",
  table(["方法", "R@20", "nDCG@20", "完整证据命中率@20", "nDCG@100"]),
  table(["---", "---:", "---:", "---:", "---:"]),
  ...arms.map((arm) =>
    table([
      labels[arm],
      p(first.macro[arm].r20),
      p(first.macro[arm].n20),
      p(first.macro[arm].all20),
      p(first.macro[arm].n100),
    ]),
  ),
  "",
  "## 分数据集的 R@20（种子 4317）",
  "",
  table(["数据集", ...arms.map((arm) => labels[arm])]),
  table(["---", ...arms.map(() => "---:")]),
  ...Object.entries(first.byDataset).map(([name, m]) =>
    table([name, ...arms.map((arm) => p(m[arm].r20))]),
  ),
  "",
  "## 随机种子复测",
  "",
  table([
    "随机种子",
    ...arms.map((arm) => labels[arm]),
    "专训网络相对生产（百分点）",
    "95% 配对区间",
  ]),
  table(["---", ...arms.map(() => "---:"), "---:", "---:"]),
  ...summaries.map(({ seed, macro, comparisons }) => {
    const m = comparisons[1];
    return table([
      seed,
      ...arms.map((arm) => p(macro[arm].r20)),
      d(m.delta),
      m.ci95.map(d).join(" 至 "),
    ]);
  }),
  "",
  "## 配对差异（种子 4317）",
  "",
  "下表按每题证据标注计数。区间在各数据集内以用户或会话为单位重采样，反映固定折外预测之间的波动。",
  "",
  table(["比较", "进入前 20 的证据", "移出前 20 的证据", "宏平均变化（百分点）", "95% 配对区间"]),
  table(["---", "---:", "---:", "---:", "---:"]),
  ...first.comparisons.map((c) =>
    table([
      labels[c.test] + " 对比 " + labels[c.control],
      c.entered,
      c.left,
      d(c.delta),
      c.ci95.map(d).join(" 至 "),
    ]),
  ),
  "",
  "在这 81 组权重内，" + input.cutoffCouldChangeQuestions + " 道题的前 20 证据数随配权变化。",
  "逐题证据名次、所选权重和折编号见 ranks.json，三个种子的分数据集汇总及配对区间见 metrics.json。",
  "",
  "## 权重网格的提升空间",
  "",
  "逐题按证据真值从网格中选最好的组合，宏平均 R@20 为 " +
    p(mean(Object.values(input.oracle).map((run) => run.oracle))) +
    "%。",
  "能改善的问题数为 " +
    Object.values(input.oracle).reduce((sum, run) => sum + run.improvableQuestions, 0) +
    "。",
  "",
].join("\n");
writeFileSync(values.report, md);
process.stdout.write(md);
