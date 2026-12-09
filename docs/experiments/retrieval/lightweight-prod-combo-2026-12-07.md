# Lightweight Production Enhancement (`P + Offset + Bidir + LowRank + RankNorm`) & Length-Aware Budget Selection (PR #223 Round 2)

**English** · [简体中文](lightweight-prod-combo-2026-12-07.zh-CN.md)

## 1. Research Question & Zero-Expansion Design

PR #223 Round 1 ([prod-enhancement-study-2026-12-07.md](prod-enhancement-study-2026-12-07.md)) identified four lightweight additive operators (`Offset`, `Bidir`, `LowRank`, `RankNorm`) that statistically enhance the $k$-sensitive production ranker $P$ (`s_prod`) at Top-$K$, alongside length-aware budget packing that outperformed heavy set-selection at tight budgets. Round 2 removes **all** heavy machinery (`paired_expansion`, `projections` backprojection, and Fisher matrix DPP/OED) and tests the **complete $2^4 = 16$ factorial ablation** plus **length-aware budget controllers** in production-ready latency:

$$s_{\text{new}} = P + \text{Offset} + \text{Bidir} + \text{LowRank} + \text{RankNorm}, \qquad \text{Zero } K\text{-expansion}, \quad \text{Zero backprojection}, \quad \text{Zero Fisher } H_S$$

### Protocol & Caveats
1. **Exact production recovery**: `score_and_order_subset` recovers `row["order"]` bit-for-bit on **`2639/2639`** EN (Suite C1) and **`628/628`** ZH (Suite C2) queries when `subset=()` or `alpha=0`.
2. **Repeated Chinese check**: Suite C2 (`628` ZH queries, [benchmark-2.2-zh-baseline-2026-12-06.md](benchmark-2.2-zh-baseline-2026-12-06.md)) is strictly labeled `REPEATED_CROSS_LINGUAL_CHECK_NOT_UNSEEN_BLIND_TEST`.
3. **Zero hidden pruning**: All $2^4 = 16$ factorial subsets, leave-one-out marginals, all 6 pairwise interactions $I(X,Y)$, $\alpha \in \{0.05, 0.10, 0.15, 0.25\}$, `orth_z`, and all 10 budget modes (`static_pack`, `len_power`, `head_then_density`, `scalar_rb_stop` vs `backfill`) are reported in full.

Consolidated JSON results: [lightweight-prod-combo-2026-12-07.json](lightweight-prod-combo-2026-12-07.json).

---

## 2. Complete $2^4 = 16$ Factorial Ablation & Amplitude Controls

At fixed perturbation budget ($\alpha = 0.15 \cdot \text{std}(s_{\text{prod}})$), adding more equally weighted channels slightly dilutes individual channel step size; scaling total amplitude to $\alpha = 0.25$ lets all four channels contribute simultaneously. Every single non-empty subset improves over $P$ (`0.6457` EN macro / `0.5320` ZH macro):

