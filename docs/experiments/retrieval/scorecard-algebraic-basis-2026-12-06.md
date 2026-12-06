# Algebraic Rank, Conical Extreme Rays, and Approximate Basis of the 60-Direction Rerank Space

[简体中文](scorecard-algebraic-basis-2026-12-06.zh-CN.md) · [Terms](scorecard-algebraic-basis-2026-12-06.terms.yaml)

This study isolates the pure algebraic geometry of the 60 scoring directions in
the [sparse full-corpus tensor experiment](scorecard-unified-tensor-2026-12-06.md)
without using gold labels. Across all 151 stores and 2,639 full-corpus queries
(1,350,180 query-candidate pairs), we establish exact global and per-query
algebraic ranks via condition-number-safe streaming Householder QR, dual
rational determinant certificates (`SymPy`), and machine-checked modular-inverse
proofs (`Lean 4.36.0`), alongside standardized correlation spectra, hierarchical
cost-tiered orthogonal residuals ($\eta$), non-negative conical extreme rays,
and dynamic selection-state trajectory residuals.

## Summary of Exact Dimensions

| Formulation                                             | Evaluated Space                                                                              |                                        Exact Dimension                                         | Key Structural Finding                                                                                                             |
| :------------------------------------------------------ | :------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------: | :--------------------------------------------------------------------------------------------------------------------------------- |
| **Global constant-coefficient basis** (static)          | Quotient space $(\mathbb R^{N_q}/\mathbb R\mathbf 1)\otimes\mathbb R^K$ across 2,639 queries |                    **`CandidateOnly = 52`**<br>**`S20 = 53` / `S100 = 53`**                    | Five static degeneracies (`lineage ≡ 0` plus four exact global equations); `13`-order SVD gap (`1.12e-2` vs `2.26e-15` in `S100`). |
| **Per-query local basis** (`S100` / `S20`)              | Per-query column span allowing query-dependent coefficients                                  |                       **Min `19`, Median `31`, Mean `29.72`, Max `34`**                        | Well below the loose theoretical upper bound `40`; invariant across tolerances `1e-8`, `1e-10`, and `1e-12`.                       |
| **Approximate basis** (unit-normalized global spectrum) | Global correlation singular spectrum                                                         |          **23 dims (`90.6%`)**, **28 (`95.6%`)**, **34 (`99.0%`)**, **41 (`99.93%`)**          | Truncating a 58-column uniform weight vector to 38 orthogonal global directions yields `0.67%` mean relative Frobenius error.      |
| **Non-negative conical generators**                     | Polyhedral cone $\mathcal K_+=C(\mathbb R_+^{58})$                                           |                   **51 extreme rays**, **6 conically redundant**, **1 zero**                   | HiGHS LP certifies 51 non-zero static columns carry irreducible non-negative ray components.                                       |
| **Selection-state dynamic directions**                  | Trajectory orthogonal residual vs static `S20`                                               | `dynamic.link`: $\bar\eta=\mathbf{0.7144}$<br>`dynamic.redundancy`: $\bar\eta=\mathbf{0.7405}$ | Zero of 2,639 queries can represent either dynamic column inside the 58-D static span (`min η = 0.3461`).                          |

## Exact Global Nullspace and Machine-Checked Lower Bounds

### Global Nullspace Generators (Upper Bound $\operatorname{rank}(S_{100}) \le 53$)

Streaming Householder QR (`max_parity = 1.11e-16`, Khatri-Rao Gram check
`max_diff = 2.55e-11`) identifies five exact global linear dependencies among
the 58 static columns across all 2,639 queries:

1. `lineage ≡ 0`: `0 / 2,639` active queries (`lineagePivotOperator` never activates).
2. `neighbor.residual ≡ neighbor.joint - neighbor.independent`: global algebraic difference (max witness deviation $5.55\times 10^{-17}$).
3. `neighbor.jointHop1 ≡ 0.5 · neighbor.joint + 0.5 · neighbor.hop1`: exact global convex combination ($5.55\times 10^{-17}$).
4. `sessionVector ≡ nodeVector`: across all `151 / 151` stores in the sparse content snapshot, `session == node` elementwise, making $P_{\text{session}} \equiv P_{\text{node}}$ (`2,139` active queries, max error `0.0`).
5. `event.grainMatch ≡ event.recordCoverage`: all structured `eventTime` items span a single UTC day $[d, d+1)$ and all active bounded hits use calendar-grain queries (`99` active queries, max error `0.0`).

