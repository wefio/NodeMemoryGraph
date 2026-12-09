# Semantic and graph support in query-region backprojection

[简体中文](qkv-query-support-2026-12-07.zh-CN.md) · [Terms](qkv-query-support-2026-12-07.terms.yaml)

The [query-region study](qkv-query-region-2026-12-07.md) used semantic and
relational responses in the forward span. Its readout measured only lexical
and bounded temporal requirements. This control restores comparable proxies
separately and jointly. The same 67-coordinate input, one observation,
16 roots, candidate set and labels fix the comparison. No embeddings are
computed or fetched.

## Support regions

The frozen coarse vector lane is a calibrated score with an additional
lexical-hit-dependent scale in the capture. It records a scalar per candidate.
For semantic support use its within-query midrank percentile
$p_i=(\operatorname{rank}(s_i)-1/2)/N$, with ascending ranks. The region
length is $p_i$ against a unit requirement. Thus raw semantic coverage
reproduces the frozen lane's order. The capture lacks an embedding-availability
mask, so the statistic operates on recorded scores. If the lane is constant,
the query supplies neither support region. This one-dimensional proxy has no
embedding-space geometry.

For a relation $r$ and semantic percentile band $g$, distribute mass
$a_{jg}=p_j\mathbf1[j\in g]/\sum_j p_j$ across all addresses in four
equal percentile bands. Let $A^{(r)}$ be the existing adjacency support
for turn, session or time, with diagonal removed and retained edges set to
one. Demand is $Q_g=\sum_j a_{jg}$ and candidate region length is

$$
M_{irg}=\sum_j A^{(r)}_{ij} a_{jg}.
$$

Each relation receives equal measure. Self-links and isolated fallbacks
supply no structural support. Relation types are one family because the
ablation tests whether query-addressed graph evidence restores information.
The graph region measures access to semantically supported anchors. It
applies no inferred query intent or user-requested relation. For raw
coverage, summing $M_{irg}$ over the bands collapses to total reached anchor
mass. The split matters after projection and saturation. The implementation
uses sparse contractions and does not generate a candidate-pair matrix.

The old and expanded arms apply the existing masked backprojection to these
same targets. Each region's coverage is normalized by its demand then averaged
over the active families. The weighting is the same equal-family rule as the
original readout. Candidate order uses the evidence-independent ID tie rule.
Labels enter after scoring, and character budgets use the same UTF-16 packing.

## Results

Macro percentages on 2,639 English questions and 628 repeated Chinese
questions. Character columns show recall and the signed evidence changes
are relative to A+B inheritance. The complete table includes R@10, Any,
All and all individual ablations. [Machine-readable results](qkv-query-support-results-2026-12-07.json)

### English

| Arm | R@5 | R@20 | R@50 | 4,096 | 16,000 | Labels +/− |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `production` | 47.228 | 64.574 | 75.232 | 59.237 | 69.165 | +432/−301 |
| `inherit` | 41.361 | 61.527 | 72.107 | 55.114 | 66.789 | +0/−0 |
| `raw/original` | 36.114 | 52.011 | 62.332 | 47.114 | 55.371 | +203/−832 |
| `raw/semantic` | 41.408 | 59.895 | 72.053 | 56.241 | 67.794 | +528/−717 |
| `raw/plusSemantic` | 41.779 | 60.682 | 72.402 | 53.884 | 66.981 | +401/−500 |
| `raw/plusBoth` | 41.563 | 60.521 | 72.392 | 54.015 | 66.948 | +395/−501 |
| `old/original` | 36.512 | 52.961 | 63.436 | 48.536 | 59.165 | +197/−767 |
| `old/plusSemantic` | 42.480 | 60.842 | 72.678 | 54.164 | 67.102 | +431/−506 |
| `old/plusStructure` | 36.756 | 53.314 | 63.557 | 48.752 | 59.364 | +195/−753 |
| `old/plusBoth` | 42.248 | 60.688 | 72.781 | 54.050 | 66.999 | +416/−506 |
| `expanded/original` | 36.128 | 51.867 | 62.567 | 47.305 | 57.158 | +198/−821 |
| `expanded/semantic` | 21.175 | 46.770 | 69.577 | 45.028 | 67.471 | +515/−1423 |
| `expanded/structure` | 11.736 | 24.056 | 38.209 | 23.242 | 42.205 | +199/−2492 |
| `expanded/plusSemantic` | 42.130 | 60.804 | 72.623 | 53.604 | 66.663 | +412/−514 |
| `expanded/plusStructure` | 36.105 | 51.859 | 62.675 | 47.831 | 57.602 | +197/−833 |
| `expanded/plusBoth` | 41.908 | 60.733 | 72.555 | 53.835 | 66.704 | +406/−506 |

