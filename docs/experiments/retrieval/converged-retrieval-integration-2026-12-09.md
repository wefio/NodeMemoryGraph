# Converged retrieval integration

[English](converged-retrieval-integration-2026-12-09.md) | [简体中文](converged-retrieval-integration-2026-12-09.zh-CN.md) · [Terms](converged-retrieval-integration-2026-12-09.terms.yaml)

## Scope and protocol

This report records the full `MemoryEngine` comparison of the enabled converged graph with packed lexical, Topology B and B+literal controls. EN uses 2,639 frozen questions. The ZH run is explicitly `REPEATED_CROSS_LINGUAL_CHECK_NOT_UNSEEN_BLIND_TEST`, with 628 questions from M01/M02 and the already-built Qwen3-Embedding-0.6B query vectors. Live scoring does not read gold labels or dataset categories.

The final score is the Topology-B-anchored, scale-invariant bounded MLP documented in the [decision record](../../decisions/implemented/2026-12-09-converged-retrieval-architecture.md). Default and named budgeted graphs were measured against the same frozen stores. Benchmarks measure full `MemoryEngine.search`, with embeddings supplied from cache before timing.

## Full-engine results

### English (2,639 questions, 5,365 gold items)

| Arm | micro R@5 | micro R@10 | micro R@20 | corpus-macro R@20* | 4K budget recall | 16K budget recall | P50 ms | P95 ms | P99 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Converged default | 40.84% | 50.66% | 59.37% | 65.55% | 54.26% | 68.72% | 19.56 | 25.52 | 31.37 |
| Converged, 4K packed at exponent 0.75 | 36.33% | 47.83% | 55.34% | 63.00% | 58.43% | 58.43% | 16.18 | 21.84 | 25.57 |
| Converged, 16K packed at exponent 0.75 | 36.33% | 48.18% | 56.79% | 64.00% | 58.43% | 73.22% | 17.21 | 22.90 | 26.53 |
| Topology B | 39.03% | 48.41% | 57.06% | 64.00% | 52.73% | 65.76% | 15.64 | 20.43 | 24.69 |
| B + literal | 38.70% | 47.98% | 56.31% | 63.00% | 51.59% | 64.88% | 16.48 | 22.04 | 28.65 |
| Packed lexical rollback | 38.77% | 48.91% | 57.17% | 65.00% | 52.32% | 65.68% | 33.15 | 75.20 | 89.27 |

`Corpus-macro` is the unweighted mean over corpus recall, not question-level macro recall.

### Chinese repeated cross-lingual check (628 questions, 1,175 gold turn labels)

| Arm | raw micro R@20 | candidate-pool ceiling | conditional R@20 / ceiling | 4K budget recall | 16K budget recall | P50 ms | P95 ms | P99 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Converged default | 30.21% | 38.13% | 79.2% | 30.98% | 36.26% | 130.70 | 236.00 | 265.88 |
| Converged, 4K | 25.28% | 29.79% | 84.1% | 30.04% | 30.04% | 130.83 | 234.32 | 258.98 |
| Converged, 16K | 27.06% | 34.98% | 78.3% | 30.04% | 34.98% | 129.81 | 233.94 | 255.31 |
| Topology B | 30.55% | 39.06% | 79.2% | 31.74% | 36.77% | 96.10 | 184.82 | 214.32 |
| B + literal | 30.13% | 38.04% | 78.5% | 31.66% | 36.34% | 114.70 | 215.25 | 244.84 |
| Packed lexical rollback | 30.47% | 38.04% | 79.4% | 31.91% | 36.51% | 240.99 | 519.75 | 594.98 |

Candidate-pool ceiling is the corpus-weighted fraction of gold turn labels present among all candidates in the full returned evaluation window. Conditional recall divides raw R@20 hits by those reachable gold hits. This is a candidate reachability diagnostic, not full-store recall.

> [!WARNING]
> Chinese is a repeated cross-lingual check, not an unseen/blind test. Budget recalls measure budget-selected context, not rank-20 recall.

## Offline training evidence and interpretation

Store-grouped 5-fold CV over the frozen English exported pool selected the bounded MLP family. Its OOF family score before the final post-hoc Topology B anchor was R@20 58.55%. The earlier 59.40% for the final combined formula is a full-fit training-pool replay, not OOF. The corrected full-engine English run yielded R@20 59.37%. The final anchor-plus-bounded model was not retrained through nested OOF; the family CV result is model-family selection evidence, not an unbiased estimate of the final pipeline.

## Latency, memory, and writes

The English converged default P95 was 25.52 ms versus 75.20 ms for packed lexical. On the Chinese repeated check, Topology B had higher raw R@20 (30.55% vs 30.21%) and lower P95 (184.82 vs 236.00 ms).

Run-level maximum sampled RSS was 1,879,900,160 bytes for EN and 646,086,656 bytes for ZH. The deterministic 160-row write/WAL comparison reported equal WAL bytes (19,607,112) and database growth (3,256,320 bytes) for packed lexical and converged. Its P95 was 20.97 ms packed vs 87.42 ms converged; repeat the write measurement before causal attribution. The search graph changes no schema or index.

## Decision and follow-up

The converged default is retained provisionally: it improved full-engine English micro R@20 by 2.20 percentage points over packed lexical while reducing English P95 by 49.68 ms. Chinese favors Topology B on raw R@20 and latency, so this is an explicit EN/ZH tradeoff, not universal superiority. Repeat the write benchmark. A complete nested OOF evaluation of the final anchored bounded model remains open.

## Artifacts

- Machine-readable summary: `converged-retrieval-integration-2026-12-09.json`
- Full-engine outputs: `converged_eval/engine-en-ceiling.json`, `engine-zh-ceiling-v2.json`, `write-results.json` in conversation scratch.
- Contract tests: `tests/core/converged-retrieval.test.ts`.