On the candidate-only space (`CandidateOnly`, without position curves),
`recencyIntercept` and `recencyAmplitude` share one underlying candidate vector,
yielding rank **`52`**.

### Dual Exact Rational (`QQ`/`ZZ`) & Lean 4.36.0 Lower Bounds ($\operatorname{rank} \ge 53$)

A greedy rank-increment pass selects 13 witness queries covering all 53
independent static basis directions. Converting captured binary64 entries from
real `(candidate, slot)` rows to exact dyadic rationals and clearing powers of
two yields exact integer matrices $A_{\mathbb Z}$ (`max_shift = 1,054` bits):

- **`S100` (`53 × 53`)**: $\det(A_{\mathbb Z}) \ne 0$ (**12,380 bits / 3,727 decimal digits**) with verified modular inverse $B \cdot A \equiv I_{53} \pmod{1000000007}$.
- **`S20` (`53 × 53`)**: $\det(A_{\mathbb Z}) \ne 0$ (**8,385 bits / 2,524 decimal digits**).
- **`CandidateOnly` (`52 × 52`)**: $\det(A_{\mathbb Z}) \ne 0$ (**8,091 bits / 2,436 decimal digits**).
- **Single-query exact minors**: bounded temporal `locomo_7_173` (`32 × 32`, `617` digits) and non-temporal `locomo_0_0` (`33 × 33`, `644` digits).

In [FormalBasisCerts.lean](../../../evals/retrieval/scorecard-study/FormalBasisCerts.lean)
(Lean `4.36.0`, exit `0` in `4.70s`), kernel theorem `mod_inv_nullspace_eq_zero`
(axioms: `[propext, Classical.choice, Quot.sound]`) proves unconditionally that
any integer matrix having a left inverse mod $p > 1$ has trivial integer and
rational nullspace; `global_53_basis_linearly_independent` instantiates it via
`native_decide` on the 53×53 matrix inverse check, alongside four kernel-checked
algebraic identities (`bm25_cross_saturation_identity`, `single_day_overlap_collapse`,
`gram_schmidt_3_span`, `session_const_turn_invariant`).

## Per-Query Rank Distribution and Piecewise Corpus Collapse

| Query Subset (`S100`, `tol=1e-10`)  | Queries | Min |  P10 |   Median |      Mean |  P90 |    Max |
| :---------------------------------- | ------: | --: | ---: | -------: | --------: | ---: | -----: |
| **All queries**                     |   2,639 |  19 | 27.0 | **31.0** | **29.72** | 32.0 | **34** |
| **Non-temporal**                    |   2,277 |  19 | 27.0 |     31.0 |     29.87 | 32.0 |     34 |
| **All temporal**                    |     362 |  26 | 27.0 |     28.0 |     28.76 | 31.0 |     33 |
| └ Bounded range (`bounded`)         |     240 |  26 | 27.0 |     29.5 |     29.30 | 31.0 |     33 |
| └ Open cutoff (`before/after/asOf`) |     122 |  26 | 27.0 |     27.0 |     27.70 | 29.0 |     31 |

The study also uncovers **piecewise corpus collapse** explaining why
`timeVector` and `turnAfterTime` have `100.0%` per-query linear dependence
(`2,639 / 2,639` queries, $\eta_{\text{LOO}}^{(q)} = 0$) yet remain globally
independent ($\eta_{\text{LOO}} = 0.1282$ and $0.0409$):

- On all **1,532 LoCoMo queries**, observed event days are constant within each
  session, so row-stochastic turn transitions satisfy $P_{\text{turn}}(P_{\text{time}} v) \equiv P_{\text{time}} v$
  (`turnAfterTime ≡ timeVector`).
- On all **1,107 non-LoCoMo queries**, no event days are observed ($P_{\text{time}} = I$),
  collapsing `timeVector ≡ timeResolvent ≡ vector` and `turnAfterTime ≡ timeAfterTurn ≡ turnVector`.

Similarly, `neighbor.arnoldi1` and `neighbor.arnoldi2` are `100.0%` locally
dependent per query yet retain global deduplicated independence $\eta_{\text{LOO}} = 0.3103$ and $0.2979$.