### Repeated Chinese

| Arm | R@5 | R@20 | R@50 | 4,096 | 16,000 | Labels +/− |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `production` | 37.549 | 53.203 | 62.787 | 56.549 | 65.394 | +131/−61 |
| `inherit` | 26.582 | 47.218 | 57.869 | 47.956 | 63.744 | +0/−0 |
| `raw/original` | 22.541 | 34.659 | 44.070 | 34.725 | 52.028 | +30/−180 |
| `raw/semantic` | 32.741 | 47.508 | 56.549 | 50.255 | 62.177 | +131/−128 |
| `raw/plusSemantic` | 34.211 | 49.409 | 57.500 | 51.685 | 62.919 | +130/−105 |
| `raw/plusBoth` | 34.227 | 49.399 | 57.670 | 51.360 | 62.919 | +130/−105 |
| `old/original` | 24.569 | 36.496 | 45.582 | 37.864 | 53.266 | +29/−157 |
| `old/plusSemantic` | 33.822 | 49.425 | 58.088 | 51.613 | 62.507 | +123/−98 |
| `old/plusStructure` | 24.915 | 37.095 | 46.489 | 37.259 | 53.761 | +34/−155 |
| `old/plusBoth` | 33.740 | 49.425 | 58.176 | 51.525 | 62.754 | +123/−98 |
| `expanded/original` | 22.799 | 34.220 | 44.922 | 35.087 | 51.781 | +25/−180 |
| `expanded/semantic` | 23.384 | 47.080 | 56.296 | 48.110 | 62.342 | +129/−131 |
| `expanded/structure` | 3.336 | 12.451 | 30.732 | 20.151 | 47.490 | +32/−442 |
| `expanded/plusSemantic` | 33.266 | 49.404 | 57.494 | 50.524 | 62.507 | +132/−107 |
| `expanded/plusStructure` | 22.892 | 34.989 | 45.422 | 35.774 | 52.853 | +29/−175 |
| `expanded/plusBoth` | 33.008 | 49.487 | 57.500 | 50.535 | 62.672 | +133/−107 |

Adding semantic support to the expanded readout raised R@20 by 8.937
percentage points on English and 15.184 on Chinese. Adding graph support
alone changed it by −0.008 and +0.769 points. Adding both raised it by
8.866 and 15.267 points, gaining and losing 690 / 167 English labels and
246 / 65 Chinese labels against the same expanded lexical-and-time readout.
These paired changes show that omission of the recorded semantic lane
accounts for much of the earlier readout deficit.

With both support families, expansion changes R@20 by +0.045 points on
English and +0.062 on Chinese versus their old-space equivalents. The
unprojected, old and expanded versions are close. The recovered signal is
primarily the restored readout input. Within the English corpus split,
expanded coverage with both regions exceeds inheritance on LongMemEval
(98.235% versus 90.000%) and PersonaMem (37.945% versus 33.992%).
It trails inheritance on the other three. It exceeds inherited R@20 on
repeated Chinese and trails production on both cohorts. Character coverage
does not uniformly improve over inheritance.

Query-region assembly took 1.517 / 2.827 ms P50 / P95 in English and
0.968 / 1.197 ms in Chinese. The incremental projection took
0.092 / 0.175 and 0.037 / 0.055 ms respectively. The recorded projection
workspace medians were 932 / 353 kB, and median executed operator counts
remained 18 / 19. Full and incremental projection within the same retained
basis agreed within $2.79\times10^{-15}$ relative error in the checked
sample. Tests cover mass normalization, exact ties, candidate alignment,
isolated rows and exclusion of self-support.

## Reproduce

Use the [frozen inputs](inherited-qkv-expansion-2026-12-07.md#reproduce).

```powershell
$env:OPENBLAS_NUM_THREADS = '1'
$s = 'evals/retrieval/ranking-study'
python -B "$s/query_region_support_replay.py" --en-trace $trace --en-frozen $frozen --en-content $content --zh-trace $zh --out $out
python -B -m unittest discover -s $s
```