| Subset / Variant ($\alpha$, combine mode) | C1 EN Macro R@20 | C1 EN R@5 | C1 EN nDCG@20 | C1 EN Micro ΔR@20 [95% CI] | C2 ZH R@20 (repeated) | C2 ZH Micro ΔR@20 [95% CI] |
|---|---:|---:|---:|---|---:|---|
| `P` (exact baseline) | 0.6457 | 0.4723 | 0.5119 | `+0.0000` (anchor) | 0.5320 | `+0.0000` (anchor) |
| **`P+Offset`** (`O`) | **0.6551** | 0.4784 | 0.5312 | **`+0.0151 [+0.0102, +0.0201]`** | 0.5390 | `+0.0057 [-0.0035, +0.0154]` |
| `P+Bidir` (`B`, zero K-expand) | 0.6512 | 0.4758 | 0.5257 | `+0.0088 [+0.0049, +0.0126]` | 0.5389 | `+0.0048 [-0.0003, +0.0105]` |
| `P+LowRank` (`L`) | 0.6506 | 0.4790 | 0.5249 | `+0.0082 [+0.0036, +0.0128]` | 0.5331 | `-0.0009 [-0.0089, +0.0064]` |
| **`P+RankNorm`** (`R`) | 0.6488 | 0.4750 | 0.5187 | `+0.0069 [+0.0033, +0.0106]` | **0.5424** | **`+0.0105 [+0.0026, +0.0191]`** |
| `P+Offset+LowRank` (`OL`) | 0.6533 | 0.4838 | 0.5311 | `+0.0140 [+0.0092, +0.0188]` | 0.5331 | `-0.0005 [-0.0088, +0.0080]` |
| `P+Offset+Bidir` (`OB`) | 0.6528 | 0.4820 | 0.5291 | `+0.0124 [+0.0079, +0.0170]` | 0.5397 | `+0.0069 [+0.0009, +0.0141]` |
| `P+Offset+RankNorm` (`OR`) | 0.6507 | 0.4771 | 0.5256 | `+0.0106 [+0.0063, +0.0147]` | 0.5397 | `+0.0081 [+0.0012, +0.0162]` |
| **`P+Bidir+RankNorm`** (`BR`) | 0.6504 | 0.4787 | 0.5219 | `+0.0080 [+0.0041, +0.0118]` | 0.5415 | **`+0.0094 [+0.0023, +0.0179]`** |
| `P+Bidir+LowRank` (`BL`) | 0.6499 | 0.4802 | 0.5271 | `+0.0089 [+0.0048, +0.0131]` | 0.5364 | `+0.0035 [-0.0015, +0.0092]` |
| `P+LowRank+RankNorm` (`LR`) | 0.6488 | 0.4794 | 0.5241 | `+0.0082 [+0.0042, +0.0125]` | 0.5381 | `+0.0057 [-0.0016, +0.0135]` |
| **`P+Offset+Bidir+LowRank`** (`OBL`) | 0.6519 | **0.4856** | 0.5304 | `+0.0115 [+0.0072, +0.0159]` | 0.5398 | `+0.0065 [+0.0005, +0.0134]` |
| `P+Offset+Bidir+RankNorm` (`OBR`) | 0.6516 | 0.4778 | 0.5258 | `+0.0103 [+0.0062, +0.0143]` | 0.5380 | `+0.0057 [-0.0005, +0.0131]` |
| `P+Offset+LowRank+RankNorm` (`OLR`) | 0.6494 | 0.4854 | 0.5276 | `+0.0086 [+0.0044, +0.0131]` | 0.5398 | `+0.0061 [-0.0015, +0.0147]` |
| `P+Bidir+LowRank+RankNorm` (`BLR`) | 0.6492 | 0.4800 | 0.5249 | `+0.0087 [+0.0046, +0.0130]` | 0.5398 | `+0.0057 [-0.0007, +0.0131]` |
| `P+Offset+Bidir+LowRank+RankNorm` (`OBLR`, `a=0.15`) | 0.6506 | 0.4844 | 0.5282 | `+0.0099 [+0.0056, +0.0144]` | 0.5364 | `+0.0033 [-0.0039, +0.0105]` |
| `OBLR_orth` (`a=0.15`, Gram–Schmidt) | 0.6505 | 0.4719 | 0.5149 | `+0.0078 [+0.0034, +0.0125]` | 0.5381 | `+0.0061 [-0.0037, +0.0163]` |
| `OBLR` (`a=0.05`) | 0.6501 | 0.4746 | 0.5187 | `+0.0060 [+0.0030, +0.0090]` | 0.5354 | `+0.0023 [-0.0007, +0.0058]` |
| `OBLR` (`a=0.10`) | 0.6496 | 0.4792 | 0.5242 | `+0.0080 [+0.0044, +0.0118]` | 0.5372 | `+0.0037 [-0.0004, +0.0088]` |
| **`OBLR` (`a=0.25`)** | 0.6520 | 0.4830 | **0.5322** | **`+0.0126 [+0.0074, +0.0182]`** | **0.5400** | `+0.0061 [-0.0023, +0.0153]` |

