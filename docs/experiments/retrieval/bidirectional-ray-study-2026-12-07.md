# Reverse Residual Addressing, Analytic $\Omega_i^{(K)}$ Light-Cone Brightness, and Bidirectional Ray Retrieval (PR #222 Round 4)

**English** · [简体中文](bidirectional-ray-study-2026-12-07.zh-CN.md)

## 1. Research Hypothesis, Scope, and Guardrails

Continuing PR #222 ([ranking-function-study-2026-12-07.md](ranking-function-study-2026-12-07.md) Round 1, [shared-property-space-study-2026-12-07.md](shared-property-space-study-2026-12-07.md) Round 2, and [residual-direction-study-2026-12-07.md](residual-direction-study-2026-12-07.md) Round 3), Round 4 reverses the direction of residual addressing: instead of only adding forward residuals to $A$ ($C = A + B$), each candidate memory generates its reverse residual relative to a same-space response pool center ($-B_i = A_R - C_i$, or centered $r_{\text{foc}, i} = u_i - P_{R,A}$) so the entire store can illuminate query-consistent candidates jointly in $O(ND)$ tensor operations.

### Protocol Discipline
1. **Strict space separation**: Reverse residuals live in the active unit evaluation space $U \in [0, 2]^{N \times D}$ centered strictly at same-space pool centers ($\mu_R$, $P_{R,A}$). Shared query/memory properties $(Q_{16}, M_{16})$ only cross into $\mathbb{R}^D$ through the unsupervised cross-covariance operator $\Sigma_{R,M}(Q_{16} - P_{M,A}) \odot K_Q$.
2. **Zero external ML/labels**: Zero external NLP models, zero LLMs, zero manual query categories, and zero supervised weight training.
3. **Mandatory 4-number geometry & 5-space control**: Every space reports `(rawCoordCount, meanActiveCoordCount, meanLocalLinearRank, searchParamCount)` using `np.linalg.svd(centered)` directly (never Gram-matrix eigensquaring).
4. **Anti-self-leakage & naive-outlier controls**: Explicit evaluation of exact Leave-One-Out (`loo_top`) vs self-leaking (`ctrl_rev_self_leak`), raw residual norm (`ctrl_rev_raw_norm`), and raw cosine density (`ctrl_rev_raw_density`).
5. **Repeated Chinese check caveat**: The `628`-query Chinese trace ([benchmark-2.2-zh-baseline-2026-12-06.md](benchmark-2.2-zh-baseline-2026-12-06.md)) was observed in earlier rounds and is reported strictly as a **repeated cross-lingual check, NOT an unseen blind test**.

Consolidated JSON artifact: [bidirectional-ray-study-2026-12-07.json](bidirectional-ray-study-2026-12-07.json).

---

## 2. Proven vs Observed vs Falsified vs Speculative

| Category | Claims in Round 4 |
| :--- | :--- |
| **Formally Proved (Lean 4, 0 `sorryAx`)** | Exact $O(ND)$ LOO algebraic equivalence (`loo_cross_support_exact`), non-negative self-match inflation (`self_match_nonneg_inflation`), reverse center-shift antisymmetry & sign-invariant inner products (`reverse_center_shift_antisym`), bounded sparse neighbor propagation cap (`bounded_propagation_cap`), and positive scale invariance of $\Omega_i^{(K)}$ rank cones (`omega_cone_scale_invariant`). |
| **Observed Empirical Facts** | Exact $O(ND)$ LOO matches $O(N^2 D)$ brute force to `1e-12`; `5_pure_reverse_loo` (zero $s_A$ added) beats `ctrl_rev_self_leak` by `+15.5` to `+16.2 pp` on English (`2,639` queries); `Omega_i^(20)` gold cone mass is `9.0x` non-gold (`0.4381` vs `0.0489`); `54.60%` of multi-claim gold pairs have cone Jaccard `< 0.25`; analytic brightness achieves `ROC-AUC = 0.8614` in `0.25 ms`; reverse spectral modes show `55%–77%` orthogonal novelty vs forward `A+B`; `bidir_subspace` (`~9` dims) retains `0.9332` `0.25s` MILP reachability on `S4_offset_full` while full `452`-active MILP drops to `0.1625`. |
| **Falsified Hypotheses** | (1) *Naive reverse norm or cosine density measures useful brightness*: completely falsified (`ctrl_rev_raw_norm` `R@20 = 0.021–0.023`, `ctrl_rev_raw_density` `0.014`). (2) *Blind reverse SVD pooling improves retrieval by itself*: falsified (`6_reverse_svd_pool` drops to `R@20 = 0.452–0.465` EN because orthogonal spectral axes mix alternate signal with competing variance). (3) *Current scalar bidirectional combinations beat `prod_order` or `2_simple_addr_pool` (`p90_excess`) on overall English `R@20`*: falsified (`prod_order = 0.6457`, `p90_excess = 0.6315`, `8_bidir_addr_prop = 0.6157` on `S2_qkv67`). |
| **Open Speculations** | Disjoint multi-claim $\Omega_i^{(20)}$ cones (`54.6%` pairs `< 0.25`) may require per-query multi-ray branching rather than fixed-weight scalar collapse (`7_bidir_joint`), and zero-parameter `S4_offset_full` scoring may benefit from sparse tap variance normalization before TIDF weighting. |

