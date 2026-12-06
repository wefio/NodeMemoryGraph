# Local Orthonormal Basis Weight-Search Efficiency Study

**English** · [简体中文](scorecard-local-basis-search-2026-12-06.zh-CN.md)

## Goal

In the [60-direction algebraic basis study](scorecard-algebraic-basis-2026-12-06.md), we proved that the 58 static scoring directions collapse from 58 nominal coordinates to a global lossless basis of rank 53 and a per-query local lossless basis $S_q = U_q C_q$ of median rank 31 (range 19–34).

This experiment measures how much of the recall bottleneck in earlier 100,000-profile weight searches came from **coordinate redundancy** versus the **non-negativity cone boundary** ($w \ge 0$) or the **scoring space itself**.

For every query $q$ across all 2,639 matched full-corpus queries (151 stores, 5 corpora, 5,365 gold labels), we factor the centered static scoring tensor $S_q = U_q C_q$ ($U_q^\top U_q = I_{r_q}$, $C_q \in \mathbb{R}^{r_q \times 58}$) and compare four search arms over nested budgets $B \in \{100, 300, 1000, 3000, 10000\}$ and cutoffs $K \in \{5, 10, 20, 50, 100, 200\}$ using the exact C++17 replay kernel (`budget_head_tail.cpp`):

1. **`orig_58_pos`**: isotropic half-normal search $w = |g|,\; g \sim \mathcal{N}(0, I_{58})$ in original 58-D coordinates ($w \ge 0$).
2. **`orig_58_log`**: log-uniform positive box search $w = 2^{7u - 5},\; u \sim \mathcal{U}(0, 1)^{58}$ (matching the broad positive sampler in the 100k budget sweep).
3. **`local_ortho_cone`**: isotropic Gaussian draws $z \sim \mathcal{N}(0, I_{r_q})$ in local orthonormal coordinates, projected onto the **exact equivalent positive feasible cone** $\mathcal{K}_q = \{C_q w : w \in \mathbb{R}_+^{58}\}$ via non-negative least squares $\hat{w} = \arg\min_{w \ge 0} \|C_q w - z\|_2^2$ (`scipy.optimize.nnls`).
4. **`local_ortho_unconstrained`**: the **exact same paired draws** $z$ mapped unconstrained via $w = C_q^+ z \in \mathbb{R}^{58}$, relaxing the non-negativity cone $w \ge 0$.

This cleanly decomposes the recall improvement at every $(B, K)$ into:

- **Coordinate-basis gain** (`local_ortho_cone` − `orig_58_*`): changing only the search coordinate system while keeping the exact same non-negative feasible cone $w \ge 0$.
- **Cone-boundary gain** (`local_ortho_unconstrained` − `local_ortho_cone`): relaxing non-negativity on paired draws $z$.

## Verification & Geometry Checks

- **Exact baseline parity**: reconstructing the 16-component default profile (`13` fine + `3` coarse = 1) through `nnls(C_q, C_q w_default)` and `C_q^+ (C_q w_default)` matches direct evaluation on every query and every cutoff with **`maxAbsCountDiffCone = 0`** and **`maxAbsCountDiffUnconstrained = 0`**:
  - Default baseline macro Recall: `R@5 = 47.228%`, `R@10 = 57.097%`, `R@20 = 64.574%`, `R@50 = 75.232%`, `R@100 = 83.772%`, `R@200 = 92.674%`.
- **Per-query local rank $r_q$**: min `19`, p25 `28`, median `31`, mean `29.72`, p75 `31`, max `34` (mean active columns `37.83 / 58`).
- **Cone geometry under NNLS**:
  - `zeroConeFraction = 2.42e-5` (~0.0024% of isotropic draws in $\mathbb{R}^{r_q}$ fall strictly into the polar cone $\mathcal{K}_q^\circ$ where $\hat{w} = 0$).
  - `meanConeNnz = 8.46` active non-zero coordinates per draw out of 58 (Carathéodory boundary sparsity).

## Main Results

### Best-of-$B$ Oracle Macro Recall (%) Across 2,639 Queries

Pool ceiling across all 5 corpora: `R@5 = 91.769%`, `R@10 = 95.836%`, `R@20 = 96.877%`, `R@50 = 96.877%`, `R@100 = 96.877%`, `R@200 = 96.877%`.

