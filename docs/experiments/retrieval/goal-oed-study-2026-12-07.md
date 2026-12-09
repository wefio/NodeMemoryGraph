# Goal-Oriented Optimal Experimental Design (OED) on the Shared Fisher Information Matrix (PR #222 Round 6)

**English** · [简体中文](goal-oed-study-2026-12-07.zh-CN.md)

## 1. Unified Fisher Information Matrix & Five Classical OED Readouts

Continuing PR #222 ([set-volume-dpp-study-2026-12-07.md](set-volume-dpp-study-2026-12-07.md) Round 5), Round 6 keeps the exact frozen QKV expansion pipeline, rubber-band budget mechanism, and regularized Fisher/information matrix:

$$H_S = I_d + \gamma \sum_{i \in S} r_i^2 z_i z_i^\top$$

Rather than changing the rank-1 Sherman–Morrison infrastructure or introducing extra illumination rounds, training, or LLM reranking, Round 6 replaces the scalar readout function over $H_S^{-1}$ across five classical Optimal Experimental Design (OED) criteria:

| Criterion | Target / Readout Objective | Exact Marginal Gain via Shared Sherman–Morrison | Complexity / Cache | Theoretical Guarantee |
| :--- | :--- | :--- | :--- | :--- |
| **`D-optimal`** | $\log\det H_S$ (total volume) | $\log(1 + \gamma r_i^2 z_i^\top H_S^{-1} z_i)$ | $O(Nd)$ / `quad` | Monotone submodular ($(1-1/e)$ under $|S|\le K$) |
| **`A-optimal`** | $-\operatorname{tr}(H_S^{-1})$ (total variance) | $\frac{\gamma r_i^2 \|H_S^{-1} z_i\|_2^2}{1 + \gamma r_i^2 z_i^\top H_S^{-1} z_i}$ | $O(Nd)$ / $Z H_S^{-1}$ (`N x d`) | Monotone **weakly submodular** |
| **`E-optimal`** (`E_full` / `E_sub`) | $-\lambda_{\max}(H_S^{-1})$ / $-\lambda_{\max}(U_Q^\top H_S^{-1} U_Q)$ | Rayleigh reduction on $v_{\max}(H_S^{-1})$ / $v_{\max}(U_Q^\top H_S^{-1} U_Q)$ | $O(Nd^2)$ / $O(Nd + m^3)$ | Non-submodular (minimax greedy) |
| **`C-optimal`** | $-c^\top H_S^{-1} c$ (single direction) | $\frac{\gamma r_i^2 (z_i^\top H_S^{-1} c)^2}{1 + \gamma r_i^2 z_i^\top H_S^{-1} z_i}$ | $O(N)$ / $Z H_S^{-1} c$ (`N`) | Monotone **weakly submodular** |
| **`Goal-OED`** | $\operatorname{tr}(W_Q) - \operatorname{tr}(W_Q H_S^{-1})$, $W_Q = U_Q U_Q^\top$ | $\frac{\gamma r_i^2 \|(H_S^{-1} U_Q)^\top z_i\|_2^2}{1 + \gamma r_i^2 z_i^\top H_S^{-1} z_i}$ | $O(Nm)$ / $Z H_S^{-1} U_Q$ (`N x m`) | Monotone **weakly submodular** |

- **Query target factor $W_Q$ construction (zero labels)**: Using illumination rays (`ray_softmax`, `beam_softmax`, `beam_uniform`) or top-relevance candidates (`top_rel_cov`), each ray forms a normalized centroid $w_h$ weighted by softmax probability $p_h$, yielding $U_Q = [ \sqrt{p_h} w_h ] \in \mathbb{R}^{d \times m}$ with $\operatorname{tr}(W_Q) = 1$.
- **Repeated Chinese check caveat**: The `628`-query Chinese benchmark ([benchmark-2.2-zh-baseline-2026-12-06.md](benchmark-2.2-zh-baseline-2026-12-06.md)) was analyzed in earlier rounds and is treated strictly as a **repeated cross-lingual check, NOT an unseen blind test**.

Consolidated results: [goal-oed-study-2026-12-07.json](goal-oed-study-2026-12-07.json).

---

