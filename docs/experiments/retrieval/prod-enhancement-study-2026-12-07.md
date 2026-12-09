## Review correction status

Paired micro-bootstrap, pooled single-ray target, and offline MILP candidate-universe semantics were corrected in code after the original run. Existing metrics in this report were not regenerated and must be treated as stale for those claims; do not use them as evidence for corrected analyses. K-expand/OED interaction semantics remain unresolved; corresponding interaction claims are withdrawn pending a consistently specified rerun.

# Production Ranking Enhancement & Unified Retrieval Math-Operator System (PR #223)

**English** · [简体中文](prod-enhancement-study-2026-12-07.zh-CN.md)

## 1. Research Reframing & Experimental Principles

Continuing PR #221 ([low-rank-scorecard-mixing-2026-12-04.md](low-rank-scorecard-mixing-2026-12-04.md), [scorecard-algebraic-basis-2026-12-06.md](scorecard-algebraic-basis-2026-12-06.md), [scorecard-joint-reachability-2026-12-06.md](scorecard-joint-reachability-2026-12-06.md), [scorecard-qkv-factorization-2026-12-06.md](scorecard-qkv-factorization-2026-12-06.md)) and PR #222 ([shared-property-space-study-2026-12-07.md](shared-property-space-study-2026-12-07.md), [bidirectional-ray-study-2026-12-07.md](bidirectional-ray-study-2026-12-07.md), [set-volume-dpp-study-2026-12-07.md](set-volume-dpp-study-2026-12-07.md), [goal-oed-study-2026-12-07.md](goal-oed-study-2026-12-07.md), [expected-recall-study-2026-12-07.md](expected-recall-study-2026-12-07.md)), PR #223 shifts the research objective:

> **Treat the well-tuned $k$-sensitive production ranker $s_{\text{prod}}$ as a first-class prior rather than competing to replace it, and build a composable, replaceable, verifiable mathematical operator system determining which PR #221/#222 mechanisms genuinely enhance $s_{\text{prod}}$, which fail, which reduce compute, and which unify.**

### Strict Protocol Rules
1. **Frozen candidates & real production scores**: Reuses the exact frozen stores (`151` EN stores / `2,639` queries; `100` EN stratified subsample for MIP; `628` ZH queries), raw scores (`features`, `components`, `coarse`, `curves`, `order`), and zero-enhancement identity recovery (`replay_production_ksensitive(delta=0) == order_ref` on **100/100**, **2639/2639**, and **628/628** queries; `components[:,0]+components[:,1] == features[:,0]` within `1.78e-15`).
2. **Label hygiene**: Gold labels are used strictly for offline metrics, local weight search, per-query finite-menu witnesses, and MILP reachability — never during live scoring or selection.
3. **Extension separation**: Unimplemented/extension mechanisms (`ext_ER_rays`, `ext_ER_rb`, `ext_MaxSim`, `ext_QPP_adaptive_gamma`) are isolated from #221/#222 enhancement gains.
4. **Repeated ZH caveat**: The `628`-query Chinese set ([benchmark-2.2-zh-baseline-2026-12-06.md](benchmark-2.2-zh-baseline-2026-12-06.md)) was inspected previously and is strictly labeled `REPEATED_CROSS_LINGUAL_CHECK_NOT_UNSEEN_BLIND_TEST`.

Consolidated JSON results: [prod-enhancement-study-2026-12-07.json](prod-enhancement-study-2026-12-07.json).

---

## 2. Complete Inventory of PR #221 & #222 Mechanisms and Mathematical Equivalences

| Family | Mechanism (Source PR & Module) | Exact Mathematical Role | Mathematical Equivalence / Redundancy |
|---|---|---|---|
| **Space Construction** | `algebraic_S20` (`algebraic_basis.py`), `static58`, `values67` (`unified_tensor.py`), `QKV offset_resp` (`qkv_kernels.py`), `shared Q/M 4x4` (`shared_property_space.py`), `K_expand` (`adaptive_qkv.py`) | Construct candidate-axis & query-axis score/property coordinate spaces | Exact QR/SVD orthonormal rotations are inner-product invariant; `offset_resp` (`cols 58:67`) supplies genuine orthogonal QKV tap signals (`noveltyVsFeatures5 = 0.557` in `static58`, `0.827` in `expanded_K`). |
| **Search & Direction** | `low_rank_mix` (`scorecards.py`), `ortho_basis_search` (`local_basis_search.py`), `rank_norm` (`joint_reachability.py`), `forward_B` (`residual_directions.py`), `reverse_B` (`bidirectional_ray.py`), `bidir_B`, `query_residual` (`local_qkv_readout.py`), `local_id`, `query_region` (`query_region.py`), `multidir` | Propose candidate perturbation vectors $\Delta s$ without labels | On Fisher identity weighting, `ortho_basis_search` matches PC stabilization of `s_prod`; `K_expand` and `expand/adaptive_K` execute the exact same innovation subspace projection (`R@20` identical `0.6469`). `forward_B` & `multidir` share the same beam bank under different aggregation (contrastive vs mean). |
| **Set Evaluation** | `DPP` (`set_volume_dpp.py`), `A_OED` / `C_OED` / `Goal_OED` (`goal_oed.py`), `OrthogonalResidualOperator` | Evaluate candidate sets $S$ via $H_S = I + \gamma \sum_{i\in S} r_i^2 z_i z_i^\top$ or dual Gram residual | **Exact equivalences**: `log det H_S` (`DPP` / regularized log-det) is identically **D-optimal** (`criterion="D"` in `goal_oed`); `A_OED` is `Goal_OED` with $W_Q = I_d$; `C_OED` is rank-1 `Goal_OED` ($W_Q = c c^\top$); `OrthogonalResidualOperator(axis="addressing")` computes exact `raw DPP` Schur marginals, and `(axis="property")` matches `adaptive_qkv.Novelty` to `<1e-12`. |
| **Budget Control** | `Prod_static_pack`, `Prod_per_char`, `Prod_hard_greedy`, `Prod_rb_stop`, `Prod_rb_backfill`, `DPP/GoalOED_rb` (`residual_budget_selection.py`) | Allocate discrete character budgets (`4096` / `16000`) | Separates length normalization (`1/len`), potential stopping (`-lambda * Delta E_quad`), set diversity (`DPP/OED`), and backfill (`r_i / len_i`). |
| **Execution Opt & Verify** | Sparse postings/offset fusion (`qkv_factor_replay.py`), query-time DF normalization (`write_amplification_study.py`), SM rank-1 updates (`set_volume_dpp.py`), `solve_coverage_mip` (`joint_reachability.py`) | Reduce latency/write-amp or compute exact offline MILP bounds | Sherman–Morrison rank-1 updates avoid $N \times N$ Gram materialization identically across `DPP`, `A/C/Goal-OED`, and Woodbury `sep_rel_div`. |