| Budget $B$ | Arm                         |  `R@5` | `R@10` | `R@20` | `R@50` | `R@100` | `R@200` | Reachable @20 (of 5,365) |
| ---------: | --------------------------- | -----: | -----: | -----: | -----: | ------: | ------: | -----------------------: |
|        100 | `orig_58_pos`               | 53.804 | 62.993 | 70.368 | 80.479 |  88.268 |  94.948 |                    3,550 |
|        100 | `orig_58_log`               | 57.294 | 65.658 | 72.603 | 82.628 |  89.711 |  95.588 |                    3,711 |
|        100 | `local_ortho_cone`          | 64.032 | 72.011 | 78.999 | 87.942 |  93.064 |  96.369 |                    4,487 |
|        100 | `local_ortho_unconstrained` | 64.018 | 72.751 | 80.758 | 89.262 |  94.128 |  96.579 |                    4,929 |
|        300 | `orig_58_pos`               | 55.135 | 63.861 | 71.174 | 81.436 |  88.719 |  95.123 |                    3,609 |
|        300 | `orig_58_log`               | 58.731 | 66.682 | 73.572 | 83.579 |  90.224 |  95.711 |                    3,788 |
|        300 | `local_ortho_cone`          | 68.262 | 75.002 | 81.535 | 89.620 |  94.195 |  96.568 |                    4,659 |
|        300 | `local_ortho_unconstrained` | 69.271 | 76.718 | 83.917 | 91.433 |  95.092 |  96.743 |                    5,050 |
|      1,000 | `orig_58_pos`               | 56.165 | 64.798 | 71.848 | 81.992 |  89.144 |  95.262 |                    3,662 |
|      1,000 | `orig_58_log`               | 59.597 | 67.546 | 74.503 | 84.308 |  90.728 |  95.826 |                    3,851 |
|      1,000 | `local_ortho_cone`          | 70.702 | 77.452 | 83.520 | 90.675 |  94.788 |  96.768 |                    4,770 |
|      1,000 | `local_ortho_unconstrained` | 73.618 | 80.599 | 86.398 | 92.910 |  95.845 |  96.794 |                    5,104 |
|      3,000 | `orig_58_pos`               | 56.961 | 65.308 | 72.574 | 82.441 |  89.518 |  95.490 |                    3,704 |
|      3,000 | `orig_58_log`               | 60.512 | 68.310 | 75.219 | 84.725 |  90.879 |  95.908 |                    3,897 |
|      3,000 | `local_ortho_cone`          | 72.626 | 79.418 | 85.001 | 91.517 |  95.177 |  96.809 |                    4,855 |
|      3,000 | `local_ortho_unconstrained` | 76.805 | 82.937 | 88.103 | 94.023 |  96.060 |  96.794 |                    5,115 |
|     10,000 | `orig_58_pos`               | 58.116 | 66.111 | 73.181 | 82.904 |  89.775 |  95.574 |                    3,754 |
|     10,000 | `orig_58_log`               | 61.193 | 69.134 | 75.686 | 85.254 |  91.274 |  96.026 |                    3,920 |
|     10,000 | `local_ortho_cone`          | 74.592 | 80.683 | 86.135 | 92.340 |  95.520 |  96.826 |                    4,911 |
|     10,000 | `local_ortho_unconstrained` | 79.395 | 84.924 | 89.826 | 94.869 |  96.304 |  96.843 |                    5,123 |

### Gain Decomposition (percentage points)

| Budget $B$ |  Cutoff | Coord Gain vs Pos | Coord Gain vs Log | Cone Boundary Gain | Total vs Pos | Total vs Log |
| ---------: | ------: | ----------------: | ----------------: | -----------------: | -----------: | -----------: |
|        100 |   `R@5` |           +10.229 |            +6.739 |             -0.014 |      +10.215 |       +6.724 |
|        100 |  `R@20` |            +8.631 |            +6.396 |             +1.759 |      +10.390 |       +8.155 |
|      1,000 |   `R@5` |           +14.537 |           +11.106 |             +2.916 |      +17.453 |      +14.022 |
|      1,000 |  `R@20` |           +11.672 |            +9.017 |             +2.878 |      +14.550 |      +11.896 |
|     10,000 |   `R@5` |           +16.475 |           +13.399 |             +4.803 |      +21.278 |      +18.201 |
|     10,000 |  `R@20` |           +12.954 |           +10.448 |             +3.691 |      +16.645 |      +14.139 |
|     10,000 | `R@200` |            +1.252 |            +0.800 |             +0.017 |       +1.269 |       +0.817 |

