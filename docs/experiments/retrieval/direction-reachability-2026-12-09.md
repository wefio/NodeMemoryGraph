# Unified-Pool Analytic Reachability Bounds, Perturbation Curves & Direction Navigation (PR #225)

**English** · [简体中文](direction-reachability-2026-12-09.zh-CN.md)

## 1. Motivation, Unified Protocol, and Anchor Verification

This study resolves the miscalibrated MILP bottleneck attribution in PR #223 ([prod-enhancement-study-2026-12-07.md](prod-enhancement-study-2026-12-07.md)) and separates four distinct retrieval bottlenecks along perturbation amplitude $\alpha$ (in within-pool score standard deviation units $\sigma_s$):
1. **Stage-1 pool loss**: gold evidence slots absent from the unified candidate pool $P_q$.
2. **Amplitude & Top-$K$ capacity limit** (`amplitudeCapacityGap` $= R_{\text{pool}} - R_{\text{box}}(\alpha)$): exact best-case gold coverage reachable under arbitrary perturbation $|\delta_i| \le \alpha$.
3. **Space & weight constraint limit** (`spaceWeightGap` $= R_{\text{box}}(\alpha) - R_{\text{MIP},67}(\alpha)$): loss from restricting perturbations to linear directions in the `values67` coordinate space ($\delta_i = x_i^\top w$, $|w_j| \le 50$).
4. **Direction navigation limit** (`navigationGap`): gap between the per-query supervised Oracle $R_{\text{MIP},67}(\alpha)$ and deployable cross-validated directions found without test labels.

### Unified Protocol
- **Candidate pool**: $P_q = \text{top }\min(N, 250)$ candidates sorted descending by scalar production anchor $s_{\text{eff}}$ with `order_ref` tie breaking. All bounds, MIPs, and deployable layers are evaluated on the exact same $P_q$.
- **Score standardization**: $\text{base}_c = (s_{\text{pool}} - \text{mean}(s_{\text{pool}})) / \max(10^{-6}, \text{std}(s_{\text{pool}}))$, so $|\delta_i| \le \alpha$ equals $|\Delta s_i| \le \alpha \sigma_s$.
- **Perturbation grid**: $\alpha \in \{0, 0.05, 0.1, 0.25, 0.5, 1, 2, 4, \infty\}$ ($K = 20$; primary metric = gold-slot `micro R@20`, alongside `macro R@20` and `Any@20`).
- **Deployable headline rule**: `nested_cv(alpha)` restricts outer store-grouped training selection to `alpha' <= alpha` (`NESTED_OUTER_CV_SAME_AMPLITUDE_BOUND`) so every gap is measured under matching perturbation budgets (e.g., `navigationGapNested(0) = 0.0000`). The unconstrained cap (`alpha' <= inf`) gives the overall `nested_cv` headline (`0.6190` on EN, `0.6364` on N1, `0.5668` on ZH). Per-$\alpha$ `bestDeployableTestSelected` is marked `OPTIMISTIC_TEST_SELECTED_DIAGNOSTIC` and never used as a headline metric.
- **Category definition**: `L2_category` uses dataset-native `row["category"]` keyed as `corpus:category`.

| Verification Metric | Suite N1 (`100` EN / `198` slots) | Suite N2 (`2,639` EN / `5,365` slots) | Suite N3 (`628` ZH / `1,175` slots) |
|---|---:|---:|---:|
| Protocol tag | `UNIFIED_POOL_250_ANALYTIC_BOUNDS_AND_SPACE_MIP` | `FULL_ENGLISH_EVALUATION_UNIFIED_POOL_250` | `REPEATED_CROSS_LINGUAL_CHECK_NOT_UNSEEN_BLIND_TEST` |
| `s_eff` vs `order_ref` Top-20 set agreement (mean / min) | `1.0000 / 1.0000` | `1.0000 / 1.0000` | `1.0000 / 1.0000` |
| Exact Top-20 sequence match (`s_eff` vs `order_ref`) | `100/100` | `2639/2639` | `628/628` |
| Anchor `micro R@20` / `macro R@20` / `Any@20` | `0.6111 / 0.6588 / 0.7500` | `0.5722 / 0.6457 / 0.7942` | `0.5336 / 0.5320 / 0.6497` |
| `FullCorpusCeiling` / `PoolCeiling` (`micro R@20`) | `0.9848 / 0.9798` | `0.9558 / 0.9234` | `0.7064 / 0.7064` |
| Mean numerical rank of `values67` in $P_q$ | `36.0` | — | — |