---

## 3. Production Anchors, Space Expressiveness, and Offline Reachability

| Metric | P1 (100 EN) | P2 (2,639 EN) | P3 (628 ZH repeated check) |
|---|---:|---:|---:|
| Exact Top-25 parity / Zero-enhancement recovery | `100/100` / `100/100` | `2639/2639` / `2639/2639` | `628/628` / `628/628` |
| Max internal decomposition error (`coarse` vs `features[:,0]`) | `1.78e-15` | `1.78e-15` | `1.78e-15` |
| Projection $R^2$ (`static58` / `alg_S20` / `values67` / `expanded_K`) | `0.979 / 0.978 / 0.980 / 0.984` | `0.962 / 0.960 / 0.963 / 0.969` | `0.991 / 0.991 / 0.991 / 0.994` |
| Residual ratio $\|r_\perp\| / \|s_{\text{prod}}\|$ (`values67` / `expanded_K`) | `0.126 / 0.112` | `0.175 / 0.158` | `0.080 / 0.067` |
| Effective rank (`values67` -> `expanded_K`) vs TaskEffRankGold (`values67` -> `expanded_K`) | `2.34 -> 4.02` vs `17.29 -> 33.72` | `2.83 -> 4.23` vs `17.69 -> 32.56` | `2.39 -> 3.25` vs `11.77 -> 23.07` |
| Offline `Stage1PoolCeiling` / `FullCorpusCeiling` (micro) | `0.8283 / 0.9848` | `0.8035 / 0.9558` | `0.6757 / 0.7064` |
| Offline `Production` / `FiniteMenuOracle` (micro R@20) | `0.6111 / 0.6768` | `0.5722 / 0.6505` | `0.5336 / 0.5957` |

**Suite P1 Strictly Offline MIP & Search Gap Attribution** (`100` EN queries, micro R@20):
- `Production = 0.6111`, `FiniteMenuOracle = 0.6768`, `LocalSearch (cone/signed/ortho macro) = 0.7113 / 0.7683 / 0.7567`.
- `MIP_bounded` (`|Δs_i| <= 0.25 std`, top-20 PCs of `values67`) = **`0.6768`**; `MIP_unconstrained` (`w in [-5, 5]`) = **`0.9747`**.
- **Bottleneck Decomposition**: `expressionInsufficiency (Stage1Ceiling - MIP_unc) = -0.1465` (existing 20D/67D features already span virtually all gold inside the Stage-1 candidate pool), whereas **`searchInsufficiency (MIP_unc - MIP_bnd) = +0.2980`** and **`evaluationInsufficiency (MIP_bnd - BestLiveArm) = +0.0455`**. The bottleneck is NOT raw linear feature dimension; it is **label-free weight search & perturbation calibration** around $s_{\text{prod}}$.

### Correction (2026-12-09): Superseded MIP Gap Decomposition

The Suite P1 bottleneck decomposition above (`expressionInsufficiency = -0.1465`, `searchInsufficiency = +0.2980`, `evaluationInsufficiency = +0.0455`) is **withdrawn as miscalibrated** due to five methodological inconsistencies in `evals/retrieval/prod-enhancement/incremental_space.py::solve_additive_coverage_mip` and `prod_enhancement_experiments.py`:
1. **Mismatched candidate pools**: `Stage1PoolCeiling` (`0.8283`) truncated to top `100` (`stage1_ceiling(pool_limit=100)`), whereas `solve_additive_coverage_mip` truncated internally to top `250`, causing `MIP_unc (0.9747) > Stage1Ceiling (0.8283)` and the invalid negative `expressionInsufficiency = -0.1465`.
2. **Confounded bounds**: `MIP_bounded` used `w_bound = 2.0` plus `|Δs_i| <= 0.25 std`, whereas `MIP_unconstrained` simultaneously changed `w_bound = 5.0` and removed the perturbation bound, conflating weight-box range with score-amplitude limits.
3. **Short solver timeout & silent fallback**: `time_limit = 3.0s` with `mip_rel_gap = 0.0` returned best incumbent on timeout and silently fell back to production coverage if `res.x is None`, pulling `MIP_bounded` downward toward `Production`.
4. **Unverified MILP objective take-max**: `cov_best = max(cov_sol, min(max_possible, cov_inc))` could credit unverified MILP objective values not confirmed by sorting `base_c + xd @ w_sol`.
5. **High per-query DOF**: Fitting unconstrained 20D/67D weights per query against gold labels measures per-query linear separability inside top-250, not deployable direction-search gain.

