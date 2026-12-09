# Internal Production Operator Removal, Continuous Replacement & Architecture Simplification (PR #223 Round 3)

**English** · [简体中文](replacement-vs-addition-study-2026-12-07.zh-CN.md)

## 1. Research Shift: Remove ($P-f$), Continuous Replace ($P - \tau f + \tau \tilde{g}$), Add ($P+g$), and Simplify

PR #223 Round 1 ([prod-enhancement-study-2026-12-07.md](prod-enhancement-study-2026-12-07.md)) and Round 2 ([lightweight-prod-combo-2026-12-07.md](lightweight-prod-combo-2026-12-07.md)) added operators on top of the intact $k$-sensitive production ranker $P$: $s_{\text{new}} = s_{\text{prod}} + \alpha \Delta s$. Round 3 decomposes the internal 14-component production vector `components[:, 0..13]` and 25 greedy slot curve weights inside $P$ (`features[:, 0..4]` reconstruction error $\le 4.44\times 10^{-16}$ across all queries) to test **four distinct causal interventions** per operator pair $(f, g)$ after standardizing $g$ to $\tilde{g}$ with matching mean and standard deviation ($\text{mean}(f), \text{std}(f)$) per query:

| Intervention | Algebraic Definition | Causal Question Answered |
|---|---|---|
| **Origin** ($P$) | $P$ (`25-slot` $k$-sensitive curve over `features[:, 0..4]`) | Exact production baseline (`2639/2639` EN, `628/628` ZH parity) |
| **Remove** ($P - f$) | Delete internal group $f$ inside $P$ before slot replay | Marginal contribution of legacy mechanism $f$ |
| **Continuous Replace** ($R(\tau)$) | $P - \tau f + \tau \tilde{g},\; \tau \in \{0.25, 0.50, 0.75, 1.00\}$ | Smooth interpolation & partial-vs-full functional replaceability |
| **Add** ($P + g$) | Retain $f$ intact and add $g$ (`alpha = 0.15` std-scaled) | Incremental orthogonal information beyond $f$ |

### Protocol & Caveats
1. **Exact internal algebra**: All 2,639 EN queries (`Suite R1`) and 628 ZH queries (`Suite R2`) pass exact `top-25` parity (`2639/2639`, `628/628`), $\alpha=0$ recovery (`2639/2639`, `628/628`), and max absolute error $4.44\times 10^{-16}$ between summed `components[:, 0..13]` and `features[:, 0..4]` (`coarse[:, 0..2].sum() == comp[:, 0]`).
2. **Repeated Chinese check**: `Suite R2` ([benchmark-2.2-zh-baseline-2026-12-06.md](benchmark-2.2-zh-baseline-2026-12-06.md), `628` queries) is strictly labeled `REPEATED_CROSS_LINGUAL_CHECK_NOT_UNSEEN_BLIND_TEST`.
3. **Zero heavy mechanisms**: No adaptive $K$-expansion, no query-region backprojection, and no Fisher information matrix (`DPP/OED`) are used anywhere in `Simp1..Simp4` or budget packing.

Consolidated data artifact: [replacement-vs-addition-study-2026-12-07.json](replacement-vs-addition-study-2026-12-07.json).

---

## 2. Internal Replacement vs Addition Diagnostics Across All 7 Families

Each family compares legacy mechanism $f \subseteq P$ against candidate mechanism $g$ from #221/#222 on **Full EN (`n = 2639`)** and **Repeated ZH (`n = 628`)**:

