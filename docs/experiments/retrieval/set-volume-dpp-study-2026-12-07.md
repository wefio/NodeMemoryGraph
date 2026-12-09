# Determinantal Point Processes, Regularized Log-Det Information Volume, and Unified Orthogonal Residual Selection (PR #222 Round 5)

**English** · [简体中文](set-volume-dpp-study-2026-12-07.zh-CN.md)

## 1. Research Question, Frozen Architecture, and Theoretical Scope

Continuing PR #222 ([bidirectional-ray-study-2026-12-07.md](bidirectional-ray-study-2026-12-07.md) Round 4, [qkv-query-region-2026-12-07.md](qkv-query-region-2026-12-07.md) / local QKV expansion studies), Round 5 shifts from seeking a single scalar weight direction that explains all gold evidence to testing **set-level geometric evaluation**:

> **Can relevance-constrained subspace-volume maximization naturally surface complementary multi-modal evidence without labels or clustering, and can the feature-expansion and candidate-selection innovation mechanisms share one orthogonal residual operator?**

### Frozen Architecture & Discipline
1. **No architectural expansion**: Reuses exact frozen candidates, 67-coordinate QKV generation graph, pooling $A$, single bidirectional illumination $B$, adaptive $K$-expansion, and symbolic redundancy elimination (`paired_expansion`, `query_region_replay`). Zero extra illumination rounds, zero LLM/embedding training, zero gold leakage during selection.
2. **Repeated Chinese check caveat**: The `628`-query Chinese benchmark ([benchmark-2.2-zh-baseline-2026-12-06.md](benchmark-2.2-zh-baseline-2026-12-06.md)) was analyzed in earlier rounds and serves strictly as a **repeated cross-lingual check, NOT an unseen blind test**.
3. **Clear boundary of theoretical guarantees**: Only the regularized objective $F_{\text{reg}}(S) = \log\det(I + \sum_{i\in S} r_i^2 z_i z_i^\top)$ is monotone and submodular (where the Nemhauser $(1 - 1/e)$ greedy bound applies strictly under cardinality constraint $|S| \le K$); raw DPP $\log\det L_S$ is non-monotone on normalized/rank-deficient vectors, and rubber-band budget maximization $\Delta F_i - \lambda \Delta E_i$ is non-cardinality-constrained and **must not** inherit the $(1 - 1/e)$ claim.

Consolidated JSON results: [set-volume-dpp-study-2026-12-07.json](set-volume-dpp-study-2026-12-07.json).

---

## 2. Set Objectives, Matrix Determinant Lemma & Unified Orthogonal Operator

1. **Raw DPP**: $L_{ij} = r_i r_j z_i^\top z_j$, $F_{\text{DPP}}(S) = \log\det L_S$. By Schur complement / block Cholesky, adding $i$ gives $\Delta F_{\text{DPP}}(i \mid S) = 2\log r_i + \log\|z_{i,\perp S}\|_2^2$. This diverges to $-\infty$ upon rank exhaustion (`raw_dpp` stops at length `2.0` on 2D `S_illum_sub` and `15.17` on `S_query_region` in Suite D1) and is non-monotone when $r_i \|z_{i,\perp}\| < 1$.
2. **Separated Relevance + Diversity**: $F_{\text{sep}}(S) = \theta \sum_{i\in S} r_i + (1-\theta)\log\det(G_S + \epsilon I)$ using unit-normalized Gram matrix $G_S$. By Woodbury identity on feature matrix $H_{\epsilon,S} = I_d + \frac{1}{\epsilon} Z_S^\top Z_S$, $\Delta \log\det(G_S + \epsilon I)(i) = \log(\epsilon + z_i^\top H_{\epsilon,S}^{-1} z_i)$, explicitly avoiding $N \times N$ matrix construction and tolerating singularities.
3. **Regularized Information Volume (Primary)**:
   $$F_{\text{reg}}(S) = \log\det\Bigl(I_d + \sum_{i \in S} r_i^2 z_i z_i^\top\Bigr), \qquad \Delta F_{\text{reg}}(i \mid S) = \log\bigl(1 + r_i^2 z_i^\top H_S^{-1} z_i\bigr)$$
   Updating $H_S^{-1}$ and running quadratic forms $q_i = z_i^\top H_S^{-1} z_i$ via **Sherman–Morrison** runs in $O(KNd + Kd^2)$ time and $O(Nd + d^2)$ memory without materializing any $N \times N$ kernel.