All numbers are recorded in [direction-reachability-2026-12-09.json](direction-reachability-2026-12-09.json). Formal algebraic invariants are checked with zero `sorry` in `evals/retrieval/direction-navigation/DirectionNavigationInvariants.lean` (5/5 unit tests pass). Note: algebraic reachability lemmas do NOT imply live retrieval recall gains.

---

## 2. Suite N1 (`100` EN): Four Reachability Curves, MIP Calibration & Three-Gap Attribution

On `100` stratified EN queries (`198` gold slots), `solve_space_mip` runs with unified `w_bound = 50.0`, `time_limit = 20.0s`, `mip_rel_gap = 0.0`, zero production fallback, and realized-only descending-sort verification across both the full orthonormal basis `Q_full67` (mean rank `36.0`) and `Q_pc20` (`20` principal components). Every single solve (`1,800/1,800`) is feasible (`infeasibleCount = 0`) and strictly satisfies $R_{\text{MIP}} \le R_{\text{box}} \le R_{\text{slot}} \le R_{\text{pool}}$.

| $\alpha$ | $R_{\text{pool}}$ | $R_{\text{slot}}$ | $R_{\text{box}}$ | $R_{\text{MIP},67}$ (Realized / Dual UB) | Q67 OptRate / `wAtBound` / MaxGap | $R_{\text{MIP},20}$ (Realized / Dual UB) | Q20 OptRate / MaxGap | Test-Sel Best Dep (`OPTIMISTIC`) |
|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `0` | 0.9798 | 0.6111 | 0.6111 | 0.6111 / 0.6111 | 1.00 / 0 / 0.00 | 0.6111 / 0.6111 | 1.00 / 0.00 | 0.6111 (`L1_global_cv`) |
| `0.05` | 0.9798 | 0.6364 | 0.6364 | 0.6364 / 0.6364 | 1.00 / 0 / 0.00 | 0.6263 / 0.6263 | 1.00 / 0.00 | 0.6162 (`L2_category_cv`) |
| `0.1` | 0.9798 | 0.6566 | 0.6566 | 0.6515 / 0.6515 | 1.00 / 0 / 0.00 | 0.6515 / 0.6515 | 1.00 / 0.00 | 0.6162 (`L2_category_cv`) |
| `0.25` | 0.9798 | 0.6818 | 0.6818 | **0.6818** / 0.6818 | 1.00 / 0 / 0.00 | 0.6768 / 0.6768 | 1.00 / 0.00 | 0.6263 (`L3/offset_resp`) |
| `0.5` | 0.9798 | 0.7626 | 0.7525 | 0.7475 / 0.7475 | 1.00 / 0 / 0.00 | 0.7323 / 0.7323 | 1.00 / 0.00 | 0.6263 (`L2_category_cv`) |
| `1` | 0.9798 | 0.9242 | 0.8990 | 0.8838 / 0.9040 | 0.98 / 0 / 1.00 | 0.8333 / 0.8687 | 0.97 / 3.00 | 0.6263 (`L1_global_cv`) |
| `2` | 0.9798 | 0.9798 | **0.9798** | **0.9798** / 0.9798 | 1.00 / 0 / 0.00 | **0.9798** / 0.9798 | 1.00 / 0.00 | 0.6566 (`L2_category_cv`) |
| `4` | 0.9798 | 0.9798 | 0.9798 | 0.9798 / 0.9798 | 1.00 / 0 / 0.00 | 0.9798 / 0.9798 | 1.00 / 0.00 | 0.6364 (`L2_category_cv`) |
| `inf` | 0.9798 | 0.9798 | 0.9798 | **0.9798** / 0.9798 | 1.00 / 68 / 0.00 | **0.9798** / 0.9798 | 1.00 / 0.00 | 0.6313 (`L3_best_cv`) |

### N1 Same-Amplitude Nested Deployable Curve & Three-Gap Attribution

Comparing each `R_MIP67(alpha)` against the same-amplitude deployable `nested_cv(alpha)` (`alpha' <= alpha` from N2 out-of-fold models) eliminates cross-budget mismatch (`navigationGapNested(0) = 0.0000`). Across all perturbation caps, the overall deployable `nested_cv` (`alpha' <= inf`, selecting `(L2_category, alpha=4)`) achieves `0.6364` micro R@20 (`macro 0.6967`, `Any@20 0.8400`, `+2.53 pp` over anchor `0.6111`).

