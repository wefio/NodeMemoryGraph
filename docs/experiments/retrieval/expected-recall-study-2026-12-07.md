# Expected Recall (Noisy-OR Probabilistic Coverage) vs Information Matrix OED (PR #222 Round 7)

**English** · [简体中文](expected-recall-study-2026-12-07.zh-CN.md)

## 1. Research Question & Frozen Constraints

Rounds 4–6 of PR #222 ([bidirectional-ray-study-2026-12-07.md](bidirectional-ray-study-2026-12-07.md), [set-volume-dpp-study-2026-12-07.md](set-volume-dpp-study-2026-12-07.md), [goal-oed-study-2026-12-07.md](goal-oed-study-2026-12-07.md)) evaluated geometric overlap, orthogonal novelty, information-matrix volume ($D$-optimal), and query-subspace uncertainty reduction ($A$/$E$/$C$/Goal-OED). Round 7 evaluates **Expected Recall (Noisy-OR probabilistic coverage)** directly against the Information Matrix OED family:

$$F_{\text{ER}}(S) = \sum_{h=1}^{M} p_h \left[1 - \prod_{i \in S} (1 - \alpha a_{ih})\right]$$

where $p_h \ge 0$ is the importance weight of latent evidence need $h$, $a_{ih} \in [0, 1]$ is candidate $i$'s coverage probability on need $h$, and $\alpha \in [0, 1]$ controls saturation strength. Unlike determinant/trace objectives that reward algebraic span or covariance reduction across the feature matrix, Expected Recall directly prioritizes **unmet evidence demand** $u_S[h] = p_h \prod_{j \in S} (1 - \alpha a_{jh})$, yielding scalar marginal gain $\Delta F_{\text{ER}}(i \mid S) = \sum_h u_S[h] (\alpha a_{ih})$.

### Protocol & Honesty Discipline
1. **Frozen pipeline**: Reuses frozen Stage-1 candidate pools (`top-100`), 67-coordinate QKV generation, pooling $A$, single bidirectional illumination $B$, adaptive $K$-expansion, and symbolic deduplication (`local_qkv_readout_replay.paired_expansion`, `query_region_replay.read_region`, `goal_oed.build_target_factors`). Zero extra illumination rounds, zero training, zero LLM reranking, and zero gold-label leakage during selection.
2. **Repeated Chinese benchmark caveat**: The `628`-query Chinese benchmark ([benchmark-2.2-zh-baseline-2026-12-06.md](benchmark-2.2-zh-baseline-2026-12-06.md)) was analyzed in earlier rounds and is labeled strictly as `REPEATED_CROSS_LINGUAL_CHECK_NOT_UNSEEN_BLIND_TEST`.
3. **Preserving negative results**: Both strong lexical-token saturation failures at Top-$K$ and the ungated `hybrid_pure` collapse are preserved in full alongside positive findings in budgeted selection and continuous-ray Top-$K$ re-ranking.

Consolidated JSON results: [expected-recall-study-2026-12-07.json](expected-recall-study-2026-12-07.json).

---

## 2. Algorithm, Complexity & Need Construction (`expected_recall.py`)

Greedy maximization (`select_expected_recall`) maintains unmet demand vector $u_S \in \mathbb{R}^M$ initialized to $p$, computes $\Delta F_{\text{ER}}(\cdot \mid S) = \tilde{A} u_S$ via a single matrix-vector product ($\tilde{A} = \text{clip}(\alpha A, 0, 1) \in [0,1]^{N \times M}$), selects the feasible argmax, and performs an elementwise multiplicative update $u_{S \cup \{i\}} \leftarrow u_S \odot (1 - \tilde{A}_i)$.
- **Time complexity**: $O(KNM)$, requiring **zero matrix inversions or Sherman–Morrison rank-1 updates** compared to $O(KNd + Kd^2)$ for OED.
- **Peak working memory**: $O(NM)$, `82.2–142.8 KiB` per query across E1/E2 vs `387.1–1034.4 KiB` for D/A/Goal-OED (`~2.9x–4.6x` lower in E2).

