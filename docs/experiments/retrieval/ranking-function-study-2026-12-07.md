# Query–Memory Property Correspondence, Pooling/Tensor-IDF Ranking, Weight Polytopes, and Rubber-Band Budget Selection

**English** · [简体中文](ranking-function-study-2026-12-07.zh-CN.md)

## 1. Research Objective & Relation to `arXiv:2610.24341`

Building on the PR #221 representation stack (58-D scoring space, QKV factorization, full signed offset span, and MILP joint reachability), this PR #222 study investigates **whether deployable, label-free ranking and evidence-selection functions emerge naturally from the mathematical correspondence between query properties $Q$, independent memory properties $M$, addressing-axis pooling $P$, and high-dimensional weight-region geometry** — rather than training supervised rankers or predicting point weights.

### Separation: Paper-Verified Facts vs NMG High-D Hypotheses

| Source | Verified Conclusion / Empirical Fact | NMG High-D Extension / Hypothesis Tested Here |
| :--- | :--- | :--- |
| **arXiv:2610.24341** (`thomsonreuters/query-based-rrf`, 1-D WRRF $w_q \in [0,1]$ across 4 datasets & 4 retrievers) | 1. Per-query optimal fusion weights form **set-valued intervals** (point, contiguous interval, disjoint multi-intervals, or $\emptyset$ for 18–30% unreachable queries).<br>2. Standard uniform RRF ($w=0.5$) falls inside the primary optimal interval $\mathcal{I}_q$ for 10–38% of queries.<br>3. Headroom above RRF is substantial (0.15–0.22 on MS MARCO/NQ), yet 74/128 dynamic predictors recover $<25\%$ in most configs.<br>4. Latency tiers: T0/T1 sub-ms CPU vs T2 (~5.2–8.5 ms encoder GPU) vs T3 (~205–225 ms LLM). | 1. In $d$-dimensional NMG scoring spaces ($d \in [10, 478]$), does the fixed Top-K set define **convex polytopes and multi-region unions**, and why does structured `menu203` outperform raw `offset_full` under finite sparse search?<br>2. Do queries with similar independent property vectors $Q_q$ share overlapping effective weight regions without manual categories or weight supervision?<br>3. Can unsupervised `(Q, M)` coupling, address-axis pooling, Tensor IDF, dynamic residual coverage, and convex rubber-band character budgets close the gap toward offline oracle ceilings? |

Frozen research inputs (all 5 English corpora: 151 stores, 2,639 queries, 5,365 gold turns) plus one-shot zero-tuning hold-out check on [benchmark-2.2-zh-baseline-2026-12-06.md](benchmark-2.2-zh-baseline-2026-12-06.md) (`chat-memory-benchmark-2.2-dev`: 628 labeled queries, 1,175 gold turns). Consolidated metrics: [ranking-function-study-2026-12-07.json](ranking-function-study-2026-12-07.json).

---

## 2. Formally Proven Invariants (Lean 4.36.0)

In `evals/retrieval/ranking-study/RankingInvariants.lean` (`lean` exit code `0`, zero `sorryAx` across `propext`/`Quot.sound`/`Classical.choice`), we formally verified:

1. **Inactive-channel non-interference** (`inactive_channel_noninterference`): any zero-response ($x_d = 0$) or zero-weight ($w_d = 0$) channel preserves exact inner-product scores.
2. **Symmetric channel permutation invariance** (`channel_swap_sum_invariance`, `dotProd_swap`): permuting channels leaves paired `(w, x)` contractions and symmetric sums invariant.
3. **Positive diagonal scaling invariance** (`positive_diagonal_scaling_invariance`, `positive_weight_scale_preserves_order`): positive per-coordinate scaling combined with inverse unconstrained weight rescaling preserves pairwise ranking order identically.
4. **Fixed Top-K polytope convexity** (`topk_region_convex`): any integer convex combination of feasible weights attaining margin $m$ on all separating hyperplanes $d \in \text{diffs}$ remains in the fixed Top-K region with scaled margin $(a + b)m$.
5. **Rubber-band potential convexity & monotonicity** (`quadDelta_nonneg`, `quadDelta_monotone`, `pwlDelta_nonneg`, `pwlDelta_monotone`): both quadratic ($c^2$) and piecewise-linear hinge ($c + \gamma \max(0, c - u_0)$) budget potentials produce non-negative marginal penalties that monotonically increase with already-consumed budget $c_1 \le c_2$.

---

## 3. Experiment 1: Operator Factorization & Independent `(Q, M)` Property Spaces

