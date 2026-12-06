# `chat-memory-benchmark-2.2` Independent Chinese Hold-Out Baseline and #221 Space Generalization

**English** · [简体中文](benchmark-2.2-zh-baseline-2026-12-06.zh-CN.md)

## Hold-Out Policy & Purpose

This record establishes the zero-tuning independent Chinese validation baseline on `chat-memory-benchmark-2.2` (`dev` split) for PR #222 (`codex/ranking-function-search`).

- **Strict hold-out discipline**: zero weights, thresholds, regexes, or ranking rules were fitted or adjusted on `benchmark-2.2`. This dataset is reserved solely as a final cross-lingual generalization check once a candidate ranking function has been selected on the English corpora.
- **Dataset slice**:
  - `809` dev queries total (`M01`: 7,043 dialogue turns / 571 sessions; `M02`: 5,413 long-letter turns / 471 sessions).
  - `628` queries carry non-empty `evidence_turns` (`M01`: 305 queries / 569 gold turns; `M02`: 323 queries / 606 gold turns; total `1,175` gold turns).
  - `181` queries have empty `evidence_turns` (abstention, control, and dispersed/prospective cases without turn-level evidence IDs) and are excluded from turn-recall scoring.
- **Causal guarantee**: every turn (`eventTime`) was ingested strictly in order, and every query was evaluated with `eventTimeTo` aligned to the query's `cutoff_turn` timestamp (verified `candidateTurn <= cutoff_turn` across all captured rows). Embeddings used unmodified `Qwen/Qwen3-Embedding-0.6B` (`Qwen/Qwen3-Embedding-0.6B@e84bb38b824d`).

## Evaluation Matrix Position