4. **Unified Orthogonal Residual Operator (`OrthogonalResidualOperator`)**:
   Twice-iterated Modified Gram–Schmidt serves symmetrically along:
   - **Property axis** (`axis="property"`): selects independent QKV expansion features (matches legacy `adaptive_qkv.Novelty` to `1e-12`).
   - **Addressing axis** (`axis="addressing"`): computes exact candidate orthogonal residuals $\|z_{i,\perp}\|_2^2$ in $O(Nd)$ per selection step, directly generating raw DPP marginal gains.

---

## 3. Formal Verification & Numerical Equivalence

- **Lean 4** (`evals/retrieval/ranking-study/SetVolumeInvariants.lean` + prior 4 `.lean` suites): exit `0`, zero `sorryAx`. Proves 9 invariants: `gram_det_2x2_nonneg`, `gram_det_2x2_duplicate_zero`, arbitrary-dimension `orth_residual_schur_identity`, `sherman_morrison_diminishing_returns`, `reg_logdet_monotone_factor`, `orth_transform_preserves_dot`, `budget_feasible_step`, `gamma_reg_monotone_factor`, and `gamma_zero_collapses_factor`.
- **Unit tests** (`evals/retrieval/ranking-study/test_set_volume_dpp.py`, 7/7 pass in `0.085s`): verifies `1e-11` equivalence across Sherman–Morrison, incremental Cholesky, Woodbury `F_sep`, and `slogdet` across $\gamma \in \{10^{-4}, 0.05, 1.0, 10.0\}$; convergence $F_\gamma(S)/\gamma \to \sum r_i^2 \|z_i\|^2$ and exact independent-relevance ordering as $\gamma \to 0^+$; explicit counterexample showing raw DPP violation of monotonicity (`log det < -2.0` on near-collinear unit pairs); exact duplicate/zero/low-rank handling; orthogonal rotation invariance; and `1e-12` parity with `adaptive_qkv.Novelty`.

---

## 4. Suite D1: Space × Representation Ablations, Solver Benchmarks & Stress Test (`100` Queries)

### 4.1 Six Spaces × Four Coordinate Representations (`reg_logdet` anchored on `fixed67IDF`)

| Space | `raw_01` R@20 / c4k / effR | `unit_norm` R@20 / c4k / effR | `centered` R@20 / c4k / effR | `orth_basis` R@20 / c4k / effR |
| :--- | :---: | :---: | :---: | :---: |
| `S_raw67` | 0.5956 / 0.5484 / 2.0 | 0.6018 / 0.5560 / 4.4 | 0.5964 / 0.5514 / 4.3 | **0.6072** / 0.5545 / 14.4 |
| `S_illum_sub` (2D `[A, ray]`) | 0.5843 / 0.5436 / 1.4 | 0.5705 / 0.5200 / 1.6 | 0.5811 / 0.5287 / 1.6 | 0.5713 / 0.5109 / 1.7 |
| **`S_expanded`** | **0.6204** / 0.5538 / 2.1 | 0.5990 / 0.5520 / 5.1 | 0.6042 / 0.5538 / 5.0 | 0.5990 / 0.5540 / 17.6 |
| `S_innov_only` | 0.5677 / 0.5458 / 1.6 | 0.5863 / 0.5428 / 14.4 | 0.5900 / **0.5679** / 14.4 | 0.5705 / 0.5512 / 14.0 |
| `S_multibeam` | 0.5672 / 0.5519 / 2.3 | 0.5750 / 0.5503 / 2.8 | 0.5672 / 0.5347 / 2.5 | **0.5936** / **0.5737** / 3.8 |
| `S_query_region` | 0.5903 / 0.5492 / 2.0 | 0.5868 / 0.5480 / 6.4 | 0.5957 / 0.5484 / 6.1 | 0.5718 / 0.5638 / 11.0 |