All 69 PR #221 directions (`60` unified + `9` QKV) and `216` unique `qkv_factor` expressions factor cleanly into the 5 operator classes without introducing extra NLP or LLM models:

- **69-direction role counts**: `reduce_eval = 69`, `relation_match = 49`, `memory_only = 44`, `query_only = 34`, `address_only = 34`.
- **216 generated expression counts**: `150` `offset`/`relation` addressing ops, `36` nonlinear reductions (`saturate`/`multiply`/`max`), `30` linear contrasts (`subtract`).
- **Independent Query Space $Q$** (`2,639 × 17`, zero candidate scores or gold leakage, zero synthetic query neighbor axes): full numerical rank `17` (`conditionNumberStd = 14.43`), PCA energy rank `rank90Var = 10`, `rank95Var = 12`, `rank99Var = 14`, participation ratio `8.15`. Between-corpus variance share is `31.29%`, leaving `68.71%` genuine within-corpus query variation.
- **Independent Memory Space $M$** (`66,661 × 14`): SVD reveals `rank1e10Std = 12` (`rank90Var = 7`, `rank95Var = 8`, participation ratio `5.62`) because two nominal coordinate pairs coincide structurally in the stores (`m_logSessionSize` vs `m_logNodeSize`, and `m_hasEventDay` vs `m_hasTimeNeighbor`).
- **Offline `Q ↔ M` Gold-Delta Coupling Diagnostic**:
  - Gold memories independently exhibit longer, rarer-vocabulary profiles than non-gold memories (`m_tfNormL2 = -0.5027`, `m_meanIdf = +0.2070`, `m_maxIdf = +0.1742`, `m_logCharLen = +0.1448`, `m_relOrdinal = -0.0644`).
  - Specific query needs correlate directly with which independent memory properties separate gold evidence: `q_meanIdf ↔ m_maxIdf` (`r = +0.3370`), `q_rareTermFraction ↔ m_rareTermShare` (`r = +0.2053`), `q_logWordLen ↔ m_logCharLen` (`r = -0.2228`), and `q_hasWhen ↔ m_relOrdinal` (`r = -0.0995`; temporal queries pull earlier timeline memories, `-0.1072` vs `-0.0644` overall).

---

## 4. Experiment 2: Addressing-Axis Pooling, Tensor IDF, Scopes & Invariances

Evaluated across all `2,639` English queries (`prodFull`: `N_mean = 511.6`, vs `prodStage1Pool`: `N_mean = 159.4`, pool ceiling `83.99%`).

### Key English Macro Results (All 5 Corpora, Zero Training / Zero Labels)

| Operator / Baseline | Macro R@5 | Macro R@20 | Micro R@20 | Macro char4k | Macro char16k | Macro All@20 | P50 (ms) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `prodFull` (production nonlinear order, full store) | 47.23% | **64.57%** | **57.22%** | **59.24%** | **69.16%** | **59.05%** | — |
| `prodStage1Pool` (frozen stage-1 pool order) | 46.75% | 64.46% | — | — | — | 58.68% | — |
| `static_default_58` (slot-60 uncalibrated sum) | 32.14% | 57.35% | 48.31% | 53.23% | 64.72% | 50.61% | 1.04 |
| `route_a_only` (pure $Q \leftrightarrow M$, zero match $R$) | 3.00% | 10.26% | 8.37% | 9.13% | 16.07% | 7.52% | 0.07 |
| **`pool_max_u_58`** ($\max_d u_d$ unit-scaled) | **47.39%** | 62.82% | 55.28% | **58.45%** | 67.45% | 56.18% | 1.04 |
| **`pool_max_u_67`** ($\max_d u_d$ incl. 9 QKV dirs) | **47.39%** | 62.82% | 55.30% | 58.44% | 67.53% | 56.21% | 1.20 |
| **`pool_p90_excess_58`** (mean $\max(0, u_d - p_{90,d})$) | 43.94% | **63.15%** | **55.88%** | 57.16% | **68.17%** | **57.94%** | 1.04 |
| `pool_effcount_58` ($1 / \log(1 + \text{PR}_d)$ IDF) | 42.46% | 62.23% | 54.87% | 55.50% | 66.53% | 57.43% | 1.04 |
| `pool_sum_z_58` (standardized mean) | 43.03% | 62.22% | 55.02% | 55.97% | 67.11% | 57.28% | 1.04 |
| `tidf_cont_58` (continuous response IDF) | 42.91% | 61.53% | 54.20% | 56.17% | 66.42% | 56.72% | 1.04 |
| `tidf_tail_58` ($p_{90}$ tail survival IDF) | 42.85% | 61.27% | 54.13% | 55.23% | 65.76% | 55.77% | 1.04 |
| `pool_whiten_58` (covariance-whitened sum) | 29.00% | 45.05% | 37.32% | 42.55% | 54.77% | 37.75% | 1.04 |
| `tidf_dedup_58` (covariance-deduplicated TIDF) | 31.11% | 50.52% | 42.74% | 46.88% | 59.19% | 43.79% | 1.04 |

