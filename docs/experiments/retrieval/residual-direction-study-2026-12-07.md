# Common + Residual Retrieval Direction Decomposition, Second-Pass Addressing Pooling, and Multi-Direction Tensor Retrieval

**English** · [简体中文](residual-direction-study-2026-12-07.zh-CN.md)

## 1. Research Hypothesis & Protocol Guardrails

Continuing PR #222 ([ranking-function-study-2026-12-07.md](ranking-function-study-2026-12-07.md) Round 1 and [shared-property-space-study-2026-12-07.md](shared-property-space-study-2026-12-07.md) Round 2), Round 3 tests whether retrieval directions decompose naturally into a shared common direction plus multiple low-rank adaptive residual directions:

$$C_j = A + B_j, \qquad S_{ij} = \langle R_i, A + B_j \rangle$$

where $A$ is shared across queries/evidence, $B_j$ are query- and corpus-conditioned residual directions generated strictly via addressing-axis pooling ($P = \operatorname{Pool}_{\text{address}}(M, R)$ and second-pass $A$-weighted pooling $P_A = \frac{\sum_i g(s_i^{(0)}) M_i}{\sum_i g(s_i^{(0)})}$), with **zero external NLP models, zero LLM calls, zero manual query categories, and zero supervised weight training**.

### Mathematical & Evaluation Discipline
1. **Strict coordinate separation**: The unified evaluation tensor lives in $U \in [0, 1]^{N \times 81}$ (`#221` 58-D + Round 2 shared `R_core` 23-D), strictly separate from the 16-D shared property space $(Q, M)$. Mapping property discrepancies $\Delta_M = (Q_{\text{std}} - P_{M, A}) \odot K_Q \in \mathbb{R}^{16}$ into evaluation weight space $\mathbb{R}^{81}$ uses the explicit label-free cross-covariance operator $\Sigma_{R, M} = \frac{1}{N} \tilde{U}^\top \tilde{M} \in \mathbb{R}^{81 \times 16}$, never adding mismatched coordinates directly.
2. **Offline diagnostic vs deployable inference**: Offline gold directions (`A_oracle_mean`, `A_oracle_robust`, `A_oracle_pc1`, leave-one-corpus-out residual SVD basis $b_1 \dots b_{16}$) are used strictly for geometric diagnosis and theoretical MILP reachability. All deployable ranking arms (`A_tidf`, `B1..B5`, multi-direction selection, rubber-band ablation) are 100% label-free.
3. **Repeated Chinese check caveat**: Because [benchmark-2.2-zh-baseline-2026-12-06.md](benchmark-2.2-zh-baseline-2026-12-06.md) (`628` queries, `1,175` gold turns) was previously observed in Rounds 1 and 2, Round 3 treats it strictly as a **repeated cross-lingual protocol check, NOT an unseen independent test set**. Any future unseen verification requires a new untouched dataset.

Consolidated machine-readable results: [residual-direction-study-2026-12-07.json](residual-direction-study-2026-12-07.json).

---

## 2. Formally Verified Algebraic Invariants (Lean 4)

In `evals/retrieval/ranking-study/ResidualDirectionInvariants.lean` (`lean` exited `0`, zero `sorryAx`), we proved:

1. **Additive bilinearity** (`residual_decomp_bilinear`): $\langle r, A + B \rangle = \langle r, A \rangle + \langle r, B \rangle$ for arbitrary equal-length coordinate vectors.
2. **Low-rank residual basis contraction** (`residual_basis_contraction`): scoring $B = \sum_k \alpha_k b_k$ contracts linearly before candidate scoring, avoiding $N \times k \times D$ tensor materialization.
3. **Multi-direction max dominance** (`multi_direction_max_dominates_common`): $\max(s_0, s_1, \dots, s_k) \ge s_0$.
4. **Nested subspace monotonicity** (`nested_subspace_monotone_bound`): any feasible bound attained in $A$ remains feasible in $A + B$ via $(\alpha_A, \alpha_B) = (1, 0)$, justifying monotonic lower-bound envelopes across nested MILP runs.
5. **Zero-gap cross-covariance non-interference** (`cross_cov_map_zero_when_gap_zero`): when $\Delta_M = 0$, $\Sigma_{R, M} \Delta_M = 0$ identically.

