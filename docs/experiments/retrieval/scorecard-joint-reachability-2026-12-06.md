# Joint-Reachability MIP Attribution and Rank-Operator Evaluation

**English** · [简体中文](scorecard-joint-reachability-2026-12-06.zh-CN.md)

## Goal

In the [local orthonormal basis weight-search study](scorecard-local-basis-search-2026-12-06.md), 10,000 random draws per query in per-query unconstrained coordinates reached `R@20 = 89.826%` oracle recall while the candidate pool ceiling sits at `96.877%`. That study left two distinct questions open:

1. **Stage 1 (Joint reachability gap attribution):** When 10,000 random draws fall below the candidate pool ceiling (`K ∈ {5, 20}`), how much of the deficit is **search shortfall** (a better linear weight vector exists), how much is **individually unreachable**, how much is **jointly linear-expressivity limited** (each label reachable alone, not together in top-$K$), and how much is **not in the pool / $K$-limited**?
2. **Stage 2 (Deployable rank-operator test):** Do label-free, rank-normalized nonlinear auxiliary columns add algebraic novelty $\eta$ and improve **deployable single global weight** recall on held-out fold 4 (when weights are selected on train folds 0–3)?

## Stage 1 Model Scope & Exactness Checks

- **Model boundary:** Production `budget_head_tail.cpp` varies position curves across the first 25 greedy head slots and switches to `curves[25]` only for tail ranks $\ge 26$. No single linear mixed-integer program (MIP) models per-slot greedy curve switching directly. Stage 1 therefore evaluates **both the 10,000-draw sampled baseline and the MIP in the exact flat slot-1 linear model** (`curves_flat = tile(curves[0], (26, 1))`), making the MIP exact with respect to kernel replay. Production per-slot curve variation lies outside Stage 1's scope; do not conflate flat-model sampled baselines with production-curve figures in [local basis search](scorecard-local-basis-search-2026-12-06.md).
- **Kernel parity check:** Out of `1,465` optimal joint MIP solves across all four `(K, model)` cells, `kernelMismatch = 1` (`0.07%` overall: `1/630` at `K=5, cone`, and `0` in all other cells).
- **Solver completion:** Across `1,684` gap instances, `219` (`13.0%`) hit the 30s joint MIP limit — specifically `12/642` (`1.9%`) at `K=5, cone`, `0/500` (`0%`) at `K=5, unconstrained`, `196/332` (`59.0%`) at `K=20, cone`, and `11/210` (`5.2%`) at `K=20, unconstrained`. Under `cone` ($w \ge 0$), `indivUnresolved = 187` (at `K=5`) and `13` (at `K=20`) single-label checks hit the 5s limit, so part of `linearExpressivityLimited` under $w \ge 0$ may also be individually unreachable.

## Stage 1 Results (2,639 Queries, 5,365 Gold Labels)

### Four-Way Label Deficit Attribution

| Cutoff | Model (`w` domain) | Gap Queries | Gap Labels | Search Shortfall Recovered | Individually Unreachable | Linear-Expressivity Limited |  Unresolved | Not in Pool / $K$-Limited |
| -----: | ------------------ | ----------: | ---------: | -------------------------: | -----------------------: | --------------------------: | ----------: | ------------------------: |
|  `K=5` | `cone` ($w \ge 0$) |         642 |      1,103 |                516 (46.8%) |              157 (14.2%) |                 412 (37.4%) |   18 (1.6%) |                       505 |
|  `K=5` | `unconstrained`    |         500 |        776 |                772 (99.5%) |                 0 (0.0%) |                    4 (0.5%) |    0 (0.0%) |                       505 |
| `K=20` | `cone` ($w \ge 0$) |         332 |        649 |                207 (31.9%) |                 3 (0.5%) |                   14 (2.2%) | 425 (65.5%) |                       237 |
| `K=20` | `unconstrained`    |         210 |        410 |                384 (93.7%) |                 0 (0.0%) |                    2 (0.5%) |   24 (5.9%) |                       237 |

### Flat-Model Macro Recall (%) vs. Exact Linear Bound & Pool Ceiling