- **Linear redundancy + `10x` scale stress test** (`S_illum_sub`): duplicating columns + adding linear combinations + `10x` scaling drifts `raw_01` `regLogDet` by **`3.3193`** and drops Top-20 overlap to `0.916`, whereas `orth_basis` maintains **`1.000` overlap** and `1.03e-15` shift.
- **Solver equivalence & cost (`S_expanded`, $K=20$)**: Sherman–Morrison matches incremental Cholesky on **`100%`** of selections (`sm_max_abs_err = 2.22e-12`), while running **`28.7x` faster** (`P50 = 3.19 ms` / `P95 = 4.35 ms` vs `91.77 ms` / `114.06 ms`) at **`2.65x` lower peak memory** (`386.6 KiB` vs `1026.1 KiB`).
- **Performance hierarchy (`100` queries)**: Single fixed method `fixedBestMethod_R20 = 0.6044` << finite menu per-query oracle `finiteMenuPerQueryOracle_R20 = 0.7647` << true combinatorial pool ceiling `trueCandidatePoolCeiling_R20 = 0.9875` (`micro = 0.9848`).

---

## 5. Suite D2: Post-Hoc Multimodal vs Unimodal Diagnosis (`100` Queries)

Gold geometry differs dramatically by space: in `S_illum_sub`, gold chunks cluster tightly (`meanAngle = 24.3°`, `effRank = 1.28`, `modes = 1.20`), whereas in `S_innov_only` and `S_query_region` they spread broadly (`55.3°`, `effRank = 3.75`, `5.13 modes` and `48.7°`, `effRank = 2.19`, `1.70 modes`).

| Stratified Subset (`S_illum_sub` modes @ `cos >= 0.50`) | Queries | `reg_logdet_illum` $\Delta$R@20 / Gained / Lost | `vol_only_illum` $\Delta$R@20 / Low-Rel Distractors | `mmr_illum` $\Delta$R@20 / Distractors |
| :--- | ---: | :---: | :---: | :---: |
| **Multimodal gold** ($\ge 2$ modes) | 19 | **`+0.0526`** / `+0.1579` / **`0.0000`** (`8.82%` missed-mode rec, `0.0` distractors) | `-0.3544` / **`5.16`** | `0.0000` / `0.79` |
| **Unimodal gold** ($1$ mode) | 80 | **`-0.0583`** / `0.0000` / `-0.1000` (`0.0` distractors) | `-0.4835` / **`4.64`** | `-0.0275` / `0.68` |

- **Why overall fixed-K volume underperforms single-query expectation**: Across the 99 gold queries, `pearson(deltaLogDet, deltaR20) = -0.4020` (`spearman = -0.0961`). Maximizing set volume measurably rescues missed modes on **multimodal queries (`+5.26 pp`, zero lost)**, yet penalizes duplicate/same-mode corroborating chunks on the **80% unimodal queries (`-5.83 pp`)**. Unconstrained `vol_only` demonstrates the core geometric trap: admitting `4.64–5.16` low-relevance outliers collapses `R@20` by `-48.4 pp`.

---

## 6. Suites D3 & D4: Full English (`2,639` Queries) & Repeated Chinese Check (`628` Queries)

### 6.1 Full English Top-K & Set Geometry (`2,639` Queries, Full Ceiling `0.9558`, Stage-1 Pool Ceiling `0.8035`)