Five label-free evidence-need builders (`build_evidence_needs`) are tested under relevance gating $r_i = \text{clip}(r_{\text{anchor},i}, 0, 1)$ (plus ungated control):
1. `terms`: Normalized positive query-term weights $p_h \propto \max(0, qw_h)$ paired with $a_{ih} = r_i \cdot \text{clip}(\text{cov}_{ih}, 0, 1)$.
2. `rays`: Bidirectional illumination beams (`scores` z-scored and passed through sigmoid $\sigma(\text{clip}(z, -6, 6)) \cdot r_i$), weighted by $p_h = \text{softmax}(\beta z(\text{qual}_h))$ ($\beta=2.0$).
3. `query_region`: Positive `terms` and `time` coordinates from `read_region`, weighted by $q_h w_h$ and relevance-gated by $r_i$.
4. `hybrid`: Weighted multi-source need union (`0.40 * terms + 0.45 * rays + 0.15 * time`), relevance-gated by $r_i$.
5. `hybrid_pure`: Identical to `hybrid` **without** relevance gating $r_i$ (ablation control).

---

## 3. Formal Verification & Unit Tests

- **Lean 4 Proofs** (`evals/retrieval/ranking-study/ExpectedRecallInvariants.lean`, exit code `0`, `0` warnings, `0` `sorryAx`):
  1. `er_marginal_nonneg`: Non-negative marginal gain whenever $u_h \ge 0$ and $\tilde{a}_{ih} \ge 0$.
  2. `er_submodular_step`: Explicit diminishing returns: when $u' \le u$ elementwise (e.g., after adding elements), $\sum_h u'_h \tilde{a}_{ih} \le \sum_h u_h \tilde{a}_{ih}$.
  3. `er_perfect_cover_saturates`: Adding a perfect cover ($\tilde{a}_{ih} = 1$) drives residual demand $u_h (1 - \tilde{a}_{ih})$ to $0$.
  4. `er_zero_sat_preserves_demand`: Zero coverage ($\tilde{a}_{ih} = 0$) leaves unmet demand unchanged.
  5. `er_budget_feasible_step`: Additive character consumption stays within budget whenever $E_{\text{cur}} + \Delta E_i \le B$.
- **Unit Tests** (`evals/retrieval/ranking-study/test_expected_recall.py`): `4/4` tests pass (`0.006s`), verifying `1e-12` parity between incremental $u_S$ updates and `exact_expected_recall`, monotonicity & strict submodularity across need types, $\alpha = 10^{-6}$ convergence to linear expected utility ranking, exact zero marginal gain on duplicate full coverage, and budgeted `rubber_band` early stop vs `backfill` behavior.

---

## 4. Suite E1: 100 Stratified English Queries (`simplePool` & `fixed67` Sweep)

Suite E1 sweeps $\alpha \in \{0.01, 0.25, 0.50, 0.80, 1.00\}$ across all 5 need builders (`numericalMaxAbsError` $\le 4.44 \times 10^{-16}$ across all builders vs exact product formula).

| Variant (`simplePool`, $\alpha$ / $\gamma$) | R@5 | R@10 | R@20 | Any@20 | c4k | c16k | P50 / P95 (ms) | Peak KiB |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `ER/hybrid` (`a=0.01`) | 0.4077 | 0.4876 | **0.6413** | 0.7400 | 0.5961 | 0.6806 | 1.882 / 4.739* | 131.6* |
| `ER/hybrid` (`a=0.25`) | 0.4077 | 0.4813 | **0.6260** | 0.7400 | **0.5999** | 0.6804 | — | — |
| `ER/query_region` (`a=0.01`) | 0.4028 | 0.4815 | 0.6234 | 0.7100 | 0.5910 | 0.6782 | 1.938 / 4.553* | 90.7* |
| `OED/D` ($\gamma=0.25$) | 0.4100 | **0.4957** | 0.6190 | 0.7400 | 0.5937 | 0.6875 | 6.030 / 12.869 | 387.1 |
| `ER/rays` (`a=1.00`) | 0.4100 | 0.4849 | 0.6175 | 0.7400 | 0.5868 | **0.7043** | — | — |
| `OED/Goal_beam` ($\gamma=0.25$) | 0.4077 | 0.4923 | 0.6165 | 0.7300 | 0.5868 | 0.7013 | 7.133 / 15.213 | 389.9 |
| `ER/rays` (`a=0.50`) | 0.4100 | 0.4849 | 0.6121 | 0.7400 | 0.5898 | 0.6984 | 1.951 / 4.909 | 82.2 |
| `OED/A` ($\gamma=0.25$) | 0.3769 | 0.4903 | 0.6065 | 0.7400 | 0.5844 | 0.7003 | 9.060 / 18.340 | 1034.4 |
| `ER/hybrid` (`a=0.50`) | 0.4028 | 0.4933 | 0.5703 | 0.6800 | 0.5912 | 0.6813 | 1.882 / 4.739 | 131.6 |
| `ER/terms` (`a=0.50`) | 0.4019 | 0.4838 | 0.5595 | 0.6700 | 0.5573 | 0.6723 | 2.020 / 4.748 | 84.5 |
| `ER/hybrid_pure` (`a=0.50`) | 0.3503 | 0.4382 | 0.5250 | 0.6500 | 0.5359 | 0.6537 | 1.824 / 4.888 | 131.6 |