---

## 3. Formal Verification & Unit Tests

- **Lean 4** (`evals/retrieval/ranking-study/BidirectionalRayInvariants.lean` + prior 3 `.lean` suites): exit `0`, zero `sorryAx`.
- **Unit tests** (`evals/retrieval/ranking-study/test_bidirectional_ray.py`): 5/5 tests pass (`0.064s`) verifying: exact `1e-12` parity between $O(ND)$ LOO and $O(N^2 D)$ brute force, strict `self_leak >= LOO`, row-permutation invariance across all arms, inactive-column immunity across $D \in \{58, 67, 81, 203, 500\}$, zero-degree / outlier cap `<= 1.0`, and strict monotonicity of `analytic_omega_brightness`.

---

## 4. Suite B1: Controlled 5-Space Cross-Verification (`100` Stratified English Queries)

### 4.1 Mandatory Geometry Numbers, Reverse Spectral Novelty, and `0.25s` MILP

| Space | Raw Coords | Mean Active | Mean Linear Rank | Rev PR ($r_{\text{eff}}$) | Rev Energy Captured | Novelty vs Fwd `A+B` | Bidir Subspace Dim | Bidir MILP Lower (`0.25s`) | Full-Space MILP Lower (`0.25s`) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `S1_orig58` | 58 | 37.58 | 27.46 | 2.62 (3.16) | 0.9035 | 0.5594 | 8.99 | 0.9082 | **0.9775** |
| `S2_qkv67` | 67 | 46.58 | 36.21 | 2.91 (3.46) | 0.8914 | 0.6090 | 9.17 | 0.9300 | **0.9475** |
| `S0_r3_81` | 81 | 54.97 | 42.61 | 2.26 (2.84) | 0.9082 | 0.5640 | 8.75 | **0.9047** | 0.8875 |
| `S3_menu203` | 258 | 189.13 | 115.91 | 3.34 (3.90) | 0.8877 | 0.6943 | 9.27 | **0.9433** | 0.2875 |
| `S4_offset_full` | 692.2 | 452.26 | 224.20 | 6.36 (5.29) | 0.7619 | **0.7741** | 9.68 | **0.9332** | 0.1625 |

- **MILP solver wall-clock vs dimensionality**: At `0.25s` per query, compact bidirectional subspaces (`searchParamCount = 8.75–9.68`) hold `0.905–0.943` coverage reachability across every space, whereas full-space MILP collapses once `meanActiveCoordCount >= 189` (`0.2875` on `S3_menu203`, `0.1625` on `S4_offset_full`). Meanwhile `20ms` random search matches this gap: on `S3_menu203`, `bidir_subspace` (`9.27` params) reaches `0.9525` (`S4_offset_full`: `0.9358`).

### 4.2 Zero-Parameter Arms Across All 5 Spaces (`100` Stratified Queries, `prodBaseline`: `R@20 = 0.6588`, `char4096 = 0.6064`, `char16000 = 0.7132`)