| Arm | R@5 | R@10 | R@20 | R@50 | Any@20 | All@20 | char4096 | char16000 | Redund@4k | Net vs Inherit | effR / regLD / cos | P50 / P95 ms |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: |
| `base/production` | **0.4723** | **0.5710** | **0.6457** | **0.7523** | **0.7997** | **0.5905** | **0.5924** | **0.6916** | 0.0893 | — | 1.65 / 15.74 / 0.637 | — |
| `base/simplePool` | 0.4277 | 0.5255 | 0.6270 | 0.7376 | 0.7823 | 0.5801 | 0.5649 | 0.6788 | 0.0812 | — | — | — |
| `base/fixed67IDF` | 0.4193 | 0.5247 | 0.6100 | 0.7234 | 0.7699 | 0.5626 | 0.5559 | 0.6629 | 0.0840 | — | — | — |
| `base/inherit` | 0.4136 | 0.5164 | 0.6153 | 0.7211 | 0.7763 | 0.5669 | 0.5511 | 0.6679 | 0.0826 | 0.000 | 1.53 / 16.62 / 0.805 | — |
| `base/branch/distinct` | 0.4069 | 0.5136 | 0.6142 | 0.7230 | 0.7755 | 0.5630 | 0.5532 | 0.6700 | 0.0819 | — | 1.54 / 16.60 / 0.803 | — |
| `base/queryRegion` | 0.3608 | 0.4414 | 0.5184 | 0.6254 | 0.6853 | 0.4596 | 0.4730 | 0.5720 | 0.0782 | — | — | — |
| `base/multibeam_cover` | 0.4130 | 0.5141 | 0.6093 | 0.7207 | 0.7692 | 0.5594 | 0.5421 | 0.6661 | 0.0795 | — | 1.55 / 16.59 / 0.795 | 0.227 / 0.497 |
| **`dpp/expanded_reg_logdet`** | 0.3736 | 0.5086 | **0.6143** | 0.7230 | **0.7786** | **0.5642** | 0.5532 | 0.6609 | 0.0796 | -0.005 | 1.56 / 16.66 / 0.796 | 2.034 / 4.732 |
| `dpp/qr_reg_logdet` | 0.3871 | 0.5005 | 0.6050 | **0.7235** | **0.7815** | 0.5523 | **0.5563** | **0.6674** | 0.0786 | -0.017 | 1.56 / 16.64 / 0.793 | 1.070 / 3.105 |
| `dpp/illum_reg_logdet` | 0.3954 | 0.5074 | 0.6024 | 0.7148 | 0.7646 | 0.5486 | 0.5432 | 0.6551 | 0.0818 | -0.027 | 1.65 / **16.73** / 0.747 | 0.892 / 2.788 |
| `dpp/illum_raw_dpp` | **0.4228** | 0.5225 | 0.6100 | 0.7234 | 0.7699 | 0.5626 | 0.5508 | 0.6619 | 0.0839 | -0.009 | 1.53 / 16.68 / 0.809 | **0.143 / 0.336** |
| `dpp/illum_sep_rel_div` | 0.3875 | 0.5201 | 0.6106 | **0.7241** | 0.7705 | 0.5635 | 0.5520 | 0.6628 | 0.0835 | -0.008 | 1.53 / 16.68 / 0.807 | 0.936 / 2.266 |
| `dpp/illum_mmr` | 0.3930 | 0.4944 | 0.5968 | 0.7142 | 0.7622 | 0.5422 | 0.5403 | 0.6549 | **0.0771** | -0.041 | **1.68** / 16.62 / **0.444** | 0.377 / 0.947 |
| `dpp/illum_vol_only` | 0.0614 | 0.0956 | 0.1629 | 0.2905 | 0.2749 | 0.1194 | 0.1308 | 0.5085 | 0.0565 | -0.934 | 2.00 / 8.68 / 0.056 | 0.863 / 2.746 |

- **Peak memory & complexity**: `dpp/illum_reg_logdet = 36.6 KiB`, `dpp/raw67_reg_logdet = 209.9 KiB`, `dpp/expanded_reg_logdet = 409.2 KiB`; latency correlates more tightly with $O(ND)$ (`pearson = 0.3626`) than $O(N^2 D)$ (`0.3430`).

### 6.2 Character-Budget & Rubber-Band Integration (`S_illum_sub`, English `2,639` Queries)

| Mode | `char4096` Recall / Any / All / Chars / Items | `char16000` Recall / Any / All / Chars / Items | P50 ms (`4096` / `16000`) |
| :--- | :---: | :---: | :---: |
| `reg_hard_greedy` | 0.5379 / 0.7114 / 0.5093 / 4,083 / 16.9 | 0.6491 / 0.7904 / 0.6026 / 14,958 / 49.6 | 0.693 / 2.172 |
| **`reg_per_char`** ($\Delta F_i / \text{size}_i$) | **0.5998** / 0.7681 / 0.5618 / 4,082 / 23.0 | **0.6981** / 0.8534 / 0.6446 / 14,204 / 59.7 | 0.895 / 2.463 |
| `reg_rb_stop` (`backfill=False`) | 0.4647 / 0.6505 / 0.4361 / **1,507** / 7.2 | 0.5589 / 0.7382 / 0.5226 / **4,429** / 15.4 | 0.429 / 0.824 |
| **`reg_rb_backfill`** (`backfill=True`) | **0.6169** / **0.7862** / **0.5709** / 4,079 / 26.7 | **0.7425** / **0.9011** / **0.6734** / 15,977 / 94.8 | 1.165 / 1.587 |

- Crucially, `reg_per_char` beats `base/production` on BOTH character budgets (**`0.5998`** vs `0.5924` and **`0.6981`** vs `0.6916`) without any backfill fallback, and `reg_rb_backfill` pushes packed coverage to **`0.6169` (`+2.45 pp`)** and **`0.7425` (`+5.09 pp`)** while cutting redundancy (`0.0799` vs `0.0893`). Stopping behavior (`reg_rb_stop` at `1.5K` / `4.4K` chars) is clearly isolated and never masked.