All 17 unit tests across `test_ranking_study.py`, `test_shared_space.py`, and `test_residual_directions.py` pass (`0.040s`).

---

## 3. Suite R1: Common Direction $A$, Residual Spectrum $B$, and Null-Model Multimodality (English, 2,588 Queries / 7,026 Evidence Items)

### 3.1 Comparing 6 Definitions of Common Direction $A$

| Common Direction $A$ | Cos vs `A_oracle_mean` | Cos vs `A_oracle_robust` | Cos vs `A_oracle_pc1` | Cos vs `A_tidf` |
| :--- | ---: | ---: | ---: | ---: |
| `A_oracle_mean` (offline mean) | 1.0000 | 0.9777 | 0.9941 | 0.8692 |
| `A_oracle_robust` (offline median) | 0.9777 | 1.0000 | 0.9678 | 0.8003 |
| `A_oracle_pc1` (offline PC1) | 0.9941 | 0.9678 | 1.0000 | 0.8563 |
| **`A_tidf`** (label-free continuous TIDF) | **0.8692** | 0.8003 | **0.8563** | 1.0000 |
| **`A_p90_grad`** (label-free tail prominence) | **0.8587** | 0.7892 | 0.8464 | 0.9805 |
| `A_static_proj` (legacy static projection) | 0.1590 | 0.0456 | 0.1186 | 0.3388 |

### 3.2 Query-Level vs Evidence-Level Residual Space $B$

| Residual Space | Count | Mean $\|B\| / \|C\|$ | Positive Align to $A$ | Unconstrained $\cos(B_{\text{sub}}, A)$ | Rank (80% / 90% / 95%) | Participation Ratio | Basis Energy ($r=4 / 8 / 16$) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Query-level vs `A_oracle_mean` | 2,588 | 0.5805 | 91.73% | -0.1654 | 11 / 18 / 25 | 7.45 | 59.4% / 74.1% / 88.5% |
| Query-level vs `A_tidf` | 2,588 | 0.7187 | 91.73% | -0.2088 | 8 / 14 / 21 | 4.26 | 71.2% / 81.6% / 92.0% |
| Evidence-level vs `A_oracle_mean` | 7,026 | **0.7067** | 83.97% | -0.1921 | 13 / 20 / 27 | 9.11 | 53.6% / 69.6% / 86.2% |
| Evidence-level vs `A_tidf` | 7,026 | **0.7939** | 84.50% | -0.2161 | 10 / 17 / 23 | 5.45 | 64.2% / 77.8% / 89.7% |

- **Label-free 5-D pooled residual alignment**: Without any labels, the 5-D second-pass pooled residual subspace $\operatorname{span}(B_1 \dots B_5)$ captures **`61.89%`** of the true offline residual norm $\|B_q\|$ (`meanBestSignedCos = 0.4430`, `meanBestAbsCos = 0.5161`).
- **Null-Model Multimodality Test (`679` queries with $\ge 3$ gold items)**:
  - Observed 2-means variance reduction in residual space $B$: **`0.5608`** (raw `z81`: `0.6338`).
  - Matched unimodal Gaussian null: **`0.3783`** (`excessOverGaussianNull = +0.1825` -> **strongly rejects unimodal Gaussian clustering**).
  - Top-20 candidate permutation null: **`0.5795`** (`excessOverTop20Null = -0.0187`, within-query gold residual pairwise cosine `+0.2668`).
  - **Interpretation**: Multiple gold items are genuinely far more multimodal than a single Gaussian ball (`+18.3 pp`), and their spread mirrors the multi-submode heterogeneity naturally present across Top-20 candidates.

---

## 4. Suite R2: Low-Dimensional Residual Basis & MILP Reachability (Stratified 100 Queries)