| Space | `2_simple_addr_pool` R@20 / c4k | `3_common_A` R@20 / c4k | `4_forward_AB` R@20 / c4k | `5_pure_reverse_loo` R@20 / c4k | `6_reverse_svd_pool` R@20 / c4k | `7_bidir_joint` R@20 / c4k / c16k | `8_bidir_addr_prop` R@20 / c4k / c16k | `9_bidir_multi_rb` R@20 / c4k | `ctrl_rev_self_leak` R@20 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | ---: |
| `S1_orig58` | 0.6171 / 0.5865 | 0.5910 / 0.5796 | 0.6018 / 0.5897 | 0.5841 / **0.6191** | 0.4533 / 0.4350 | 0.5994 / 0.5987 / 0.6795 | 0.5994 / 0.5987 / 0.6888 | 0.6018 / 0.5776 | 0.3835 |
| `S2_qkv67` | 0.6121 / 0.5838 | 0.6044 / 0.5599 | 0.5834 / 0.5396 | 0.5912 / **0.5774** | 0.4971 / 0.4570 | 0.6052 / 0.5543 / 0.6769 | **0.6115** / 0.5543 / 0.6769 | 0.6098 / 0.5635 | 0.4496 |
| `S0_r3_81` | 0.5979 / 0.6045 | **0.6145** / 0.6050 | 0.5943 / 0.5874 | 0.5711 / 0.5879 | 0.4726 / 0.4695 | 0.5976 / 0.5805 / 0.6800 | 0.6038 / 0.5974 / 0.6830 | 0.6032 / **0.6139** | 0.4671 |
| `S3_menu203` | **0.6199** / 0.5830 | 0.6012 / 0.5296 | 0.5878 / 0.5087 | 0.6010 / **0.5955** | 0.5007 / 0.5153 | 0.6086 / 0.5682 / **0.7173** | 0.6086 / 0.5713 / **0.7142** | 0.6111 / 0.5444 | 0.4583 |
| `S4_offset_full` | 0.2976 / 0.2835 | 0.3112 / 0.2648 | 0.3080 / 0.2918 | 0.2719 / 0.2846 | 0.2477 / 0.2359 | 0.2797 / 0.2613 / 0.6279 | 0.2828 / 0.2613 / 0.6279 | **0.3150** / 0.3182 | 0.2407 |

---

## 5. Suite B2: $\Omega_i^{(20)}$ Reachable Light-Cone Geometry & Multi-Gold Complementarity (`99` Gold Queries × `1,024` MC Draws)

| Metric | `S1_orig58` | `S2_qkv67` |
| :--- | ---: | ---: |
| Mean analytic $\widehat{\text{Brightness}}_i$ (`gold` vs `non-gold`) | **0.4905** vs 0.1037 | **0.4970** vs 0.1006 |
| Mean MC $\Omega_i^{(20)}$ mass (`gold` vs `non-gold`) | **0.4294** vs 0.0492 (`8.7x`) | **0.4381** vs 0.0489 (`9.0x`) |
| Mean $\operatorname{dist}(A, \Omega_i^{(20)})$ (`gold` vs `non-gold`) | **0.9230** vs 5.2534 | **1.1007** vs 5.1678 |
| Gold fraction already inside $A$'s Top-20 (`w0`) | 58.45% | 59.57% |
| Spearman $\rho(\widehat{\text{Brightness}}_i, \text{MC mass})$ | **0.8127** | **0.8162** |
| Gold separation ROC-AUC (`analytic` vs `MC`) | **0.8581** vs 0.8452 | **0.8614** vs 0.8412 |
| Multi-gold pairs (`47` queries, `174` claim pairs) with cone Jaccard `< 0.25` | **54.02%** (`mean Jaccard = 0.3354`) | **54.60%** (`mean Jaccard = 0.3305`) |

- **Structural takeaway**: Closed-form Gaussian cone brightness correlates strongly with true Monte Carlo reachable-cone solid angle ($\rho = 0.8162$) while executing in `0.25 ms` per query. Over half (`54.6%`) of multi-claim gold evidence pairs live in nearly disjoint reachable weight cones (`Jaccard < 0.25`).

---

## 6. Suites B3 & B4: Full-Corpus English (`2,639` Queries) & Repeated Chinese Check (`628` Queries)