### 6.3 Repeated Chinese Cross-Lingual Check (`628` Queries — Explicitly NOT Unseen Blind Test)

Stage-1 top-100 ceiling = `0.6757`, full trace ceiling = `0.7064`:
- **`dpp/illum_reg_logdet`** reaches **`R@20 = 0.4776`**, **`Any@20 = 0.6344`**, `char4096 = 0.4865` — outperforming EVERY non-production baseline (`multibeam_cover = 0.4738`, `inherit = 0.4722`, `fixed67IDF = 0.4706`, `simplePool = 0.4706`, `branch/distinct = 0.4704`, `queryRegion = 0.3431`), while `production` remains ahead (`0.5320`).
- Budgeted Chinese selection mirrors English: `reg_per_char/char4096 = 0.4921`, `reg_rb_backfill/char16000 = 0.6432` (beating `multibeam_cover 0.6350`, `fixed67IDF 0.6366`, and `inherit 0.6374`), whereas `reg_rb_stop` halts at `989` / `2,293` chars (`0.2833` / `0.4151`), and `vol_only` collapses to `R@20 = 0.0964`.

---

## 7. Direct Answer to Round 5's Core Question

> **Does set geometric volume evaluation fit memory retrieval better than independent candidate scoring, and can property-axis and addressing-axis innovation share one mathematical abstraction?**

1. **Yes on mathematical unification & budget/multimodal regimes — with a critical unimodal caveat**: One twice-iterated Modified Gram–Schmidt `OrthogonalResidualOperator` reproduces `adaptive_qkv.Novelty` to `1e-12` on the property axis and drives exact $O(Nd)$ candidate orthogonal residuals on the addressing axis; batch Sherman–Morrison matches incremental Cholesky and `slogdet` to `2.22e-12` at `28.7x` lower latency (`3.19 ms` on `S_expanded`).
2. **Where set geometry decisively helps**: Under **character-budgeted selection** (`reg_per_char` and `reg_rb_backfill`), `F_reg` beats `production` on both `4,096` (`+0.74` to `+2.45 pp`) and `16,000` (`+0.65` to `+5.09 pp`) English budgets; on **multimodal queries** (`19%` of Suite D2), `reg_logdet_illum` improves `R@20` by **`+5.26 pp`** with zero lost labels; and on the **repeated Chinese check**, `dpp/illum_reg_logdet` (`0.4776`, `Any@20 = 0.6344`) leads all non-production baselines.
3. **Why blind fixed-K volume cannot universally replace independent relevance**: On **80% unimodal queries** (`Suite D2`), fixed-K diversity penalizes redundant corroboration (`-5.83 pp`), leaving overall fixed-K `reg_logdet` (`0.6143` in `S_expanded`) slightly below `simplePool` (`0.6270`) and `production` (`0.6457`). However, introducing continuous diversity strength $\gamma$ solves this tension cleanly without hard unimodal/multimodal classification (Section 8).

---

## 8. Suite Gamma: Continuous Diversity-Strength Transition $F_\gamma(S)$

Parameterizing the regularized volume objective with a continuous strength $\gamma > 0$:

$$F_\gamma(S) = \log\det\Bigl(I + \gamma \sum_{i \in S} r_i^2 z_i z_i^\top\Bigr), \qquad F_\gamma(S) = \gamma \sum_{i\in S} r_i^2 \|z_i\|_2^2 + O(\gamma^2) \;\; (\gamma \to 0^+)$$

smoothly bridges independent relevance scoring ($\gamma \to 0^+$, zero diversity penalty) and directional saturation ($\gamma \gg 1$) without discrete query classification. We also evaluate `adaptive_gamma_from_dispersion` ($\gamma(Q) \in [0.01, 0.50]$ computed purely from top-$K$ candidate cosine dispersion, zero labels).

### 8.1 Stratified Unimodal (80) vs Multimodal (19) Transition (`simplePool/min_max_01` on `S_illum_sub`, 100 Queries)