Using leave-one-corpus-out offline residual bases $b_1 \dots b_{16}$ plus label-free second-pass pooled residuals $B_1 \dots B_5$ (`time_limit = 0.25s`, reporting raw solver lower bound, nested monotone lower bound, verified dual upper bound, unresolved gap, and `% optimal`):

| Residual Space | Active Dim | Raw Lower | Monotone Lower | Dual Upper | Unresolved Gap | % Opt | 256-Draw Max | 5ms Max (Draws) | 20ms Max (Draws) | LP Margin | Stab ($\sigma=0.1$) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `A_only` (fixed `A_tidf`) | 1.0 | 0.6198 | 0.6198 | 0.6198 | 0.0000 | 100% | 0.6198 | 0.6198 (624) | 0.6198 (2,648) | 0.000 | 1.000 |
| `B_only_r8` (no $A$, signed) | 8.0 | 0.9457 | 0.9608 | 0.9875 | 0.0418 | 93% | 0.9025 | 0.9200 (642) | 0.9333 (2,716) | 0.271 | 0.909 |
| `A_plus_r1_signed` | 2.0 | 0.6150 | 0.7298 | 0.9825 | 0.3675 | 57% | 0.7715 | 0.7715 (652) | 0.7715 (2,727) | 0.084 | 0.977 |
| `A_plus_r2_signed` | 3.0 | 0.6673 | 0.7715 | 0.9875 | 0.3202 | 64% | 0.8185 | 0.8310 (646) | 0.8385 (2,726) | 0.083 | 0.967 |
| `A_plus_r4_signed` | 5.0 | 0.8420 | 0.8900 | 0.9875 | 0.1455 | 81% | 0.8908 | 0.9083 (660) | 0.9083 (2,757) | 0.160 | 0.964 |
| **`A_plus_r8_signed`** | 9.0 | **0.9500** | **0.9633** | 0.9875 | 0.0375 | 93% | 0.9092 | 0.9258 (641) | 0.9358 (2,704) | 0.263 | 0.858 |
| `A_plus_r8_nonneg` ($\alpha \ge 0$) | 9.0 | 0.7862 | 0.8413 | 0.9875 | 0.2013 | 76% | 0.7822 | 0.8080 (628) | 0.8358 (2,673) | 0.179 | 0.922 |
| **`A_plus_r8_amp05`** ($|\alpha| \le 0.5$) | 9.0 | **0.9588** | **0.9633** | 0.9875 | 0.0287 | 93% | 0.9075 | 0.9217 (632) | 0.9300 (2,669) | 0.126 | 0.895 |
| **`A_plus_r16_signed`** | 17.0 | **0.9775** | **0.9800** | 0.9875 | **0.0100** | **99%** | 0.9158 | 0.9375 (626) | **0.9517** (2,641) | 0.647 | 0.925 |
| **`A_plus_pooled5_signed`** (100% label-free basis) | 6.0 | **0.8833** | **0.8972** | 0.9875 | 0.1042 | 85% | 0.8475 | **0.8808** (649) | **0.8983** (2,728) | 0.130 | 0.789 |
| `Full_81D_signed` (raw 81-D) | 54.97 | 0.9575 | 0.9875 | 0.9875 | 0.0300 | 97% | **0.9342** | **0.9467** (488) | **0.9567** (2,136) | 1.484 | 0.942 |