| Family ($f \to g$) | Corpus | $P$ | Remove ($P-f$) | $\tau=0.25$ | $\tau=0.50$ | $\tau=0.75$ | $\tau=1.00$ | Add ($P+g$) | Micro $\Delta R@20$ at $\tau=1.00$ / Add | Diagnosis Class |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|---|
| **R1: Context (`F3+F4`) $\to$ `Offset`** | EN | 0.6457 | 0.6307 (-0.0151) | 0.6448 | 0.6440 | 0.6415 | 0.6407 | **0.6551** | `-0.0016` / **`+0.0151`** | Complementary + Partial Swap ($\text{nDCG } 0.5131 > P$) |
| | ZH | 0.5320 | 0.5184 (-0.0136) | 0.5338 | 0.5330 | 0.5294 | 0.5218 | **0.5390** | `-0.0118` / `+0.0057` | Partial Swap ($\tau=0.25..0.50$) + Additive Gain |
| **R2: `25-slot` Curves $\to$ `StaticCurve`** | EN | 0.6457 | 0.6305 (`slot0`) | 0.6443 | 0.6404 | 0.6394 | 0.6393 | **0.6506** (`LowRank`) | `-0.0061` / **`+0.0082`** | **22.3x Sort Speedup**, small `-0.64 pp` recovered by `Simp4` |
| | ZH | 0.5320 | 0.5251 (`slot0`) | 0.5329 | 0.5329 | 0.5320 | **0.5328** | **0.5331** (`LowRank`) | **`+0.0012`** / `-0.0009` | **Full Replacement Win** (`R@20`, `nDCG 0.4159 > 0.4141`, **21x faster**) |
| **R2b: `25-slot` $\to$ `Rank1 SVD` Curve** | EN | 0.6457 | — | — | — | — | 0.6391 | — | `-0.0047 [-0.0077, -0.0017]` | Higher `R@5` (`0.4800`) & `16k` (`0.6961`) than `P` |
| | ZH | 0.5320 | — | — | — | — | 0.5320 | — | `-0.0004 [-0.0064, +0.0056]` | Matches full `25-slot` `P` (`0.5320`) |
| **R3: Fine Lexical (`F1`) $\to$ `RankNorm`** | EN | 0.6457 | **0.6462** (`+0.0005`) | 0.6461 | 0.6463 | 0.6466 | **0.6470** | **0.6488** | **`+0.0014`** / **`+0.0069`** | **Strict Replacement + Additive Win** ($F1$ is dead weight!) |
| | ZH | 0.5320 | **0.5320** (`0.0000`) | 0.5320 | 0.5338 | 0.5338 | **0.5338** | **0.5424** | **`+0.0013`** / **`+0.0105`** | **Strict Replacement + Additive Win** (`[+0.0026, +0.0191]` Add) |
| **R4: Coarse (`F0`) $\to$ `TensorIDF`** | EN | 0.6457 | 0.5949 (`-0.0508`) | 0.6388 | 0.6296 | 0.6156 | 0.6007 | 0.6430 | `-0.0489` / `-0.0037` | **Irreplaceable Core**: calibrated BM25+vector coarse retrieval |
| | ZH | 0.5320 | 0.4766 (`-0.0555`) | **0.5442** | **0.5438** | 0.5251 | 0.5054 | 0.5330 | `+0.0111` ($\tau=0.25$) / `-0.0233` | Calibrated coarse needed, yet 25%–50% `TIDF` mix jumps **`+1.22 pp`** |
| **R5: All 12 Rerank (`F1..F4`) $\to$ `PoolA`** | EN | 0.6457 | 0.6286 (`-0.0171`) | 0.6438 | 0.6422 | 0.6423 | 0.6415 | **0.6533** | `-0.0025` / **`+0.0123`** | Complementary: `Rep_1.00` beats `P` on `nDCG` (`0.5145`) & `MRR` (`0.5552`) |
| | ZH | 0.5320 | 0.5200 (`-0.0120`) | 0.5329 | **0.5337** | 0.5276 | 0.5225 | **0.5475** | `-0.0100` / **`+0.0125`** | Partial Swap ($\tau=0.50$) + Strong Add (`[+0.0041, +0.0211]`) |
| **R6: Query Rerank (`F1+F3+F4`) $\to$ `Bidir`** | EN | 0.6457 | 0.6282 (`-0.0175`) | 0.6447 | 0.6436 | 0.6409 | 0.6382 | **0.6512** | `-0.0083` / **`+0.0088`** | Pure Additive Signal (`Bidir` preserves distinct backward-cone cues) |
| | ZH | 0.5320 | 0.5209 (`-0.0111`) | 0.5321 | 0.5313 | 0.5269 | 0.5219 | **0.5389** | `-0.0104` / `+0.0048` | Pure Additive Signal |
| **R7: Raw `67D` $\to$ `Algebraic S20`** | EN | 0.6457 | **0.6460** (`-res`) | — | 0.6457 | — | **0.6460** | — | **`+0.0002 [0.0000, +0.0008]`** | **Exact Coordinate Compression Equivalent** (`47D` residual unneeded) |
| | ZH | 0.5320 | **0.5320** (`-res`) | — | 0.5320 | — | **0.5320** | — | **`+0.0000 [0.0000, +0.0000]`** | **Exact Coordinate Compression Equivalent** |