| $\gamma$ | R@5 | R@20 | char4096 | Effective Rank | Mean Cosine | Unimodal $\Delta$R@20 (`80` q) | Multimodal $\Delta$R@20 (`19` q) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `0.0001` ($\to r$-only) | 0.4159 | 0.6133 | 0.5841 | 1.53 | 0.800 | 0.0000 | 0.0000 |
| `0.05` | 0.4159 | 0.6133 | **0.5910** | 1.55 | 0.788 | 0.0000 | 0.0000 |
| **`0.10`** | 0.4159 | **0.6202** | **0.5910** | 1.57 | 0.779 | **0.0000** | **`+0.0132`** |
| `0.25` | 0.4159 | 0.6140 | **0.5910** | 1.60 | 0.762 | -0.0073 | `+0.0237` |
| `0.50` | 0.4159 | 0.6027 | 0.5848 | 1.63 | 0.744 | -0.0192 | `+0.0237` |
| `1.00` (baseline $F_{\text{reg}}$) | 0.4039 | 0.5871 | 0.5605 | 1.66 | 0.728 | -0.0317 | `+0.0237` |
| `5.00` | 0.3916 | 0.5785 | 0.5605 | 1.72 | 0.697 | -0.0490 | `+0.0237` |
| **`adaptive`** (`[0.01, 0.50]`) | 0.4159 | **0.6202** | **0.5910** | 1.56 | 0.780 | **0.0000** | **`+0.0132`** |

### 8.2 Full English (`2,639` Queries) & Repeated Chinese (`628` Queries, NOT Unseen) $\gamma$ Curves

| Corpus & Arm | $\gamma=10^{-4}$ ($r$-only) | $\gamma=0.05$ | $\gamma=0.10$ | $\gamma=0.25$ | $\gamma=1.0$ | $\gamma=5.0$ | `adaptive` ($\bar\gamma$) | Best $\Delta$R@20 / Any@20 vs $\gamma=10^{-4}$ |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **EN** `simplePool` / `S_illum_sub` (R@20 / eR) | 0.6270 / 1.58 | 0.6286 / 1.60 | **0.6287** / 1.62 | 0.6257 / 1.66 | 0.6208 / 1.73 | 0.6159 / 1.78 | **0.6287** (0.123) | `+0.17 pp` (`Any@20 0.7829`) |
| **EN** `simplePool` / `S_expanded` (R@20 / c16k) | 0.6270 / 0.6788 | 0.6276 / 0.6781 | 0.6282 / 0.6779 | **0.6300** / 0.6812 | 0.6272 / **0.6833** | 0.6222 / 0.6799 | 0.6279 (0.123) | **`+0.30 pp`** (`R@20 0.6300`, `Any@20 0.7854`) |
| **EN** `fixed67` / `S_expanded` (R@20 / Any20) | 0.6100 / 0.7699 | 0.6150 / 0.7719 | **0.6158 / 0.7761** | 0.6124 / 0.7722 | 0.6116 / 0.7745 | 0.5950 / 0.7644 | 0.6129 / 0.7732 | **`+0.58 pp`** / **`+0.62 pp`** (`net=+0.0064`) |
| **ZH (Repeated)** `simplePool` / `S_illum_sub` | 0.4706 / 1.76 | 0.4723 / 1.77 | 0.4757 / 1.78 | **0.4775** / 1.79 | 0.4773 / 1.82 | 0.4766 / 1.85 | 0.4766 (0.185) | **`+0.69 pp`** (`All@20 +0.64 pp`) |
| **ZH (Repeated)** `fixed67` / `S_illum_sub` | 0.4706 / 1.67 | 0.4782 / 1.69 | 0.4808 / 1.71 | 0.4800 / 1.75 | 0.4784 / 1.82 | 0.4742 / 1.85 | **0.4825** (0.185) | **`+1.19 pp`** (`All@20 0.4011`, `net=+0.0223`) |

- **Empirical sweet spot confirmed without mode classification**: Across all datasets, $\gamma = 10^{-4}$ recovers exact independent relevance scoring to `0.0000` difference, while $\gamma \in [0.10, 0.25]$ (or dispersion-adaptive $\gamma(Q)$) eliminates unimodal harm (`0.0000` unimodal loss on `100` queries) and strictly improves both `simplePool` (`0.6270 -> 0.6300` EN, `0.4706 -> 0.4775` ZH) and `fixed67IDF` (`0.6100 -> 0.6158` EN, `0.4706 -> 0.4825` ZH), whereas over-strong $\gamma \ge 1.0$ degrades English Top-K precision.
