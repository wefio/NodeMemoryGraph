# Shared Query–Memory Property Space, Relational Directions, and Unsupervised Ranking Functions

**English** · [简体中文](shared-property-space-study-2026-12-07.zh-CN.md)

## 1. Research Question & Hypothesis Boundary

Following [ranking-function-study-2026-12-07.md](ranking-function-study-2026-12-07.md) (PR #222 Round 1), Round 2 tests a concrete mathematical hypothesis without adding any external NLP model, LLM, manual query classification, or weight training:

> **Core Hypothesis**: Do queries and memories share a single mathematically consistent underlying property space $Q \in \mathbb{R}^{1 \times 4 \times 4}$ and $M \in \mathbb{R}^{N \times 4 \times 4}$ (plus shared sparse vocabulary coordinates $Q_{\text{vocab}}, M_{\text{vocab}}$ and strict missing-value masks $K_Q, K_M$), and can directional relational operators $R_i = G(Q, M_i)$, off-diagonal cross-property interactions, and addressing-axis pooling / Tensor IDF ($A \cdot R$, $P = \operatorname{Pool}_{\text{address}}(M)$ or $\operatorname{Pool}_{\text{address}}(R)$) naturally induce effective ranking directions that shrink the gap toward theoretical MILP reachability?

### Experimental Guardrails
1. **Identical extractor parity**: Both $Q$ and $M$ are computed by the exact same vectorizable extractor `build_shared_4x4_from_primitives` over 4 semantic blocks (16 coordinates: scale/density, IDF spectrum, sparsity/concentration, temporal geometry), never leaking candidate match responses or gold labels into $Q$ or $M$.
2. **Strict masking & zero fabricated neighborhoods**: Query character length is present on English traces (`mask = 1`) and absent on the Chinese hold-out trace (`mask = 0`), while missing temporal intervals are masked identically (`mask = 0`). Queries receive no artificial neighbor axis; store addressing graphs (`turn`, `session`, `node`, `time`) stay strictly in the addressing operator family $A$.
3. **Strict evaluation separation**: All 5 English corpora (151 stores, 2,639 queries, 5,365 gold turns) are evaluated full-corpus alongside truncated Stage-1 top-100 pool ceilings. The Chinese [benchmark-2.2-zh-baseline-2026-12-06.md](benchmark-2.2-zh-baseline-2026-12-06.md) dev set (628 queries, 1,175 gold turns) is evaluated strictly once at the end with frozen operators (`zero tuning`). Rubber-band budget selection is reported in its own separate table so its packing gain is never conflated with ranking gain.

All machine-readable metrics: [shared-property-space-study-2026-12-07.json](shared-property-space-study-2026-12-07.json).

---

## 2. Formally Verified Algebraic Invariants (Lean 4)

In `evals/retrieval/ranking-study/SharedSpaceInvariants.lean` (`lean` exited `0`, zero `sorryAx`), we verified:

1. **Missing-mask annihilator & non-interference** (`masked_rel_zero_when_missing`, `masked_channel_noninterference`): any missing query or memory mask (`kq = 0` or `km = 0`) zeroes the masked relational coordinate and preserves all downstream inner-product scores identically.
2. **Directional vs symmetric relation laws** (`signed_diff_antisym`, `abs_diff_sym`, `hadamard_sym`): signed differences are anti-symmetric under `(q, m)` exchange, whereas absolute difference and Hadamard product are strictly symmetric.
3. **Query-constant cancellation** (`query_constant_cancels_in_pairwise_diff`): appending any candidate-invariant query property `qConst` cancels identically in pairwise candidate score differences $s_i - s_j$ (explaining exact `0.0` score/rank delta in Ablation Step `A2_plus_Q`).
4. **Bilinear outer-product factorization** (`bilinear_factorizes_through_outer`, `bilinear_general_factorization`): cross-property contraction $\langle q, W m \rangle$ equals the Frobenius inner product $\langle W, q m^\top \rangle$, showing why bilinear cross-property scoring is a linear form over off-diagonal outer-product channels.
5. **Non-negative cone scaling invariance** (`cone_positive_scale_preserves_nonneg`, `cone_positive_scale_preserves_order`): positive scalar rescaling preserves cone feasibility and strict pairwise order.

All 12 unit tests (`evals/retrieval/ranking-study/test_ranking_study.py` and `evals/retrieval/ranking-study/test_shared_space.py`) pass (`0.054s`).

---

## 3. Suite 1: Spectral Basis & Relational Direction Findings (English, 2,639 Queries)

### 3.1 Rank, Participation Ratio, Conditioning, and Orthogonal Novelty

| Space | Active Dims (Mean) | Rank (90% / 95% / 99%) | Participation Ratio | Condition Number | Orthogonal Novelty $\eta$ |
| :--- | ---: | ---: | ---: | ---: | :--- |
| $Q$ global (`2639 × 16`) | 16.0 | 7 / 8 / 10 | 4.72 | 95.0 | — |
| $M$ global pooled (`× 16`) | 15.0 | 6 / 8 / 9 | 3.69 | 131.4 | — |
| $M$ per-store mean (`151` stores) | 14.40 | 5.09 / 6.38 / 8.35 | 3.21 | 654.2 | — |
| `R_core` per-query (`23` nominal) | 16.74 | 4.18 / 5.91 / 9.68 | 3.14 | $4.70 \times 10^3$ | **0.3840** vs `A1_67` |
| `R_cross` per-query (`27` nominal) | 22.99 | 5.54 / 6.99 / 9.29 | 4.07 | $7.22 \times 10^5$ | **0.3541** vs `R_core`, **0.7409** vs `A1_67` |
| `A1_67` (`#221` 67-D) | 46.70 | 13.50 / 17.40 / 23.78 | 6.63 | $7.41 \times 10^4$ | baseline |
| `A4_plus_R` (`A1 + R_core`) | 63.45 | 15.23 / 20.58 / 30.43 | 6.74 | $5.95 \times 10^5$ | `Addr` vs `A1+R`: **0.0356** |
| `A5_plus_cross` | 86.44 | 16.22 / 22.12 / 33.19 | 8.13 | $2.83 \times 10^6$ | — |
| `A7_full_combo` (`143` nominal) | 107.24 | 15.83 / 22.24 / 34.13 | 8.07 | $4.47 \times 10^6$ | — |

### 3.2 Five Quantitative Answers on Query-to-Memory Relational Directions

1. **Do relevant memories lie along a consistent direction from $Q \to M$?**  
   **Yes.** Across all 2,588 queries with both gold and non-gold items, the standardized gold-vs-neg difference vector $d_q = \bar{r}_{\text{gold}} - \bar{r}_{\text{neg}}$ in `R_core` has SNR `1.034`, mean cosine `0.6491`, **median cosine `0.9270`** to the global mean direction $\bar{d}$, and **`83.31%`** positive alignment (`R_lex_temp` median cosine `0.9541`; `A1_67` `93.01%` positive alignment).
2. **Do similar queries in $Q$-space share closer relational directions?**  
   **No — this hypothesis is weakly supported / practically falsified at the 4×4 coarse scale.** Across `9,998` random query pairs, `spearman(cos_Q, cos_d) = 0.0412` (`p = 3.78e-5`, Pearson `-0.0014`), and 10-NN lookup in $Q$ yields `0.6599` direction cosine vs `0.6514` global mean (`+0.0085` lift). The dominant retrieval direction (lexical + temporal match) is broadly shared across nearly all queries rather than partitioned cleanly by coarse query shape.
3. **Is the cross-query gold difference matrix $D$ low-rank / factorizable?**  
   **Yes.** `D_core` (`2588 × 23`) has participation ratio **`5.00`** (`rank90 = 7`, `rank95 = 10`, top 3 singular modes carry `36.3% + 18.7% + 13.6% = 68.6%` of energy), even though `D_cross` spreads more broadly (`participationRatio = 10.45`).
4. **Do off-diagonal cross-property interactions add valid signal?**  
   **Mixed — cross-domain lexical × temporal / IDF couplings help strongly, whereas unconstrained 4×4 matrix bilinear entries are weak.** On standardized gold separation (`mean(gold_z - neg_z)`), `cross_lex_rare_x_temp_prox` (`+2.899`) and `cross_lex_cov_x_midf_z` (`+2.839`) nearly rival pure lexical relations (`lex_dot_idf2` `+4.676`, `lex_cosine` `+4.278`, `lex_cov_q2m` `+4.151`, directed `lex_asym_diff` `+3.733`), whereas pure 4×4 outer-product entries (`col_bilin_*`, `blk_bilin_*`) stay small (`0.21–0.37`).
5. **When a query has multiple gold evidence items, is the relational distribution unimodal or multimodal?**  
   **Strongly multimodal.** Across `1,262` multi-gold queries, within-query gold–gold mean cosine is only **`0.3302`** (`meanGoldToCentroidCos = 0.6778` vs `meanGoldToNegCentroidCos = -0.6778`), and across `679` queries with $\ge 3$ gold items, 2-means clustering cuts within-gold variance by **`74.91%`**. Multi-evidence retrieval requires diverse/multi-step evidence coverage rather than tightening a single prototype score.

---

## 4. Suite 2: Full-Corpus 7-Step Nested Ablation & Pooling Routes (English, 2,639 Queries)

### 4.1 Full-Corpus Ceiling vs Truncated Stage-1 Pool Ceiling
- **Full-corpus recall ceiling**: **`0.9558`** (`5,365` gold turns across `151` stores).
- **Stage-1 top-100 pool (`prod_order[:100]`) recall ceiling**: **`0.8035`** (`Any@100 = 0.9382`, `All@100 = 0.7700`), leaving a **`19.65%`** Stage-1 truncation miss rate cleanly separated from downstream ranking error.

### 4.2 Unsupervised Shared-Space Routes & 7-Step Nested Ablation (Macro Avg, Full Store)

| Group | Variant (Zero Supervision / Zero Labels) | R@5 | R@10 | R@20 | R@50 | Any@20 | All@20 | char4096 | char16000 |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Prod Ref** | `prod_order` (deployed nonlinear order) | **0.4723** | **0.5710** | **0.6457** | **0.7523** | **0.7997** | **0.5905** | **0.5924** | **0.6916** |
| **Legacy Base** | `static_default_16` (uncalibrated sum) | 0.3214 | 0.4411 | 0.5735 | 0.6823 | 0.7213 | 0.5061 | 0.5323 | 0.6472 |
| **Route A (M only)** | `RouteA_shared_M_pool` ($P(M) \to W(Q,P) \odot M_i$) | 0.0810 | 0.0998 | 0.1295 | 0.2100 | 0.2258 | 0.1024 | 0.1613 | 0.3432 |
| **Route B (Pure R)** | `RouteB_R_lex_temp_mean` | 0.3830 | 0.4650 | 0.5414 | 0.6395 | 0.7153 | 0.4804 | 0.5011 | 0.6014 |
| **Route B (Pure R)** | `RouteB_R_tidf` | 0.3781 | 0.4611 | 0.5370 | 0.6506 | 0.7260 | 0.4808 | 0.5224 | 0.6211 |
| **Route B (R + Addr)** | `RouteB_R_Addr_p90` (zero `#221` / zero dense vec) | 0.4021 | 0.4904 | 0.5713 | **0.6852** | 0.7489 | **0.5213** | 0.5330 | 0.6370 |
| **Route B (R + Addr)** | `RouteB_R_Addr_tidf` (zero `#221` / zero dense vec) | **0.4067** | **0.4946** | 0.5659 | 0.6798 | **0.7521** | 0.5139 | **0.5501** | **0.6425** |
| **Ablation 1** | `A1_58__p90` (`#221` 58-D) | **0.4394** | **0.5394** | **0.6315** | 0.7354 | **0.7849** | 0.5794 | **0.5716** | **0.6817** |
| **Ablation 1** | `A1_67__p90` (`#221` 67-D incl. QKV) | 0.4277 | 0.5255 | 0.6270 | **0.7376** | 0.7823 | **0.5801** | 0.5649 | 0.6788 |
| **Ablation 1 (TIDF)** | `A1_67__tidf_cont` | 0.4193 | 0.5247 | 0.6100 | 0.7234 | 0.7699 | 0.5626 | 0.5559 | 0.6629 |
| **Ablation 2** | `A2_plus_Q__p90` (max score diff vs `A1_67` = `0.0`) | 0.4277 | 0.5255 | 0.6270 | 0.7376 | 0.7823 | 0.5801 | 0.5649 | 0.6788 |
| **Ablation 3** | `A3_plus_M__p90` (`A1 + M`) | 0.4263 | 0.5244 | 0.6268 | 0.7326 | **0.7856** | 0.5782 | 0.5665 | 0.6751 |
| **Ablation 4** | `A4_plus_R__p90` (`A1 + R_core`) | **0.4323** | 0.5265 | 0.6218 | 0.7302 | 0.7755 | 0.5683 | 0.5664 | 0.6737 |
| **Ablation 4 (TIDF)** | `A4_plus_R__tidf_cont` | 0.4275 | **0.5280** | 0.6077 | 0.7211 | 0.7635 | 0.5598 | 0.5646 | 0.6691 |
| **Ablation 5 (TIDF)** | `A5_plus_cross__tidf_cont` | 0.4249 | 0.5256 | 0.6040 | 0.7174 | 0.7665 | 0.5581 | **0.5713** | 0.6713 |
| **Ablation 6** | `A6_plus_pool_tidf__p90` | 0.4310 | 0.5232 | 0.6191 | 0.7281 | 0.7767 | 0.5675 | 0.5626 | 0.6685 |
| **Ablation 7** | `A7_full_combo__p90` | 0.4243 | 0.5213 | 0.6126 | 0.7200 | 0.7755 | 0.5613 | 0.5616 | 0.6703 |
| **Ablation 7 (Bal.)** | `A7_family_balanced` | 0.4171 | 0.5143 | 0.5960 | 0.7084 | 0.7649 | 0.5501 | 0.5615 | 0.6630 |
| **Whitening Control** | `A1_67__tidf_dedup` vs `A7_full_combo__tidf_dedup` | 0.3074 / 0.3108 | 0.4189 / 0.4156 | 0.5080 / 0.5009 | 0.6099 / 0.5959 | 0.6829 / 0.6838 | 0.4423 / 0.4401 | 0.4624 / 0.4596 | 0.5903 / 0.5805 |

Key takeaways:
- **Route A vs Route B**: Pure `RouteA_shared_M_pool` achieves only `R@20 = 0.1295` because query-blind $M_i$ cannot express specific vocabulary/temporal matches. Conversely, pure shared relational + addressing tensors (`RouteB_R_Addr_*`, with **zero `#221` features and zero dense vector embeddings**) hit `R@5 = 0.4067` (`tidf`), `R@20 = 0.5713` (`p90`), and `char4096 = 0.5501` — outperforming the legacy dense-embedding sum `static_default_16` (`R@5 = 0.3214`, `char4096 = 0.5323`).
- **Incremental value on `#221`**: Adding shared $R$ (`A4_plus_R`) lifts `A1_67`'s top-5 (`0.4277 -> 0.4323` under `p90`, `0.4193 -> 0.4275` under `tidf_cont`) and `char4096` (`0.5559 -> 0.5646`), and `A5_plus_cross__tidf_cont` lifts `char4096` to **`0.5713`** (`+1.54 pp` over `A1_67__tidf_cont`). However, naively concatenating high-D correlated `M`/`R_cross` channels dilutes `R@20` slightly under unweighted pooling (`0.6315` `A1_58__p90` -> `0.6126` `A7_full_combo__p90`).
- **Whitening destroys multi-channel positive consensus**: `tidf_dedup` consistently drops `-10` to `-12 pp` on `R@20` across every single ablation stage (`A1..A7`).

### 4.3 Per-Stage Latency & Memory Breakdown (English, 2,639 Queries)

- **Shared `M` extraction (amortized per query)**: `1.289 ms` mean (`2.137 ms` P95), `222,238 bytes` (`~217 KB`) per store.
- **Query `Q` extraction**: `0.163 ms` mean (`0.232 ms` P95).
- **Relation tensor `R` (`lex + temp + 4×4`)**: `1.013 ms` mean (`1.893 ms` P95).
- **Cross-property bilinear `R_cross`**: `0.301 ms` mean (`0.509 ms` P95).
- **Addressing pooling + Tensor IDF**: `1.311 ms` mean (`1.983 ms` P95); total per-query relation + addressing bytes: `245,836 bytes` (`~240 KB`).
- **Route A**: `0.044 ms` mean; **Route B**: `1.676 ms` mean (`2.549 ms` P95); **Candidate sort**: `0.026 ms` mean.

### 4.4 Independent Rubber-Band Character Budget Module (Kept Strictly Separate)

| Budget | Ranking Arm + Packing Mode | Recall | AllHit | Jaccard Redundancy | Mean Count | Mean Chars |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| `4096` | `A1_67__p90` + greedy pack | 0.5649 | 0.5336 | 0.0812 | 17.7 | 4,083 |
| `4096` | `A1_67__p90` + rubber-band (`quad`, $\lambda=0.5$) | **0.5952** | **0.5518** | 0.0815 | 20.0 | 4,077 |
| `4096` | `A7_family_balanced` + rubber-band | 0.5890 | 0.5512 | **0.0775** | 23.3 | 4,081 |
| `16000` | `A1_67__p90` + greedy pack | 0.6788 | 0.6226 | 0.0767 | 60.9 | 15,987 |
| `16000` | `A1_67__p90` + rubber-band (`quad`, $\lambda=0.5$) | **0.6991** | **0.6431** | 0.0730 | 64.3 | 15,980 |

Notice the `+3.03 pp` gain at `4096` and `+2.03 pp` gain at `16000` belong strictly to the character-budget selector (even beating `prod_order`'s greedy `0.5924` / `0.6916`), not to shared-space feature expansion.

---

## 5. Suite 3: MILP Reachability & Effective Weight-Region Geometry (Stratified 100 Queries)

### Solver-Budget Caveat & Converged Reachability vs Search Budget
At `0.25 s` MILP wall-clock limit per query, HiGHS converges cleanly up to `dim <= 47` (`RouteB_R_core`, `RouteB_R_Addr`, `A1_58`, `A1_67`) and reports conservative lower bounds above `dim >= 60` (e.g., `A7_full_combo` solver returns `0.5375` within `0.25 s` even though it contains `A1_58` with proven `0.9875`, and 256 random sparse draws already hit `0.9292` inside `A7`). We therefore never compare random-draw mass against timed-out `mipRealR20`, reporting exact raw draw/time maxes alongside LP margins and perturbation curves:

| Coordinate Space | Mean Active Dim | MILP Cone (`0.25s`) | MILP Real (`0.25s`) | Nat. Unsup R@20 | 256 Sparse Max | 5ms Cone Max (Draws) | 20ms Cone Max (Draws) | LP Margin (Cone) | Cos(Nat, LP) | Stab ($\sigma=0.05 / 0.2$) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `RouteB_R_core` | 17.39 | 0.5717 | 0.9478 | 0.5425 | 0.7985 | 0.7283 (569) | 0.7283 (2,391) | 0.685 | **0.795** | 0.982 / 0.899 |
| `RouteB_R_Addr` | 24.81 | 0.6700 | 0.9742 | 0.5805 | 0.8213 | 0.7277 (542) | 0.7547 (2,294) | 1.035 | **0.779** | 0.984 / 0.939 |
| `A1_58` | 37.58 | **0.7567** | **0.9875** | 0.6305 | 0.8875 | 0.7558 (492) | 0.7583 (2,092) | 1.579 | 0.699 | **0.991 / 0.947** |
| `A1_58_scaled_ctrl` | 37.58 | 0.7425 | 0.9850 | 0.6305 | 0.8650 | 0.7210 (476) | 0.7210 (2,020) | 1.513 | 0.271 | 0.848 / 0.831 |
| `A1_67` | 46.58 | 0.7117 | 0.9775 | **0.6320** | 0.8908 | 0.7372 (462) | 0.7642 (1,957) | 1.741 | 0.656 | **0.995 / 0.948** |
| `A3_plus_M` | 60.51 | 0.5750* | 0.9275* | 0.6215 | **0.9392** | 0.7147 (443) | 0.7392 (1,876) | 1.917 | 0.623 | 0.962 / 0.921 |
| `A4_plus_R` | 63.97 | 0.5425* | 0.8875* | 0.6170 | 0.9300 | 0.7405 (440) | 0.7500 (1,837) | 1.957 | 0.582 | 0.966 / 0.920 |
| `A5_plus_cross` | 87.24 | 0.5150* | 0.6475* | 0.6270 | 0.9300 | **0.7652** (382) | **0.7747** (1,643) | 1.974 | 0.523 | 0.961 / 0.925 |
| `A6_plus_pool_tidf` | 71.39 | 0.5042* | 0.7575* | 0.6095 | 0.9167 | 0.7267 (429) | 0.7342 (1,771) | **1.992** | 0.571 | 0.959 / 0.922 |
| `A7_full_combo` | 108.59 | 0.4225* | 0.5375* | 0.6225 | 0.9292 | 0.7222 (357) | 0.7375 (1,523) | 1.988 | 0.043 | 0.988 / 0.935 |

`*` Conservative `0.25s` HiGHS timeout lower bound; mathematical reachability satisfies $\ge \text{Reach}(A1\_58) = 0.9875$.

Key geometric insights:
1. **Pure shared space reaches 97.4%**: Without `#221` features or embeddings, `RouteB_R_Addr` hits `0.9742` signed reachability and its natural TIDF direction stays close to the LP Chebyshev center (`cos = 0.779`).
2. **Genuine subspace gain vs wall-clock search trade-off**: Adding `M`, `R`, or `cross` boosts 256-draw sparse search max from `0.8875` (`A1_58`) to `0.9392` (`A3_plus_M`) and `0.9300` (`A4`/`A5`). Under strict **wall-clock cone budgets (5 ms / 20 ms)**, `A5_plus_cross` peaks at **`0.7652 / 0.7747`** despite fewer draws/ms (`1,643` vs `2,092`), whereas dumping all 109 dims into `A7` cuts draws/ms (`1,523`) and lowers 20 ms cone hit to `0.7375`.
3. **Coordinate scaling vs subspace expansion (`A1_58_scaled_ctrl`)**: Unconstrained reachability barely moves (`0.9850` vs `0.9875`), confirming invariant subspace span, yet non-uniform diagonal scaling crashes 20 ms cone hit (`0.7583 -> 0.7210`), natural-to-LP alignment (`0.699 -> 0.271`), and perturbation stability (`0.991 -> 0.848` at $\sigma=0.05$).
4. **$Q$-to-weight-region correspondence (honest negative result)**: In `A4_plus_R` fixed coordinates, `spearman(cos_Q, cos_LP) = 0.0232` (`p = 0.144`) and 10-NN Q weight-center transfer cosine is `0.5856` vs `0.5843` random (`+0.0013` lift).

---

## 6. One-Shot Zero-Tuning Chinese Hold-Out (`benchmark-2.2`, 628 Queries)

Executed strictly once with all operators frozen from English (`mask_char_len = 0` for Chinese queries without `queryInfo`, `r_temp = 0` when `temporal.query` is `None`). Stage-1 top-100 pool ceiling = `0.6757` (`stage1MissRate = 32.43%`, full trace ceiling = `0.7064`):

| Variant (Frozen Zero-Tuning) | R@5 | R@10 | R@20 | R@50 | Any@20 | All@20 | char4096 | char16000 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `prod_order` | **0.3755** | **0.4587** | **0.5320** | **0.6279** | **0.6488** | **0.4588** | **0.5655** | **0.6539** |
| `static_default_16` | 0.1753 | 0.3458 | 0.4626 | 0.5739 | 0.5883 | 0.3817 | 0.4882 | 0.6251 |
| `RouteA_shared_M_pool` | 0.0034 | 0.0209 | 0.0618 | 0.1804 | 0.1080 | 0.0173 | 0.2557 | 0.5038 |
| `RouteB_R_lex_temp_mean` | 0.2364 | 0.3096 | 0.3637 | 0.4420 | 0.5110 | 0.2814 | 0.3889 | 0.5508 |
| `RouteB_R_Addr_p90` | 0.2340 | 0.3019 | 0.3651 | 0.4615 | 0.5092 | 0.2778 | 0.4058 | 0.5632 |
| `A1_58__p90` | 0.3105 | 0.4041 | **0.5013** | 0.6106 | **0.6440** | 0.4219 | **0.5272** | **0.6498** |
| `A1_58__tidf_cont` | **0.3192** | **0.4182** | 0.4994 | 0.5778 | 0.6343 | **0.4235** | 0.5050 | 0.6366 |
| `A1_67__p90` | 0.2796 | 0.3765 | 0.4706 | **0.6114** | 0.6216 | 0.3902 | 0.5115 | 0.6465 |
| `A2_plus_Q__p90` | 0.2796 | 0.3765 | 0.4706 | 0.6114 | 0.6216 | 0.3902 | 0.5115 | 0.6465 |
| `A4_plus_R__p90` | 0.2836 | 0.3671 | 0.4713 | 0.5977 | 0.6201 | 0.3932 | 0.5047 | 0.6391 |
| `A4_plus_R__tidf_cont` | 0.2862 | 0.3775 | 0.4639 | 0.5530 | 0.6056 | 0.3839 | 0.4841 | 0.6317 |
| `A7_full_combo__p90` | 0.2681 | 0.3510 | 0.4332 | 0.5612 | 0.5880 | 0.3471 | 0.4710 | 0.6152 |
| `A1_67__tidf_dedup` (whitening) | 0.1698 | 0.2834 | 0.3870 | 0.5082 | 0.5422 | 0.2858 | 0.4065 | 0.5912 |

Independent Chinese rubber-band module: `A1_67__p90` improves `char4096` from `0.5115 -> 0.5224` (`char16000`: `0.6465 -> 0.6490`). Mean Chinese pipeline latencies: `extract_M_ms = 1.701`, `extract_Q_ms = 0.094`, `relation_R_ms = 0.741`, `pooling_TIDF_ms = 0.631`, `sorting_ms = 0.010`.

---

## 7. Direct Answer to the Round-2 Core Question

> **Can queries and memories share a mathematically well-defined property space $(Q, M)$ whose corresponding operators naturally yield effective retrieval directions that close the gap to theoretical reachability?**

**Verified Answer (Grounded Strictly in Experiments):**
1. **Shared representation works, but $Q$ and $M$ cannot act blindly**: A unified 4×4 property extractor with explicit masks ($K_Q, K_M$) unifies query and memory descriptors cleanly, yet pure $M$-axis pooling modulated by 4×4 query weights (`RouteA_shared_M_pool`) fails (`R@20 = 0.1295` EN, `0.0618` ZH) because query-independent $M_i$ lacks term/interval binding.
2. **Relational + addressing tensors `(Q, M) -> R -> A*R` carry massive standalone power**: Even with **zero `#221` scorecards and zero dense neural embeddings**, `RouteB_R_Addr` reaches `97.42%` signed MILP reachability, `R@5 = 0.4067`, `R@20 = 0.5713`, `char4096 = 0.5501` on English (`+8.5 pp` R@5 over legacy `static_default_16`), and its natural TIDF direction sits close to the LP Chebyshev center (`cos = 0.779`). However, on cross-lingual Chinese where queries lack parsed temporal bounds, neural dense vectors remain indispensable (`RouteB_R_Addr_p90` `0.3651` vs `A1_58__p90` `0.5013`).
3. **Why simple naive addition does not yet close the deployed-vs-oracle gap**:
   - Gold evidence directions are remarkably consistent on `R_core` (`median cos = 0.927`, rank-5 difference subspace), yet **multi-evidence queries are multimodal** (`within-gold cos = 0.330`, 2-means drops variance `74.9%`), and **coarse 4×4 query similarity does not predict LP weight regions** (`Spearman = 0.023, p = 0.144`).
   - Adding `R_core` / `R_cross` on top of `#221` improves top precision (`R@5`: `0.4277 -> 0.4323`, `char4096 tidf_cont`: `0.5559 -> 0.5713`) and expands sparse-search reachability (`0.8875 -> 0.9392`), while `A5_plus_cross` wins wall-clock 20 ms cone search (`0.7747`); yet unweighted flat aggregation over all 109+ active channels (`A7_full_combo`) dilutes top-20 consensus (`0.6126` vs `A1_58__p90`'s `0.6315`), and correlation whitening (`tidf_dedup`) breaks positive consensus cross-lingually (`-10` to `-12 pp`).
   - Meanwhile, **`19.65%` (EN) / `32.43%` (ZH) of the oracle gap occurs before ranking via Stage-1 top-100 truncation**, confirming that narrowing the remaining gap requires **(a)** keeping dense embeddings paired with structured relational channels `(Q_vocab, M_vocab)` / `cross_lex_*`, **(b)** calibrated coordinate scaling + structure-preserving weights rather than flat high-D concatenation or whitening, and **(c)** residual multi-mode set selection rather than a single global point score.
