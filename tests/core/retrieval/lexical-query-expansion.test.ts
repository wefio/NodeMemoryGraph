import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openMemoryBackend } from "../../../src/backends/open.ts";
import { MemoryEngine } from "../../../src/engine/engine.ts";
import { fusedBm25 } from "../../../src/engine/operators/fused-bm25.ts";
import {
  allowedOsaDistance,
  expandQueryTermsAgainstVocab,
  osaDistance,
} from "../../../src/engine/operators/lexical-query-expansion.ts";
import type { RerankCandidate } from "../../../src/engine/operators/rerank-types.ts";

function makeCandidate(id: string, statement: string, triggers: string[] = []): RerankCandidate {
  return {
    id,
    statement,
    combinedScore: 0,
    bm25: 0,
    vectorScore: 0,
    eventTime: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    sessionId: null,
    nodeId: "n",
    markers: triggers.map((term) => ({ kind: "recall_trigger", attributes: { term } })),
  };
}

function topId(candidates: readonly RerankCandidate[], scores: Float64Array): string | undefined {
  let bestIdx = -1;
  let best = 0;
  for (let i = 0; i < scores.length; i += 1) {
    if (scores[i]! > best) {
      best = scores[i]!;
      bestIdx = i;
    }
  }
  return bestIdx >= 0 ? candidates[bestIdx]!.id : undefined;
}

test("osaDistance handles insert, delete, substitute, transposition, and length thresholds", () => {
  assert.equal(allowedOsaDistance("a"), 0);
  assert.equal(allowedOsaDistance("abc"), 0);
  assert.equal(allowedOsaDistance("abcd"), 1);
  assert.equal(allowedOsaDistance("numkong"), 1);
  assert.equal(allowedOsaDistance("datafusion"), 2);
  assert.equal(allowedOsaDistance("记忆"), 0);

  assert.equal(osaDistance("datafusion", "datafusion", 2), 0);
  assert.equal(osaDistance("datafusoin", "datafusion", 2), 1); // transposition
  assert.equal(osaDistance("dxtafusion", "datafusion", 2), 1); // substitute
  assert.equal(osaDistance("nxmkong", "numkong", 1), 1); // substitute
  assert.equal(osaDistance("dtafusion", "datafusion", 2), 1); // insert
  assert.equal(osaDistance("dataffusion", "datafusion", 2), 1); // delete
  assert.equal(osaDistance("abcdef", "uvwxyz", 2), 3); // bounded exit
});

test("fusedBm25 supports prefix, substring, single-char, and OOV OSA fuzzy matching", () => {
  const candidates = [
    makeCandidate("df", "DataFusion query engine internals"),
    makeCandidate("nk", "NumKong SIMD vector math library"),
    makeCandidate("bm", "fusedBm25 ranking pipeline guide"),
    makeCandidate("c", "C language pointer semantics"),
    makeCandidate("zh", "节点记忆图谱架构说明"),
  ];

  // Prefix matching for typeahead.
  const prefixScores = fusedBm25(candidates, "dataf", {
    bm25fWeight: 1,
    qtfWeight: 1,
    lexicalMatch: { prefix: true, substring: true, fuzzy: true, singleChar: true },
  });
  assert.equal(topId(candidates, prefixScores), "df");

  // Substring matching for partial project / function names.
  const subScores = fusedBm25(candidates, "fusion", {
    bm25fWeight: 1,
    qtfWeight: 1,
    lexicalMatch: { prefix: true, substring: true, fuzzy: true, singleChar: true },
  });
  assert.equal(topId(candidates, subScores), "df");

  const fnScores = fusedBm25(candidates, "bm25", {
    bm25fWeight: 1,
    qtfWeight: 1,
    lexicalMatch: { prefix: true, substring: true, fuzzy: true, singleChar: true },
  });
  assert.equal(topId(candidates, fnScores), "bm");

  // Single-char CJK and single-char Latin.
  const cjkScores = fusedBm25(candidates, "图", {
    bm25fWeight: 1,
    qtfWeight: 1,
    lexicalMatch: { prefix: true, substring: true, fuzzy: true, singleChar: true },
  });
  assert.equal(topId(candidates, cjkScores), "zh");

  const latinScores = fusedBm25(candidates, "c", {
    bm25fWeight: 1,
    qtfWeight: 1,
    lexicalMatch: { singleChar: true },
  });
  assert.equal(topId(candidates, latinScores), "c");

  // OOV OSA misspellings (including first-letter/second-letter errors where prefix fallback fails).
  for (const [typo, expected] of [
    ["DataFusoin", "df"],
    ["DxtaFusion", "df"],
    ["NxmKong", "nk"],
  ] as const) {
    const fuzzyScores = fusedBm25(candidates, typo, { bm25fWeight: 1, qtfWeight: 1 });
    assert.equal(topId(candidates, fuzzyScores), expected, `expected ${typo} to match ${expected}`);
  }

  // Multi-term query fixes only the OOV term while preserving exact matching for valid terms.
  const expanded = expandQueryTermsAgainstVocab(
    ["datafusoin", "benchmark"],
    new Set(["datafusion", "benchmark", "benchmarks"]),
  );
  assert.ok(
    expanded.some(
      (e) => e.queryTerm === "datafusoin" && e.matchedTerm === "datafusion" && e.kind === "fuzzy",
    ),
  );
  assert.ok(
    expanded.some(
      (e) => e.queryTerm === "benchmark" && e.matchedTerm === "benchmark" && e.kind === "exact",
    ),
  );
  assert.equal(
    expanded.some((e) => e.queryTerm === "benchmark" && e.kind === "fuzzy"),
    false,
  );
});