- **Highlighted per-corpus wins without any training**: on `beam`, `pool_p90_excess_58` hits `R@20 = 35.77%` (`+2.16 pt` above `prodFull` `33.61%`) and on `halumem` hits `83.06%` (`char4k = 87.70%`); on `longmemeval`, `pool_max_u_58` reaches `R@5 = 89.41%` (`+2.35 pt` above `prodFull` `87.06%`).
- **Scope difference (`candidate_pool` vs `full_corpus`)**: computing min-ptp / continuous IDF inside the stage-1 coarse candidate pool lifts `pool_mean_u_58` `61.71% → 62.23%` (`tidf_cont_58`: `61.53% → 62.45%`) by filtering ~350 unrelated background memories before normalization.
- **Invariance & Rarity Diagnostics (`200` queries)**: zero-channel insertion and permutation drift are `0.0` and `9.77e-15`; duplicating a channel 5× drops naive Tensor IDF correlation to `0.9546` while regularized covariance deduplication preserves `0.999989`; global row rolling leaves DF identical (`maxGlobalRollDfDiff = 0.0`). Critically, **max-channel prominence separates gold with `AUROC = 0.9119`, whereas raw inverse mean-activity rarity scores `AUROC = 0.0575`** (strongly anti-correlated with relevance!).

### Negated Hypotheses in Experiment 2

1. **Covariance whitening / correlation deduplication (`pool_whiten_58`, `tidf_dedup_58`) severely degrades real retrieval (`-12 to -17 pt`)**: despite satisfying algebraic duplicate-invariance (`0.999989`), `(Corr + 0.25 I)^{-1}` crushes strongly agreed-upon positive lexical/neighbor consensus channels while amplifying weak uncorrelated noise signals.
2. **Pure Route A (`Q ↔ M` without match tensor $R$) cannot retrieve alone (`R@20 = 10.26%`)**: independent query/memory statistics provide soft priors (`route_a_only` is fast at `0.07 ms`) but require relationship matching to locate specific facts.

---

## 5. Experiments 3 & 4: Effective Weight Polytopes, Query Correspondence & Coordinate Geometry

Stratified sample across all 5 English corpora (`150` queries targeted, `145` with valid non-empty active gold separations):

| Coordinate Space | Active Cols Med | Rank Med | Cond Med | Cone M90 (Gaussian) | Real M90 (Gaussian) | Real Distinct Opt Regions | Sparse-64 Best Recall | Sparse-64 M90 | Stability $\sigma=0.5$ | Eval Med (ms) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `orig16` | 10.0 | 9.0 | 17.6 | 0.732 | **0.289** | 1.15 | 65.5% | **0.596** | 0.825 | 221.9 |
| `old53` (58 cols) | 37.5 | 27.0 | 318.2 | 0.768 | 0.259 | 1.23 | 72.1% | 0.563 | 0.948 | 310.5 |
| `prior62` (67 cols) | 46.5 | 36.0 | 1,580.2 | **0.784** | 0.256 | 1.25 | 75.0% | 0.530 | **0.950** | 343.5 |
| `menu203` (258 cols) | 188.0 | 116.0 | 9,197.9 | 0.778 | 0.228 | 1.29 (max 4) | **76.1%** | 0.419 | 0.934 | 736.4 |
| `offset_full` | 478.0 | 204.5 | 6,768.6 | 0.726 | 0.203 | **1.63** (max 3) | 72.4% | **0.263** | 0.995 | 996.1 |

