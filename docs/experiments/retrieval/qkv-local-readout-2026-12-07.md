# Local readouts after a single QKV expansion

[简体中文](qkv-local-readout-2026-12-07.zh-CN.md) · [Terms](qkv-local-readout-2026-12-07.terms.yaml)

Can new responses correct an inherited score after illumination has finished?
The replay compares redistribution of the original signed weights, correction
from query-property residuals, and multi-direction evidence selection.

## Matched replay

Every expanded arm starts from the same 67 responses, runs one bidirectional
observation and uses the same 16 operator roots in four batches. Routing uses
mandatory probes, innovation feedback and symbolic difference pruning in the
exploitation slots. The expanded banks and the tie rule are shared. Branch IDF
reads the generated columns or their independently retained subset. The other
expanded arms use the bank retained by the existing orthogonality check.
The expansion budget counts operator roots. Wall-clock time is measured.
Production, plain tensor IDF, and simple pooling over positive surplus above
each channel's 90th percentile are frozen controls.

## Signed source budgets

The old observation is $w=A+\tfrac12B$. Each original coordinate $g$ owns
its signed coefficient $w_g$. A generated column belongs to each of the
original channels in its registered ancestry. A column with multiple parents
can receive a share from each, and each parent pays for that share from its
own budget. With $J_g$ denoting the parent and its eligible descendants,

$$c_j=\sum_{g:j\in J_g} w_g\frac{t_j}{\sum_{k\in J_g}t_k},\qquad
t_j=\log\frac{N+1}{1+\sum_i U_{ij}}.$$

$U$ uses the existing min–max normalization. Inactive groups retain their
coefficient on the parent with zero response. The score uses centered $U$.
The control with uniform shares changes only $t_j$. The distinct control
counts exactly equal normalized columns once per source. A repeat in a
different root can add ancestry without enlarging the budget of either
source. The independent control keeps the expansion's orthogonality-filtered
columns. Its representative can depend on execution order, so invariance to
arbitrary linear reparameterizations or different finer spans is outside the
claim. For example, a column $u_1+u_2$ can draw weight away from $u_1$ even
though all three lie in a two-dimensional space.

By interchanging the sums, $\sum_j c_j=\sum_g w_g$. Each source conserves its
signed mass before contributions from different signs can cancel at a child.
The only score-preserving control here is zero extension. Weight conservation
alone permits a new score and a new ranking. Splitting a coefficient across
identical responses preserves the score when the shares sum to the original
coefficient.

## Query residual and local covariance

For each property $d$, compute $P_d$ as the masked weighted mean of available
memories. Compare a uniform pool of the inherited Top-20 with an all-pool
linear weight $s_i-\min(s)+\operatorname{range}(s)/N$, using a uniform pool if
all scores tie. Standardize each available memory property around its
all-pool mean and standard deviation. Zero the centered value on missing
rows. Zero the requirement when the pool supplies no observations or when
the property is constant. For shared properties use the store-standardized
$Q,M$ inputs and $r=(Q-P)/\max(1,\|Q-P\|_2)$ after masking. Test all 16 shared
attributes and the time-center coordinate independently. The shared attributes
include length and frequency measures whose residual is a stylistic difference
as often as an unsatisfied need. The temporal center can describe different
events in the question and the memory. For query terms, both the target and
memory use binary presence, and $r_d=\mathrm{IDF}_q(d)(1-P_d)$ measures a
literal, observable deficit. Literal absence can still reflect paraphrase.

With $T$ denoting the standardized memory matrix, contract to $t=Tr$.
Let $F$ be the unit-column frame of retained new responses or its orthogonal
innovation basis $E$. The correction is

$$\delta=\operatorname{RMS}(s)\frac{FF^\top t}{\|F^\top F\|_2},\qquad s'=s+\delta.$$

This computes $F(F^\top T)r$ without materializing the covariance matrix.
The denominator is one for $E$ and bounds amplification by a nonorthogonal
frame. With an empty frame the correction is zero. The combination arm adds
the orthogonal term correction to independent branch IDF. Its correction
uses the inherited score's scale and pool so the two mechanisms remain paired.
Once the frame is available, the two projections cost $O(Nd)$ for $d$ new
columns. The raw normalization additionally forms a $d\times d$ Gram matrix
and computes its spectral norm. The orthogonal readout reuses the basis
already computed during expansion.