### Per-Corpus Oracle `R@20` (%) at $B = 10,000$

| Corpus        | `orig_58_pos` | `orig_58_log` | `local_ortho_cone` | `local_ortho_unconstrained` |
| ------------- | ------------: | ------------: | -----------------: | --------------------------: |
| `locomo`      |        81.048 |        83.688 |             91.312 |                      93.399 |
| `longmemeval` |        97.647 |        98.824 |            100.000 |                     100.000 |
| `beam`        |        48.139 |        51.741 |             69.748 |                      77.311 |
| `personamem`  |        48.748 |        52.042 |             73.847 |                      80.435 |
| `halumem`     |        90.323 |        92.137 |             95.766 |                      97.984 |

### Mean Single-Draw Recall (%)

| Arm                         |  `R@5` | `R@10` | `R@20` | `R@50` | `R@100` | `R@200` |
| --------------------------- | -----: | -----: | -----: | -----: | ------: | ------: |
| `orig_58_pos`               | 41.822 | 52.642 | 61.901 | 73.783 |  83.302 |  92.789 |
| `orig_58_log`               | 40.937 | 51.496 | 60.686 | 72.832 |  82.585 |  92.371 |
| `local_ortho_cone`          | 23.597 | 31.264 | 39.081 | 51.914 |  63.802 |  79.893 |
| `local_ortho_unconstrained` | 17.666 | 24.444 | 32.877 | 44.340 |  53.934 |  70.061 |

## Key Conclusions

1. **Coordinate redundancy — not the positive cone — was the main search bottleneck.** With only **100 draws**, `local_ortho_cone` reaches **`R@20 = 78.999%`** (`4,487` reachable gold labels), surpassing **10,000 draws** in original 58-D coordinates (`73.181%` pos / `75.686%` log) by **`+5.82 pp` / `+3.31 pp`** — a **>100x sample-efficiency gain** while keeping the exact same non-negative feasible cone $w \ge 0$.
2. **Coordinate basis accounts for ~74%–78% of the total local-basis gain at $B = 10,000, K = 20$.** Out of `+16.645 pp` total gain over `orig_58_pos` (`+14.139 pp` over `orig_58_log`), `+12.954 pp` (**77.8%**) / `+10.448 pp` (**73.9%**) comes purely from orthonormalizing the coordinates, and `+3.691 pp` (**22.2%**) comes from allowing negative weights outside the positive cone.
3. **Why mean single-draw recall drops while oracle recall jumps.** In the redundant 58-D coordinates, positive random weights concentrate tightly around the dominant collinear lexical/coarse consensus axis (mean single-draw `R@20 = 61.901%`, close to the default `64.574%`), leaving most of the positive cone unexplored even after 10,000 draws. Isotropic sampling in $U_q$ explores all $r_q \approx 31$ orthogonal score directions equally and projects onto sparse Carathéodory faces (`meanConeNnz = 8.46`), so blind single draws average `39.081%` while multi-draw coverage surges — especially on hard corpora (`personamem`: `+25.10 pp`, `beam`: `+21.61 pp`).
4. **At `R@200`, the positive cone nearly saturates the pool ceiling.** `local_ortho_cone` reaches `96.826%` vs the `96.877%` absolute pool ceiling (`0.051 pp` gap), with `coneBoundaryGain = +0.017 pp`.

[Machine-readable results](scorecard-local-basis-search-2026-12-06.json) · [Implementation](../../../evals/retrieval/scorecard-study/local_basis_search.py) · [Unit tests](../../../evals/retrieval/scorecard-study/test_local_basis_search.py) · [60-direction algebraic basis study](scorecard-algebraic-basis-2026-12-06.md) · [Joint-reachability MIP & rank operators](scorecard-joint-reachability-2026-12-06.md)

## Reproduce

```powershell
python -B -m unittest discover -s evals/retrieval/scorecard-study -p test_local_basis_search.py -v
python -B evals/retrieval/scorecard-study/local_basis_search.py `
  --trace "$run/full-corpus.jsonl" --content "$run/content.jsonl" `
  --frozen "$run/capture.json" --build-dir "$tmp/dll_cache" `
  --out docs/experiments/retrieval/scorecard-local-basis-search-2026-12-06.json --workers 8
```