### 6.1 Full English Benchmark (`2,639` Queries, Full Ceiling `0.9558`, Stage-1 Top-100 Ceiling `0.8035`)

`S1_orig58`: `raw=58`, `active=37.83`, `linearRank=28.84`, `searchParam=0`.  
`S2_qkv67`: `raw=67`, `active=46.83`, `linearRank=37.62`, `searchParam=0`.

| Arm (Macro across 5 corpora) | Space | R@5 | R@10 | R@20 | R@50 | Any@20 | All@20 | char4096 | char16000 | Redund@4k |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `1_prod_order` (production baseline) | prod | **0.4723** | **0.5710** | **0.6457** | **0.7523** | **0.7997** | **0.5905** | **0.5924** | **0.6916** | 0.0893 |
| `2_simple_addr_pool` (`p90_excess`) | `S1` | 0.4394 | 0.5394 | 0.6315 | 0.7354 | 0.7849 | 0.5794 | 0.5716 | 0.6817 | 0.0820 |
| `2_simple_addr_pool` (`p90_excess`) | `S2` | 0.4277 | 0.5255 | 0.6270 | 0.7376 | 0.7823 | 0.5801 | 0.5649 | 0.6788 | 0.0812 |
| `3_common_A` (`A_tidf`) | `S2` | 0.4193 | 0.5247 | 0.6100 | 0.7234 | 0.7699 | 0.5626 | 0.5559 | 0.6629 | 0.0840 |
| `4_forward_AB` | `S2` | 0.4147 | 0.5159 | 0.6079 | 0.7231 | 0.7701 | 0.5610 | 0.5519 | 0.6629 | 0.0828 |
| `5_pure_reverse_loo` (no $s_A$ added) | `S1` | 0.4182 | 0.5184 | 0.6037 | 0.7215 | 0.7675 | 0.5501 | 0.5670 | 0.6740 | 0.0848 |
| `5_pure_reverse_loo` (no $s_A$ added) | `S2` | 0.4000 | 0.5057 | 0.5998 | 0.7185 | 0.7677 | 0.5455 | 0.5555 | **0.6771** | 0.0848 |
| `6_reverse_svd_pool` | `S2` | 0.2836 | 0.3718 | 0.4520 | 0.5641 | 0.6011 | 0.3729 | 0.4060 | 0.5306 | 0.0780 |
| `7_bidir_joint` | `S2` | 0.3903 | 0.5102 | 0.6148 | 0.7289 | 0.7736 | 0.5674 | 0.5544 | 0.6739 | 0.0848 |
| **`8_bidir_addr_prop`** | `S2` | 0.3909 | 0.5110 | **0.6157** | **0.7298** | **0.7748** | **0.5678** | 0.5545 | 0.6731 | 0.0848 |
| **`9_bidir_multi_rb`** | `S1` / `S2` | 0.4310 / 0.4165 | 0.5332 / 0.5278 | 0.6155 / 0.6133 | 0.7231 / 0.7249 | 0.7725 / 0.7724 | 0.5672 / 0.5676 | **0.5699 / 0.5682** | 0.6689 / 0.6678 | 0.0843 / 0.0840 |
| `ctrl_rev_self_leak` (control) | `S1` / `S2` | 0.3332 / 0.3306 | 0.3830 / 0.3975 | 0.4420 / 0.4453 | 0.5131 / 0.5266 | 0.6228 / 0.6060 | 0.3772 / 0.3713 | 0.4008 / 0.3961 | 0.4786 / 0.4898 | 0.0711 / 0.0743 |
| `ctrl_rev_raw_norm` (control) | `S1` / `S2` | 0.0053 / 0.0052 | 0.0113 / 0.0090 | 0.0210 / 0.0231 | 0.0626 / 0.0578 | 0.0402 / 0.0393 | 0.0086 / 0.0105 | 0.0643 / 0.0530 | 0.0856 / 0.0802 | 0.0633 / 0.0642 |
| `ctrl_rev_raw_density` (control) | `S1` / `S2` | 0.0031 / 0.0039 | 0.0070 / 0.0069 | 0.0142 / 0.0136 | 0.0396 / 0.0374 | 0.0355 / 0.0341 | 0.0017 / 0.0017 | 0.0524 / 0.0418 | 0.0609 / 0.0658 | 0.0685 / 0.0682 |