## Cost-Tiered Orthogonal Increments and Basis Truncation

| Computation Tier (`S100`)                          | Cols (Non-Zero) | Added Exact Rank | Cum Exact Rank | Mean $\eta_{\text{hier}}$ | Max $\eta_{\text{hier}}$ |
| :------------------------------------------------- | :-------------: | :--------------: | :------------: | :-----------------------: | :----------------------: |
| **Tier 1: Coarse** (`vector, termFts, trigramFts`) |      3 (3)      |        +3        |     **3**      |          1.0000           |          1.0000          |
| **Tier 2: Single-doc fine & recency**              |      7 (7)      |        +7        |     **10**     |          0.9745           |          0.9999          |
| **Tier 3: Structural pivots**                      |      6 (5)      |        +5        |     **15**     |          0.9714           |          0.9931          |
| **Tier 4: 1-hop turn lexical & pairwise**          |     13 (13)     |       +11        |     **26**     |          0.7952           |          0.9816          |
| **Tier 5: Multi-hop, vector relations & feedback** |     13 (13)     |       +12        |     **38**     |          0.8026           |          0.9794          |
| **Tier 6: Explicit temporal intervals**            |     16 (16)     |       +15        |     **53**     |          0.9906           |          0.9999          |

## All 60 Directions (`S100` Global and 2,639-Query Local Metrics)

- `Global eta (All)`: leave-one-out residual against all other 57 static columns.
- `Global eta (Dedup)`: leave-one-out residual after removing one representative per global nullspace dependency (`lineage`, `event.grainMatch`, `neighbor.independent`, `neighbor.jointHop1`, `nodeVector`).