The local comparison measures each candidate against its opposite-side
Top-20 boundary anchor. The leverage is the innovation-space distance divided
by the old score gap plus the median nonzero adjacent gap, then normalized
by the maximum over candidates. One arm gates the orthogonal term correction
by this leverage. Gating can change the correction's span. Leverage describes
distinguishability. The sign still comes from the query residual. The method
uses two anchors and $O(N\dim E)$ work with no full candidate-pair matrix.

## Multi-direction selection

Keep four already observed directions chosen by the existing marginal-utility
rule. Correct them independently using the term residual. Convert each to
positive surplus above its competing cutoff, divided by its peak surplus.
Compare mean and maximum reduction with a set objective $U(F)$ that averages
the best achieved response on each direction. Greedy selection uses marginal
$U$. The elastic arm subtracts the marginal increase of $(c/C)^2$ from it.
Both total terms have range $[0,1]$, so unit penalty is a scale convention.
Equal ranges give no guarantee of equal typical marginals. Both greedy arms
fill remaining capacity in the same single-direction order after the marginal
stage. The remainder can still be selected even if its incremental penalized
gain is zero or negative. Their Top-K bundle order is shared. The elastic cost
applies only when a character capacity is present.
Each greedy step costs $O(NH)$ for $H$ observed directions, followed by one
linear pass through the fallback order.

## Invariants and limits

The [Lean checks](../../../evals/retrieval/ranking-study/LocalQkvReadoutInvariants.lean)
verify the two-share mass identity on a common denominator, the duplicate
split identity and the squared-budget marginal. The finite-source statement
follows by additivity. Tests cover signed ancestry, duplicate sensitivity,
missingness, a rank reversal, boundary anchors and hard character budgets.

Ranking, correction, root allocation and bundle selection run without
annotations. The signed 64-profile sweep separately grades fixed and expanded
banks. Adding frozen-space witnesses to the expanded menu gives a valid
empirical lower bound using a larger union of two menus. It says nothing about
continuous optima. Rank movement uses the first hit of each pool-present label.
Recall uses the existing per-corpus macro and label-level micro aggregation.
The character budget counts UTF-16 code units of whole statements. Chinese
is a repeated check on previously observed data.

## Measurements

The full English replay contains 2,639 queries. All table entries are percentages.
The [result file](qkv-local-readout-results-2026-12-07.json) has the remaining
pool and normalization arms, micro metrics, per-corpus counts and rank turnover.

| Arm | R@5 | R@10 | R@20 | R@50 | Any@20 | All@20 | 4,096 chars | 16,000 chars |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `production` | 47.228 | 57.097 | 64.574 | 75.232 | 79.974 | 59.045 | 59.237 | 69.165 |
| `simplePool` | 42.774 | 52.548 | 62.704 | 73.756 | 78.228 | 58.005 | 56.486 | 67.882 |
| `fixed67IDF` | 41.931 | 52.466 | 60.996 | 72.341 | 76.994 | 56.259 | 55.588 | 66.286 |
| `inherit` | 41.361 | 51.640 | 61.527 | 72.107 | 77.634 | 56.687 | 55.114 | 66.789 |
| `expandedIDF` | 42.999 | 52.617 | 61.026 | 72.520 | 77.539 | 56.423 | 56.902 | 67.079 |
| `oldMask` | 41.388 | 52.163 | 61.437 | 72.058 | 77.016 | 56.370 | 55.989 | 66.340 |
| `branch/raw` | 40.717 | 51.376 | 61.451 | 72.373 | 77.555 | 56.355 | 55.295 | 67.026 |
| `branch/distinct` | 40.693 | 51.359 | 61.421 | 72.304 | 77.555 | 56.302 | 55.319 | 66.999 |
| `branch/independent` | 40.785 | 51.370 | 61.434 | 72.370 | 77.582 | 56.302 | 55.249 | 67.056 |
| `branch/uniform` | 40.780 | 51.233 | 61.386 | 72.325 | 77.508 | 56.282 | 55.363 | 66.992 |
| `raw/properties/top20` | 30.838 | 38.684 | 45.487 | 56.823 | 63.375 | 40.197 | 51.953 | 68.144 |
| `innovation/properties/top20` | 34.702 | 44.948 | 54.721 | 66.398 | 71.987 | 48.934 | 53.776 | 65.190 |
| `raw/timeCenter/soft` | 41.467 | 51.740 | 61.536 | 72.147 | 77.647 | 56.700 | 55.157 | 66.887 |
| `raw/terms/soft` | 43.002 | 52.545 | 61.338 | 72.354 | 76.352 | 56.133 | 55.230 | 66.762 |
| `innovation/terms/top20` | 41.348 | 51.382 | 60.937 | 72.066 | 76.934 | 55.942 | 55.283 | 66.567 |
| `branch+residual` | 41.354 | 51.267 | 60.780 | 72.241 | 76.800 | 55.885 | 55.387 | 66.783 |
| `localBoundary` | 41.471 | 51.686 | 61.477 | 72.166 | 77.503 | 56.656 | 55.132 | 66.741 |
| `beam/mean` | 40.474 | 50.851 | 60.417 | 68.735 | 76.550 | 55.408 | 54.850 | 62.025 |
| `beam/max` | 40.525 | 50.933 | 59.889 | 68.735 | 76.437 | 54.889 | 53.941 | 61.566 |
| `beam/coverage` | 41.299 | 51.409 | 60.928 | 72.066 | 76.921 | 55.942 | 54.215 | 66.613 |
| `beam/elastic` | 41.299 | 51.409 | 60.928 | 72.066 | 76.921 | 55.942 | 56.002 | 66.589 |