| $\alpha$ | `nested_cv(α)` (Same-Budget N1) | `amplitudeCapacityGap` ($R_{\text{pool}} - R_{\text{box}}$) | `spaceWeightGap` ($R_{\text{box}} - R_{\text{MIP},67}$) | `navigationGapNested` ($R_{\text{MIP},67} - \text{nested\_cv}(\alpha)$) | `navigationGapTestSelected` (Optimistic Diag.) |
|---:|---:|---:|---:|---:|---:|
| `0` | 0.6111 | `+0.3687` | `0.0000` | **`0.0000`** | `0.0000` |
| `0.05` | 0.6162 | `+0.3434` | `0.0000` | `+0.0202` | `+0.0202` |
| `0.1` | 0.6162 | `+0.3232` | `+0.0051` | `+0.0354` | `+0.0354` |
| `0.25` | 0.6212 | **`+0.2980`** | **`0.0000`** | `+0.0606` | `+0.0556` |
| `0.5` | 0.6263 | `+0.2273` | `+0.0051` | `+0.1212` | `+0.1212` |
| `1` | 0.6162 | `+0.0808` | `+0.0152` | **`+0.2677`** | **`+0.2576`** |
| `2` | **0.6566** | **`0.0000`** | **`0.0000`** | **`+0.3232`** | `+0.3232` |
| `4` | 0.6364 | `0.0000` | `0.0000` | `+0.3434` | `+0.3434` |
| `inf` | 0.6364 | `0.0000` | `0.0000` | `+0.3434` | `+0.3485` |

**Diagnosis on EN**:
1. **Linear space expressiveness is NOT the bottleneck**: across all $\alpha$, `spaceWeightGap` never exceeds `1.52 pp`, and at $\alpha = 0.25$ and $\alpha \ge 2$ it is **`0.0000`** — `Q_full67` (and by $\alpha=2$ even `Q_pc20`) achieves the exact unconstrained box upper bound (`0.9798 = PoolCeiling`).
2. **At small bounds ($\alpha \le 0.25$), score amplitude blocks reachability**: `amplitudeCapacityGap` drops from `36.87 pp` ($\alpha=0$) to `29.80 pp` ($\alpha=0.25$) and vanishes at $\alpha = 2$.
3. **Once amplitude allows movement ($\alpha \ge 1$), direction navigation dominates (`26.77–34.34 pp`)**: the Oracle finds per-query weights reaching `88.38%–97.98%`, whereas same-budget deployable directions stay at `61.62%–65.66%`.

---

## 3. Suite N2 (`2,639` EN) & Suite N3 (`628` ZH Repeated Check): Bounds, Stratified Layers & Generalization

### 3.1 Full EN (`N2`, `2,639` queries, `5,365` gold slots, `FullCeiling = 0.9558`, `PoolCeiling = 0.9234`)

- **Deployable `nested_cv` headline (`NESTED_OUTER_CV_TRAIN_SELECTED`)**: **`0.6190` micro R@20** (`+4.68 pp` over `0.5722` anchor), **`0.6739` macro R@20** (`+2.82 pp` over `0.6457`), **`0.8454` Any@20** (`+5.12 pp` over `0.7942`). Across all 5 store-grouped outer folds, internal training selection consistently chose `(L2_category, alpha=4)`.

| $\alpha$ | $R_{\text{slot}}$ | $R_{\text{box}}$ | `L1_global` (Train / CV) | `L2_category` (Train / CV) | `L3_best_cv` (Fold Op) | `L3/offset_resp` | `L3/bidir_B` | `L3/rank_norm` | Test-Sel Max (`OPTIMISTIC`) |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `0` | 0.5722 | 0.5722 | 0.5722 / 0.5722 | 0.5722 / 0.5722 | 0.5722 | 0.5722 | 0.5722 | 0.5722 | 0.5722 (`L1_global_cv`) |
| `0.05` | 0.6006 | 0.5998 | 0.5781 / 0.5778 | 0.5822 / 0.5795 | 0.5737 (`offset_resp`) | 0.5737 | 0.5737 | 0.5741 | 0.5795 (`L2_category_cv`) |
| `0.1` | 0.6179 | 0.6162 | 0.5799 / 0.5788 | 0.5842 / 0.5825 | 0.5773 (`offset_resp`) | 0.5773 | 0.5745 | 0.5754 | 0.5825 (`L2_category_cv`) |
| `0.25` | 0.6602 | 0.6582 | 0.5830 / 0.5823 | 0.5894 / 0.5858 | 0.5769 (`offset_resp`) | 0.5789 | 0.5750 | 0.5756 | 0.5858 (`L2_category_cv`) |
| `0.5` | 0.7292 | 0.7249 | 0.5874 / 0.5870 | 0.5984 / 0.5924 | 0.5823 (`offset_resp`) | 0.5823 | 0.5763 | 0.5784 | 0.5924 (`L2_category_cv`) |
| `1` | 0.8662 | 0.8542 | 0.5949 / 0.5953 | 0.6141 / 0.6039 | 0.5856 (`offset_resp`) | 0.5856 | 0.5782 | 0.5784 | 0.6039 (`L2_category_cv`) |
| `2` | 0.9234 | **0.9234** | 0.6000 / **0.5959** | 0.6365 / 0.6175 | 0.5814 (`low_rank_mix`) | 0.5715 | 0.5821 | 0.5801 | 0.6175 (`L2_category_cv`) |
| `4` | 0.9234 | 0.9234 | 0.5848 / 0.5802 | 0.6477 / **0.6190** | 0.5817 (`bidir_B`) | 0.5172 | 0.5817 | 0.5797 | 0.6190 (`L2_category_cv`) |
| `inf` | 0.9234 | 0.9234 | 0.3828 / **0.3773** | 0.5182 / **0.4746** | **0.5687** (`bidir_B`) | 0.3683 | **0.5687** | 0.5493 | 0.5687 (`L3_best_cv`) |