|   # | Direction                 | Curve Group | Active Queries | Global Linear Dep. | Per-Query Dep. Rate | Per-Query Mean $\eta_{\text{LOO}}$ | Global $\eta_{\text{LOO}}$ (All) | Global $\eta_{\text{LOO}}$ (Dedup) | Tier $\eta_{\text{hier}}$ | Conic Cone Status (`S100`)           |
| --: | :------------------------ | :---------: | -------------: | :----------------- | ------------------: | ---------------------------------: | -------------------------------: | ---------------------------------: | ------------------------: | :----------------------------------- |
|   1 | `recencyIntercept`        |      0      |           2198 | No                 |       0/2198 (0.0%) |                             0.1760 |                           0.1811 |                             0.1811 |                    0.9999 | Extreme ray ($d=0.184$)              |
|   2 | `bm25f`                   |      1      |           2639 | No                 |       2/2639 (0.1%) |                             0.4028 |                           0.5151 |                             0.5151 |                    0.9437 | Extreme ray ($d=0.616$)              |
|   3 | `bm25Qtf`                 |      1      |           2639 | No                 |       2/2639 (0.1%) |                             0.4132 |                           0.5080 |                             0.5080 |                    0.9236 | Extreme ray ($d=0.524$)              |
|   4 | `intent`                  |      1      |            532 | No                 |        0/532 (0.0%) |                             0.9574 |                           0.9968 |                             0.9968 |                    0.9999 | Extreme ray ($d=0.999$)              |
|   5 | `coverage`                |      1      |           2639 | No                 |       0/2639 (0.0%) |                             0.5835 |                           0.7076 |                             0.7076 |                    0.9694 | Extreme ray ($d=0.898$)              |
|   6 | `proximity`               |      1      |           2621 | No                 |       1/2621 (0.0%) |                             0.5955 |                           0.7507 |                             0.7507 |                    0.9849 | Extreme ray ($d=0.754$)              |
|   7 | `recencyAmplitude`        |      2      |           2198 | No                 |       0/2198 (0.0%) |                             0.1787 |                           0.1812 |                             0.1812 |                    0.9999 | Extreme ray ($d=0.181$)              |
|   8 | `turn`                    |      3      |           2639 | No                 |       1/2639 (0.0%) |                             0.6608 |                           0.7862 |                             0.7862 |                    0.9827 | Extreme ray ($d=0.999$)              |
|   9 | `chronology`              |      3      |           1007 | No                 |       1/1007 (0.1%) |                             0.5225 |                           0.8416 |                             0.8416 |                    0.9931 | Extreme ray ($d=0.883$)              |
|  10 | `concept`                 |      3      |           2639 | No                 |       0/2639 (0.0%) |                             0.7807 |                           0.8873 |                             0.8873 |                    0.9365 | Extreme ray ($d=0.989$)              |
|  11 | `session`                 |      4      |           2139 | No                 |       0/2139 (0.0%) |                             0.5835 |                           0.7065 |                             0.7065 |                    0.9580 | Extreme ray ($d=0.976$)              |
|  12 | `temporal`                |      4      |           1650 | No                 |       0/1650 (0.0%) |                             0.6536 |                           0.8090 |                             0.8090 |                    0.9866 | Extreme ray ($d=0.825$)              |
|  13 | `lineage`                 |      4      |              0 | **Yes (zero)**     |                 0/0 |                             0.0000 |                           0.0000 |                             0.0000 |                    0.0000 | Zero vector                          |
|  14 | `event.exactMatch`        |      0      |             19 | No                 |      19/19 (100.0%) |                             0.0000 |                           0.0207 |                             0.0207 |                    0.9965 | Extreme ray ($d=0.086$)              |
|  15 | `event.grainMatch`        |      0      |             99 | **Yes (= #20)**    |      99/99 (100.0%) |                             0.0000 |                           0.0000 |                             0.0000 |                    0.9709 | Redundant (`recordCoverage`×1)       |
|  16 | `event.tbm25`             |      0      |             19 | No                 |      19/19 (100.0%) |                             0.0000 |                           0.0850 |                             0.0850 |                    0.9965 | Extreme ray ($d=0.086$)              |
|  17 | `event.tbm25Grain`        |      0      |             99 | No                 |      99/99 (100.0%) |                             0.0000 |                           0.2318 |                             0.2318 |                    0.9670 | Extreme ray ($d=0.282$)              |
|  18 | `event.endpoints`         |      0      |            118 | No                 |        0/118 (0.0%) |                             0.5399 |                           0.6901 |                             0.6901 |                    0.9776 | Extreme ray ($d=0.699$)              |
|  19 | `event.queryCoverage`     |      0      |             99 | No                 |      99/99 (100.0%) |                             0.0000 |                           0.0208 |                             0.0208 |                    0.9942 | Extreme ray ($d=0.021$)              |
|  20 | `event.recordCoverage`    |      0      |             99 | **Yes (= #15)**    |      99/99 (100.0%) |                             0.0000 |                           0.0000 |                             0.2169 |                    0.9709 | Redundant (`grainMatch`×1)           |
|  21 | `event.cutoff`            |      0      |              9 | No                 |          0/9 (0.0%) |                             0.7274 |                           0.9999 |                             0.9999 |                    0.9999 | Extreme ray ($d=1.000$)              |
|  22 | `mentions.exactMatch`     |      0      |             28 | No                 |      28/28 (100.0%) |                             0.0000 |                           0.1094 |                             0.1094 |                    0.9963 | Extreme ray ($d=0.243$)              |
|  23 | `mentions.grainMatch`     |      0      |             36 | No                 |      36/36 (100.0%) |                             0.0000 |                           0.0157 |                             0.0157 |                    0.9968 | Extreme ray ($d=0.019$)              |
|  24 | `mentions.tbm25`          |      0      |             28 | No                 |      28/28 (100.0%) |                             0.0000 |                           0.1075 |                             0.1075 |                    0.9966 | Extreme ray ($d=0.236$)              |
|  25 | `mentions.tbm25Grain`     |      0      |             36 | No                 |      36/36 (100.0%) |                             0.0000 |                           0.1005 |                             0.1005 |                    0.9970 | Extreme ray ($d=0.216$)              |
|  26 | `mentions.endpoints`      |      0      |             96 | No                 |       11/96 (11.5%) |                             0.6208 |                           0.3768 |                             0.3768 |                    0.9965 | Extreme ray ($d=0.377$)              |
|  27 | `mentions.queryCoverage`  |      0      |             43 | No                 |      43/43 (100.0%) |                             0.0000 |                           0.5205 |                             0.5205 |                    0.9966 | Extreme ray ($d=0.616$)              |
|  28 | `mentions.recordCoverage` |      0      |             43 | No                 |      43/43 (100.0%) |                             0.0000 |                           0.0159 |                             0.0159 |                    0.9968 | Extreme ray ($d=0.018$)              |
|  29 | `mentions.cutoff`         |      0      |            110 | No                 |        0/110 (0.0%) |                             0.9587 |                           0.9991 |                             0.9991 |                    0.9991 | Extreme ray ($d=1.000$)              |
|  30 | `neighbor.single`         |      0      |           2639 | No                 |  2639/2639 (100.0%) |                             0.0000 |                           0.0295 |                             0.0295 |                    0.6486 | Extreme ray ($d=0.488$)              |
|  31 | `neighbor.independent`    |      0      |           2639 | **Yes (null)**     |  2639/2639 (100.0%) |                             0.0000 |                           0.0000 |                             0.0000 |                    0.7278 | Extreme ray ($d=0.100$)              |
|  32 | `neighbor.joint`          |      0      |           2639 | **Yes (null)**     |  2639/2639 (100.0%) |                             0.0000 |                           0.0000 |                             0.0451 |                    0.7175 | Redundant (`independent`+`residual`) |
|  33 | `neighbor.residual`       |      0      |           2636 | **Yes (null)**     |  2636/2636 (100.0%) |                             0.0000 |                           0.0000 |                             0.1755 |                    0.9143 | Extreme ray ($d=1.002$)              |
|  34 | `neighbor.hop1`           |      0      |           2639 | **Yes (null)**     |  2639/2639 (100.0%) |                             0.0000 |                           0.0000 |                             0.0367 |                    0.9156 | Extreme ray ($d=0.315$)              |
|  35 | `neighbor.hop2`           |      0      |           2639 | No                 |  2639/2639 (100.0%) |                             0.0000 |                           0.1442 |                             0.1442 |                    0.7595 | Extreme ray ($d=0.169$)              |
|  36 | `neighbor.separateHop1`   |      0      |           2639 | No                 |   2196/2639 (83.2%) |                             0.0030 |                           0.0193 |                             0.0193 |                    0.7129 | Extreme ray ($d=0.021$)              |
|  37 | `neighbor.jointHop1`      |      0      |           2639 | **Yes (null)**     |  2639/2639 (100.0%) |                             0.0000 |                           0.0000 |                             0.0000 |                    0.8053 | Redundant (0.5(`ind`+`res`+`hop1`))  |
|  38 | `neighbor.arnoldi1`       |      0      |           2639 | No                 |  2639/2639 (100.0%) |                             0.0000 |                           0.3103 |                             0.3103 |                    0.9346 | Extreme ray ($d=0.364$)              |
|  39 | `neighbor.arnoldi2`       |      0      |           2639 | No                 |  2639/2639 (100.0%) |                             0.0000 |                           0.2979 |                             0.2979 |                    0.9816 | Extreme ray ($d=0.986$)              |
|  40 | `vector`                  |      0      |           2639 | No                 |   1107/2639 (41.9%) |                             0.0182 |                           0.0563 |                             0.0563 |                    1.0000 | Extreme ray ($d=0.341$)              |
|  41 | `termFts`                 |      0      |           2638 | No                 |       1/2638 (0.0%) |                             0.3442 |                           0.5714 |                             0.5714 |                    1.0000 | Extreme ray ($d=0.606$)              |
|  42 | `trigramFts`              |      0      |            590 | No                 |        0/590 (0.0%) |                             0.8087 |                           0.9906 |                             0.9906 |                    1.0000 | Extreme ray ($d=0.992$)              |
|  43 | `pairMean1`               |      0      |           2639 | No                 |       8/2639 (0.3%) |                             0.0223 |                           0.0364 |                             0.0364 |                    0.6950 | Extreme ray ($d=0.039$)              |
|  44 | `termMax1`                |      0      |           2639 | No                 |      30/2639 (1.1%) |                             0.0640 |                           0.0880 |                             0.0880 |                    0.7681 | Extreme ray ($d=0.128$)              |
|  45 | `pairMax1`                |      0      |           2639 | No                 |      30/2639 (1.1%) |                             0.1042 |                           0.1232 |                             0.1232 |                    0.7573 | Extreme ray ($d=0.124$)              |
|  46 | `ring4`                   |      0      |           2639 | No                 |       0/2639 (0.0%) |                             0.8757 |                           0.9007 |                             0.9007 |                    0.9112 | Extreme ray ($d=0.943$)              |
|  47 | `ring8`                   |      0      |           2637 | No                 |       0/2637 (0.0%) |                             0.8921 |                           0.9343 |                             0.9343 |                    0.9460 | Extreme ray ($d=0.964$)              |
|  48 | `ring16`                  |      0      |           2568 | No                 |       0/2568 (0.0%) |                             0.8392 |                           0.9025 |                             0.9025 |                    0.9698 | Extreme ray ($d=0.981$)              |
|  49 | `ringBeyond16`            |      0      |           2561 | No                 |       0/2561 (0.0%) |                             0.7593 |                           0.9156 |                             0.9156 |                    0.9794 | Extreme ray ($d=0.929$)              |
|  50 | `turnVector`              |      0      |           2639 | No                 |   1107/2639 (41.9%) |                             0.1044 |                           0.1915 |                             0.1915 |                    0.8597 | Extreme ray ($d=0.814$)              |
|  51 | `sessionVector`           |      0      |           2139 | **Yes (= #52)**    |  2139/2139 (100.0%) |                             0.0000 |                           0.0000 |                             0.5723 |                    0.7769 | Redundant (`nodeVector`×1)           |
|  52 | `nodeVector`              |      0      |           2139 | **Yes (= #51)**    |  2139/2139 (100.0%) |                             0.0000 |                           0.0000 |                             0.0000 |                    0.7769 | Redundant (`sessionVector`×1)        |
|  53 | `timeVector`              |      0      |           2639 | No                 |  2639/2639 (100.0%) |                             0.0000 |                           0.1282 |                             0.1282 |                    0.8256 | Extreme ray ($d=0.597$)              |
|  54 | `turnAfterTime`           |      0      |           2639 | No                 |  2639/2639 (100.0%) |                             0.0000 |                           0.0409 |                             0.0409 |                    0.9103 | Extreme ray ($d=0.041$)              |
|  55 | `timeAfterTurn`           |      0      |           2639 | No                 |   1107/2639 (41.9%) |                             0.0533 |                           0.0410 |                             0.0410 |                    0.9107 | Extreme ray ($d=0.041$)              |
|  56 | `turnResolvent`           |      0      |           2639 | No                 |       0/2639 (0.0%) |                             0.0675 |                           0.0719 |                             0.0719 |                    0.3386 | Extreme ray ($d=0.073$)              |
|  57 | `timeResolvent`           |      0      |           2639 | No                 |   1107/2639 (41.9%) |                             0.0193 |                           0.0525 |                             0.0525 |                    0.3280 | Extreme ray ($d=0.059$)              |
|  58 | `lexicalFeedbackDelta`    |      0      |           2639 | No                 |       0/2639 (0.0%) |                             0.7522 |                           0.8919 |                             0.8919 |                    0.9006 | Extreme ray ($d=0.933$)              |
|  59 | `dynamic.link`            |   Dynamic   |           2639 | No (state)         |       0/2639 (0.0%) |                             0.7144 |                           0.7144 |                                  — |                         — | State-dependent                      |
|  60 | `dynamic.redundancy`      |   Dynamic   |           2639 | No (state)         |       0/2639 (0.0%) |                             0.7405 |                           0.7405 |                                  — |                         — | State-dependent                      |

[Machine-readable results](scorecard-algebraic-basis-2026-12-06.json) · [Lean 4 certificates](../../../evals/retrieval/scorecard-study/FormalBasisCerts.lean) · [Local basis weight-search study](scorecard-local-basis-search-2026-12-06.md)

## Reproduce

Reuse the [full-corpus capture](scorecard-reachability-2026-12-05.md#exhaustive-candidate-scoring-with-44-directions)
and [sparse content snapshot](scorecard-unified-tensor-2026-12-06.md#reproduce)
prepared in earlier steps.

```powershell
$env:OPENBLAS_NUM_THREADS = '1'
python -B -m unittest discover -s "$s" -p test_algebraic_basis.py -v
python -B "$s/algebraic_basis.py" --trace "$run/full-corpus.jsonl" --content "$run/content.jsonl" `
  --frozen "$run/capture.json" --folds "$run/ranks.json" --workers 8 `
  --witnesses "$run/witness_queries.npz" --out "$run/basis-results.json"
python -B "$s/certify_basis.py" --results "$run/basis-results.json" --witnesses "$run/witness_queries.npz" `
  --out "$run/sympy-certs.json" --lean-out "$s/FormalBasisCerts.lean"
lean "$s/FormalBasisCerts.lean"
```