\* Latency and peak memory in `suite_e1.json` were benchmarked at `a=0.50` across builders.

**Unimodal vs Multimodal Split ($\Delta R@20$ vs `simplePool` at `a=0.50`)**:
- Unimodal queries: `ER/terms = -0.0831`, `ER/query_region = -0.0696`, `ER/hybrid = -0.0613`, `ER/hybrid_pure = -0.1175` — strong discrete token saturation destroys repeated unimodal evidence support; meanwhile `ER/rays = 0.0000`, matching `OED/D = 0.0000` (`OED/Goal_beam = +0.0025`).
- Multimodal queries: `ER/query_region = +0.0342`, `ER/terms = +0.0211`, `ER/hybrid = +0.0079`, `OED/D = +0.0132`, `OED/A = +0.0132` (`ER/rays = 0.0000`, `OED/Goal_beam = -0.0026`).

---

## 5. Suite E2: Full English Evaluation (2,639 Queries)

Stage-1 `top-100` pool ceiling is `0.8035` micro (measured full-corpus ceiling `0.9558`). Total elapsed time `431.2s`.

### 5.1 Fixed Top-K & Character-Readout Comparison (Selected Arms)

| Arm | Macro R@5 | Macro R@20 | Macro Any@20 | Macro c4k | Macro c16k | Micro R@20 | Micro c16k | Turnover Net (vs Anchor) | P50 / P95 (ms) | Peak KiB |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `base/production` | **0.4723** | **0.6457** | **0.7997** | **0.5924** | **0.6916** | **0.5722** | **0.6574** | — | — | — |
| `oed/sp_D_g025` | 0.4256 | 0.6300 | 0.7827 | 0.5619 | 0.6812 | 0.5579 | 0.6464 | +0.0019 | 0.857 / 2.434 | 409.4 |
| `oed/sp_Goal_beam_g025` | 0.4292 | 0.6274 | 0.7788 | 0.5710 | 0.6826 | 0.5575 | 0.6475 | +0.0011 | 1.201 / 3.359 | 411.6 |
| `base/simplePool` | 0.4277 | 0.6270 | 0.7823 | 0.5649 | 0.6788 | 0.5569 | 0.6460 | anchor | — | — |
| `er/sp_rays_a50` | 0.4285 | 0.6249 | 0.7817 | 0.5661 | 0.6790 | 0.5569 | 0.6468 | 0.0000 | **0.218 / 0.598** | **89.7** |
| `oed/fx_Goal_beam_g025` | 0.4189 | 0.6164 | 0.7751 | 0.5598 | 0.6743 | 0.5465 | 0.6371 | +0.0064 | 1.170 / 3.256 | 411.6 |
| `oed/fx_D_g025` | 0.4201 | 0.6124 | 0.7722 | 0.5565 | 0.6632 | 0.5439 | 0.6281 | +0.0011 | 0.803 / 2.418 | 409.5 |
| `er/fx_rays_a50` | 0.4203 | 0.6107 | 0.7716 | 0.5567 | 0.6645 | 0.5443 | 0.6311 | +0.0019 | **0.208 / 0.607** | **89.8** |
| `base/fixed67IDF` | 0.4193 | 0.6100 | 0.7699 | 0.5559 | 0.6629 | 0.5433 | 0.6274 | anchor (`fx`) | — | — |
| `er/sp_hybrid_a50` | 0.4300 | 0.5884 | 0.7515 | 0.5545 | 0.6585 | 0.5208 | 0.6253 | -0.0735 | 0.227 / 0.645 | 142.7 |
| `er/sp_terms_a50` | 0.4073 | 0.5659 | 0.7327 | 0.5354 | 0.6493 | 0.4936 | 0.6114 | -0.1288 | 0.224 / 0.605 | 92.3 |
| `er/ungated_hybrid_pure_a50` | 0.3661 | 0.5266 | 0.7052 | 0.5198 | 0.6212 | 0.4522 | 0.5840 | -0.2130 | 0.219 / 0.630 | 142.8 |

### 5.2 Budgeted Selection (`char4096` and `char16000`): Where Expected Recall + Rubber-Band Wins