- **Per-corpus highlight (`beam` on `S2_qkv67`)**: `8_bidir_addr_prop` reaches `R@20 = 0.3421`, beating both `3_common_A` (`0.3205`, `+2.16 pp`) and `1_prod_order` (`0.3361`, `+0.60 pp`).
- **$O(ND)$ latency & memory scaling (`S2_qkv67`, $N \in [174, 802]$)**: `reverse_loo_ms = 0.71 ms` (`p95 = 1.25 ms`), `omega_brightness_ms = 0.25 ms`, `addr_prop_ms = 1.75 ms`, `reverse_svd_ms = 6.06 ms`, `multi_rb_ms = 9.43 ms`, total `22.58 ms` (`p95 = 35.02 ms`), mean working set `854.0 KB` (`S1`: `743.4 KB`). Pearson correlation of runtime matches $O(ND)$ (`0.7188`) tighter than $O(N^2 D)$ (`0.6969`).

### 6.2 Repeated Chinese Cross-Lingual Check (`628` Queries — Explicitly NOT Unseen Blind Test)

Stage-1 top-100 ceiling = `0.6757`, trace ceiling = `0.7064`; `S1_orig58` (`raw=58, active=33.28, linearRank=24.13`), `S2_qkv67` (`raw=67, active=42.28, linearRank=30.11`):
- `1_prod_order`: `R@20 = 0.5320`, `char4096 = 0.5655`, `char16000 = 0.6539`.
- `2_simple_addr_pool`: `R@20 = 0.5013` (`S1`) / `0.4706` (`S2`).
- `4b_forward_AB_rr`: **`R@20 = 0.5139` (`S1`) / `0.4850` (`S2`)**, `Any@20 = 0.6504` (`S1`, exceeds `prod_order`'s `0.6488`), `char16000 = 0.6531` (`S1`).
- `5_pure_reverse_loo` reaches `R@20 = 0.4714` (`S1`) / `0.4221` (`S2`), beating self-leaking `ctrl_rev_self_leak` (`0.2729` / `0.1627`) by **`+19.85 pp` / `+25.94 pp`**, while `ctrl_rev_raw_norm` (`0.0161`) and `ctrl_rev_raw_density` (`0.0076`) collapse cleanly.

---

## 7. Direct Answer to Round 4's Core Question

Can candidates supply reverse residual directions `-B_i = A - C_i` that jointly illuminate the right memories without training?
1. **Reverse LOO residuals carry real standalone signal**: With zero forward $s_A$ added, `5_pure_reverse_loo` reaches `R@20 = 0.6037` (`char16000 = 0.6740–0.6771`) on `2,639` English queries (`+15.5–16.2 pp` over self-leaking controls), and closed-form $\Omega_i^{(20)}$ light-cone brightness separates gold candidates at `ROC-AUC = 0.8614` (`8.7–9.0x` higher MC cone mass than non-gold).
2. **Bidirectional fusion beats forward `A+B` on `S2_qkv67`, `char4096/16000`, and high-dim subspaces**: On `S2_qkv67`, `8_bidir_addr_prop` (`0.6157`) improves over `3_common_A` (`0.6100`) and `4_forward_AB` (`0.6079`); on `S3_menu203`, `7_bidir_joint` reaches `char16000 = 0.7173` (above `prodBaseline 0.7132`); and compact `~9`-D bidirectional subspaces keep `0.905–0.943` `0.25s` MILP reachability where full-space MILP collapses (`0.1625` on `S4_offset_full`).
3. **Why overall `R@20` still trails `prod_order` (`0.6457`) and `p90_excess` (`0.6315`)**: Two sharp barriers were isolated: (a) blind reverse SVD mixes authentic orthogonal submodes with noise variance (`6_reverse_svd_pool = 0.452–0.465`), hurting `R@5` when blended unconditionally; and (b) `54.6%` of multi-gold evidence pairs occupy nearly disjoint reachable cones (`Jaccard < 0.25`), so collapsing multiple directional cones into a single scalar score still loses specialist items without per-query polarity selection.
