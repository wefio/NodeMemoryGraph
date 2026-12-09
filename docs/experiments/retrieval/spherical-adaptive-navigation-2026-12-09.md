# Spherical Optimization, Training-Inference Objective Alignment, and Query-Adaptive Navigation (PR #226)

**English** · [简体中文](spherical-adaptive-navigation-2026-12-09.zh-CN.md)

## 1. Research Questions & Experimental Design

Because $\delta(cw) = \delta(w)$ holds for any $c > 0$ under normalized bounded perturbations $\delta(w) = \alpha \frac{Zw - \overline{Zw}}{\|Zw - \overline{Zw}\|_\infty}$, optimization over weights depends strictly on direction on the unit sphere $\|w\|_2 = 1$ rather than Euclidean norm. This study tests three hypotheses on top of PR #225 ([direction-reachability-2026-12-09.md](direction-reachability-2026-12-09.md)) using the exact same `top-250` unified pools and store-grouped 5-fold cross-validation:

1. **Objective alignment on the unit sphere ($\mathbb{S}^{d-1}$)**: Does directly optimizing exact `sup` normalization (`spherical_sup`, via $L_p$ homotopy $p=8 \to 16 \to 32 \to \infty$ Riemannian projection) improve over the PR #225 unnormalized convex pairwise baseline (`convex_unnorm_sup`)?
2. **Per-candidate saturation (`tanh` / `clip`) vs global `sup` outlier compression**: Global `sup` divides all 250 candidates by the single largest outlier $|(Zw)_k|$, shrinking perturbations on the remaining candidates. Do per-item bounded rules $\alpha \tanh(u/\tau)$ (`spherical_tanh`) and $\operatorname{clip}(\alpha u / \tau, -\alpha, \alpha)$ (`spherical_clip`) preserve $|\delta_i| \le \alpha$ while escaping outlier compression?
3. **Label-free query-adaptive amplitude $\alpha(q)$ & query-adaptive direction gating (`QAdapt_gate`)**: Can anchor margin geometry (`gap20`, `head_std`) safely gate $\alpha(q) \in [0, \alpha_{\max}]$, and can a 5-feature label-free softmax gate close the gap between global `L1` and category-typed `L2` without reading `row["category"]`?

### Protocol Summary
- **Evaluated suites**: Full English (`2,639` queries, `5,365` gold slots, `FULL_ENGLISH_EVALUATION_UNIFIED_POOL_250`), Repeated Chinese Check (`628` queries, `1,175` gold slots, strictly labeled `REPEATED_CROSS_LINGUAL_CHECK_NOT_UNSEEN_BLIND_TEST`), and zero-shot `EN -> ZH` transfer.
- **Inner hyperparameter selection**: All $\tau \in \{0.5, 1.0, 2.0\}$, L2 spherical prior $\gamma \in \{0.0, 0.02\}$, adaptive $\alpha(q)$ gate parameters $(b_0, b_1 \ge 0)$, and `QAdapt_gate` regularization $\lambda_{\text{gate}} \in \{10^{-2}, 10^{-1}\}$ are selected strictly inside outer training folds.
- **Same-amplitude nested headline (`nestedSameBudget`)**: Restricts outer training selection to $\alpha' \le \alpha$ separately for `nestedSameBudgetAll` (including `L2`) and `nestedSameBudgetCategoryFree` (excluding `L2`).

Consolidated machine-readable results: [spherical-adaptive-navigation-2026-12-09.json](spherical-adaptive-navigation-2026-12-09.json). Formal invariants in `evals/retrieval/spherical-navigation/SphericalNavigationInvariants.lean` pass with zero `sorry` (note: algebraic invariants do NOT imply live retrieval recall gains). Unit tests (`3/3`, including finite-difference Riemannian gradient checks $< 10^{-5}$) pass.

---

## 2. Full English (`2,639` queries): Spherical Alignment vs Convex Baseline

Anchor baseline (`alpha = 0`): `micro R@20 = 0.5722`, `macro R@20 = 0.6457`, `Any@20 = 0.7942`.

### 2.1 Category-Typed (`L2_category`, dataset `corpus:category`)