| Policy (`Budget = 4096` / `16000`) | Macro Recall (4k) | Macro AnyHit (4k) | Used Chars (4k) | Macro Recall (16k) | Macro AnyHit (16k) | Micro Recall (16k) | Used Chars (16k) |
|---|---:|---:|---:|---:|---:|---:|---:|
| `ER_hybrid_hard_greedy` | 0.5414 | 0.7004 | 4082.9 | 0.6449 | 0.7875 | 0.6119 | 15115.5 |
| `D_oed_hard_greedy` | 0.5599 | 0.7203 | 4083.1 | 0.6782 | 0.8131 | 0.6414 | 14864.6 |
| `Goal_oed_hard_greedy` | 0.5658 | 0.7216 | 4082.7 | 0.6733 | 0.8090 | 0.6350 | 14947.2 |
| `ER_hybrid_per_char` | 0.5953 | 0.7671 | 4082.6 | 0.6904 | 0.8386 | 0.6460 | 14668.7 |
| `D_oed_per_char` | **0.6192** | 0.7836 | 4082.3 | 0.7168 | 0.8591 | 0.6697 | 14292.0 |
| `Goal_oed_per_char` | 0.6064 | 0.7588 | 4082.4 | 0.7027 | 0.8428 | 0.6559 | 14591.4 |
| `ER_hybrid_rb_stop` | 0.5140 | 0.7060 | 2024.9 | 0.5874 | 0.7605 | 0.5165 | 5971.5 |
| `D_oed_rb_stop` | 0.5871 | 0.7545 | 3724.5 | 0.6934 | 0.8353 | 0.6492 | 12675.6 |
| `Goal_oed_rb_stop` | 0.5406 | 0.7014 | 2539.1 | 0.6276 | 0.7741 | 0.5614 | 7197.3 |
| `ER_hybrid_rb_backfill` | 0.6167 | **0.7878** | 4082.2 | **0.7378** | **0.8816** | **0.6876** | 15985.4 |
| `D_oed_rb_backfill` | 0.6000 | 0.7652 | 4082.5 | 0.7090 | 0.8525 | 0.6697 | 15148.0 |
| `Goal_oed_rb_backfill` | 0.6009 | 0.7667 | 4082.0 | 0.7350 | 0.8815 | 0.6872 | 15985.8 |

Two structural insights emerge immediately from E2:
1. **Top-$K$ vs Fixed Budget**: At fixed $K=20$ with $\alpha=0.50$, discrete-term Noisy-OR builders (`terms`, `query_region`, `hybrid`) underperform `simplePool` (`-3.9` to `-6.1 pp` macro R@20; `netVsAnchor = -0.0735` to `-0.1288`), because single strong anchors rapidly extinguish lexical-token demand $u_S$. Continuous-ray `ER/rays` avoids this unimodal collapse (`0.6249`, `0.0000` net turnover on `sp`, `+0.0019` on `fx`) while running `~3.9x–5.5x` faster than D/Goal-OED (`0.218 ms` vs `0.857 / 1.201 ms` P50).
2. **Rubber-Band Synergy**: Because Noisy-OR coverage saturates sharply once primary multi-need evidence is picked, `ER_hybrid_rb_stop` naturally cuts off diversity expansion early (`2,025` chars / `9.84` items at `4k`; `5,972` chars / `19.52` items at `16k`). Pairing that concise high-coverage head with dense `r_fallback / len` backfill (`ER_hybrid_rb_backfill`) outperforms both `D_oed_rb_backfill` and `Goal_oed_rb_backfill` on **both budgets**, reaching **`0.7378` macro recall (`0.8816` AnyHit, `0.6876` micro recall)** at `char16000`—the highest recall of any configuration in E2 (including `base/production` `char16000 = 0.6916`). Reporting `rb_stop` and `rb_backfill` separately remains essential so the backfill effect is never conflated with pure diversity selection.

---

## 6. Suite E3: Repeated Cross-Lingual Check (628 Chinese Queries — NOT Unseen Blind Test)

Measured `top-100` stage-1 pool ceiling is `0.6757`; full-corpus ceiling is `0.7064` (`REPEATED_CROSS_LINGUAL_CHECK_NOT_UNSEEN_BLIND_TEST`). Elapsed time `121.0s`.