test("exact matches always outrank fuzzy and prefix expansions", () => {
  const candidates = [
    makeCandidate("exact", "rust async runtime"),
    makeCandidate("prefix", "rustacean async runtime"),
    makeCandidate("fuzzy", "rast async runtime"),
  ];
  const scores = fusedBm25(candidates, "rust", {
    bm25fWeight: 1,
    qtfWeight: 1,
    lexicalMatch: { prefix: true, substring: true, fuzzy: true },
  });
  assert.equal(topId(candidates, scores), "exact");
  assert.ok(scores[0]! > scores[1]!);
});

test("SQLite end-to-end lexical search rescues single CJK char, substring, and OSA misspellings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nmg-lexical-exp-"));
  const backend = await openMemoryBackend({
    kind: "sqlite",
    path: join(dir, "memory.db"),
    namespace: "lex-exp",
  });
  let time = Date.parse("2026-12-29T10:00:00.000Z");
  const engine = new MemoryEngine(backend, () => {
    time += 1000;
    return new Date(time).toISOString();
  });
  try {
    await engine.remember({
      statement: "DataFusion query engine internals",
      evidence: "DataFusion query engine internals",
    });
    await engine.remember({
      statement: "NumKong SIMD library benchmarks",
      evidence: "NumKong SIMD library benchmarks",
    });
    await engine.remember({
      statement: "节点记忆图谱架构说明",
      evidence: "节点记忆图谱架构说明",
    });
    await engine.remember({
      statement: "DataFusion exact note with rust",
      evidence: "DataFusion exact note with rust",
    });

    const singleCjk = await engine.search("图", { limit: 5 });
    assert.ok(
      singleCjk.results.some((r) => r.memory.statement === "节点记忆图谱架构说明"),
      "single CJK char should retrieve matching memory via SQLite fallback",
    );

    const substring = await engine.search("fusion", { limit: 5 });
    assert.ok(
      substring.results.some((r) => r.memory.statement.includes("DataFusion")),
      "substring query should retrieve matching memory via trigram fallback",
    );

    for (const [typo, needle] of [
      ["DataFusoin", "DataFusion"],
      ["DxtaFusion", "DataFusion"],
      ["NxmKong", "NumKong"],
    ] as const) {
      const res = await engine.search(typo, { limit: 5 });
      assert.ok(
        res.results.some((r) => r.memory.statement.includes(needle)),
        `typo ${typo} should rescue ${needle}`,
      );
    }

    const exact = await engine.search("DataFusion", { limit: 5 });
    assert.ok(exact.results.length >= 2);
    assert.ok(exact.results.every((r) => r.memory.statement.includes("DataFusion")));
  } finally {
    await backend.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