### Four Structural Laws Revealed by Continuous Replacement
1. **`F1` (`LexFine`, 5 empirical features) is strictly obsolete (`R3`)**: Removing all 5 lexical fine-grained features inside $P$ changes EN `R@20` by `+0.0005` (`0.6462`, micro CI `[-0.0023, +0.0016]`) and ZH `R@20` by `0.0000` (`0.5320`). Continuously substituting `RankNorm` raises accuracy monotonically along $\tau \in [0, 1]$ on both EN (`0.6470`, `nDCG 0.5141 > P 0.5119`, `MRR 0.5526 > 0.5508`) and ZH (`0.5338`, `uCI +0.0013 [0.0000, +0.0035]`).
2. **`25-slot` $k$-sensitive sorting is mostly redundant with lightweight reranking (`R2`)**: Dropping the iterative 25-slot greedy curve loop to a single mean curve $C_{\text{mean}}$ (`1 sort`) cuts sort latency **22.3x on EN (`0.064 ms` vs `1.427 ms` P50)** and **21.0x on ZH (`0.016 ms` vs `0.336 ms` P50)** — already beating full $P$ on ZH (`0.5328` vs `0.5320`) and losing only `-0.64 pp` on EN before `Simp1`/`Simp4` recover it twice over.
3. **`F0` coarse BM25+vector retrieval (`R4`) is irreplaceable, while partial `TIDF` improves ZH coarse retrieval**: Dropping `F0` collapses recall (`-5.08 pp` EN, `-5.55 pp` ZH). Full replacement by unweighted `TIDF` loses `-4.51 pp` EN / `-2.67 pp` ZH, yet a conservative blend (`tau = 0.25..0.50`) jumps **ZH `R@20` to `0.5442` (`+1.22 pp`)**.
4. **Everything outside the 20D SVD subspace `S20` (`R7`) carries zero information**: Deleting the orthogonal 47D residual yields identical or marginally better scores (`+0.0002` EN, `0.0000` ZH).

---

## 3. Simplified Production Architectures (`Simp1..Simp4`) & Budget Packing

Combining replacement and deletion yields architectures that **both delete legacy mechanisms inside $P$ AND beat full $P$** with zero $K$-expansion, zero backprojection, and zero Fisher matrices:

| Simplified Architecture (What It Deletes / Replaces) | EN R@5 | EN R@20 | EN nDCG@20 | EN Micro ΔR@20 [95% CI] | ZH R@20 (rep.) | ZH Micro ΔR@20 [95% CI] | Sort P50 (ms, EN / ZH) |
|---|---:|---:|---:|---|---:|---|---|
| `P` (full legacy `25-slot`, `14` components) | 0.4723 | 0.6457 | 0.5119 | `+0.0000` (anchor) | 0.5320 | `+0.0000` (anchor) | `1.427` / `0.336` |
| `Simp1_StaticCurve_OB` (delete 25-slot loop, `1 sort` + `OB`) | **0.4837** | **0.6497** | 0.5276 | `+0.0081 [+0.0034, +0.0124]` | 0.5380 | `+0.0045 [-0.0041, +0.0131]` | `0.151` / `0.062` |
| `Simp2_RepContext_Offset_AddBidir` (delete `F3+F4`, sub `Offset` + `Bidir`) | 0.4758 | 0.6471 | 0.5261 | `+0.0068 [+0.0012, +0.0123]` | 0.5355 | `+0.0005 [-0.0111, +0.0118]` | `25-slot` |
| **`Simp3_DropAll12Rerank_UseOBR`** (**keep ONLY `F0+recencyInt`, delete ALL `12` rerank features `F1..F4`**, use `{O,B,R}`) | 0.4759 | **0.6476** | **0.5313** | **`+0.0152 [+0.0080, +0.0217]`** | **0.5415** | `+0.0089 [-0.0035, +0.0210]` | `25-slot` |
| **`Simp4_StaticCurve_OBLR_a025`** (delete 25-slot loop, `1 sort` + `OBLR a=0.25`) | **0.4819** | **0.6503** | **0.5276** | **`+0.0112 [+0.0066, +0.0159]`** | **0.5390** | `+0.0065 [-0.0008, +0.0150]` | **`0.102`** / **`0.039`** (**14x faster**) |

### Length-Aware Budget Selection on Top of `Simp4` (`1 sort`, `0.102 ms` EN / `0.039 ms` ZH)

| Policy | EN `4k` Macro | EN `4k` Micro CI vs `P_static` | EN `16k` Macro (AnyHit) | EN `16k` Micro CI vs `P_static` | ZH `4k` Macro (rep.) | ZH `16k` Macro (AnyHit) | ZH `16k` Micro CI vs `P_static` |
|---|---:|---|---:|---|---:|---:|---|
| `P_static` | 0.5924 | `+0.0000` (ref `0.5243`) | 0.6916 (0.8198) | `+0.0000` (ref `0.6574`) | 0.5655 | 0.6539 (0.7378) | `+0.0000` (ref `0.6536`) |
| `Simp4_static` | 0.5938 | `+0.0128 [+0.0071, +0.0185]` | 0.7013 (0.8264) | `+0.0109 [+0.0065, +0.0155]` | **0.5665** | 0.6581 (0.7440) | `+0.0060 [+0.0005, +0.0129]` |
| `Simp4_len_p050` | 0.6375 | `+0.0338 [+0.0271, +0.0406]` | 0.7435 (0.8784) | `+0.0374 [+0.0304, +0.0437]` | 0.5602 | **0.6688** (**0.7533**) | **`+0.0162 [+0.0086, +0.0247]`** |
| `Simp4_len_p075` | 0.6473 | **`+0.0389 [+0.0316, +0.0465]`** | 0.7663 (0.9054) | `+0.0476 [+0.0402, +0.0550]` | 0.5535 | 0.6671 (0.7533) | `+0.0149 [+0.0068, +0.0236]` |
| `Simp4_len_p100` | **0.6519** | `+0.0377 [+0.0299, +0.0463]` | **0.7772** (**0.9203**) | **`+0.0520 [+0.0439, +0.0599]`** | 0.5457 | 0.6663 (0.7533) | `+0.0143 [+0.0064, +0.0235]` |

---

## 4. Formal Verification & Unit Tests

- **Lean 4** (`evals/retrieval/prod-enhancement/ProdEnhancementInvariants.lean`): `11` universally quantified theorems (no `sorryAx`, 0 warnings), including Round 3 theorems `continuous_replace_zero_recovers_prod`, `continuous_replace_one_equals_full_swap`, and `replace_minus_add_isolates_old`.
- **Unit tests**: `evals/retrieval/prod-enhancement/test_replacement_ablation.py` verifies exact 14-component $\to$ 5-group reconstruction ($\le 4.44\times 10^{-16}$) and exact single-sort equivalence vs 25-slot constant-curve replay (`9/9` unit tests in `prod-enhancement` and `79/79` in `ranking-study`).