## 2. Formal Verification & Numerical Equivalence

- **Lean 4** (`evals/retrieval/ranking-study/GoalOedInvariants.lean`): exit `0`, zero warnings, zero `sorryAx`. Proves `oed_goal_quad_nonneg`, `oed_a_opt_is_goal_identity`, `oed_c_opt_is_rank1_goal`, `oed_goal_zero_gamma_zero_gain`, and `oed_budget_feasible_step`.
- **Unit tests** (`evals/retrieval/ranking-study/test_goal_oed.py`, 4/4 pass in `0.018s`): verifies `1e-11` equivalence against direct `np.linalg.inv(H_S)` for `A`, `C`, and `Goal`; exact identity `Goal(I_d) == A` and `Goal(c[:, None]) == C`; orthogonal rotation invariance; non-negative monotonicity; and `stop` vs `backfill` budgets.
- **Suite O1 numerical drift (`100` queries on `S_raw67`, $\gamma=0.25$)**: max absolute error vs direct matrix inversion is **`8.66e-15`** (`A`), **`5.00e-16`** (`C`), and **`4.44e-16`** (`Goal`).

---

## 3. Suite O1: 5-Criterion Ablation, $W_Q$ Builders & Modal Split (`100` Queries)

### 3.1 Five OED Criteria on `S_expanded` & `S_raw67` (`simplePool/min_max_01`, $\gamma=0.25$)

| Criterion | `S_expanded` R@5 / R@20 / c4k | `S_raw67` R@5 / R@20 / c4k | Unimodal (80) $\Delta$R@20 | Multimodal (19) $\Delta$R@20 | P50 / P95 ms (`S_expanded`) | Peak KiB (`S_expanded`) |
| :--- | :---: | :---: | ---: | ---: | ---: | ---: |
| `D-optimal` | **0.4100** / 0.6190 / **0.5937** | **0.4092** / **0.6190** / 0.5907 | `0.0000` | `+0.0132` | **6.18 / 11.42** | **387.1** |
| `A-optimal` | 0.3769 / 0.6065 / 0.5844 | 0.3813 / **0.6190** / 0.5834 | -0.0035 | `+0.0132` | 9.44 / 17.19 | 1034.4 |
| `E_full` (full space minimax) | 0.3397 / 0.5579 / 0.5601 | 0.3537 / 0.5871 / **0.5962** | **-0.0817** | `+0.0105` | 52.05 / 61.02 | 432.5 |
| `E_sub` (subspace minimax) | 0.3898 / 0.6253 / 0.5799 | **0.4031** / 0.6167 / 0.5829 | `+0.0098` | -0.0026 | 8.86 / 14.66 | 388.3 |
| **`C-optimal`** ($c_{\text{dom}}$) | 0.4023 / **0.6415** / 0.5799 | 0.3915 / 0.6167 / 0.5767 | **`+0.0098`** | **`+0.0412`** | 6.95 / 12.75 | 387.7 |
| **`Goal-OED`** (`ray_softmax`) | 0.3898 / 0.6253 / 0.5799 | **0.4031** / 0.6167 / 0.5799 | **`+0.0098`** | -0.0026 | 8.26 / 13.98 | 392.1 |

- **Why `E_full` fails while `E_sub` and `Goal` succeed**: `E_full` attempts to reduce variance along the worst-conditioned eigen-axis of the full `~85`-D expanded space (often sparse noisy features), crashing unimodal `R@20` by `-8.17 pp` at `52.05 ms`. Restricting the minimax target into $U_Q$ (`E_sub`) recovers `+6.74 pp` (`0.5579 -> 0.6253`) and eliminates the unimodal drop (`+0.98 pp`).
- **$W_Q$ effective rank (`wqEffRank`)**: With `beta=2.0`, `ray_softmax` yields `1.073` (unimodal) vs `1.098` (multimodal) and `beam_softmax` yields `1.047` vs `1.054`. On `S_raw67`, `beam_softmax` & `top_rel_cov` reach `R@20 = 0.6249`, outperforming `ray_softmax` (`0.6167`). Under `top_rel_cov` on `S_expanded`, `Goal-OED` hits `R@5 = 0.4260, char4096 = 0.5905`.

---