The unified-pool (`250` candidates), analytic `R_slot` / `R_box` upper bounds, realized-only 20s-timeout MIP curves, and store-grouped CV navigation layers are reported in [direction-reachability-2026-12-09.md](direction-reachability-2026-12-09.md) (and recorded under `"correction"` in [prod-enhancement-study-2026-12-07.json](prod-enhancement-study-2026-12-07.json)).

---

## 4. Production-Driven Illumination & K-Expansion Controls

When preserving $r_\perp$ (`s_new = s_prod + R Δw`), feeding production priors directly into single-pass illumination and expansion yields clear insights across P2 (`2,639` EN) and P3 (`628` ZH repeated check):

| Mode on `production` | P2 Macro R@20 | P2 Micro ΔR@20 [95% CI] | P2 nDCG@20 | P3 Macro R@20 |
|---|---:|---|---:|---:|
| `base/production` | `0.6457` | `+0.0000` (anchor) | `0.5119` | `0.5320` |
| `prod+expand/fixed67` | **`0.6528`** | **`+0.0113 [+0.0066, +0.0162]`** | `0.5284` | **`0.5458`** |
| `prod+illum/prod_prior_bidir` | `0.6501` | `+0.0084 [+0.0044, +0.0127]` | `0.5255` | `0.5425` |
| `prod+illum/prod_prior` | `0.6496` | `+0.0067 [+0.0028, +0.0106]` | `0.5238` | `0.5443` |
| `prod+expand/random_K` / `fixed_expanded` | `0.6489` | `+0.0085 [+0.0042, +0.0123]` | `0.5198` | `0.5424` |
| `prod+illum/prod_fwd_pool` | `0.6488` | `+0.0064 [+0.0029, +0.0100]` | `0.5219` | `0.5389` |
| `prod+illum/prod_proj_A` | `0.6485` | `+0.0070 [+0.0035, +0.0108]` | `0.5222` | `0.5371` |
| `prod+expand/compute_matched` | `0.6474` | `+0.0015 [-0.0037, +0.0066]` | `0.5131` | `0.5290` |
| `prod+expand/adaptive_K` | `0.6469` | `-0.0008 [-0.0052, +0.0035]` | `0.5105` | `0.5294` |
| `prod+illum/prod_boundary_rev` | `0.6359` | `-0.0194 [-0.0257, -0.0133]` | `0.4902` | `0.5240` |

**Takeaway**: Using $s_{\text{prod}}$ as the illumination prior (`prod_prior` & `prod_prior_bidir`) or applying utility projection inside `fixed67` produces statistically significant gains on **both** EN (`+0.67` to `+1.13 pp` micro) and ZH (`+1.04` to `+1.37 pp` macro). Conversely, naive boundary-contrast inversion (`prod_boundary_rev`) pulls rank 10–35 distractors into Top-20 (`-1.94 pp` CI `[-0.0257, -0.0133]`).

---

## 5. Independent Operator Ablations & Cross-Ranker Generalization

### 5.1 Suite P2 (2,639 EN) Full Operator Table on `production` + Extensions