Key findings:
1. **Low-D residual compression works remarkably well**: Just 8 signed leave-one-corpus-out residual axes reach `0.9500` raw (`0.9633` monotone, `0.9588` even when amplitude-bounded to `[-0.5, 0.5]`), and 16 axes reach **`0.9775` (`99%` proven optimal)** — capturing `99.0%` of the full 81-D space (`0.9875`).
2. **Signed residuals are essential**: Restricting $\alpha \ge 0$ (`A_plus_r8_nonneg`) collapses reachability by **`-16.4 pp`** (`0.9500 -> 0.7862`) because residual corrections must suppress distracting channels as well as boost missing ones.
3. **Label-free 5-D pooled residual bank spans a large effective region**: `A_plus_pooled5_signed` (6-D, zero labels) jumps **`+27.7 pp`** above `A_only` (`0.6198 -> 0.8972` monotone, `0.8983` under 20 ms search).
4. **Multi-direction union vs single best direction (fixed 20-slot budget)**: On the 100-query sample, `singleA_R20 = 0.6198`, `bestSinglePooledDir_R20 = 0.6748` (`+5.50 pp` oracle direction-selection headroom inside our 5 pooled residuals), whereas naive equal-slot round-robin union (`union3 = 0.6255`, `union6 = 0.6163`) only partially converts that headroom (`+0.57 pp` for `union3`) because diluting $A$'s top-20 slots with noisy residual directions trades precision for diversity.

---

## 5. Suites R3 & R4: 10-Way Full-Corpus Comparison & 6-Step Rubber-Band Ablation

### 5.1 English 5 Corpora Full-Corpus (`2,639` Queries, Full Ceiling `0.9558`, Stage-1 Top-100 Ceiling `0.8035`)

| Arm (Zero Training / Zero Labels) | R@5 | R@10 | R@20 | R@50 | Any@20 | All@20 | char4096 | char16000 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `1_prod_order` (production nonlinear) | **0.4723** | **0.5710** | **0.6457** | **0.7523** | **0.7997** | **0.5905** | 0.5924 | 0.6916 |
| `2_best_unsup_A1_58_p90` (Round 1/2 best) | 0.4394 | 0.5394 | 0.6315 | 0.7354 | 0.7849 | 0.5794 | 0.5716 | 0.6817 |
| `3_A_only_tidf` (common anchor $A$) | 0.4273 | 0.5276 | 0.6039 | 0.7182 | 0.7625 | 0.5500 | 0.5662 | 0.6655 |
| `3b_A_only_p90grad` | 0.4338 | 0.5301 | 0.6088 | 0.7168 | 0.7697 | 0.5533 | 0.5660 | 0.6754 |
| `4_B_only_max` (residual bank alone, no $A$) | 0.3095 | 0.3736 | 0.4414 | 0.5181 | 0.6185 | 0.3906 | 0.4262 | 0.5254 |
| `5a_A_plus_B1_resp` ($A + 0.5 B_1$) | 0.4180 | 0.5209 | 0.6048 | 0.7104 | 0.7662 | **0.5641** | 0.5701 | 0.6633 |
| `5b_A_plus_B2_rare` ($A + 0.5 B_2$) | 0.4245 | 0.5161 | 0.5946 | 0.7042 | 0.7561 | 0.5367 | 0.5594 | 0.6597 |
| **`5c_A_plus_B3_prop`** ($\Sigma_{R,M}(Q - P_{M,A})$) | 0.4192 | 0.5073 | 0.5877 | 0.7054 | 0.7652 | 0.5382 | **0.5934** | **0.6972** |
| **`5d_A_plus_B4_addr`** ($P_{R,\text{nbr}(A)} - P_{R,A}$) | 0.4158 | 0.5250 | **0.6144** | **0.7244** | 0.7733 | 0.5596 | 0.5670 | 0.6751 |
| `5e_A_plus_B5_spec` ($A + 0.5 B_5$) | 0.4236 | 0.5084 | 0.5887 | 0.7032 | 0.7640 | 0.5430 | 0.5667 | 0.6644 |
| `6a_A_plus_multiB_max` | 0.4282 | **0.5292** | 0.6089 | 0.7189 | **0.7782** | 0.5586 | 0.5762 | 0.6722 |
| `6b_A_plus_multiB_mean` | **0.4357** | 0.5281 | 0.6077 | 0.7202 | 0.7767 | 0.5545 | 0.5746 | 0.6743 |
| `6d_A_plus_multiB_roundRobin` (deferred collapse) | 0.4313 | 0.5252 | **0.6101** | 0.7202 | 0.7771 | 0.5587 | 0.5715 | 0.6705 |
| `7_direct_pool_full` (direct full direction, no $A$) | 0.4308 | 0.5211 | 0.5961 | 0.7112 | 0.7709 | 0.5552 | 0.5786 | 0.6741 |
| `8_first_pass_B_consensus` (first-pass $P$ only) | 0.4297 | 0.5255 | 0.6047 | 0.7182 | 0.7679 | 0.5524 | 0.5719 | 0.6667 |
| `9_second_pass_PA_consensus` (second-pass $P_A$) | 0.4305 | 0.5271 | 0.6049 | 0.7191 | 0.7672 | 0.5524 | 0.5697 | 0.6680 |
| `10_multiB_dyn_residual_order` | 0.4290 | 0.5254 | 0.6061 | 0.7226 | 0.7713 | 0.5529 | 0.5675 | 0.6697 |

