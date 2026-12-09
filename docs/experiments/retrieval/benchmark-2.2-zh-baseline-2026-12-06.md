# `chat-memory-benchmark-2.2` Independent Chinese Hold-Out Baseline and #221 Space Generalization

**English** · [简体中文](benchmark-2.2-zh-baseline-2026-12-06.zh-CN.md)

## Hold-Out Policy & Purpose

This record establishes the zero-tuning independent Chinese validation baseline on `chat-memory-benchmark-2.2` (`dev` split) for PR #222 (`codex/ranking-function-search`), covering both the original Chinese baseline and cross-lingual generalization across all #221 representation stages (58-D scoring space, full-corpus 67-D QKV replay, 203-D auto-generated QKV combinations, and complete signed offset span & retrieval).

- **Strict hold-out discipline**: zero weights, thresholds, regexes, or ranking rules were fitted or adjusted on `benchmark-2.2`. This dataset is reserved solely as a final cross-lingual generalization check once a candidate ranking function has been selected on the English corpora.
- **Dataset slice**:
  - `809` dev queries total (`M01`: 7,043 dialogue turns / 571 sessions; `M02`: 5,413 long-letter turns / 471 sessions).
  - `628` queries carry non-empty `evidence_turns` (`M01`: 305 queries / 569 gold turns; `M02`: 323 queries / 606 gold turns; total `1,175` gold turns).
  - `181` queries have empty `evidence_turns` (abstention, control, and dispersed/prospective cases without turn-level evidence IDs) and are excluded from turn-recall scoring.
- **Causal & parity guarantees**: every turn (`eventTime`) was ingested strictly in order, and every query was evaluated with `eventTimeTo` aligned to the query's `cutoff_turn` timestamp (verified `candidateTurn <= cutoff_turn`). Coarse calibration vs `hybridCandidates` (`Qwen/Qwen3-Embedding-0.6B@e84bb38b824d`) matches `components[:, 0]` to `maxCoarseDiff <= 1.78e-15`, and all 628 queries pass `<= 1e-12` numerical parity on tensor and QKV operators.

## Evaluation Matrix Position

