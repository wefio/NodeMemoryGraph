import assert from "node:assert/strict";
import test from "node:test";

import {
  exactLookupAnchor,
  ftsIndexedText,
  lexicalScore,
  rerankEqualScoresByQueryCoverage,
  searchTerms,
  surfaceTrigramExpression,
} from "../../../src/engine/operators/search-ranking.ts";

test("query coverage resolves lexical score ties without crossing score boundaries", () => {
  const candidates = [
    { id: "partial", score: 4, text: "Atlas project notes" },
    { id: "complete", score: 4, text: "Atlas project uses SQLite" },
    { id: "lower", score: 2, text: "Atlas project uses SQLite" },
  ];
  const rank = (items: typeof candidates) =>
    rerankEqualScoresByQueryCoverage(
      "Atlas project SQLite",
      items,
      (item) => item.score,
      (item) => item.text,
    );
  const ranked = rank(candidates);
  assert.deepEqual(
    ranked.map((item) => item.id),
    ["complete", "partial", "lower"],
  );
  assert.deepEqual(rank(ranked), ranked, "reranking is stable on repeated calls");
  assert.deepEqual(
    candidates.map((item) => item.id),
    ["partial", "complete", "lower"],
  );
});

test("searchTerms emits Han bigrams for 3- and 4-char Han tokens and mixed ASCII+Han tokens", () => {
  assert.deepEqual(searchTerms("记忆图谱"), ["记忆图谱", "记忆", "忆图", "图谱"]);
  assert.deepEqual(searchTerms("检索器"), ["检索器", "检索", "索器"]);
  assert.deepEqual(searchTerms("NMG记忆图谱"), ["NMG记忆图谱", "记忆", "忆图", "图谱"]);
});

test("surfaceTrigramExpression extracts verbatim anchors and 3+ Han runs without triggering prose exact lookup", () => {
  assert.equal(surfaceTrigramExpression("ordinary lexical prose"), "");
  assert.equal(surfaceTrigramExpression("图谱"), "");
  assert.equal(surfaceTrigramExpression('"exact phrase"'), '"exact phrase"');
  assert.equal(
    surfaceTrigramExpression("src/core/memory/sqlite-backend.ts"),
    '"src/core/memory/sqlite-backend.ts"',
  );
  assert.equal(surfaceTrigramExpression("v1.2.3"), '"v1.2.3"');
  assert.equal(surfaceTrigramExpression("ERR_CONNECTION_REFUSED"), '"err_connection_refused"');
  assert.equal(surfaceTrigramExpression("FulltextKnapsack"), '"fulltextknapsack"');
  assert.equal(surfaceTrigramExpression("记住 记忆图谱 和 检索器"), '"记忆图谱" OR "检索器"');
  assert.equal(surfaceTrigramExpression("Mention ONLY and ONLY four items."), "");
  assert.equal(surfaceTrigramExpression("Check summary: soon."), "");
  assert.equal(surfaceTrigramExpression("What happened in 2023 at 3pm on the 10th?"), "");
  assert.equal(surfaceTrigramExpression("Budget was $23,000 in the 1990s"), "");
  assert.equal(surfaceTrigramExpression("1.2.3 2023-05-08"), '"1.2.3" OR "2023-05-08"');
  assert.equal(surfaceTrigramExpression("sha256 node20 k8s"), '"sha256" OR "node20" OR "k8s"');
  assert.equal(surfaceTrigramExpression('"2023"'), '"2023"');
  assert.equal(surfaceTrigramExpression(".env"), '".env"');
  assert.equal(surfaceTrigramExpression("OOM"), '"oom"');
  assert.equal(exactLookupAnchor("记忆图谱检索方案"), undefined);
});

test("CJK bigrams and trigram substring extraction cover Japanese kana and Korean Hangul", () => {
  const indexedJa = ftsIndexedText("記憶データベースを構築した").split(/\s+/u);
  assert.ok(indexedJa.includes("デー"));
  assert.ok(indexedJa.includes("ータ"));
  const indexedKo = ftsIndexedText("데이터베이스를실행했다").split(/\s+/u);
  assert.ok(indexedKo.includes("데이"));
  assert.ok(indexedKo.includes("이터"));

  assert.deepEqual(searchTerms("データベース"), [
    "データベース",
    "デー",
    "ータ",
    "タベ",
    "ベー",
    "ース",
  ]);
  assert.deepEqual(searchTerms("데이터베이스"), [
    "데이터베이스",
    "데이",
    "이터",
    "터베",
    "베이",
    "이스",
  ]);
  assert.equal(surfaceTrigramExpression("記憶データベース"), '"記憶データベース"');
  assert.equal(surfaceTrigramExpression("검색엔진"), '"검색엔진"');
});

test("ftsIndexedText replaces CJK runs with TF-preserving bigrams without duplicating raw runs", () => {
  assert.equal(ftsIndexedText("plain english 42"), "plain english 42");
  assert.equal(ftsIndexedText("猫"), "猫");
  const mixed = ftsIndexedText("星尘计划 v2 星尘计划 猫");
  assert.equal(mixed, "星尘 尘计 计划 v2 星尘 尘计 计划 猫");
  assert.equal(mixed.includes("星尘计划"), false);
});

const rows = [
  {
    m_statement: "The Cedar museum opens next week.",
    n_canonical_name: "Cedar",
    n_summary: "museum",
    m_markers_json: "[]",
  },
  {
    m_statement: "A blue circle in the diagram.",
    n_canonical_name: "diagram",
    n_summary: "",
    m_markers_json: "[]",
  },
  {
    m_statement: "诊所明天开业。",
    n_canonical_name: "诊所",
    n_summary: "开业",
    m_markers_json: "[]",
  },
];

for (const query of ["cedar museum", "blue circle", "诊所 开业", "next week", "qxvnotfound", ""]) {
  test(`prepared query terms preserve exact lexical scores and ordering: ${query}`, () => {
    const prepared = Object.freeze(searchTerms(query));
    const original = [...prepared];
    const fallback = rows.map((row) => lexicalScore(query, row));
    const reused = rows.map((row) => lexicalScore(query, row, prepared));
    assert.deepEqual(reused, fallback);
    assert.deepEqual([...prepared], original);
    const order = (scores: number[]) =>
      scores
        .map((score, index) => ({ score, index }))
        .sort((a, b) => b.score - a.score || a.index - b.index);
    assert.deepEqual(order(reused), order(fallback));
  });
}