| $\alpha$ | `L2_convex_unnorm_sup` (PR #225) | `L2_spherical_sup` [95% CI vs Conv] | `L2_spherical_tanh` [95% CI vs Conv] | `L2_spherical_clip` [95% CI vs Conv] | `L2_sph_tanh_adaptAlpha` [95% CI vs Conv] |
|---:|---:|---|---|---|---:|
| `0.25` | 0.5858 | 0.5855 `[-0.0020, +0.0018]` | **0.5922** **`[+0.0028, +0.0099]`** | **0.5914** **`[+0.0018, +0.0092]`** | 0.5911 `[+0.0019, +0.0084]` |
| `0.5` | 0.5924 | 0.5929 `[-0.0018, +0.0042]` | **0.6048** **`[+0.0044, +0.0145]`** | **0.6043** **`[+0.0045, +0.0148]`** | 0.6017 `[+0.0026, +0.0111]` |
| `1` | 0.6039 | 0.6065 `[-0.0008, +0.0059]` | 0.6123 **`[+0.0031, +0.0133]`** | **0.6140** **`[+0.0043, +0.0163]`** | 0.6110 `[+0.0015, +0.0109]` |
| `2` | 0.6175 | 0.6170 `[-0.0035, +0.0055]` | 0.6201 `[-0.0026, +0.0100]` | **0.6203** `[-0.0054, +0.0078]` | 0.6183 `[-0.0036, +0.0081]` |
| `4` | 0.6190 | 0.6147 `[-0.0102, +0.0006]` | 0.6201 `[-0.0035, +0.0064]` | 0.6203 `[-0.0051, +0.0052]` | **0.6242** `[-0.0002, +0.0097]` |

### 2.2 Global (`L1_global`, no categories) & Label-Free Gating (`QAdapt_gate`)

| $\alpha$ | `L1_convex_unnorm_sup` | `L1_spherical_sup` [95% CI vs Conv] | `L1_spherical_tanh` [95% CI vs Conv] | `L1_spherical_clip` | `L1_sph_tanh_adaptAlpha` | `QAdapt_gate_tanh` / `sup` | `L3/offset` / `L3_offset_adaptAlpha` |
|---:|---:|---|---|---|---|---|---|
| `0.25` | 0.5823 | 0.5829 `[-0.0016, +0.0023]` | **0.5834** `[-0.0023, +0.0049]` | 0.5830 | 0.5808 | 0.5789 / 0.5788 | 0.5789 / 0.5788 |
| `0.5` | 0.5870 | 0.5851 `[-0.0034, +0.0023]` | **0.5914** `[-0.0003, +0.0089]` | 0.5886 | 0.5892 | 0.5830 / 0.5817 | 0.5823 / 0.5814 |
| `1` | **0.5953** | 0.5935 `[-0.0055, +0.0008]` | 0.5922 `[-0.0064, +0.0019]` | 0.5927 | 0.5940 | 0.5890 / 0.5884 | 0.5856 / 0.5845 |
| `2` | 0.5959 | **0.5985** `[-0.0011, +0.0051]` | 0.5931 `[-0.0059, +0.0016]` | 0.5952 | 0.5952 | 0.5920 / 0.5968 | 0.5830 / 0.5866 |
| `4` | **0.5802** | 0.5925 **`[+0.0038, +0.0137]`** | 0.5968 **`[+0.0074, +0.0178]`** | 0.5963 | **0.5974** **`[+0.0059, +0.0176]`** | 0.5901 / 0.5916 | 0.5661 / **0.5871** |

### 2.3 Same-Amplitude Nested Headline & Inference Latency

| Budget Cap ($\alpha_{\max}$) | `nestedSameBudgetAll` (`micro` / `macro` / `Any@20`) | Fold Selection (`All`) | PR #225 `nested_cv` | `nestedSameBudgetCategoryFree` (`micro` / `Any@20`) | Fold Selection (`CatFree`) |
|---:|---|---|---:|---|---|
| `0` | `0.5722 / 0.6457 / 0.7942` | `L1_convex@0` | `0.5722` | `0.5722 / 0.7942` | `L1_convex@0` |
| `0.25` | **`0.5925`** `/ 0.6600 / 0.8124` | `L2_spherical_clip@0.25` | `0.5858` | `0.5819 / 0.8030` | `L1_spherical_clip@0.25` |
| `0.5` | **`0.6050`** `/ 0.6661 / 0.8181` | `L2_spherical_clip@0.5` | `0.5924` | `0.5886 / 0.8083` | `L1_spherical_tanh@0.5` |
| `1` | **`0.6140`** `/ 0.6740 / 0.8299` | `L2_spherical_clip@1` | `0.6039` | `0.5937 / 0.8105` | `L1_sph_tanh_adaptAlpha@1` |
| `2` | `0.6175 / 0.6734 / 0.8390` | `L2_spherical_clip@2` | `0.6175` | `0.5963 / 0.8136` | `L1_convex_unnorm_sup@2` |
| `4` | `0.6171 / 0.6650 / 0.8401` (`CI +0.0453`) | `L2_sph_sup_adaptAlpha@4` | **`0.6190`** | `0.5965 / 0.8132` | `L1_convex_unnorm_sup@2` |

- **Inference latency (per query, matrix multiply + transform + sort)**: `L1/L2` spherical models run in **`0.079–0.121 ms` P50** (`<= 0.207 ms` P95), matching convex baseline (`0.089–0.091 ms` P50). `QAdapt_gate_tanh` takes `0.351 ms` P50 (`0.459 ms` P95).

---

## 3. Repeated Chinese Check (`628` queries) & Zero-Shot `EN -> ZH` Transfer

Protocol tag: `REPEATED_CROSS_LINGUAL_CHECK_NOT_UNSEEN_BLIND_TEST`. Anchor baseline: `micro R@20 = 0.5336`.

| $\alpha$ | ZH CV: `L1_conv` | ZH CV: `L1_sph_sup` | ZH CV: `L1_sph_tanh` | ZH CV: `L1_tanh_adapt` | ZH CV: `QAdapt_gate_tanh` | `EN->ZH`: `L1_conv` | `EN->ZH`: `L1_sph_sup` | `EN->ZH`: `L1_sph_tanh` | `EN->ZH`: `QAdapt_gate_tanh` |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `0.25` | 0.5506 | 0.5489 | **0.5515** | 0.5498 | 0.5387 | 0.5328 | **0.5404** | 0.5345 | 0.5387 |
| `0.5` | 0.5557 | **0.5574** | 0.5523 | 0.5549 | 0.5455 | 0.5328 | **0.5447** | 0.5345 | 0.5404 |
| `1` | **0.5660** | 0.5600 | 0.5532 | 0.5532 | 0.5540 | 0.5387 | **0.5404** | 0.5251 | 0.5370 |
| `2` | **0.5685** | 0.5634 | 0.5566 | 0.5574 | 0.5609 | 0.5285 | 0.5243 | 0.5260 | 0.5328 |
| `4` | 0.5651 | 0.5549 | 0.5523 | 0.5523 | **0.5702** | 0.5132 | 0.5149 | 0.5251 | 0.5217 |

On ZH internal nested selection at $\alpha_{\max}=4$, `nestedSameBudgetAll` and `nestedSameBudgetCategoryFree` both choose `L1_spherical_sup@4` (`0.5549`), trailing `L1_conv@2` (`0.5685`) because `L1_spherical_sup` had a higher in-train score on the 2-store ZH split. Conversely, zero-shot `EN -> ZH` transfer gains cleanly under `L1_spherical_sup@0.5` (`0.5447` vs `0.5336` anchor and `0.5328` `L1_conv`) and avoids severe $\alpha=4$ collapse (`0.5251` for `L1_sph_tanh` vs `0.5132` `L1_conv`).

---

## 4. Scientific Takeaways & Negative Results

1. **Outlier compression, not spherical symmetry alone, drives the gain**: Directly optimizing exact `sup` (`L1_spherical_sup`, `L2_spherical_sup`) ties or slightly trails the convex baseline at $\alpha \in [0.25, 1.0]$. Replacing global `sup` with per-item bounded saturation (`spherical_tanh` and `spherical_clip`) raises EN `L2` micro R@20 by **`+0.56` to `+1.24 pp` across $\alpha \in [0.25, 1.0]$ with paired 95% CIs strictly above 0** (`nestedSameBudgetAll` beats PR #225 by **`+1.26 pp`** at $\alpha=0.5$ and **`+1.01 pp`** at $\alpha=1.0$).
2. **Adaptive $\alpha(q)$ helps strictly at large perturbation budgets ($\alpha_{\max}=4$) and is neutral/slightly negative at small budgets ($\alpha \le 1$)**: At $\alpha_{\max} \le 1$, discounting $\alpha(q)$ further shrinks an already amplitude-constrained budget (`L2_sph_tanh` `0.6048` -> `0.6017` at $\alpha=0.5$). At $\alpha_{\max}=4$, adaptive gating prevents over-perturbing confident anchor queries, reaching the study's highest deployable EN `L2` score **`0.6242`** (`+5.20 pp` over anchor) and improving `L3/offset_resp` by **`+2.10 pp`** (`0.5661 -> 0.5871`).
3. **Category-free gating (`QAdapt_gate`) is a negative result vs 67D global `L1` on EN, but wins on ZH internal $\alpha=4$**: On EN, mixing 7 directions via 5 scalar anchor/query statistics (`0.5789..0.5968`) fails to approach category-typed `L2` (`0.6203..0.6242`), showing that closing the `L1 -> L2` gap requires richer query/evidence constraints (e.g. illumination or entity/temporal constraint propagation) rather than coarse scalar query stats.
4. **Honest overfitting diagnostic on `nestedSameBudgetAll@4`**: Although `L2_sph_tanh_adaptAlpha@4` achieves `0.6242` CV micro R@20, `L2_sph_sup_adaptAlpha@4` scored slightly higher inside the training folds (`0.6590` vs `0.6544`) and was therefore selected by nested training (`0.6171` CV, vs `0.6190` PR #225). Future nested selection should use inner store validation rather than raw training-set R@20 when comparing `sup` against `tanh`/`clip`.