| Cutoff | Model           | Sampled (10k) | Solver-Augmented | Linear Upper Bound | Pool Ceiling |
| -----: | --------------- | ------------: | ---------------: | -----------------: | -----------: |
|  `K=5` | `cone`          |        74.717 |           82.486 |             82.640 |       91.769 |
|  `K=5` | `unconstrained` |        79.808 |           91.684 |             91.684 |       91.769 |
| `K=20` | `cone`          |        86.142 |           89.202 |             96.588 |       96.877 |
| `K=20` | `unconstrained` |        89.825 |           96.424 |             96.860 |       96.877 |

### Per-Corpus Breakdown (`unconstrained` vs. `cone`, %)

| Cutoff | Corpus        | Sampled (`cone`/`unc`) | Solver-Aug (`cone`/`unc`) | Linear Bound (`cone`/`unc`) | Pool Ceiling |
| -----: | ------------- | ---------------------: | ------------------------: | --------------------------: | -----------: |
|  `K=5` | `locomo`      |        80.792 / 84.157 |           90.034 / 96.593 |             90.801 / 96.593 |       96.593 |
|  `K=5` | `longmemeval` |        98.824 / 99.412 |         100.000 / 100.000 |           100.000 / 100.000 |      100.000 |
|  `K=5` | `beam`        |        48.379 / 56.062 |           60.504 / 78.031 |             60.504 / 78.031 |       78.391 |
|  `K=5` | `personamem`  |        55.468 / 66.667 |           66.733 / 83.794 |             66.733 / 83.794 |       83.860 |
|  `K=5` | `halumem`     |        90.121 / 92.742 |          95.161 / 100.000 |            95.161 / 100.000 |      100.000 |
| `K=20` | `locomo`      |        90.886 / 93.441 |           94.293 / 99.532 |             99.957 / 99.915 |      100.000 |
| `K=20` | `longmemeval` |      100.000 / 100.000 |         100.000 / 100.000 |           100.000 / 100.000 |      100.000 |
| `K=20` | `beam`        |        69.868 / 77.071 |           75.870 / 98.199 |            99.520 / 100.000 |      100.000 |
| `K=20` | `personamem`  |        73.386 / 80.830 |           78.063 / 84.387 |             83.663 / 84.387 |       84.387 |
| `K=20` | `halumem`     |        96.573 / 97.782 |          97.782 / 100.000 |            99.798 / 100.000 |      100.000 |

## Stage 2 Results: Label-Free Rank Operators & Held-Out Single Global Weight

All 7 auxiliary features are computed purely from candidate static scores via reciprocal rank $1/(60 + \text{rank})$ within each query (without touching labels): global RRF (`rrfAll`), global rank-max (`rankMaxAll`), four family maxima (`famLex`, `famSem`, `famTemp`, `famStruct`), and cross-family minimum (`famMin`). All evaluation uses the full **production position curves**, selecting a single global weight vector on train folds 0–3 (`2,038` queries) over a shared `3,000`-draw sparse positive menu and testing on held-out fold 4 (`601` queries). Per-query oracle figures measure ceiling expressivity only and are **not** deployable recall.

### Algebraic Novelty $\eta$ Relative to Centered 58 Static Columns

| Auxiliary Column | Active Queries |    P10 | Median |   Mean |    P90 |
| ---------------- | -------------: | -----: | -----: | -----: | -----: |
| `rrfAll`         |          2,639 | 0.1644 | 0.2225 | 0.2372 | 0.3358 |
| `rankMaxAll`     |          2,616 | 0.6231 | 0.7516 | 0.7359 | 0.8354 |
| `famLex`         |          2,639 | 0.4122 | 0.5051 | 0.5099 | 0.6264 |
| `famSem`         |          2,639 | 0.3245 | 0.4694 | 0.4674 | 0.6069 |
| `famTemp`        |          2,639 | 0.4543 | 0.5911 | 0.5842 | 0.7129 |
| `famStruct`      |          2,630 | 0.5973 | 0.7115 | 0.7012 | 0.7959 |
| `famMin`         |          2,639 | 0.3472 | 0.4918 | 0.4843 | 0.6094 |

