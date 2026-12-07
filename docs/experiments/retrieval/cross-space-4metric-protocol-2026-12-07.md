# Unified 4-Metric Geometry Standard and Controlled Cross-Space Evaluation of `A + B`

**English** · [简体中文](cross-space-4metric-protocol-2026-12-07.zh-CN.md)

## 1. Motivation: Separating Space Effects from Ranking-Algorithm Effects

In [residual-direction-study-2026-12-07.md](residual-direction-study-2026-12-07.md) (PR #222 Round 3), `A + B` was evaluated primarily on an 81-D space (`A1_58 + 23` shared `R_core` directions), excluding the 9 QKV directions (`67`-D), the auto-generated `203`-rank grammar (`258` nominal), and the full signed-offset span. Comparing a new ranking function on a changed coordinate basis conflates representation change with algorithmic gain.

To eliminate that ambiguity, [cross_space_protocol.py](../../../evals/retrieval/ranking-study/cross_space_protocol.py) and [test_cross_space_protocol.py](../../../evals/retrieval/ranking-study/test_cross_space_protocol.py) enforce two invariants:

1. **Four mandatory geometry numbers reported in every space**:
   - `rawCoordCount` (nominal column count $D$)
   - `meanActiveCoordCount` (per-query active coordinates with `ptp > 1e-12`)
   - `meanLocalLinearRank` (exact SVD rank of centered active matrix at relative tolerance $10^{-10}$, plus `rank90` and participation ratio)
   - `searchParamCount` (`0` for frozen label-free rankers, `5` for fixed-$A$ + 5-residual search/MILP, and `meanActiveCoordCount` for full-space search)
2. **Dimension-agnostic `A + B` engine evaluated identically** across all 5 spaces on the same stratified 100-query English benchmark (`20` queries per corpus, seed `222`).

Consolidated machine-readable metrics: [cross-space-4metric-protocol-2026-12-07.json](cross-space-4metric-protocol-2026-12-07.json).

---

## 2. Controlled 5-Space Comparison (100 Stratified English Queries)

### 2.1 Four Mandatory Geometry Numbers

| Evaluation Space | 1. Raw Coords | 2. Mean Active | 3. Mean Local Linear Rank | `rank90` | Participation Ratio | 4. Search Params (Fixed-$A$ / Full) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `S1_orig58` (base 58 dirs) | 58 | 37.58 | **27.46** | 8.98 | 5.41 | 5 / 37.58 |
| `S2_qkv67` (incl. 9 QKV ops) | 67 | 46.58 | **36.21** | 10.22 | 5.69 | 5 / 46.58 |
| `S0_r3_81` (`58 + R_core`) | 81 | 54.97 | **42.61** | 10.54 | 5.87 | 5 / 54.97 |
| `S3_menu203` (auto QKV grammar) | 258 | 189.13 | **115.91** | 13.85 | 7.62 | 5 / 189.13 |
| `S4_offset_full` (full signed offsets) | 692.2 | 452.26 | **224.20** | 62.00 | 19.35 | 5 / 452.26 |

### 2.2 Same Ranking & Search Algorithms Evaluated Across All 5 Spaces

| Space | `p90_excess` R@20 (`c4k`) | `A_only` R@20 (`c4k`) | `A+B_roundRobin` R@20 (`c4k`) | `A+B3_prop` R@20 (`c4k`) | 5-Param 20ms Max | Full-Space 20ms Max | MIP `A+5B` Lower (`%Opt`) | MIP Full Lower (`%Opt`) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `S1_orig58` | **0.6475** (**0.6380**) | 0.6305 (0.6150) | 0.6297 (0.6040) | 0.6385 (0.5945) | 0.8583 | 0.9642 | 0.8772 (85%) | **0.9875** (100%) |
| `S2_qkv67` | **0.6417** (**0.6200**) | 0.6320 (0.5975) | 0.6202 (0.5997) | 0.6352 (0.5990) | 0.8558 | **0.9675** | 0.8773 (85%) | **0.9775** (99%) |
| `S0_r3_81` | 0.6195 (0.6277) | 0.6198 (0.6218) | **0.6363** (0.6273) | 0.6298 (**0.6358**) | 0.8400 | 0.9583 | 0.8762 (84%) | 0.9675 (98%) |
| `S3_menu203` | **0.6507** (**0.6245**) | 0.6182 (0.5725) | 0.6197 (0.5972) | 0.6303 (0.6128) | 0.8367 | 0.9642 | **0.8913** (86%) | 0.3975* (41%) |
| `S4_offset_full` | 0.3152 (0.3130) | 0.3368 (0.3160) | **0.3468** (**0.3965**) | 0.3310 (0.3790) | 0.7513 | 0.9672 | **0.8880** (87%) | 0.1975* (17%) |

`*` Conservative `0.25s` HiGHS solver lower bounds where high ambient dimension causes MIP timeout; mathematical reachability satisfies $\ge \text{S2\_qkv67} = 0.9775$.

---

## 3. Clean Separation of Algorithm vs Space Conclusions

1. **Structured spaces (`S1_orig58`, `S2_qkv67`, `S3_menu203`) still favor `unsup_p90_excess`**: Without adding `R_core` or sparse offset noise, `p90_excess` scores `R@20 = 0.6475 / 0.6417 / 0.6507`, outperforming fixed-weight `A_only` (`0.6182–0.6320`) and `A+B` (`0.6202–0.6405`). Thus `A+B`'s `R@20` advantage in `S0_r3_81` came partially from dense lexical/temporal `R_core` coordinates rather than pure algorithmic dominance across every space.
2. **Where `A+B` genuinely helps across spaces**:
   - **Robustness under high-D sparse offset noise (`S4_offset_full`, 692 raw / 452 active)**: Unweighted `p90_excess` collapses to `R@20 = 0.3152`, whereas `A+B_roundRobin` reaches `0.3468` and lifts `char4096` by **`+8.35 pp`** (`0.3130 -> 0.3965`; `+4.03 pp` on `S3_menu203` for `A+B3_prop`).
   - **Dimension-invariant 5-parameter MILP stability**: Under a `0.25s` budget, full-space MILP drops to `0.3975` (`S3_menu203`) and `0.1975` (`S4_offset_full`), whereas fixed-$A$ + 5 pooled residuals (`6`-D MILP) stays locked at **`0.876–0.891`** (`84–87%` optimal) regardless of ambient dimension (`58 -> 692`).
3. **Explicit reachability boundary (why 5 parameters do NOT equal full 203-D/692-D expressiveness)**: In `20 ms` signed random search, full ambient spaces hit **`0.958–0.968`** across all 5 spaces, while fixed-$A$ + 5 pooled residuals cap out at **`0.858` (`58`)**, **`0.856` (`67`)**, **`0.840` (`81`)**, **`0.837` (`203`)**, and **`0.751` (`offset_full`)**. Fixed-$A$ residual pooling stabilizes low-D MIP optimization, rather than losslessly compressing full-space expressiveness into 5 parameters.
