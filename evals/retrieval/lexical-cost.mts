import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteMemoryBackend } from "../../src/backends/sqlite/sqlite-backend.ts";
import { MemoryEngine } from "../../src/engine/engine.ts";
import { NMG_NAMED_RECIPES } from "../../src/scheduler/config/runtime-config.ts";
import { percentileNearestRank } from "../../scripts/lib/stats.ts";
import { removeTempDirectory } from "../../tests/helpers/temp-directory.ts";

const size = Number(process.argv[2] ?? 512),
  dimensions = Number(process.argv[3] ?? 1024),
  rounds = Number(process.argv[4] ?? 32);
for (const n of [size, dimensions, rounds]) assert(Number.isSafeInteger(n) && n > 0);
const en = "cat dog sun sea sky bee red car bus hat cup pen ice tea owl fox".split(" ");
const zh =
  "小花猫 小黄狗 红太阳 蓝海洋 蓝天空 小蜜蜂 红颜色 小汽车 公交车 小帽子 茶水杯 圆珠笔 小冰块 绿茶叶 猫头鹰 小狐狸".split(
    " ",
  );
const vector = (seed: number) => Array.from({ length: dimensions }, (_, i) => Math.sin(i + seed));
const directory = mkdtempSync(join(tmpdir(), "nmg-lexical-"));
const stores: SqliteMemoryBackend[] = [];

async function setup(name: string, words: string[], separator: string) {
  const backend = new SqliteMemoryBackend(join(directory, name + ".sqlite"), "controlled");
  stores.push(backend);
  const engine = new MemoryEngine(backend);
  const phrase = (i: number, n: number) =>
    Array.from({ length: n }, (_, j) => words[(i + j) % words.length]).join(separator);
  const inputs = Array.from({ length: size }, (_, i) => ({
    statement: phrase(i, 8) + " " + String(i).padStart(6, "0"),
    supersedeScan: false,
  }));
  const rows = [];
  for (let j = 0; j < size; j += 128)
    rows.push(...(await engine.rememberMany(inputs.slice(j, j + 128))));
  const docs = rows.map(({ memory: { id, statement } }) => ({ id, statement, text: statement }));
  backend.vectorIndex.save(
    "controlled",
    docs,
    docs.map((_, i) => vector(i + 1)),
  );
  const times = new Map<string, number[]>();
  const run = async (i: number) => {
    const counts = new Map<string, number>();
    const evaluationTrace = Object.assign(
      (phase: string, ms: number) => {
        if (i < 0) return;
        const values = times.get(phase) ?? [];
        values.push(ms);
        times.set(phase, values);
      },
      { count: (k: string, n: number) => counts.set(k, (counts.get(k) ?? 0) + n) },
    );
    const query = phrase(i + 16, 2);
    const semantic = { indexId: "controlled", mode: "hybrid" as const, vector: vector(i + 17) };
    const start = performance.now();
    await engine.search(
      query,
      {
        limit: 20,
        evaluationTrace,
        searchGraph: NMG_NAMED_RECIPES["unified-search-converged-v1"]!,
        rerankGraph: NMG_NAMED_RECIPES["converged-retrieval-v1"]!,
      },
      semantic,
    );
    evaluationTrace("search", performance.now() - start);
    assert.equal(counts.get("readCandidateRows"), size);
    assert.equal(counts.get("mlp"), size);
  };
  return {
    name,
    run,
    summary: () =>
      Object.fromEntries(
        [
          "sqliteBm25Responses",
          "converged_match",
          "sqliteVectorCursor",
          "sqliteVectorDecode",
          "sqliteVectorCosine",
          "search",
        ].map((k) => {
          const values = times.get(k)!;
          assert.equal(values?.length, rounds, k);
          return [
            k,
            { p50: percentileNearestRank(values, 0.5), p95: percentileNearestRank(values, 0.95) },
          ];
        }),
      ),
  };
}
try {
  const arms = [
    await setup("english", en, " "),
    await setup("chineseSpaced", zh, " "),
    await setup("chinese", zh, ""),
  ];
  for (let i = -6; i < rounds; i++)
    for (let j = 0; j < arms.length; j++) await arms[(i + 6 + j) % arms.length]!.run(i);
  process.stdout.write(
    JSON.stringify(
      {
        size,
        dimensions,
        rounds,
        milliseconds: Object.fromEntries(arms.map((a) => [a.name, a.summary()])),
      },
      null,
      2,
    ) + "\n",
  );
} finally {
  for (const backend of stores) await backend.close();
  removeTempDirectory(directory);
}