| Scoring Space | Ranking Function | Role | Key Observation (`R@20` / `R@100`) |
| :--- | :--- | :--- | :--- |
| Original space | Original ranking | Chinese baseline | `hybrid_qwen3`: **51.23%** / **68.43%** (`lexical`: 38.38% / 52.51%) |
| New space (#221 58-D → QKV 67-D → `menu203` → offset span) | Original / static English & random sparse menus | Cross-lingual space check | Global `S20` rank climbs `37 → 46 → 101` (`new58_cone` local oracle `68.77%`, `new58_unc` `68.94%`), whereas single English static linear weights drop slightly below production |
| New space (#221 / QKV) | New ranking function | PR #222 target | **Pending** |

Raw summary artifacts: [benchmark-2.2-zh-baseline-2026-12-06.json](benchmark-2.2-zh-baseline-2026-12-06.json), [benchmark-2.2-zh-space-2026-12-06.json](benchmark-2.2-zh-space-2026-12-06.json), [benchmark-2.2-zh-qkv-2026-12-06.json](benchmark-2.2-zh-qkv-2026-12-06.json).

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

## Part 2: #221 58-D Scoring Space (`space_results`)

Replayed over captured hybrid candidate pools (`meanPoolSize = 180.41`, pool union ceiling `allInPool = 70.64%`, `ceil5 = ceil20 = 70.64%`; framework matches [scorecard-local-basis-search-2026-12-06.md](scorecard-local-basis-search-2026-12-06.md)).

### Cross-Lingual Feature-Family Activity

| Family | Cols | Mean Active Rate | Any Active Rate | Notes on Chinese Queries |
| :--- | :---: | ---: | ---: | :--- |
| `coarse3` | 3 | 71.82% | 100.00% | `vector = 100%`, `termFts = 100%`, `trigramFts = 15.45%` |
| `fine13` | 13 | 70.04% | 100.00% | `bm25f/bm25Qtf/session/temporal = 100%`, `chronology = 99.68%`, `recency = 99.52%`, `concept = 97.29%`, `turn = 84.55%`, `intent = 14.65%`, `coverage = 14.49%`, `proximity = 0.80%`, `lineage = 0.0%` |
| `temporal16` | 16 | 0.00% | 0.00% | All 16 structured temporal matching columns inactive on this Chinese trace |
| `neighbor10` | 10 | 98.23% | 100.00% | 9 of 10 graph/Arnoldi neighbor columns `98.73%–100%`; `arnoldi2 = 83.60%` |
| `tensor16` | 16 | 76.21% | 100.00% | All 8 vector/resolvent columns (`turnVector..timeResolvent`) + `pairMean1/termMax1/pairMax1/lexicalFeedbackDelta` are `100%`; `ring4 = 17.99%`, `ring8 = 1.27%`, `ring16 = 0.16%`, `ringBeyond16 = 0.0%` |

### Local Rank Expansion & 1,000-Draw Local Oracle

- **Per-query orthogonal basis rank**: `orig16` median `11.0` (mean `11.25`, min `8`, max `14`) → `new58` median **26.0** (mean **25.19**, min `17`, max `31`).
- **1,000-draw paired local oracle (`orig16` vs `new58`)**:

| Oracle Arm | R@5 | R@10 | R@20 | R@50 | R@100 | Macro Persona R@20 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `orig16_cone` | 58.64% | 63.57% | 66.89% | 70.04% | 70.64% | 66.75% |
| `new58_cone` | **61.79%** | **65.70%** | **68.77%** | **70.30%** | 70.64% | **68.62%** |
| `orig16_unc` | 61.11% | 65.62% | 68.26% | 70.38% | 70.64% | 68.11% |
| `new58_unc` | **61.45%** | **66.21%** | **68.94%** | **70.55%** | 70.64% | **68.78%** |

Under `new58_cone`, `longTerm R@5` jumps `+4.20 pt` (`53.24% → 57.43%`) and `longTerm R@20` jumps `+2.28 pt` (`63.31% → 65.59%`); `new58_unc` reaches `97.59%` of the `70.64%` pool ceiling at `@20`.

### Fixed Zero-Shot Transfer of English-Trained Weights

| Fixed Policy (in captured pool) | R@5 | R@10 | R@20 | R@50 | R@100 | Macro Persona R@20 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `orig_16_prod_order` (production rerank order) | **37.70%** | **46.04%** | **53.36%** | **62.89%** | **67.57%** | **53.20%** |
| `orig_16_default` | **37.70%** | **46.04%** | **53.36%** | **62.89%** | **67.57%** | **53.20%** |
| `new_58_en_k20` (English K=20 best `draw 539`) | 36.51% | 45.28% | 52.60% | 61.87% | 67.49% | 52.44% |
| `new_58_en_k5` (English K=5 best `draw 1878`) | 36.68% | 44.17% | 51.23% | 60.17% | 66.81% | 51.08% |
| `new_58_plus_025` (parameter-free `+0.25`) | 36.26% | 44.09% | 51.23% | 60.68% | 67.23% | 51.10% |
| `new_58_plus_100` (parameter-free `+1.00`) | 32.34% | 40.68% | 48.00% | 58.13% | 66.72% | 47.86% |

---

## Part 3: Later #221 QKV Stages (`qkv_results`)

All three later #221 QKV evaluations (`qkv_replay`, `qkv_factor_replay` `menu203`, and `qkv_offset_span` + 7-arm `qkv_offset_retrieval`) replayed on all 628 Chinese hold-out queries without re-fitting or re-selecting expressions on Chinese.

### 1. Full-Corpus QKV Replay (58-D → 67-D / `prior62`)

- **Operator parity & speed**: all 24 legacy directions reconstruct with `maxAbsoluteError = 5.55e-17` and `maxCenteredError = 5.65e-17`; sparse fused execution P50 / P95 latency is `0.010 ms / 0.013 ms` (materialized batch `0.097 ms / 0.121 ms`).
- **9 new QKV directions are 100% active on Chinese** (`newDirectionActiveRate = 1.0`) with strong global orthogonal residuals relative to the 58-D span: `signedTurn16 = 0.9905`, `pastLexFutureVector = 0.8876`, `componentVector = 0.7487`, `future8 = 0.7288`, `past8 = 0.6643`, `gaussian12 = 0.1885`, `exponential20 = 0.1844`, `gaussian3 = 0.1677`, `relationCross = 0.0203`.
- **Rank & zero-shot `menus()` replay** (`107` control vs `179` extended profiles, `67,196` profile-query checks):
  - Global `S20Rank`: `37 (old53)` / `37 (reconstructed)` → **`46 (extended 67-D)`** (`+9` full independent directions).
  - Per-query local rank median: `26.0 → 31.0` (all 628 queries gain `+2` to `+9` dimensions; 129 gain all `+9`).
  - `changedGreedyPrefixes = 0`, `changedTop20Sets = 0`, macro `oracle R@20` rises `63.35% → 63.78%` (micro `63.49% → 63.91%`, reachable gold turns `765 → 767`, `+2` net).

### 2. 203-D Auto-Combination Space (`menu203`)

Replaying the frozen English `menu203` canonical generated index set (`191` generated columns appended to `67` baseline columns = `258` cols; `216` total unique `generate()` expressions):

- **Chinese activity**: `146 / 216` generated graphs and `135 / 191` English menu expressions are non-zero on at least one Chinese query; mean per-query active rate across the 191 English-selected expressions is `39.16%`, led by `max` (`14 / 15` ever active, `63.00%` mean query rate) and `subtract` (`28 / 30`, `63.00%`), followed by `relation` (`28 / 42`, `35.88%`), `saturate` (`4 / 6`, `35.88%`), `offset` (`66 / 108`, `34.31%`), and `multiply` (`6 / 15`, `8.76%`). `120` generated expressions carry global orthogonal residual `> 1e-3` beyond `prior62`.
- **Rank scaling**: global `S20Rank` climbs from `prior62 = 46` to **`menu203EnglishCols = 101`** (`all283 = 104`); slot-60 local tail rank median expands `25.0 (old53) → 30.0 (prior62) → 38.0 (menu203)`; median active columns during retrieval rise from `42.0` to **`113.0`**.

### 3. Complete Offset Dictionary Span & 7-Arm Retrieval (`1066`-D Counterpart)

- **`qkv_offset_span` on Chinese pools**: within the compact `100`-limit truncated hybrid pools (mean `180.41` candidates), the largest turn offset radius is `16` (vs `120` on unbounded English full-corpus pools), yielding a `192`-column 6-channel offset dictionary with `78` non-zero columns and spectral rank **`68`** at `1e-5 / 1e-6 / 1e-7`:
  - Single-channel ranks: `vector = 32`, `neighbor.single = 31`, `coverage = 14`, `proximity = 1`, `event.queryCoverage = 0`, `mentions.endpoints = 0` (`temporal16 = 0`).
  - Sign split: `past = 35`, `future = 33`; radius progression: `r<=1: 7`, `r<=4: 25`, `r<=8: 47`, `full: 68`.
- **Matched 7-arm sparse retrieval** (`64` profiles, `5 ms` & `20 ms` time caps both finish `64/64` profiles, so `equalCount == timeCaps`):

| Arm | Active Cols Median | `cone` R@20 (Macro / Micro) | `cone` char4k / 16k (Macro) | `real` R@20 (Macro / Micro) | `real` char4k / 16k (Macro) | Setup / R@20 P50 (ms) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `prior62` | 42.0 | **67.18% / 67.32%** | **67.12%** / 69.93% | 66.50% / 66.64% | 66.54% / 70.10% | 0.08 / 1.84 |
| `menu203` | 113.0 | 67.17% / 67.32% | 66.86% / 69.93% | **66.83% / 66.98%** | **66.79%** / 69.93% | 0.91 / 2.69 |
| `radius4` | 51.0 | 67.11% / 67.23% | 66.95% / **70.10%** | 66.67% / 66.81% | 66.13% / **70.26%** | 0.23 / 2.01 |
| `radius16..full` | 51.0 | 67.11% / 67.23% | 66.95% / **70.10%** | 66.68% / 66.81% | 66.04% / **70.26%** | 0.21 / 1.98 |

---

## Suitability Assessment for PR #222

- **Why it is valuable as a final sentinel**:
  1. Uncontaminated and cross-lingual (pure Chinese, dual persona styles: noisy short chat `M01` and dense long letters `M02`).
  2. Far from saturated for deployable single ranking policies: current production/single English weights score `51%–53%` `@20`, while multi-direction sampling (`67.18%`) and `new58_unc` (`68.94%`) reach `95%–98%` of the `70.64%` pool ceiling — exposing a clear ~15-point gap for PR #222's ranking function to close.
  3. High coverage of implicit (`暗考`), dispersed (`分散的线索`), and time-anchored queries while retaining literal twin checks (`真假前提孪生` `91.67%`).
- **Caveats to respect when evaluating PR #222**:
  1. Never tune hyperparameters on it (`2` synthetic personas only).
  2. Evaluate rerank efficiency relative to the stage-1 pool ceiling (`70.64%`), since prospective reminders (`到期主动提起` `1.10%` @100) miss stage-1 admission rather than failing rerank.
  3. Because `temporal16` is `0.0%` under the current trace on Chinese, this split tests ranking-function and neighborhood/tensor/QKV generalization, not Chinese temporal extraction.
  4. The `181` unlabeled queries require end-to-end answer/abstention evaluation rather than turn recall.