The repeated Chinese check contains 628 queries.

| 实验臂 | R@5 | R@10 | R@20 | R@50 | Any@20 | All@20 | 4,096 字符 | 16,000 字符 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `production` | 37.549 | 45.871 | 53.203 | 62.787 | 64.875 | 45.879 | 56.549 | 65.394 |
| `simplePool` | 27.955 | 37.648 | 47.064 | 61.144 | 62.162 | 39.021 | 51.153 | 64.652 |
| `fixed67IDF` | 26.124 | 37.613 | 47.064 | 57.792 | 61.205 | 38.684 | 48.148 | 63.662 |
| `inherit` | 26.582 | 36.311 | 47.218 | 57.869 | 61.688 | 38.994 | 47.956 | 63.744 |
| `expandedIDF` | 28.615 | 38.510 | 46.371 | 56.386 | 60.231 | 38.694 | 49.957 | 63.992 |
| `oldMask` | 27.330 | 37.411 | 46.965 | 56.320 | 61.533 | 38.848 | 47.649 | 63.579 |
| `branch/raw` | 26.153 | 36.152 | 47.042 | 57.782 | 61.524 | 38.994 | 47.626 | 63.909 |
| `branch/distinct` | 26.148 | 36.152 | 47.042 | 57.864 | 61.524 | 38.994 | 47.626 | 63.909 |
| `branch/independent` | 26.318 | 36.229 | 47.207 | 57.864 | 61.524 | 39.304 | 47.708 | 63.992 |
| `branch/uniform` | 25.988 | 36.152 | 47.125 | 57.864 | 61.524 | 39.149 | 47.538 | 63.827 |
| `raw/properties/top20` | 12.078 | 18.339 | 25.875 | 38.496 | 38.839 | 16.337 | 40.755 | 59.701 |
| `innovation/properties/top20` | 19.424 | 27.910 | 35.524 | 49.397 | 49.513 | 26.109 | 41.258 | 57.226 |
| `raw/timeCenter/soft` | 26.582 | 36.311 | 47.218 | 57.869 | 61.688 | 38.994 | 47.956 | 63.744 |
| `raw/terms/soft` | 27.764 | 36.916 | 47.119 | 57.270 | 61.670 | 39.140 | 47.610 | 63.497 |
| `innovation/terms/top20` | 26.339 | 36.405 | 47.378 | 57.018 | 61.351 | 39.641 | 47.950 | 63.497 |
| `branch+residual` | 25.911 | 36.064 | 46.960 | 57.007 | 60.887 | 39.322 | 48.110 | 63.579 |
| `localBoundary` | 26.499 | 36.564 | 47.548 | 57.782 | 61.998 | 39.632 | 48.038 | 63.744 |
| `beam/mean` | 26.702 | 38.867 | 47.668 | 55.934 | 61.998 | 39.495 | 48.078 | 63.249 |
| `beam/max` | 27.652 | 39.125 | 48.014 | 55.934 | 62.316 | 39.504 | 47.748 | 63.249 |
| `beam/coverage` | 26.856 | 36.658 | 47.378 | 57.018 | 61.351 | 39.641 | 47.950 | 63.497 |
| `beam/elastic` | 26.856 | 36.658 | 47.378 | 57.018 | 61.351 | 39.641 | 48.033 | 63.497 |

### New information and ranking changes

- **Branch redistribution.** Maximum signed-mass error across all arms and
  queries was $3.6\times10^{-15}$. The English branch variants land within
  0.065 percentage points of one another at R@20. Independent-column IDF
  gained 34 labels and lost 39 versus inheritance. It increased 16,000-character
  coverage by 0.267 points on English and 0.248 on Chinese. The exact dedup
  control changed little in recall and cost 43.88 ms P50 in English with the
  current per-source equality implementation.