Breakthrough observations on English (`first_pass_pool = 0.599 ms`, `second_pass_PA_pool = 0.169 ms`, `multi_dir_contract = 0.031 ms`, mean memory `221 KB`):
- **Canonical property-gap residual `5c_A_plus_B3_prop` beats production `prod_order` on BOTH character budgets**: **`char4096 = 0.5934`** (vs `prod_order` `0.5924`, `+2.72 pp` over `A_only`) and **`char16000 = 0.6972`** (vs `prod_order` `0.6916`, `+3.17 pp` over `A_only`), with **zero training and zero rubber-band packing** — because $\Sigma_{R,M}(Q - P_{M,A})$ naturally prioritizes concise, high-information-density candidates.
- **Addressing-neighborhood residual `5d_A_plus_B4_addr` gives the largest Top-K recall lift**: `+1.05 pp` on `R@20` (`0.6039 -> 0.6144`), `+1.08 pp` on `Any@20`, and `+0.96 pp` on `All@20` over `A_only`.
- **Residual $A + B$ beats direct full-direction pooling (`7_direct_pool_full`)** on `R@20` (`0.6101` vs `0.5961` EN; `0.4731` vs `0.3950` ZH), and **all multi-direction arms (`6a..6d`) consistently beat `A_only`** (`Any@20` up `+1.57 pp`).

### 5.2 Independent 6-Step Rubber-Band Ablation (Anchored on `3_A_only_tidf`)

| Budget | Step | EN Recall | EN AllHit | EN Redund | EN Chars | ZH Recall (Repeated) | ZH AllHit | ZH Chars |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `4096` | `rb1_base_greedy` | 0.5662 | 0.5406 | 0.0852 | 4,083 | 0.4928 | 0.4151 | 4,080 |
| `4096` | `rb2_len_linear` | 0.5681 | 0.5416 | 0.0896 | 4,077 | 0.4937 | 0.4167 | 4,080 |
| `4096` | **`rb3_convex_quad`** | **0.5709** | 0.5417 | 0.0897 | 4,077 | **0.4945** | **0.4183** | 4,079 |
| `4096` | `rb4_plus_res_cov` | **0.5715** | **0.5437** | 0.0893 | 4,077 | 0.4945 | 0.4183 | 4,079 |
| `4096` | `rb5_plus_redundancy` | 0.5708 | 0.5436 | 0.0888 | 4,078 | 0.4945 | 0.4183 | 4,079 |
| `4096` | `rb6_plus_elastic_stop` | 0.5706 | 0.5436 | 0.0898 | **4,074** | 0.4937 | 0.4166 | **3,912** |
| `16000` | `rb1_base_greedy` | 0.6655 | 0.6208 | 0.0807 | 15,987 | **0.6300** | **0.5571** | 13,730 |
| `16000` | `rb2_len_linear` | 0.6655 | 0.6209 | 0.0826 | 15,962 | 0.6238 | 0.5520 | 12,902 |
| `16000` | **`rb3_convex_quad`** | **0.6691** | **0.6252** | 0.0823 | 15,962 | 0.6238 | 0.5520 | 12,901 |
| `16000` | `rb6_plus_elastic_stop` | 0.6678 | 0.6242 | 0.0823 | **15,917** | 0.5641 | 0.4848 | **10,134** |