- **Why `menu203` beats `offset_full` under finite sparse search**: expanding from `menu203` (`188` active cols, `rank 116`) to raw `offset_full` (`478` active cols, `rank 204.5`) shrinks the `sparse64` near-optimal hit probability mass from **`0.419 → 0.263`** (and `coneM90` `0.778 → 0.726`, `realM90` `0.228 → 0.203`) while raising evaluation cost (`736 → 996 ms`) and starving 0.25s MILP solvers (`mipConeBestMeanRatio` drops `0.356 → 0.035`). Structured operators preserve high cone mass (`0.778–0.784`) alongside expressiveness (`sparse64 = 76.1%`).
- **Multi-region polytopes generalize WRRF intervals**: distinct optimal label-coverage regions average `1.15 → 1.63` (up to `4`) across coordinates; Chebyshev LP margins widen cleanly with dimension (`orig16 = 0.833 → old53 = 1.695 → prior62 = 1.807 → menu203 = 1.933` unconstrained) and push perturbation stability at $\sigma = 0.5$ from `82.5%` up to `95.0%`.
- **Statistically Significant `Q ↔ Region` Correspondence ($p = 0.0150$)**: across `435` within-corpus `Q`-nearest-neighbor pairs vs `435` random pairs (zero category labels), cross-transferring Chebyshev optimal weights achieves coverage ratio **`0.6009`** vs **`0.5374`** (`+6.36 pt`), `>=90%` optimal hit rate **`50.11%`** vs **`44.37%`**, and weight cosine **`0.2268`** vs **`0.1750`** (`1,000`-permutation $p = 0.01499$).
- **Weight-space projection explains why `tidf_cont` outperforms `tidf_dedup`**: projecting `tidf_cont` yields Chebyshev cosine **`+0.1312`** (`60.69%` hit inside `>=90%` optimal region, mean signed margin **`+0.0223`**), whereas `tidf_dedup` points negatively away from the Chebyshev center (**`-0.0716`**, only `45.52%` hit rate, margin `+0.0048`).

---

## 6. Experiments 5 & 6: Dynamic Residual Selection & Rubber-Band Character Budget

Across all `2,639` English queries (`lambda = 0.5`, hard constraint `C + c_i <= B`):

### Dynamic Residual Top-K (`R@20` / `All@20` / `redundancy@20`)

- `static_prod`: `R@5/20 = 47.23% / 64.57%`, `All@20 = 59.05%`, `red20 = 0.1063`.
- `res_red_cont_prod`: `R@5/20 = 42.86% / 65.04%` (`+0.47 pt @20`), **`All@20 = 60.05%`** (`+1.00 pt`), `red20 = 0.1016`, `0.67 ms` P50.
- Over weak `tidf_dedup_58`: residual + redundancy + continuity adds `+2.49 pt` (`50.52% → 53.01%`, `All@20: 43.79% → 46.76%`). On already strong `p90_excess_58`, residual greedy preserves `@20` (`63.15% → 62.83%`) while trimming redundancy (`0.0954 → 0.0928`).

### Rubber-Band Character Budget Potentials ($B \in \{4096, 16000\}$)

| Strategy | B=4096 Recall | B=4096 AllHit | B=4096 Count / Red | B=4096 P50 | B=16000 Recall | B=16000 AllHit | B=16000 Count / Red | B=16000 P50 |
| :--- | ---: | ---: | :---: | ---: | ---: | ---: | :---: | ---: |
| `static_prod_pack` (baseline) | 59.24% | 54.91% | 16.5 / 0.089 | — | 69.16% | 63.82% | 58.0 / 0.086 | — |
| `p90_batch_fast_l05` (zero-label $O(N)$) | **59.44%** | **55.84%** | 18.8 / 0.085 | **0.06 ms** | 68.93% | 63.81% | 60.6 / 0.078 | **0.07 ms** |
| `p90_band_quad_l05` (zero-label) | 60.15% | 55.80% | 20.0 / 0.082 | 0.52 ms | 69.90% | 64.67% | 64.2 / 0.073 | 1.39 ms |
| `p90_band_pwl_l05` (zero-label) | 61.90% | 56.87% | 22.7 / 0.079 | 0.63 ms | 71.27% | 65.23% | 69.7 / 0.071 | 1.68 ms |
| **`p90_band_log_l05`** (zero-label) | **62.02%** | **56.87%** | 28.4 / **0.076** | 0.78 ms | **73.15%** | **66.46%** | 80.6 / **0.067** | 1.99 ms |
| `prod_band_quad_l05` | 63.47% | 57.51% | 21.3 / 0.091 | 0.52 ms | 72.32% | 65.41% | 62.5 / 0.082 | 1.33 ms |
| **`prod_band_log_l05`** | **63.91%** | **58.52%** | 27.0 / 0.086 | 0.72 ms | **75.55%** | **66.99%** | 75.9 / 0.076 | 1.84 ms |