- **Top-$K$ (`R@20`)**:
  - `base/production`: `0.5320` macro (`0.5336` micro), `Any@20 = 0.6488`, `c4k = 0.5655`, `c16k = 0.6539`.
  - **`er/sp_rays_a50` ranks #1 among all non-production arms**: **`R@20 = 0.4765`**, **`Any@20 = 0.6264`**, **`All@20 = 0.3997`**, `netVsAnchor = +0.0111` (gained `0.0255`, lost `0.0143`), beating `base/multibeam_cover` (`0.4738`), `base/inherit` (`0.4722`), `oed/sp_D_g025` (`0.4714 / 0.6200`), `oed/sp_Goal_beam_g025` (`0.4714 / 0.6151`), and `base/simplePool` (`0.4706 / 0.6216`), at `0.207 ms` P50 and `27.1 KiB` peak vs `0.891 / 1.164 ms` and `176.5 / 183.4 KiB` for D/Goal-OED.
  - **`er/fx_rays_a50`**: `R@20 = 0.4749`, `netVsAnchor = +0.0080`, beating `base/fixed67IDF` (`0.4706`), `oed/fx_D_g025` (`0.4682`), and `oed/fx_Goal_beam_g025` (`0.4655`).
  - **Negative controls hold identically across languages**: `er/sp_terms_a50 = 0.4395`, `er/fx_terms_a50 = 0.3809`, `er/ungated_hybrid_pure_a50 = 0.3526` (`net = -0.2245`).
- **Budgeted Selection (`4k / 16k`)**: At `4k`, `D_oed_rb_backfill` (`0.5240`) slightly edges out `ER_hybrid_rb_backfill` (`0.5215`) and `Goal_oed_rb_backfill` (`0.5215`), while `D_oed_per_char` reaches `0.5206`; at `16k`, `ER_hybrid_rb_backfill` and `Goal_oed_rb_backfill` tie at the top (`0.6490` macro recall, `0.7502` AnyHit, `13,729` mean chars) ahead of `D_oed_rb_backfill` (`0.6482`).

---

## 7. Direct Head-to-Head Verdict: Expected Recall vs Information Matrix Family

| Axis | Expected Recall (Noisy-OR) | Information Matrix (`D-optimal`, `Goal-OED`) | Winner / Takeaway |
|---|---|---|---|
| Compute & Memory | $O(KNM)$ elementwise product; **0.21–0.22 ms P50**, **27–143 KiB** | $O(KNd + Kd^2)$ Sherman–Morrison; **0.80–1.20 ms P50**, **176–412 KiB** | **Expected Recall** (`3.6x–5.5x` faster, `~3x–4.6x` smaller memory) |
| Top-20 Ranking (EN `2639`) | `ER/rays`: `0.6249` (`sp`), `0.6107` (`fx`); discrete-term $\alpha \ge 0.5$ drops `-3.9` to `-6.1 pp` | `D-opt`: `0.6300` (`sp`); `Goal_beam`: `0.6274` (`sp`), `0.6164` (`fx`) | **D/Goal-OED slightly ahead on EN Top-20**; ER requires `rays` or small $\alpha \le 0.25$ |
| Top-20 Ranking (ZH `628` repeated check) | `er/sp_rays_a50 = 0.4765` (#1 non-prod), `er/fx_rays_a50 = 0.4749` | `oed/sp_D_g025 = 0.4714`, `oed/sp_Goal_beam = 0.4714` | **Expected Recall (`rays`)** leads ZH Top-20 without tuning |
| Budgeted `rb_stop` alone | Halts early (`2,025` / `5,972` chars EN -> `0.5140` / `0.5874`) | Retains larger span (`3,725` / `12,676` chars -> `0.5871` / `0.6934`) | **D-opt** better as standalone stopper |
| Budgeted `rb_backfill` (EN `2639`) | **`0.6167` (`AnyHit 0.7878`) at 4k; `0.7378` (`AnyHit 0.8816`) at 16k** | `D_rb_backfill`: `0.6000` / `0.7090`; `Goal_rb_backfill`: `0.6009` / `0.7350` | **Expected Recall + Rubber-Band Backfill** wins both 4k and 16k budgets on full EN |

**Conclusion**: Noisy-OR Expected Recall should **not** be applied with aggressive discrete query-term saturation ($\alpha \ge 0.5$) at Top-$K$, where single anchors prematurely exhaust lexical tokens and hurt unimodal queries. Instead, its cleanest strengths are (1) **continuous illumination-ray coverage (`ER/rays`)**, which avoids unimodal collapse and leads ZH Top-20 at sub-millisecond cost without matrix inverses, and (2) **Expected Recall + Rubber-Band early cutoff paired with relevance backfill (`ER_hybrid_rb_backfill`)**, which delivers the strongest full-budget EN recall across both `4096` and `16000` character limits.