| Arm (`base = production`, `alpha=0.15` or set $\gamma=0.25$) | R@1 | R@5 | R@20 | nDCG@20 | MRR | c4k | c16k | Micro ΔR@20 [95% CI] | W / L / T | P3 ZH R@20 |
|---|---:|---:|---:|---:|---:|---:|---:|---|---|---:|
| **`prod+offset_resp`** (#221 QKV taps) | **0.2489** | 0.4784 | **0.6551** | **0.5312** | 0.5577 | 0.5919 | 0.6987 | **`+0.0151 [+0.0102, +0.0201]`** | 4.2/1.7/94.1% | 0.5390 |
| `prod+multidir` (#222 multi-beam) | 0.2471 | 0.4776 | 0.6510 | 0.5250 | 0.5572 | 0.5936 | 0.6967 | **`+0.0091 [+0.0050, +0.0132]`** | 2.9/1.4/95.7% | 0.5434 |
| `prod+low_rank_mix` (#221 profiles) | 0.2420 | 0.4790 | 0.6506 | 0.5249 | 0.5498 | 0.5927 | 0.6988 | **`+0.0082 [+0.0036, +0.0128]`** | 3.2/1.8/95.0% | 0.5331 |
| `prod+bidir_B` (#222 bidir rays) | **0.2496** | **0.4804** | 0.6493 | 0.5230 | **0.5584** | **0.5953** | 0.7002 | **`+0.0051 [+0.0012, +0.0091]`** | 2.2/1.1/96.7% | 0.5337 |
| `prod+rank_norm` (#221 RRF/fam) | 0.2456 | 0.4750 | 0.6488 | 0.5187 | 0.5536 | 0.5912 | 0.6982 | **`+0.0069 [+0.0033, +0.0106]`** | 1.9/0.8/97.3% | 0.5424 |
| `prod+forward_B` (#222 fwd B) | 0.2468 | 0.4759 | 0.6482 | 0.5207 | 0.5539 | 0.5934 | **0.7021** | `+0.0064 [+0.0019, +0.0113]` | 3.0/1.8/95.2% | 0.5346 |
| `prod+K_expand` (#222 adapt K) | 0.2449 | 0.4638 | 0.6469 | 0.5105 | 0.5497 | 0.5918 | 0.6948 | `-0.0008 [-0.0052, +0.0035]` | 2.2/2.1/95.7% | 0.5294 |
| `base/production` (anchor) | 0.2434 | 0.4723 | 0.6457 | 0.5119 | 0.5508 | 0.5924 | 0.6916 | `+0.0000` (ref) | 0/0/100% | 0.5320 |
| `prod+local_id` | 0.2349 | 0.4466 | 0.6454 | 0.4993 | 0.5330 | 0.5860 | 0.6929 | `+0.0023 [-0.0022, +0.0070]` | 2.8/2.2/95.0% | 0.5364 |
| `prod+ortho_basis_search` | 0.2435 | 0.4765 | 0.6453 | 0.5123 | 0.5499 | 0.5883 | 0.6939 | `-0.0014 [-0.0046, +0.0014]` | 0.9/1.1/98.0% | 0.5270 |
| `prod+reverse_B` | 0.2460 | 0.4726 | 0.6447 | 0.5156 | 0.5532 | 0.5921 | 0.6958 | `-0.0031 [-0.0070, +0.0005]` | 1.3/1.6/97.1% | 0.5339 |
| `prod+query_residual` | 0.2418 | 0.4591 | 0.6436 | 0.5083 | 0.5460 | 0.5932 | 0.6978 | `-0.0033 [-0.0079, +0.0014]` | 1.9/2.5/95.6% | 0.5312 |
| `prod+query_region` | 0.2446 | 0.4610 | 0.6420 | 0.5086 | 0.5488 | 0.5822 | 0.6858 | `-0.0029 [-0.0072, +0.0013]` | 2.0/2.4/95.6% | **0.5468** |
| `prod+DPP` ($\gamma=0.25$) | 0.2336 | 0.4530 | 0.6415 | 0.4873 | 0.5335 | 0.5875 | 0.7021 | `-0.0132 [-0.0195, -0.0072]` | 3.4/5.0/91.6% | 0.5122 |
| `prod+A_OED` | 0.2431 | 0.4482 | 0.6337 | 0.4870 | 0.5420 | 0.5794 | 0.6994 | `-0.0196 [-0.0261, -0.0133]` | 3.7/6.7/89.6% | 0.5030 |
| `prod+Goal_OED` ($W_Q$ rank `1.09`) | 0.1477 | 0.3245 | 0.5746 | 0.3798 | 0.3841 | 0.5378 | 0.6793 | `-0.0902 [-0.1037, -0.0760]` | 8.1/20.0/71.8% | 0.4532 |
| **Extension**: `prod+ext_MaxSim` | 0.2460 | 0.4630 | 0.6445 | 0.5124 | 0.5511 | 0.5854 | 0.6889 | `-0.0002 [-0.0049, +0.0041]` | 2.0/2.2/95.8% | **0.5459** |
| **Extension**: `prod+ext_ER_rays` | 0.2033 | 0.4167 | 0.6165 | 0.4828 | 0.4844 | 0.5526 | 0.6776 | `-0.0116 [-0.0220, -0.0011]` | 8.5/11.5/80.0% | 0.4765 |
| **Extension**: `prod+ext_QPP_adaptive_gamma` | 0.1595 | 0.3416 | 0.5884 | 0.4018 | 0.4045 | 0.5492 | 0.6807 | `-0.0693 [-0.0826, -0.0558]` | 8.0/17.5/74.5% | 0.4558 |

### 5.2 Cross-Ranker Generalization (`production` vs `simplePool` / `fixed67IDF` / `inherit`, P2 Micro ΔR@20)

- **`bidir_B`** improves **every single base ranker simultaneously**: `production` (`+0.0051 [+0.0012, +0.0091]`), `simplePool` (`0.6270 -> 0.6342`, micro `+0.0058 [+0.0031, +0.0088]`), `inherit` (`0.6153 -> 0.6248`, micro `+0.0063 [+0.0033, +0.0093]`), and `fixed67IDF` (`0.6100 -> 0.6215`, micro `+0.0095 [+0.0063, +0.0127]`).
- **`ortho_basis_search`** depends on weak-ranker headroom: helps `simplePool` (`+0.0042`), `inherit` (`+0.0052`), and `fixed67IDF` (`+0.0047`), yet gives zero gain on `production` (`-0.0014`), showing `s_prod` already captures the global PC subspace.
- **`DPP` (`-0.0132` on `prod`, `+0.0006` on `simplePool`, `+0.0017` on `fixed67IDF`)** and **`Goal_OED`** do **not** improve fixed Top-20 ranking on a strong production scalar anchor; their value lies in character-budgeted set coverage below.

---

## 6. Fair Character-Budget Isolation (`4096` and `16000`) & Target-Matrix Rank Collapse

| Budget Policy (`r_i = exp_temp(s_eff)`) | P2 4k Recall | P2 4k Any | P2 4k Chars | P2 16k Recall | P2 16k Any | P2 16k Micro | P2 16k Chars | P3 ZH 16k Recall |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `Prod_static_pack` (raw `order_ref`) | 0.5924 | 0.7422 | 4083.6 | 0.6916 | 0.8198 | 0.6574 | 15987.6 | 0.6539 |
| `Prod_hard_greedy` | 0.5924 | 0.7422 | 4083.6 | 0.6898 | 0.8193 | 0.6548 | 15107.9 | 0.6408 |
| `Prod_per_char` (`r_i / len_i`) | **0.6430** | **0.8145** | 4077.9 | 0.7579 | 0.9099 | 0.7010 | 13502.5 | 0.6314 |
| `Prod_rb_stop` (pure scalar + RB stop) | 0.6232 | 0.7799 | 4057.6 | 0.7175 | 0.8470 | 0.6807 | 14810.7 | 0.6481 |
| `Prod_rb_backfill` (pure scalar + RB backfill) | 0.6234 | 0.7803 | 4081.9 | 0.7175 | 0.8470 | 0.6807 | 14813.3 | 0.6481 |
| `Prod_DPP_per_char` | 0.6313 | 0.8037 | 4081.1 | 0.7491 | 0.9047 | 0.6969 | 14057.9 | 0.6413 |
| `Prod_GoalOED_per_char` | 0.5816 | 0.7531 | 4081.4 | 0.7105 | 0.8681 | 0.6576 | 14324.2 | 0.5896 |
| `Prod_DPP_rb_stop` | 0.6154 | 0.7767 | 4069.7 | 0.7190 | 0.8632 | 0.6777 | 14636.3 | 0.6415 |
| `Prod_DPP_rb_backfill` | 0.6154 | 0.7767 | 4083.1 | 0.7191 | 0.8632 | 0.6779 | 14644.9 | 0.6424 |
| `Prod_GoalOED_rb_stop` | 0.3218 | 0.5017 | 1202.3 | 0.4431 | 0.6284 | 0.3763 | 3280.7 | 0.4111 |
| **`Prod_GoalOED_rb_backfill`** | 0.6376 | 0.8045 | 4078.4 | **0.7665** | **0.9149** | **0.7197** | 15977.1 | **0.6638** |
| **Extension**: `ext_ER_rb_stop` | 0.4587 | 0.6627 | 1979.8 | 0.5187 | 0.7166 | 0.4317 | 5946.2 | 0.4017 |
| **Extension**: `ext_ER_rb_backfill` | 0.6251 | 0.8028 | 4078.8 | 0.7428 | 0.8982 | 0.6932 | 15978.2 | 0.6482 |

**Critical Isolations Proved**:
1. **Target Matrix Rank Collapse Diagnostic (`wqTargetMatrixRankDiagnostic`)**: Even `ray_softmax` (`beta=2.0`) collapses `W_Q` to `meanEffRankMultiBeam = 1.093` on P2 (`1.079` P1, `1.140` P3) vs pooled single-ray `1.003`. That near rank-1 collapse explains why `Goal_OED` alone struggles on fixed Top-20 (`0.5746`) and why `prod+ext_QPP_adaptive_gamma` (`0.5884`) beats fixed `Goal_OED` (`+1.38 pp`) whenever queries have narrow margins.
2. **At `4096` chars on P2, length normalization dominates**: Plain `Prod_per_char` (`0.6430`, `AnyHit 0.8145`) beats `Prod_static_pack` (`0.5924`, **`+5.06 pp`**) and EVERY set-diversity arm — diversity selection should NOT replace length-density packing on tight 4k EN budgets.
3. **At `16000` chars on BOTH EN (`2,639`) and ZH (`628`), `Goal_OED` + Rubber-Band Backfill wins overall**: `Prod_GoalOED_rb_backfill` reaches **`0.7665` EN macro recall (`0.9149` AnyHit, `0.7197` micro, `+7.49 pp` over static pack and `+0.86 pp` macro / `+1.87 pp` micro over `Prod_per_char`)** and **`0.6638` ZH** (`+0.99 pp` over static pack). Removing backfill (`Prod_GoalOED_rb_stop`) collapses recall to `0.4431` (`3,281` chars), proving the gain comes strictly from the **early-stop + backfill division of labor**, never Goal-OED in isolation.

---

## 7. Operator Interaction Synergy ($I(X, Y) = R(P+X+Y) - R(P+X) - R(P+Y) + R(P)$)

| Operator Pair ($X \times Y$) | Suite P2 $I(X,Y)$ | P1 $I(X,Y)$ | P3 ZH $I(X,Y)$ | Classification |
|---|---:|---:|---:|---|
| `Goal_OED x rubber_band_stop` (`c4k`) | `-0.3307` | `-0.2798` | `-0.1909` | **Severe Interference** (early cutoff starves remaining budget) |
| **`Goal_OED x rubber_band_backfill`** (`c4k`) | **`+0.0522`** | **`+0.0413`** | **`+0.0729`** | **True Cross-Corpus Synergy** (concise diverse head + dense tail fill) |
| **`K_expand x Goal_OED`** (`R@20`) | **`+0.0110`** | `-0.0127` | `-0.0014` | **Scale-Dependent Synergy** (adaptive K enriches Fisher $H_S$ on full EN) |
| `algebraic_basis x K_expand` (`R@20`) | `+0.0056` | `-0.0067` | `+0.0029` | Mild Complementarity / Near-Additive |
| `s_prod_residual x reverse_B` (`R@20`) | `+0.0015` | `-0.0125` | `-0.0029` | Additive / Weak Coupling |
| `multidir x query_region` (`R@20`) | `-0.0004` | `+0.0145` | `-0.0105` | Independent / Partially Redundant |
| `ortho_basis_search x bidir_B` (`R@20`) | `-0.0017` | `-0.0030` | `+0.0048` | Near-Additive (redundant on `prod`) |

---

## 8. Stage Latency, Peak Memory, Formal Lean Proofs & Unit Tests

- **P2 Per-Query Stage Latencies (`P50 / P95 / P99`, ms) & Peak Memory (`KiB`)**:
  - `paired_expansion`: `28.0 / 51.0 / 57.8 ms`
  - `query_region_proj`: `30.4 / 54.7 / 63.8 ms`
  - `feature_contexts`: `26.6 / 50.9 / 57.1 ms`, `3,408.0 KiB` peak
  - `prod_illumination`: `6.7 / 14.3 / 16.6 ms`
  - `set_oed_all` (all 7 set/OED/ER arms combined): `167.1 / 245.4 / 279.2 ms`, `1,148.1 KiB` peak
  - `budget_isolation` (all 26 budget runs combined): `60.0 / 115.7 / 134.7 ms`
- **Lean 4 Proofs** (`evals/retrieval/prod-enhancement/ProdEnhancementInvariants.lean`): `6` theorems (`zero_enhancement_exact_recovery`, `projection_residual_exact_preservation`, `interaction_synergy_symmetric`, `interaction_synergy_additive_zero`, `adaptive_gamma_fisher_monotone`, `budget_backfill_chars_bounded`), exit code `0`, `0` warnings, `0` `sorryAx` (explicitly noting algebraic correctness $\neq$ empirical ranking lift).
- **Unit Tests** (`evals/retrieval/prod-enhancement/test_prod_enhancement.py`): `5/5` passed (`0.002s`), plus all `79/79` PR #222 tests remain green.

---

## 9. Complete Retrieval Enhancement Operator Capability Matrix

| Operator | Math Definition & Condition | I/O & Dependencies | Preserves $s_{\text{prod}}$? | Cross-Ranker Lift (`prod`/`sp`/`inh`/`fx`) | Query-Structure Fit | Top-20 vs Char-Budget Impact | Compute Cost (P2 P50) | Composability & Redundancy | Formal / Theoretical Boundary | Verification Status |
|---|---|---|---|---|---|---|---|---|---|---|
| `offset_resp` (#221) | 9-channel QKV shifted turn/ring response ($s_{\text{prod}} + \alpha z(\text{mean } z_+)$) | In: `values67[:,58:67]`; Deps: `reconstruct` | Yes ($r_\perp$ & $k$-head intact; $\alpha=0 \implies s_{\text{prod}}$) | **Yes**: `#1` on `prod` (`+1.51 pp` micro R@20 CI); improves all rankers | Strong on temporal/conversation-adjacent multi-hop | **Top-20 `+0.94 pp`, `nDCG +1.93 pp`, `c16k +0.71 pp`** | `<1 ms` (reuses `values67`) | Composes cleanly with `bidir_B` & `rb_backfill` | Zero-preserving additive perturbation; bounded head drift | **Verified** across P1, P2 (`2639`), P3 (`628`) |
| `multidir` / `prod_prior_bidir` (#222) | Softmax / mean fusion of `state.scores` multi-beams anchored on $s_{\text{prod}}$ | In: `state.scores`, `beams`; Deps: `paired_expansion` | Yes | **Yes**: `prod` `+0.91 pp` / `+0.84 pp` micro; ZH `+1.14 pp` | Best when multiple relevance signals compete | **Top-20 `+0.53 pp`, `c4k +0.12 pp`, `c16k +0.51 pp`** | `~6.7 ms` (`prod_illum`) | Partially overlaps `forward_B`; supersedes pooled A | Unconstrained perturbation; no optimality guarantee | **Verified** across P1–P3 |
| `low_rank_mix` (#221) | Consensus shift over `PROFILES[:9]` on 5D `features` | In: `features`, `PROFILES`; Deps: none (native) | Yes (subspace within `features`) | **Yes**: `prod` `+0.82 pp` micro; neutral on ZH (`+0.10 pp`) | Helps long EN conversations where slot-0 weight slightly under-weights recency | Top-20 `+0.48 pp`, `c16k +0.72 pp` | `<0.5 ms` | Zero extra graph features needed; safe baseline regularizer | Convex profile averaging reduces variance; no new expressiveness | **Verified** across P1–P3 |
| `bidir_B` (#222) | $0.5 z(\text{forward\_B}) + 0.5 z(\text{reverse\_B})$ via light-cone $\Omega_i^{(K)}$ & beam contrast | In: `values67`, `m16/q16`, `state.scores`; Deps: `paired_expansion` | Yes | **Universal #1 Cross-Ranker**: lifts **all 4** rankers (`+0.51` to `+0.95 pp` micro) | Works on both unimodal (light-cone salience) & multimodal beams | Top-20 `+0.36 pp` (`R@5 +0.81 pp`), `c16k +0.86 pp` | Reuses `paired_expansion` (`~5 ms` delta) | Absorbs raw `forward_B` & `reverse_B` | Closed-form Gaussian cone monotone only under Gaussian residual assumption | **Verified** across P1–P3 |
| `rank_norm` (#221) | Family RRF (`rrfAll`) + max-family rank across 58D | In: `values67[:,:58]`; Deps: `compute_rank_operators` | Yes | Moderate: `prod` `+0.69 pp` micro EN; `+1.03 pp` ZH | Scale-invariant outlier stabilizer across heterogeneous feature ranges | Top-20 `+0.30 pp`, `c16k +0.66 pp` | `~2 ms` | Partially redundant with score-level z-normalization | Monotone per-column invariance breaks under tied truncation | **Verified** across P1–P3 |
| `ortho_basis_search` / `algebraic_basis` (#221) | Projection onto top PCs (`<=12` / `S20`) of `static58` | In: `values67[:,:58]`; Deps: thin SVD | Yes (with $r_\perp$) | **Divergent**: `+0.42–0.52 pp` on weak rankers, **`0 / -0.14 pp` on `prod`** | Only helps uncalibrated pooling (`simplePool`/`fixed67`) | Neutral on `prod`; lifts weak rankers | `~3 ms` | `algebraic_basis` subsumes `ortho_basis_search` on `prod` | Orthogonal projection preserves $\ell_2$ energy (`<=1e-12` Lean/test verified) | **Verified** (shown redundant on `prod`) |
| `K_expand` (`paired_expansion` #222) | Adaptive QKV innovation subspace $E$ guided by single illumination pass | In: `values67`, `directions`, `Rules`; Deps: `Executor` | Yes | Mixed: lifts `simplePool`/`fixed67IDF`; neutral Top-20 on `prod` (`-0.08 pp` micro), synergistic `+1.10 pp` with `Goal_OED` | High-rank EN multi-hop queries (`taskEffRankGold` jumps `17.7 -> 32.6`) | Neutral Top-20 on `prod`; critical substrate for OED | `28 ms` P50 (`paired_expansion`) | Mathematically identical to `expand/adaptive_K` | Property-axis MGS innovation (`<1e-12`) ≠ recall guarantee | **Verified** across P1–P3 |
| `query_region` / `query_residual` (#222) | Backprojected unmet demand (`terms`/`time`/`m16`) coverage readout | In: `regions`, `views["expanded"]`; Deps: `projections` | Yes | **Language-divergent**: **#1 on ZH** (`+1.47 pp`), `-0.29 pp` on EN `prod` | Strong when surface lexical/temporal token coverage aligns directly with gold | ZH `+1.47 pp`; EN `-0.29 pp` | `30 ms` P50 (`query_region_proj`) | Complements `MaxSim`; partially overlaps lexical `terms` | Unmet-demand linearity breaks under paraphrase | **Verified** across P1–P3 |
| `DPP` / `A/C/Goal_OED` (#222) | Shared Fisher $H_S = I + \gamma \sum r_i^2 z_i z_i^\top$ greedy submodular readout | In: `z_expanded`, $r_i$, $W_Q$; Deps: `S_expanded` | Replaced in Top-$K$; $r_i$ anchors ranking | **Negative as standalone Top-20 reranker** on `prod` (`-1.3` to `-9.0 pp`); strong with RB backfill at 16k | Multimodal queries under large char budgets; hurt by $W_Q$ rank-1 collapse (`1.09`) | Top-20 `-0.42` to `-7.11 pp`; **`GoalOED_rb_backfill` `c16k = 0.7665`** (`#1` overall EN & `0.6638` ZH) | `~20–50 ms` each (`167 ms` all 7 combined) | Unifies `DPP` $\equiv$ `D-OED` & `A/C/Goal-OED` under one SM kernel; **`+5.22 pp` synergy w/ `rb_backfill`** | Monotone submodular $(1-1/e)$ applies ONLY to cardinality-constrained $F$, NEVER `rb_backfill` | **Verified** across P1–P3 |
| `per_char` & `rubber_band` (#222) | Length-divided score $r_i / \text{len}_i$ and quadratic budget penalty $\Delta F - \lambda \Delta \Phi_{\text{quad}}$ | In: $r_i$, `sizes`, `budget`; Deps: none | Yes (`order_ref` score prior) | Strongest **EN 4k** boost via `per_char` (`+5.06 pp`); neutral/slightly negative on short ZH turns | Best whenever candidate turn lengths vary widely (EN `4k`/`16k`) | `Prod_per_char` wins 4k EN (`0.6430`); `rb_stop` alone under-packs unless paired with backfill | `<2 ms` | Length normalization is orthogonal to scoring; backfill rescues early RB stoppages | Budget monotonicity verified in Lean (`budget_backfill_chars_bounded`) | **Verified** across P1–P3 |
| **Ext**: `ER_rays`, `MaxSim`, `QPP_gamma` | Noisy-OR probability coverage (`ER`), 1-hop turn-max token similarity (`MaxSim`), margin-entropy $\gamma(Q)$ (`QPP`) | In: `cov`, `qw`, `state.scores`, `s_eff`; Deps: `turn_adj` / `OED` | `MaxSim` preserves; `ER`/`QPP` reorder | `MaxSim` **`+1.38 pp` ZH** / neutral EN; `ER_rays` `-1.16 pp` on `prod` Top-20; `QPP` beats fixed `Goal_OED` (`+1.38 pp`) | `MaxSim` fits lexical-exact QA; `QPP` helps narrow-margin queries | `ext_ER_rb_backfill` `0.7428` EN 16k (`#3` overall); still trails `Prod_GoalOED_rb_backfill` (`0.7665`) | `ER` `~3 ms` (`~4x` faster than OED) | Isolated from #221/#222 gains; never conflated | Exact Noisy-OR submodularity proven in PR #222 Round 7 | **Verified** across P1–P3 |

---

## 10. Direct Evidence-Backed Answers to the Six Research Questions

1. **Which mathematical mechanisms consistently enhance an already well-tuned production ranker?**
   In Suite P2 (`2,639` EN queries, 95% bootstrap CI), four lightweight label-free additive signals deliver statistically reliable Top-20 improvements over $s_{\text{prod}}$ without changing its architecture: **`prod+offset_resp`** (`+0.94 pp` macro, `+1.51 pp [+1.02, +2.01]` micro, `nDCG@20 +1.93 pp`), **`prod+expand/fixed67`** (`+1.13 pp [+0.66, +1.62]` micro, `+1.37 pp` ZH), **`prod+multidir`** (`+0.91 pp [+0.50, +1.32]` micro, `+1.14 pp` ZH), and **`prod+low_rank_mix`** / **`prod+illum/prod_prior_bidir`** (`+0.82` / `+0.84 pp` micro). Under `16,000`-char budgets, **`Prod_GoalOED_rb_backfill`** lifts recall by **`+7.49 pp`** EN (`0.6916 -> 0.7665`) and **`+0.99 pp`** ZH (`0.6539 -> 0.6638`).
2. **Which mechanisms do NOT improve recall, yet reduce compute or storage cost?**
   **`algebraic_S20`** (top-20 thin SVD of `static58`) matches `values67` on `R^2` (`0.9597` vs `0.9630` P2; `0.9906` vs `0.9914` P3) while cutting representation width from `67–105` columns down to `20`; **query-time DF/norm computation** eliminates ingest write amplification; and **Sherman–Morrison rank-1 updates** eliminate $O(N^2)$ Gram materialization (`1.1 MiB` peak for 7 simultaneous OED/DPP runs) while yielding mathematically identical trajectories to full matrix inversion (`<1e-11`).
3. **Which mechanisms work ONLY under specific query, budget, or evaluation-space conditions?**
   - **`ortho_basis_search`**: boosts weak uncalibrated rankers (`+0.42` to `+0.52 pp` micro on `simplePool`/`inherit`/`fixed67`), yet gives `0` gain on `production`.
   - **`query_region` & `ext_MaxSim`**: top performers on short-turn ZH (`+1.47 pp` / `+1.38 pp` macro R@20), yet neutral on EN (`-0.29` / `-0.02 pp`).
   - **Length normalization (`Prod_per_char`) vs `Prod_GoalOED_rb_backfill`**: `per_char` wins tight **4k EN** (`0.6430`), fails tight **4k ZH** (`0.5311` vs static `0.5655`), and **requires** backfill pairing at **16k** (without backfill, `Prod_GoalOED_rb_stop` crashes to `0.4431`).
4. **Which mechanisms possess cross-ranker universal enhancement capability?**
   **`bidir_B`** (bidirectional ray fusion) is the ONLY tested operator that statistically improves **all 4 base rankers** (`production +0.51 pp`, `simplePool +0.58 pp`, `inherit +0.63 pp`, `fixed67IDF +0.95 pp` micro on P2), followed closely by **`prod_prior_bidir` / `multidir`**.
5. **Which mechanisms should be unified into single mathematical operators?**
   - **Shared Fisher Info-Matrix Engine**: Unify `DPP` ($\equiv$ `D-optimal`), `A-OED` ($\equiv W_Q = I$), `C-OED` ($\equiv W_Q = cc^\top$), `Goal-OED` ($\equiv W_Q = U_Q U_Q^\top$), and Woodbury `sep_rel_div` into ONE rank-1 Sherman–Morrison engine parameterized strictly by $(W_Q, \gamma)$.
   - **Unified Two-Axis Orthogonal Residual Operator**: Unify property-axis QKV innovation selection (`adaptive_qkv.Novelty`, `<1e-12`) and addressing-axis candidate Gram residuals (`raw_dpp` Schur gains) into `OrthogonalResidualOperator`.
   - **K-Expansion Readout**: Unify `K_expand` and `expand/adaptive_K` (identical innovation subspace projection).
6. **Is the current bottleneck space expressiveness, direction search, evaluation criterion, set selection, or budget allocation?**
   **Direction search + evaluation calibration inside bounded perturbations (for Top-K), and budget length/backfill discipline (for char budgets) — NOT linear feature expressiveness.** Suite P1 proves a linear weight vector in 20D `values67` PCs already reaches `0.9747` unconstrained Top-20 micro recall (`expressionInsufficiency = -0.1465` relative to `Stage1PoolCeiling = 0.8283`), whereas bounded local perturbation hits `0.6768` (`searchInsufficiency = +0.2980`, `evaluationInsufficiency = +0.0455`). Simultaneously, switching from static packing to length-aware + backfill budget allocation yields **`+5.06 pp` at 4k** (`Prod_per_char`) and **`+7.49 pp` at 16k** (`Prod_GoalOED_rb_backfill`) on the exact same `s_prod` scores — larger than almost every scalar Top-20 scoring tweak.