### 3.2 Repeated Chinese Check (`N3`, `628` ZH, `1,175` gold slots, `FullCeiling = PoolCeiling = 0.7064`)

- **Protocol tag**: `REPEATED_CROSS_LINGUAL_CHECK_NOT_UNSEEN_BLIND_TEST`.
- **Store structure note**: `bench22_full.jsonl` contains only `2` distinct stores (`M01`: 305 queries, `M02`: 323 queries). Thus store-grouped CV is effectively 2-fold leave-one-store-out, and `corpus:category` (`M01:longTerm`, `M02:longTerm`, ...) is disjoint across stores so `L2_category_cv` falls back to `L1_global_cv` on all `628` queries (`l2FallbackCount = 628`).
- **Deployable `nested_cv` headline**: **`0.5668` micro R@20** (`+3.32 pp` over `0.5336` anchor), `macro R@20 = 0.5653`, `Any@20 = 0.6927`.

| $\alpha$ | $R_{\text{slot}}$ | $R_{\text{box}}$ | `L1_global` (Train / CV) | `L2_category` (Train) | `L3_best_cv` (Fold Op) | `EN->ZH` (`L1 w_global`) | `L3/rank_norm` | `L3/ext_MaxSim` |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `0` | 0.5336 | 0.5336 | 0.5336 / 0.5336 | 0.5336 | 0.5336 | 0.5336 | 0.5336 | 0.5336 |
| `0.05` | 0.5574 | 0.5574 | 0.5396 / 0.5404 | 0.5396 | 0.5387 (`query_residual`) | 0.5370 | 0.5370 | 0.5370 |
| `0.1` | 0.5745 | 0.5745 | 0.5419 / 0.5413 | 0.5404 | 0.5336 (`rank_norm`) | **0.5387** | 0.5345 | 0.5387 |
| `0.25` | 0.6238 | 0.6230 | 0.5479 / 0.5506 | 0.5481 | 0.5345 (`rank_norm`) | 0.5328 | 0.5370 | 0.5379 |
| `0.5` | 0.6800 | 0.6783 | 0.5566 / 0.5557 | 0.5626 | 0.5447 (`query_region`) | 0.5328 | 0.5404 | 0.5379 |
| `1` | 0.7004 | 0.7004 | 0.5683 / 0.5660 | 0.5745 | **0.5481** (`rank_norm`) | **0.5387** | **0.5481** | 0.5438 |
| `2` | 0.7064 | **0.7064** | 0.5738 / **0.5685** | 0.5915 | 0.5472 (`rank_norm`) | 0.5285 | 0.5472 | 0.5379 |
| `4` | 0.7064 | 0.7064 | 0.5662 / 0.5651 | 0.5906 | 0.5328 (`rank_norm`) | 0.5132 | 0.5328 | 0.5174 |
| `inf` | 0.7064 | 0.7064 | 0.5191 / **0.5072** | 0.5447 | 0.4962 (`reverse_B`) | **0.3643** | 0.4800 | 0.3583 |

Key cross-corpus & negative findings:
1. Allowing `alpha` up to `2..4` (keeping $s_{\text{eff}}$ as prior) raises CV performance significantly on both corpora (`+4.68 pp` EN via `L2_category`, `+3.32 pp` ZH via `L1_global`), while preserving anchor structure is essential: setting $\alpha = \infty$ collapses `L1_global_cv` (`0.3773` EN, `0.5072` ZH), `L2_category_cv` (`0.4746` EN), `EN->ZH` transfer (`0.3643`), and every `L3` operator (`0.2746–0.5687` EN).
2. `EN->ZH` fixed `L1 w_global` gains modestly at conservative budgets (`0.5387` at $\alpha = 0.1, 1.0$ vs `0.5336`), far below ZH-specific `L1` (`0.5685`) and `L3/rank_norm` (`0.5481`).