- On English, **convex quadratic potential (`rb3_convex_quad`) is the single largest contributor** (`+0.28 pp` at `4096`, `+0.36 pp` at `16000`), followed by linear length cost (`+0.19 pp`) and residual term coverage (`+0.06 pp`, AllHit `+0.20 pp`).
- On the repeated Chinese check (small ~100-item candidate pools where `16000` approaches pool exhaustion), early elastic stopping (`rb6`) cuts character consumption (`13,730 -> 10,134`) at a recall cost (`0.6238 -> 0.5641`), showing elastic thresholds must be calibrated against pool size.

### 5.3 Repeated Chinese Cross-Lingual Check Summary (`628` Queries, Not Unseen)
- `1_prod_order`: `R@20 = 0.5320`, `char4096 = 0.5655`; `2_best_unsup_A1_58_p90`: `R@20 = 0.5013`, `char4096 = 0.5272`.
- `3_A_only_tidf`: `R@20 = 0.4679`, `char4096 = 0.4928`; `7_direct_pool_full` drops sharply to `R@20 = 0.3950` (`-7.29 pp`).
- Adding second-pass residuals consistently improves over `A_only_tidf`: `5a_A_plus_B1_resp` (`char4096 = 0.5061`, `+1.33 pp`; `char16000 = 0.6407`, `+1.07 pp`), `5d_A_plus_B4_addr` (`R@20 = 0.4716`), and deferred-collapse `6d_A_plus_multiB_roundRobin` (`R@20 = 0.4731`, `All@20 = 0.3981`, `char4096 = 0.5031`, `char16000 = 0.6416`); `9_second_pass_PA_consensus` (`0.4695`) beats `8_first_pass_B_consensus` (`0.4654`).

---

## 6. Direct Answer to the Round-3 Core Question

> **Can retrieval directions be represented as a common direction plus low-dimensional, diverse residual directions? Are query and memory-store property distributions sufficient to generate these residuals purely mathematically? Does this close the gap between deployable recall and mathematical reachability without training?**

1. **Yes — the $C_j = A + B_j$ decomposition is strongly confirmed geometrically and by MILP**: Label-free `A_tidf` aligns `0.8692` with `A_oracle_mean`; adding just 8–16 signed leave-one-corpus-out residual axes recovers **`95.0%–97.8%`** (`99%` of the full 81-D reachability `0.9875`), and multi-gold residuals reject unimodal Gaussian clustering by `+18.3 pp`.
2. **Partially yes for pure-math generation**: Second-pass $P_A$ addressing pooling + canonical cross-covariance mapping $\Sigma_{R, M}(Q - P_{M, A})$ runs in `0.20 ms`/query, captures **`61.89%`** of offline residual norm in 5 label-free dimensions, raises MILP reachability **`+27.7 pp`** above `A_only` (`0.6198 -> 0.8972`), and outperforms direct full-direction pooling on both English and Chinese. Remarkably, `A + 0.5 * B3_prop` alone beats production `prod_order` on English `char4096` (`0.5934` vs `0.5924`) and `char16000` (`0.6972` vs `0.6916`) without rubber-band packing.
3. **Partial gap closure — what remains unsolved**: While multi-direction residuals consistently beat `A_only` (`+0.6` to `+1.5 pp` on R@20/Any@20/char4k, and `+5.5–5.9 pp` oracle headroom sits inside the 5 pooled directions), **unweighted multi-direction fusion (`0.6101` EN) still trails both `A1_58__p90` (`0.6315`) and `prod_order` (`0.6457`), and far below `A_plus_pooled5` MILP (`0.8972`)**. The remaining bottleneck is **not** generating good residual axes (the 5 label-free axes already contain `89.7%` reachability), but **deciding per-query *which* residual axis and *which sign* ($\pm \alpha_j$) to activate** without labels — since signed residuals (`0.950`) outpace non-negative ones (`0.786`) by `+16.4 pp`.