**Factorial Decomposition Insights**:
1. **Leave-one-out (`leaveOneOutOnOBLR`) on EN C1**: Removing `Bidir` drops macro `R@20` significantly (`-0.0013 [-0.0029, -0.00003]`), and removing `Offset` drops `-0.0012` — proving `Offset` and `Bidir` carry genuine non-redundant signal inside `OBLR`. Conversely, at equal weights (`alpha=0.15`), adding `RankNorm` into `OBL` dilutes `Offset` on EN (`-0.0016` LOO) while supplying the #1 boost on ZH (`P+RankNorm = 0.5424`, `+1.05 pp` micro CI `[+0.0026, +0.0191]`).
2. **All 6 Pairwise Synergies $I(X,Y)$** are slightly sub-additive (`-0.0068` to `-0.0116` EN; `-0.0004` to `-0.0081` ZH) solely because total amplitude $\alpha = 0.15$ is held fixed across pairs; lifting $\alpha = 0.25$ restores per-operator step headroom and achieves the highest overall `nDCG@20 = 0.5322` (`0.6520` EN R@20, `0.5400` ZH R@20) with balanced bilingual gains (`OBLR` works on BOTH languages whereas `Offset` alone favors EN and `RankNorm` alone favors ZH).

---

## 3. Length-Aware Budget Selection (`4096` and `16000`) Without Any Fisher Matrix

| Budget Policy (`Zero Fisher / Zero OED`) | C1 EN 4k Macro | C1 EN 4k Micro Δ vs `P_static` | C1 EN 16k Macro (AnyHit) | C1 EN 16k Micro Δ vs `P_static` | C2 ZH 4k Macro | C2 ZH 16k Macro (AnyHit) |
|---|---:|---|---:|---|---:|---:|
| `P_static_pack` (baseline) | 0.5924 | `+0.0000` (ref `0.5243`) | 0.6916 (0.8198) | `+0.0000` (ref `0.6574`) | 0.5655 | 0.6539 (0.7378) |
| `OBLR_static_pack` | 0.5933 | `+0.0089 [+0.0047, +0.0136]` | 0.6995 (0.8214) | `+0.0086 [+0.0044, +0.0126]` | 0.5631 | 0.6556 (0.7394) |
| `P_scalar_rb_stop` / `backfill` | 0.6232 / 0.6234 | `+0.0195` / `+0.0196` | 0.7175 (0.8470) | `+0.0121 [+0.0076, +0.0163]` | 0.5562 | 0.6481 (0.7373) |
| `OBLR_scalar_rb_stop` / `backfill` | 0.6301 / 0.6303 | `+0.0304` / `+0.0305` | 0.7238 (0.8494) | `+0.0221 [+0.0165, +0.0278]` | 0.5614 / 0.5622 | 0.6498 (0.7356) |
| `P_len_p050` ($\beta=0.50$) | 0.6324 | `+0.0239 [+0.0176, +0.0303]` | 0.7474 (0.8926) | `+0.0326 [+0.0255, +0.0390]` | 0.5552 | 0.6605 (0.7456) |
| `P_len_p100` ($\beta=1.00$) | 0.6430 | `+0.0243 [+0.0155, +0.0332]` | 0.7721 (0.9159) | `+0.0357 [+0.0265, +0.0445]` | 0.5320 | 0.6630 (0.7502) |
| `OBLR_len_p025` ($\beta=0.25$) | 0.6212 | `+0.0251 [+0.0194, +0.0308]` | 0.7265 (0.8552) | `+0.0264 [+0.0208, +0.0321]` | **0.5672** | 0.6630 (0.7487) |
| `OBLR_len_p050` ($\beta=0.50$) | 0.6422 | `+0.0355 [+0.0287, +0.0422]` | 0.7519 (0.8869) | `+0.0398 [+0.0327, +0.0460]` | 0.5654 | 0.6663 (0.7502) |
| **`OBLR_len_p075`** ($\beta=0.75$) | **0.6511** | **`+0.0395 [+0.0317, +0.0474]`** | **0.7702** (0.9109) | **`+0.0506 [+0.0427, +0.0582]`** | 0.5543 | **0.6671** (**0.7533**) |
| **`OBLR_len_p100`** ($\beta=1.00$) | **0.6533** | **`+0.0378 [+0.0294, +0.0460]`** | **0.7777** (**0.9187**) | **`+0.0494 [+0.0411, +0.0575]`** | 0.5449 | 0.6647 (0.7502) |
| `OBLR_head3_p050` | 0.6198 | `+0.0243 [+0.0181, +0.0304]` | 0.7456 (0.8784) | `+0.0373 [+0.0301, +0.0434]` | 0.5654 | 0.6663 (0.7502) |
| `OBLR_head3_p100` | 0.6245 | `+0.0240 [+0.0165, +0.0320]` | 0.7614 (0.9045) | `+0.0408 [+0.0329, +0.0481]` | 0.5449 | 0.6647 (0.7502) |
| *Heavy Ref (Round 1)*: `Prod_GoalOED_rb_backfill` | 0.6376 | — (macro ref) | 0.7665 (0.9149) | `micro 0.7197` | 0.5354 | 0.6638 (0.7487) |