### Held-Out Single Global Weight vs. Oracle Recall (%)

|  Cutoff | Default Held-Out | `base_58` Held-Out | `aug_65` Held-Out | Held-Out $\Delta$ (`pp`) | `base_58` Train | `aug_65` Train | `base_58` Oracle@3k | `aug_65` Oracle@3k |
| ------: | ---------------: | -----------------: | ----------------: | -----------------------: | --------------: | -------------: | ------------------: | -----------------: |
|   `K=5` |           48.750 |             47.734 |            47.465 |                   -0.269 |          47.640 |         47.637 |              66.084 |             65.803 |
|  `K=10` |           58.348 |             58.365 |            58.365 |                    0.000 |          57.486 |         57.497 |              72.777 |             72.632 |
|  `K=20` |           65.293 |             66.316 |            66.316 |                    0.000 |          64.999 |         64.913 |              79.348 |             79.150 |
|  `K=50` |           75.453 |             77.240 |            77.240 |                    0.000 |          75.661 |         75.703 |              88.055 |             87.954 |
| `K=100` |           84.435 |             85.363 |            85.525 |                   +0.162 |          84.565 |         84.592 |              93.437 |             93.393 |
| `K=200` |           92.672 |             92.465 |            94.219 |                   +1.754 |          93.504 |         93.617 |              96.470 |             96.446 |

At `K=20`, the top-performing draw (`chosenDrawIndex = 539`) wins on `base_58` directly, while the `aug_65` draw adds aux weights `rrfAll=3.766, famSem=0.283, famStruct=0.236, famMin=0.374` with identical held-out `66.316%`.

## Key Conclusions

1. **In the exact flat-curve unconstrained linear model, linear expressivity is virtually not a bottleneck.** Out of 776 (`K=5`) and 410 (`K=20`) gap labels below the pool ceiling, **`772/776` (99.5%)** and **`384/410` (93.7%)** are **search shortfall** recovered by the MIP (`linearExpressivityLimited` is only `4` labels at `K=5` and `2` at `K=20`; `individuallyUnreachable = 0`). The linear upper bound reaches `91.684%` vs `91.769%` pool ceiling at `K=5` (`-0.085 pp`) and `96.860%` vs `96.877%` at `K=20` (`-0.017 pp`).
2. **Restricting weights to $w \ge 0$ does hurt tight cutoffs (`K=5`).** Under the non-negative cone, `157` labels become individually unreachable and `412` hit linear-cone limits at `K=5`, pulling the linear upper bound down to `82.640%` (`-9.044 pp` below unconstrained `91.684%`).
3. **Genuine algebraic novelty in rank operators ($\eta \in [0.22, 0.75]$) does not translate into held-out single-weight gains at `K=5..50`.** Because linear expressivity is already sufficient per query, adding 7 global rank operators gives `0.000 pp` to `-0.269 pp` held-out delta at `K=5..50` and helps only at coarse cutoffs (`R@100` `+0.162 pp`, `R@200` `+1.754 pp`). The real deployable bottleneck is moving from a single global weight (`66.316%` held-out `R@20`) toward query-conditioned weight prediction plus candidate pool recall (`505` labels missing at `K=5`, `237` at `K=20`).

[Machine-readable results](scorecard-joint-reachability-2026-12-06.json) · [Implementation](../../../evals/retrieval/scorecard-study/joint_reachability.py) · [Unit tests](../../../evals/retrieval/scorecard-study/test_joint_reachability.py) · [Local basis weight-search study](scorecard-local-basis-search-2026-12-06.md)

## Reproduce

```powershell
python -B -m unittest discover -s evals/retrieval/scorecard-study -p test_joint_reachability.py -v
python -B evals/retrieval/scorecard-study/joint_reachability.py `
  --trace "$run/full-corpus.jsonl" --content "$run/content.jsonl" `
  --frozen "$run/capture.json" --folds "$run/ranks.json" --build-dir "$tmp/dll_cache" `
  --out docs/experiments/retrieval/scorecard-joint-reachability-2026-12-06.json --workers 8
```