---

## 4. Per-Slot Failure Taxonomy (`minAlphaSlot` Note & EN vs ZH Contrast)

Pre-collected per-slot JSONL traces (`failures_n1_en100.jsonl`, `failures_n2_en.jsonl`, `failures_n3_zh.jsonl`) categorize every anchor-missed gold slot. Note: `minAlphaSlot` measures the minimum perturbation amplitude required under the **capacity-ignoring single-slot lower bound** $L_i(\alpha) \le 20$ (`0.5 * (base_c[19] - best_gold_base_c)`).

| Slot Taxonomy (Anchor Missed Gold Slots) | N1 (`100` EN, `198` slots) | N2 (`2,639` EN, `5,365` slots) | N3 (`628` ZH, `1,175` slots) |
|---|---:|---:|---:|
| Total gold slots / Hit at anchor ($\alpha=0$) | `198` / `121` (61.1%) | `5,365` / `3,070` (57.2%) | `1,175` / `627` (53.4%) |
| **Missed at anchor** | `77` (100%) | `2,295` (100%) | `548` (100%) |
| ↳ Out of `P_q` (`top 250`): `notInFullCorpus` | `3` (3.9%) | `237` (10.3%) | **`345` (63.0%)** |
| ↳ Out of `P_q` (`top 250`): `inFullButOutsideTop250` | `1` (1.3%) | `174` (7.6%) | `0` (0.0%) |
| ↳ Inside `P_q`, `minAlphaSlot > 0.25` (needs larger amplitude @ `0.25`) | **`59` (76.6%)** | **`1,412` (61.5%)** | `97` (17.7%) |
| ↳ Inside `P_q`, `minAlphaSlot <= 0.25` (reachable @ `0.25`) | `14` (18.2%) | `472` (20.6%) | `106` (19.3%) |
| ↳ Inside `P_q`, `minAlphaSlot > 1.00` (needs $> 1\sigma$ shift) | `11` (14.3%) | `307` (13.4%) | `7` (1.3%) |
| **N1 MIP@0.25 taxonomy**: `spaceInseparable` / `spaceSeparableNavFailed` | **`0`** / `14` | — | — |
| **N1 MIP@inf taxonomy**: `spaceInseparable` / `spaceSeparableNavFailed` | **`0`** / **`73`** | — | — |

The failure contrast explains the cross-language gap cleanly:
- **On English (`N2`)**, `82.1%` (`1,884 / 2,295`) of anchor-missed slots are already inside the unified `top-250` pool, and N1 proves `100%` of in-pool missed slots (`73 / 73`) are linearly separable inside `values67` (`spaceInseparable = 0`). The primary barriers are `|Δs|` amplitude bounds when restricted to small $\alpha \le 0.25$ and **per-query direction navigation** once $\alpha \ge 1$.
- **On Chinese (`N3`)**, **`63.0%` (`345 / 548`) of missed slots never appear in the scanned trace at all** (`FullCeiling = 0.7064`). Improving ZH recall primarily requires Stage-1 candidate acquisition (`notInFullCorpus`), not ranking-space reweighting.

---

## 5. Limitations

1. **Scalar anchor approximation**: All perturbations model $s = s_{\text{eff}} + \delta$, whereas live production applies a $25$-slot $k$-sensitive curve loop (though $s_{\text{eff}}$ achieved exact Top-20 parity `2639/2639` on EN and `628/628` on ZH at $\alpha = 0$).
2. **Chinese repeated check**: Suite N3 is `REPEATED_CROSS_LINGUAL_CHECK_NOT_UNSEEN_BLIND_TEST` with only two distinct user stores (`M01`, `M02`), causing 2-fold store splits and full `L2` fallback (`l2FallbackCount = 628`).
3. **Offline Oracle nature of MIP**: `solve_space_mip` uses gold evidence labels to bound `values67` separability; per-query Oracle numbers (`0.6818`..`0.9798`) are upper bounds, not deployable retrieval accuracy.
4. **`L2` category schema**: `L2_category` relies on benchmark-provided `row["category"]` (`corpus:category`, falling back to `L1_global` on `52/2639` EN queries when unseen in a training fold); queries without metadata categories would need label-free query typing or query-constraint extraction.