| Scoring Space | Ranking Function | Role | Key Observation (`R@20` / `R@100`) |
| :--- | :--- | :--- | :--- |
| Original space | Original ranking | Chinese baseline | `hybrid_qwen3`: **51.23%** / **68.43%** (`lexical`: 38.38% / 52.51%) |
| New space (#221 58-D) | Original / static English weights | Cross-lingual space check | Local rank jumps `10.0 → 19.0`; 1k local oracle `R@20` rises `64.77% → 66.30%`, but English fixed linear weights drop below production |
| New space (#221 58-D) | New ranking function | PR #222 target | **Pending** |

Raw summary artifacts: [benchmark-2.2-zh-baseline-2026-12-06.json](benchmark-2.2-zh-baseline-2026-12-06.json), [benchmark-2.2-zh-space-2026-12-06.json](benchmark-2.2-zh-space-2026-12-06.json).

---

## Part 1: Original Space + Original Ranking (`results`)

Run against unmodified NMG (`engine.search(q, { limit: 100, now })`):

| Arm | R@1 | R@5 | R@10 | R@20 | R@50 | R@100 | Any@20 | All@20 | Macro Persona R@20 | Latency (P50 / P95) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `lexical` | 11.57% | 25.70% | 32.26% | 38.38% | 44.85% | 52.51% | 52.39% | 30.89% | 38.24% | 12.6 ms / 34.4 ms |
| `hybrid_qwen3` | **14.64%** | **35.66%** | **43.40%** | **51.23%** | **59.91%** | **68.43%** | **62.26%** | **45.54%** | **51.09%** | 44.8 ms / 85.1 ms |

### Persona & Recency Breakdown (`hybrid_qwen3` vs `lexical`)

| Slice | Queries / Gold | `lexical` R@5 / R@20 / R@100 | `hybrid_qwen3` R@5 / R@20 / R@100 |
| :--- | :---: | :---: | :---: |
| `M01` (short chat) | 305 / 569 | 21.79% / 33.57% / 48.51% | 31.11% / 46.40% / 64.50% |
| `M02` (long letters) | 323 / 606 | 29.37% / 42.90% / 56.27% | 39.93% / 55.78% / 72.11% |
| `daily` (`<= 86400s`) | 206 / 341 | 32.84% / 50.15% / 63.93% | 43.11% / 59.53% / 75.95% |
| `longTerm` (`> 86400s`) | 422 / 834 | 22.78% / 33.57% / 47.84% | 32.61% / 47.84% / 65.35% |

### Key `content_tags` (`lexical R@20` / `hybrid R@20` / `hybrid R@100`)

- High recall: `真假前提孪生` (Q=56): `84.38% / 91.67% / 97.92%`, `敏感的事` (Q=49): `48.39% / 70.97% / 89.25%`, `第三方事实` (Q=103): `47.67% / 69.19% / 80.81%`, `偏好` (Q=65): `45.38% / 55.46% / 75.63%`.
- Rerank headroom: `暗考` (Q=295): `33.86% / 46.95% / 71.90%`, `相似事件` (Q=223): `40.91% / 52.60% / 72.08%`, `分散的线索` (Q=44): `37.33% / 49.33% / 68.00%`, `相对日期` (Q=186): `33.96% / 43.40% / 57.23%`, `时间约定` (Q=178): `35.94% / 44.06% / 58.13%`, `约定和欠账` (Q=114): `29.71% / 41.84% / 61.51%`.
- Stage-1 admission bottleneck: `到期主动提起` (Q=43): `0.00% / 0.00% / 1.10%`, `对照` (Q=53): `14.29% / 20.63% / 23.81%`, `时间题` (Q=43): `25.76% / 36.36% / 45.45%`.

---

## Part 2: New #221 58-D Scoring Space + Original / Static Weights

Replayed over the captured hybrid candidate pools (`meanPoolSize = 180.42`, pool union ceiling `allInPool = 70.64%`, `ceil5 = ceil20 = 70.64%`; tensor replay numerical parity `<= 1e-12` on all 628 queries, matching the setup from [scorecard-local-basis-search-2026-12-06.md](scorecard-local-basis-search-2026-12-06.md)).

### Cross-Lingual Feature-Family Activity

| Family | Cols | Mean Active Rate | Any Active Rate | Notes on Chinese Queries |
| :--- | :---: | ---: | ---: | :--- |
| `coarse3` | 3 | 38.48% | 100.00% | `termFts = 100%`, `trigramFts = 15.45%`, `vector = 0.0%` (merged coarse sum) |
| `fine13` | 13 | 70.04% | 100.00% | `bm25f/bm25Qtf/session/temporal = 100%`, `chronology = 99.68%`, `recency = 99.52%`, `concept = 97.29%`, `turn = 84.55%`, `intent = 14.65%`, `coverage = 14.49%`, `proximity = 0.80%`, `lineage = 0.0%` |
| `temporal16` | 16 | 0.00% | 0.00% | All 16 structured temporal matching columns inactive under this trace replay |
| `neighbor10` | 10 | 98.23% | 100.00% | 9 of 10 graph/Arnoldi neighbor columns `98.73%–100%`; `arnoldi2 = 83.60%` |
| `tensor16` | 16 | 26.21% | 100.00% | `pairMean1/termMax1/pairMax1/lexicalFeedbackDelta = 100%`, `ring4 = 17.99%`, `ring8 = 1.27%`, `ring16 = 0.16%`; vector/resolvent columns `0.0%` |

### Local Rank Expansion & 1,000-Draw Local Oracle

- **Per-query orthogonal basis rank**: `orig16` median `10.0` (mean `10.25`, min `7`, max `13`) -> `new58` median **19.0** (mean **18.62**, min `12`, max `24`). Even without `temporal16` active on Chinese, `neighbor10` + discrete `tensor16` features nearly double independent local scoring rank.
- **1,000-draw paired local oracle (`orig16` vs `new58`)**:

| Oracle Arm | R@5 | R@10 | R@20 | R@50 | R@100 | Macro Persona R@20 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `orig16_cone` | 54.21% | 58.81% | 62.98% | 68.43% | 70.55% | 62.81% |
| `new58_cone` | **55.83%** | **60.34%** | **64.43%** | **69.36%** | 70.55% | **64.26%** |
| `orig16_unc` | 55.49% | 61.11% | 64.77% | 69.11% | 70.64% | 64.58% |
| `new58_unc` | **57.53%** | **63.32%** | **66.30%** | **70.38%** | 70.64% | **66.12%** |

On `new58_unc`, `longTerm R@10` increases `+3.11 pt` (`55.76% → 58.87%`) and `M01 R@5` increases `+2.29 pt` (`50.09% → 52.37%`), reaching `93.85%` of the `70.64%` pool ceiling at `@20`.

### Fixed Zero-Shot Transfer of English-Trained Weights

| Fixed Policy (in captured pool) | R@5 | R@10 | R@20 | R@50 | R@100 | Macro Persona R@20 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `orig_16_prod_order` (production rerank order) | **37.70%** | **46.04%** | **53.36%** | **62.89%** | **67.57%** | **53.20%** |
| `orig_16_default` | 27.15% | 36.09% | 45.53% | 54.98% | 61.87% | 45.34% |
| `new_58_plus_025` (parameter-free `+0.25`) | 26.98% | 35.83% | 45.19% | 54.89% | 61.87% | 45.00% |
| `new_58_plus_100` (parameter-free `+1.00`) | 26.64% | 35.66% | 44.34% | 54.81% | 61.70% | 44.17% |
| `new_58_en_k20` (English K=20 best `draw 539`) | 27.49% | 36.00% | 44.77% | 51.91% | 57.96% | 44.60% |
| `new_58_en_k5` (English K=5 best `draw 1878`) | 25.28% | 32.26% | 38.72% | 46.81% | 55.15% | 38.61% |

Expanding the 58-D scoring space transfers cross-lingually in capacity (`new58_unc` reaches `66.30%`), whereas transplanting fixed English static linear weights fails to beat `orig_16_default` at `R@20` and falls far behind production's segmented/nonlinear rerank (`53.36%`), reinforcing PR #222's goal of finding a general ranking function rather than a single global static weight vector.

---

## Suitability Assessment for PR #222

- **Why it is valuable as a final sentinel**:
  1. Uncontaminated and cross-lingual (pure Chinese, dual persona styles: noisy short chat `M01` and dense long letters `M02`).
  2. Far from saturated (`R@20 ≈ 51%–53%` vs `66.30%` local oracle ceiling gives ~13 points of headroom for reranking alone).
  3. High coverage of implicit (`暗考`), dispersed (`分散的线索`), and time-anchored queries while retaining literal twin checks (`真假前提孪生` `91.67%`).
- **Caveats to respect when evaluating PR #222**:
  1. Never tune hyperparameters on it (`2` synthetic personas only).
  2. Evaluate rerank efficiency relative to the stage-1 pool ceiling (`70.64%`), since prospective reminders (`到期主动提起` `1.10%` @100) miss stage-1 admission rather than failing rerank.
  3. Because `temporal16` is `0.0%` under the current trace on Chinese, this split tests ranking-function and neighborhood/tensor generalization, not Chinese temporal extraction.
  4. The `181` unlabeled queries require end-to-end answer/abstention evaluation rather than turn recall.