- **Shared properties.** In the English Top-20 pool arm, the median fraction
  of target energy in the innovation span was 48.61%, compared with 16.16%
  for terms. The corresponding correction-to-inherited norm ratios were
  1.346 and 0.141. The full-property correction recovered 152 labels and lost
  639. Geometric novelty and correction magnitude were both high despite low
  R@20. The metric scopes leave the effects of direction and amplitude coupled.
  The raw soft-pool variant reached 68.750% at 16,000 characters while its
  R@20 was 47.298%. Time center alone had little effect and produced no
  ranking change on the repeated Chinese replay.
- **Literal deficits and local leverage.** English orthogonal term correction
  gained 51 labels and lost 79. Gating near the old boundary reduced turnover
  to +29/−37 and brought R@20 back near inheritance. On Chinese the same gate
  gained six and lost two, with a 0.330-point R@20 increase over inheritance.
  English first-hit ranks moved up/down for 568/616 labels under the gate
  and 1,657/1,873 under the ungated orthogonal term correction. Combining
  branch IDF with the term correction reduced R@20 on both sets.
- **Joint selection.** The English quadratic marginal increased 4,096-character
  coverage from 54.215% to 56.002% versus the same beam objective without
  cost. Mean consumption was 4,083 UTF-16 units in both arms after rounding.
  At 16,000 characters it changed 66.613% to 66.589%. The Chinese paired
  short-budget difference was +0.083 points. Both bundle arms remain below
  simple pooling on short-budget recall on both sets. Max reduction performed
  better than inherited R@20 on Chinese and worse on English.

### Reachability and compute

English 64-profile best-per-query R@20 was 82.097% in the 67-coordinate
bank and 81.222% in the expanded bank. The latter found 107 new labels
and missed 65 found by the fixed menu. Keeping both menus' witnesses gives
83.182% and 5,023 reachable labels, versus 4,916 for the fixed menu.
The Chinese figures were 66.921%, 67.086% and 67.866%, with three labels
added to the sampled union. The English expanded empirical witness score
is 21.655 points above inherited R@20. This gap includes search and readout
effects. The standalone equal-count sampler and its larger nested witness
union have different budgets.

| Stage | English P50/P95 ms | Chinese P50/P95 ms |
| --- | ---: | ---: |
| Address and context setup | 3.239 / 4.476 | 1.781 / 2.155 |
| Single observation | 7.948 / 10.418 | 3.777 / 4.493 |
| Expansion including generation and innovation check | 6.954 / 9.004 | 4.462 / 5.452 |
| Residual setup | 0.388 / 0.478 | 0.388 / 0.605 |
| Orthogonal Top-20-pooled term readout | 0.087 / 0.134 | 0.078 / 0.146 |
| Nonorthogonal Top-20-pooled term readout | 0.189 / 0.284 | 0.139 / 0.216 |
| Sort corrected single direction | 0.030 / 0.044 | 0.007 / 0.009 |
| Four-beam local readout | 0.486 / 0.714 | 0.333 / 0.534 |
| Static 4,096-character selection | 0.020 / 0.035 | 0.018 / 0.027 |
| Elastic 4,096-character selection | 0.164 / 0.225 | 0.094 / 0.124 |

Each query generated 65 columns under the measured schedule. The median
innovation count was 37 English and 30 Chinese. The English median array
storage of retained responses plus innovation basis was 649,792 bytes.
Timings are stage measurements of a paired offline process. Corpus loading,
metric calculation and labeled search are outside these stage timings.
The stage percentiles are reported separately. The strongest reproducible
finding is that more reachable evidence coexists with weak actual correction.
The experiment leaves open whether a different query-property target or
magnitude rule can capture that headroom.

## Reproduce

The [query-region study](qkv-query-region-2026-12-07.md) uses the same
expansion to compare projected query coverage with the earlier readout.

Use the [inheritance study inputs](inherited-qkv-expansion-2026-12-07.md#reproduce).

```powershell
$env:OPENBLAS_NUM_THREADS = '1'
$s = 'evals/retrieval/ranking-study'
python -B "$s/local_qkv_readout_replay.py" --en-trace $trace --en-frozen $frozen --en-content $content --zh-trace $zh --out $out
python -B -m unittest discover -s $s
lean "$s/LocalQkvReadoutInvariants.lean"
```