- **Massive gains on multi-turn long-context corpora**: on `beam`, `prod_band_log_l05` leaps from `18.85% → 31.93%` (`+13.08 pt`) at `B=4096` and `26.05% → 47.30%` (`+21.25 pt`) at `B=16000`; completely unsupervised `p90_band_log_l05` reaches `30.37%` and `42.38%` (`+11.52 / +16.33 pt` above production)!
- **Unsupervised MILP Reference vs Fast Approx (`150` queries)**: linear greedy recovers **`94.20%` (`B=4k`) / `95.19%` (`B=16k`)** of exact MILP objective $J^*$ (`batch_fast`: `92.24% / 94.09%`) at `< 2 ms` vs MILP `4.8–6.7 ms` P50 (`26–27 ms` P95). Moreover, on `B=4k`, `batch_fast` attains higher actual gold recall (`52.27%`) than linear greedy (`50.57%`) despite slightly lower objective $J$, confirming that mathematical surrogate objective optimality does not coincide identically with gold evidence recall.

---

## 7. Zero-Tuning Chinese Hold-Out Validation (`benchmark-2.2`)

One-shot frozen check on `628` Chinese queries (`1,175` gold turns, zero tuning or threshold adjustment on Chinese):

- **Label-free static scorers**: `pool_max_u_58` achieves macro `R@5 = 37.14%` (nearly matching `prod_order` `37.55%`, +19.61 pt over `static_default_58` `17.53%`); `pool_effcount_58` reaches macro `R@20 = 51.15%` (`All@20 = 43.17%`), again outperforming `tidf_dedup_58` (`42.79%`) — reproducing the exact covariance-whitening failure cross-lingually.
- **Dynamic residual**: `res_red_cont_prod` improves `prod_order` macro `R@20` from `53.20% → 54.05%` (`+0.85 pt`) and `All@20` from `45.88% → 46.84%` (`+0.96 pt`), lifting both `M01` (`48.15% → 49.03%`) and `M02` (`58.25% → 59.08%`).
- **Rubber-band character budgets**:
  - At tight `B=4096` (short Chinese turns fit `~38` items either way), `p90_band_quad_l05` (`53.30%`) and `p90_band_pwl_l05` (`53.02%`) outperform `static_p90_pack` (`52.72%`), while `prod_order`'s strong top-rank precision (`56.55%`) leads `prod_band_quad_l05` (`55.06%`) because short Chinese turns saturate the token/character budget differently from verbose English `beam` passages.
  - At `B=16000`, `prod_band_log_l05` reaches **`65.88%`** (`All = 59.10%`) vs `static_prod_pack` `65.39%`, while using **599 fewer characters** (`13,131` vs `13,730`) and lower redundancy (`0.0323` vs `0.0342`), and zero-label `p90_band_pwl_l05` ties production at `65.39%`.

---

## 8. Explicit Summary: Proven, Empirical, Refuted, and Open Conjectures

1. **Formally proven (Lean 4)**: inactive-channel non-interference, permutation invariance, unconstrained positive diagonal scaling invariance, fixed Top-K polytope convexity, and non-negative monotone marginal penalties for quadratic/piecewise-linear rubber-band potentials.
2. **Empirically established**: query vectors $Q$ and memory properties $M$ possess real low-rank structure and query-to-weight-region correspondence ($p = 0.015$); `pool_max_u` and `pool_p90_excess` are strong label-free rankers (`47.39% @5`, `63.15% @20` English; `37.14% @5`, `51.15% @20` `pool_effcount` Chinese); convex rubber-band character budgeting (especially `log_barrier` / `piecewise_linear`) delivers `+4.67 to +6.39 pt` overall English recall gains (`+13 to +21 pt` on `beam`) and transfers zero-shot to Chinese at `B=16000`.
3. **Refuted / Negative results**: pure `(Q, M)` Route A fails as a standalone ranker (`10.26%`); naive covariance whitening (`pool_whiten` / `tidf_dedup`) breaks feature consensus and hurts retrieval cross-lingually; raw low-DF rarity is anti-correlated with gold (`AUC = 0.058` vs prominence `0.912`); rubber-band log barriers with fixed $\lambda=0.5$ over-pack short Chinese turns at `B=4096` compared to `static_prod_pack`.
4. **Open conjectures & next work**:
   - Length-normalized adaptive $\lambda(B, \bar{c})$ for rubber-band budgets so short-turn stores (`M01`/`M02`) do not over-penalize high-confidence evidence at small $B$.
   - Combining `pool_max_u`, `pool_p90_excess`, `pool_effcount`, and `prod` curve priors inside a lightweight query-conditioned monotone operator (using $Q$ only to modulate bounded hyperparameters within verified high-mass cones).
   - Productizing stage-1 Chinese temporal/entity recall (`到期主动提起`, `temporal16`) before claiming end-to-end Chinese optimality.