## 4. Suites O2 & O3: Full English (`2,639` Queries) & Repeated Chinese Check (`628` Queries)

### 4.1 Full English Benchmark (`2,639` Queries, Full Ceiling `0.9558`, Stage-1 Pool Ceiling `0.8035`)

| Arm (`gamma = 0.25` unless noted) | R@5 | R@10 | R@20 | R@50 | Any@20 | All@20 | char4096 | char16000 | Redund@4k | Net vs Anchor | Set eR / cos | P50 ms / KiB |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: |
| `base/production` | **0.4723** | **0.5710** | **0.6457** | **0.7523** | **0.7997** | **0.5905** | **0.5924** | **0.6916** | 0.0893 | — | — | — |
| `base/simplePool` | 0.4277 | 0.5255 | 0.6270 | 0.7376 | 0.7823 | 0.5801 | 0.5649 | 0.6788 | 0.0812 | 0.0000 | — | — |
| `base/fixed67IDF` | 0.4193 | 0.5247 | 0.6100 | 0.7234 | 0.7699 | 0.5626 | 0.5559 | 0.6629 | 0.0840 | 0.0000 | — | — |
| `base/inherit` | 0.4136 | 0.5164 | 0.6153 | 0.7211 | 0.7763 | 0.5669 | 0.5511 | 0.6679 | 0.0826 | — | — | — |
| `base/multibeam_cover` | 0.4130 | 0.5141 | 0.6093 | 0.7207 | 0.7692 | 0.5594 | 0.5421 | 0.6661 | 0.0795 | — | — | — |
| **`oed/sp_exp_D_g025`** | 0.4256 | 0.5222 | **0.6300** | 0.7376 | 0.7827 | **0.5806** | 0.5619 | 0.6812 | 0.0809 | **+0.0019** | 5.54 / 0.458 | 0.954 / **409.4** |
| `oed/sp_exp_A_g025` | 0.4219 | 0.5193 | 0.6276 | 0.7376 | **0.7848** | 0.5801 | 0.5629 | **0.6827** | **0.0801** | -0.0027 | 5.67 / 0.445 | 3.258 / 1107.4 |
| `oed/sp_exp_Esub_g025` | 0.4226 | 0.5250 | 0.6246 | 0.7376 | 0.7804 | 0.5737 | 0.5613 | 0.6775 | 0.0825 | -0.0011 | 5.00 / 0.525 | 1.579 / 410.4 |
| `oed/sp_exp_C_g025` | 0.4209 | 0.5196 | 0.6242 | 0.7376 | 0.7802 | 0.5747 | 0.5668 | 0.6772 | 0.0823 | -0.0027 | 5.00 / 0.525 | **0.920** / 409.9 |
| **`oed/sp_exp_Goal_beam_g025`** | **0.4292** | **0.5293** | 0.6274 | 0.7376 | 0.7788 | 0.5776 | **0.5710** | 0.6826 | 0.0825 | +0.0011 | 5.06 / 0.519 | 1.396 / 411.6 |
| `oed/sp_exp_Goal_ray_g025` | 0.4227 | 0.5252 | 0.6261 | 0.7376 | 0.7814 | 0.5753 | 0.5609 | 0.6767 | 0.0824 | +0.0015 | 5.00 / 0.523 | 1.545 / 413.3 |
| `oed/fx_illum_Goal_ray_g025` | 0.4111 | 0.5207 | **0.6146** | 0.7235 | 0.7774 | **0.5666** | **0.5619** | **0.6693** | 0.0844 | +0.0019 | 1.41 / 0.868 | 0.984 / **155.0** |
| `oed/fx_raw67_Goal_ray_g025` | 0.4178 | 0.5195 | 0.6128 | 0.7235 | **0.7787** | 0.5655 | 0.5491 | 0.6640 | 0.0853 | **+0.0061** | 4.03 / 0.609 | 1.203 / 210.3 |

### 4.2 Character-Budget Comparison (`S_expanded`, `simplePool/min_max_01`, $\gamma=0.25$)