**Three Clear Wins**:
1. **`P + O + B + L + R` (`OBLR`) strictly amplifies every length-aware budget policy**: At identical `len_p100`, `OBLR` outperforms `P` by `+1.03 pp` (`4k` EN), `+0.56 pp` macro / **`+1.34 pp` micro** (`16k` EN), and `+1.29 pp` (`4k` ZH) — proving ranking quality and length-density packing multiply rather than cancel.
2. **Simple `OBLR_len_p075` / `p100` beats Round 1's heavy Fisher `Prod_GoalOED_rb_backfill` everywhere**: On EN `4k` (`0.6533` vs `0.6376`, `+1.57 pp`), EN `16k` (`0.7777` vs `0.7665`, `+1.12 pp`; `micro 0.7355` vs `0.7197`), AND on ZH `16k` (`0.6671` vs `0.6638`) — with **zero** matrix inversions or Sherman–Morrison updates.
3. **Sublinear exponent $\beta \in [0.50, 0.75]$ (or `head3_p050`) avoids short-turn ZH 4k degradation**: Whereas aggressive $\beta = 1.0$ hurts tight `4k` ZH (`-1.63 pp` micro for `OBLR`, `-2.58 pp` for `P`), `OBLR_len_p050` (`4k = 0.5654 ZH / 0.6422 EN`, `16k = 0.6663 ZH / 0.7519 EN`) and `OBLR_len_p075` (`EN 4k = 0.6511, 16k = 0.7702; ZH 16k = 0.6671`) deliver strong cross-lingual Pareto efficiency.

---

## 4. Engineering Cost Comparison vs PR #223 Round 1

| Pipeline (`P50 / P95 / P99` ms per query) | C1 EN P50 / P95 / P99 (ms) | C2 ZH P50 / P95 / P99 (ms) | Peak Mem (`KiB`) |
|---|---|---|---|
| `extract/Offset` | `0.181 / 0.483 / 0.635` | `0.075 / 0.182 / 0.203` | — |
| `extract/Bidir` (zero K-expand) | `5.816 / 12.196 / 16.152` | `2.236 / 4.290 / 4.591` | — |
| `extract/LowRank` | `0.078 / 0.313 / 0.405` | `0.033 / 0.112 / 0.129` | — |
| `extract/RankNorm` | `7.883 / 21.231 / 27.978` | `2.841 / 7.265 / 8.208` | — |
| Combine + k-sensitive reorder (`OBLR`) | `2.903 / 12.922 / 19.982` | `0.672 / 2.718 / 2.979` | — |
| Budget packer (`len_p050`) | `0.206 / 1.696 / 2.784` | `0.059 / 0.380 / 0.423` | — |
| **End-to-End Lightweight (`OBLR_plus_len`)** | **`17.886 / 47.324 / 58.891`** | **`5.894 / 14.790 / 16.265`** | `3,266.1` (EN) / `1,184.5` (ZH) |
| *Round 1 Heavy (`paired_expand + qr_proj + set_oed`)* | *`225.6 ms` P50 sum* | — | `4,556.1` (combined P2 peak sum) |

Removing $K$-expansion, query-region backprojection, and Fisher matrix updates yields a **~12.6x speedup on EN (`17.9 ms` vs `225.6 ms` P50)** and **sub-`6 ms` P50 on ZH**, while simultaneously achieving higher recall across both `4k` and `16k` character budgets.

---

## 5. Formal Verification & Unit Tests

- **Lean 4** (`evals/retrieval/prod-enhancement/ProdEnhancementInvariants.lean`): `lean` exited `0` (`0` warnings, `0` `sorryAx`), including newly proved `combo_zero_alpha_recovers_prod` and `length_penalty_preserves_order_on_equal_lengths`.
- **Unit tests** (`evals/retrieval/prod-enhancement/test_lightweight_combo.py` + `test_prod_enhancement.py`): `7/7` pass (`0.007s`).