| Budget Mode | `D-optimal` `char4096` (Rec / Chars) | `Goal-OED` `char4096` (Rec / Chars) | `D-optimal` `char16000` (Rec / Chars) | `Goal-OED` `char16000` (Rec / Chars) |
| :--- | :---: | :---: | :---: | :---: |
| `hard_greedy` | **0.5599** (4,083) | 0.5574 (4,083) | **0.6782** (14,865) | 0.6707 (14,932) |
| `per_char` ($\Delta F / \text{size}$) | **0.6192** (4,082) | 0.6088 (4,082) | **0.7168** (14,292) | 0.7033 (14,558) |
| `rb_stop` (`backfill=False`) | **0.5871** (3,725) | 0.5528 (**2,831**) | **0.6934** (12,676) | 0.6352 (**8,168**) |
| `rb_backfill` (`backfill=True`) | **0.6000** (4,083) | **0.6000** (4,082) | 0.7090 (15,148) | **0.7307** (`15,985`) |

- Notice why `D_per_char` outperforms `Goal_per_char` (`0.6192` vs `0.6088` at `4096`) and why `Goal_rb_stop` terminates earlier (`2,831` vs `3,725` chars): reducing trace variance over a concentrated rank-`1.09` subspace saturates ~30% faster than log-volume across the full expanded space, leaving fewer marginal gains inside the middle of the budget while still enabling `Goal_rb_backfill` to hit `0.7307` at `16000`.

### 4.3 Repeated Chinese Cross-Lingual Check (`628` Queries — Explicitly NOT Unseen Blind Test)

- Anchored on `simplePool` (`S_expanded`, `wqEffRank = 1.140`): **`oed/sp_exp_Goal_ray_g100`** achieves **`R@20 = 0.4790`**, **`Any@20 = 0.6230`** — outperforming `D` (`0.4714`), `A` (`0.4714`), `E_sub` (`0.4738`), `C` (`0.4772`), and ALL non-production baselines (`multibeam_cover 0.4738`, `inherit 0.4722`, `fixed67IDF 0.4706`, `simplePool 0.4706`), while `production` remains higher (`0.5320`).
- On `S_expanded` at $\gamma=0.25$, focused OED criteria outperform isotropic ones: `C` (`0.4772`) > `Goal_ray` (`0.4747`) > `E_sub` (`0.4738`) > `A` (`0.4714`) = `D` (`0.4714`). However, anchored on `fixed67IDF`, `D` (`0.4742`) beats `Goal_ray` (`0.4652`), and `D_per_char/char4096` (`0.5206`) beats `Goal_per_char` (`0.5097`).

---

## 5. Honest Assessment of Goal-OED vs D/A/E/C Optimal

1. **Exact drop-in compatibility confirmed**: All 5 criteria reuse the identical Fisher matrix $H_S$ and rank-1 Sherman–Morrison engine to `8.66e-15` precision, with `Goal-OED` using `2.7x` less memory (`411.6 KiB` vs `1107.4 KiB`) and `2.3x` lower latency (`1.396 ms` vs `3.258 ms`) than `A-optimal`.
2. **Where Goal-OED improves over DPP / D-optimal**: By concentrating uncertainty reduction inside the query's illumination target subspace, `Goal[beam_softmax]` attains the **highest Top-5 (`0.4292`), Top-10 (`0.5293`), and `char4096` (`0.5710`)** among all zero-training `simplePool` refinements in English (`2,639` queries), lifts `fixed67IDF` across `S_illum_sub` (`R@20 +0.46 pp`, `Any@20 +0.75 pp`), and leads all non-production baselines on the repeated Chinese check (`0.4790`). Meanwhile, replacing `E_full` (`0.5579` on `100` queries) with subspace `E_sub` (`0.6253`) avoids wasting capacity on noisy high-dimensional axes.
3. **Where D-optimal (`log det`) remains stronger**: Because softmax target builders (`ray_softmax`, `beam_softmax`) still concentrate $W_Q$ (`wqEffRank = 1.05–1.14`), `D-optimal` preserves slightly better `R@20` breadth (`0.6300` vs `0.6274` EN) and strictly stronger `per_char` efficiency (`0.6192` vs `0.6088` at `4096`). None of the OED variants surpasses production nonlinear `base/production` (`R@20 = 0.6457` EN, `0.5320` ZH) on overall Top-20 recall without character-budget packing.
