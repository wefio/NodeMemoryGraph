# Query-region backprojection after adaptive QKV expansion

[简体中文](qkv-query-region-2026-12-07.zh-CN.md) · [Terms](qkv-query-region-2026-12-07.terms.yaml)

This replay asks whether responses discovered by K can improve retrieval when
evidence is graded by overlap with the query's requirements. It shares the
frozen candidate pool, 67 inputs, one bidirectional observation and 16-root
expansion of the [local readout study](qkv-local-readout-2026-12-07.md).
Evaluation retains all eligible candidates. Annotations grade rankings and
enumerate offline witnesses after scoring and budget selection.

## Projection and masks

For a property matrix $M$ with observability mask $D$, let $\mu_d$ be the
mean over observed rows. Set $C=D\odot(M-\mu)$. This is an ordinary Euclidean
fit of a mean-imputed target, followed by a separate observation mask in the
readout. A missing target supplies zero centered input and may shape the fit.
Its estimated value supplies zero area in the readout. Weighted least squares
on just the observed rows would use a different inner product in each mask and
would require another orthogonalization.

Let $U$ be the orthonormal basis already created from centered, normalized
old responses. Let $E$ be the orthonormal innovation basis returned by K.
The reconstructed targets are

$$\widehat M_X=\mu+U(U^\top C),\qquad
\widehat M_{XY}=\widehat M_X+E(E^\top C).$$

If $U^\top E=0$, then $[U,E]$ is an orthonormal basis of the retained joint
subspace. Its projector is the sum of the two projectors. In exact arithmetic
this equals $\mu+[X,Y][X,Y]^+ C$ whenever the centered response banks span
that same subspace. A change of basis preserves the projection under this
condition. Numerically, rank thresholds and poorly conditioned columns can
change the selected space or its computed orientation. Every 50th query
compares incremental projection against both a fresh SVD of $[U,E]$ and a
fresh SVD of the normalized raw joint bank. The first is the same-subspace
invariant. The second measures numerical sensitivity. Fit residuals use only
observed entries, with the property scale set by the centered input norm.

For the local arm, keep the old candidate response along selected $B$, and
retain the accepted columns from the eight most $B$-aligned already executed
roots. Rank the roots by the existing source/relationship routing rule.
Project their centered responses out of the **full** old basis before forming
the local innovation basis. This keeps local novelty relative to all observed
old directions. The readouts report that single old ray and its local extension
separately. This control spends the same expansion budget and uses no second
observation. The local retained columns are selected from the executed bank.

Projection costs $O(Nrd)$ for $r$ basis vectors and $d$ query-side coordinates.
It requires thin factors and an $N\times d$ target. The local basis adds an
SVD of its narrow residual bank. The replay never constructs an $N\times N$
projection matrix.

## Defined region measures

- **Terms.** One binary coordinate per known query term, weighted by normalized
  query IDF. An additional coordinate holds distinct non-query term IDF mass
  relative to the total query IDF mass, with zero demand in that coordinate.
  This excess uses a single aggregate length. It cannot represent the identity
  or overlap of individual non-query terms.
- **Time.** For bounded positive-length query intervals, merge each candidate's
  event and mention intervals. Represent length inside eight equal cells and
  record the union length on either side in two zero-demand coordinates.
  All lengths use the same query-interval measure. Records with no observed
  interval have zero attained area. Point and open-ended requirements are
  outside this interval experiment. The raw interval union over the selected
  set is measured separately, so two disjoint fragments in one cell can
  contribute to the exact union even when a cell-wise maximum undercounts them.
- **Shared statistics.** Use the comparable standardized non-temporal properties
  already supplied by QKV. Center intervals of width one store standard
  deviation at the query and memory coordinates. Intersection length is
  $\max(0,1-|q_d-\hat m_d|)$ on available axes. This is an explicit similarity
  region for length, density and distribution statistics. Their relevance as
  query requirements is tested as a separate arm. Semantic and structural
  responses are part of the fitted response space. The replay has no common
  query/memory coordinate region for those channels.

For terms and time a fitted value $v$ gives the interval
$[\min(0,v),\max(0,v)]$, paired with a demand interval $[0,q_d]$. Thus
$h_d=\min(q_d,\max(0,v_d))$ is the literal intersection length and
$|v_d|-h_d$ is candidate excess. The fit remains signed. Negative values enter
the opposite half-line, where they can increase excess without adding coverage.
Positive overshoot likewise increases excess. Raw baselines use exactly the
same region map and their original target values. The measured lengths are
weighted sums over a disjoint collection of one-dimensional axes.

For each region, report demand coverage $H/Q$, IoU $H/(Q+M-H)$ and Dice
$2H/(Q+M)$, with $H,Q,M$ the weighted intersection, query and candidate lengths.
Axis-first IoU and Dice normalize separately before averaging over demanded
axes. A second comparison weights available query regions equally, independent
of candidate missingness. Linear controls take the demand-weighted estimate
before intersection or excess accounting. Additional readouts use the geometric
mean of average-tie ranks, with either old coverage, new coverage and their
difference or inherited score and new coverage. Rank fusion can reverse old
preferences without fitting a membership mask.

Within a single region, Dice is the monotone transform $2\,\mathrm{IoU}/(1+\mathrm{IoU})$.
Averaging after the transform can change order across regions or axes. For
demand axes with $q_d=1$ and all estimates in $[0,1]$, coverage equals the
demand-weighted linear mean. Reversal by coverage on that region requires
estimates outside the support or another independently measured region.

## Set selection and proof boundaries

For demanded term coordinates and time cells, the set objective is the weighted
sum of per-coordinate maximum attained lengths. The weight of each available
region is normalized to one before averaging. For a current attainment $a_d$
and candidate offer $b_d$, the gain is $w_d\max(0,b_d-a_d)$. Adding records can
only increase $a_d$, so the gain weakly decreases. Repeating a covered region
has zero gain. These statements require fixed nonnegative weights and fixed
offers. On a true time line, replace the grid maximum by measure of the union
intersected with the query. That marginal is the measure of the candidate's
previously uncovered part and has the same monotonicity and diminishing-return
property. Sequence or relation requirements call for a different objective.

Compare static packing with the existing greedy loop using weighted marginal
coverage, with and without the marginal quadratic character cost. All arms
keep the hard character cap. The marginal loop completes from the common
single-candidate order when its gains are exhausted. The quadratic term is
evaluated only for character-budget selection.

[Lean](../../../evals/retrieval/ranking-study/QueryRegionInvariants.lean) checks
the orthogonal sum on additive projectors, zero innovation, equality for
commuting projectors that fix each other's range, and the integer coordinate
identities for duplicate, monotone and diminishing coverage. The real
nonnegative extension follows from the positive-part formula above. Numerical
checks compare a joint pseudoinverse, a nonsingular basis change, missingness
and exact union versus cell approximation.

## Measurement protocol

Use the established evidence matching, complete UTF-16 statements and corpus
macro and label micro summaries. Candidate-level AUC measures within-question
separation of evidence carriers and other candidates, averaged over questions
with both classes. Turnover counts labels across the entire set and also audits
the overlap change for candidates crossing the old overlap boundary.

The seven nonempty subsets of terms, time and shared statistics give a fixed
finite family menu. Each menu setting averages the selected available region
scores. A setting with no available region on the query contributes no witness.
Its zero-loss task rank is the minimum number of families admitting the
same best-per-query R@20 across subsets. This is an exact enumeration in that
menu. It has a different meaning from the numeric rank of $X$ or $[X,Y]$,
and supplies a lower witness relative to a broader unconstrained ranking space.
The pool label count is a coverage ceiling before any Top-K capacity constraint.
Chinese is a repeated check on previously observed data.

## Measurements

[Machine-readable results](qkv-query-region-results-2026-12-07.json)

The [support-region ablation](qkv-query-support-2026-12-07.md) extends the
same readout with the captured scalar semantic signal and graph-address support.

### Matched retrieval results

The tables give corpus-macro percentages for 2,639 English and 628 repeated
Chinese queries. Character columns give recall at the named budget. Label
turnover is counted against the inherited order. The machine output includes
all axis, Dice, separate-region and linear controls.

#### English

| Arm | R@5 | R@10 | R@20 | R@50 | Any@20 | All@20 | 4,096 | 16,000 | Labels +/− |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `production` | 47.228 | 57.097 | 64.574 | 75.232 | 79.974 | 59.045 | 59.237 | 69.165 | +432/−301 |
| `simplePool` | 42.774 | 52.548 | 62.704 | 73.756 | 78.228 | 58.005 | 56.486 | 67.882 | +135/−86 |
| `fixed67IDF` | 41.931 | 52.466 | 60.996 | 72.341 | 76.994 | 56.259 | 55.588 | 66.286 | +73/−97 |
| `inherit` | 41.361 | 51.640 | 61.527 | 72.107 | 77.634 | 56.687 | 55.114 | 66.789 | +0/−0 |
| `oldCoverageCorrection` | 41.546 | 51.814 | 61.660 | 72.162 | 76.942 | 56.687 | 55.128 | 66.107 | +92/−105 |
| `raw/coverage` | 36.114 | 44.075 | 52.011 | 62.332 | 68.291 | 46.443 | 47.114 | 55.371 | +203/−832 |
| `raw/sharedOverlap` | 1.491 | 2.942 | 6.510 | 17.806 | 14.914 | 4.231 | 16.741 | 39.088 | +126/−2803 |
| `old/coverage` | 36.512 | 44.763 | 52.961 | 63.436 | 69.572 | 47.106 | 48.536 | 59.165 | +197/−767 |
| `expanded/coverage` | 36.128 | 44.162 | 51.867 | 62.567 | 68.565 | 45.997 | 47.305 | 57.158 | +198/−821 |
| `expanded/linear` | 36.480 | 44.438 | 52.342 | 62.636 | 68.284 | 47.044 | 47.228 | 56.228 | +211/−821 |
| `expanded/iou` | 34.021 | 43.466 | 51.897 | 64.251 | 71.231 | 46.238 | 54.237 | 68.337 | +199/−909 |
| `expanded/axisIoU` | 36.250 | 43.788 | 51.657 | 62.391 | 68.142 | 45.832 | 46.803 | 56.964 | +194/−835 |
| `localOld/coverage` | 32.545 | 41.075 | 48.992 | 59.706 | 64.724 | 43.992 | 45.613 | 55.457 | +192/−981 |
| `local/coverage` | 33.428 | 42.897 | 49.788 | 60.965 | 65.409 | 44.969 | 45.924 | 56.518 | +182/−913 |
| `overlapDelta` | 15.497 | 22.868 | 30.503 | 41.567 | 42.417 | 25.657 | 21.939 | 33.487 | +188/−1923 |
| `multiOverlap` | 31.971 | 40.036 | 48.726 | 60.972 | 66.133 | 42.873 | 43.869 | 55.314 | +195/−961 |
| `inherit+overlap` | 41.095 | 49.847 | 59.230 | 70.380 | 74.566 | 53.727 | 53.868 | 63.352 | +138/−303 |
| `jointCoverage` | 32.418 | 43.496 | 52.069 | 62.681 | 68.929 | 46.192 | 45.311 | 57.675 | +199/−810 |
| `jointElastic` | 32.418 | 43.496 | 52.069 | 62.681 | 68.929 | 46.192 | 49.387 | 58.714 | +199/−810 |

#### Repeated Chinese

| Arm | R@5 | R@10 | R@20 | R@50 | Any@20 | All@20 | 4,096 | 16,000 | Labels +/− |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `production` | 37.549 | 45.871 | 53.203 | 62.787 | 64.875 | 45.879 | 56.549 | 65.394 | +131/−61 |
| `simplePool` | 27.955 | 37.648 | 47.064 | 61.144 | 62.162 | 39.021 | 51.153 | 64.652 | +30/−32 |
| `fixed67IDF` | 26.124 | 37.613 | 47.064 | 57.792 | 61.205 | 38.684 | 48.148 | 63.662 | +17/−19 |
| `inherit` | 26.582 | 36.311 | 47.218 | 57.869 | 61.688 | 38.994 | 47.956 | 63.744 | +0/−0 |
| `oldCoverageCorrection` | 26.608 | 36.224 | 47.388 | 57.523 | 61.515 | 39.622 | 47.367 | 63.579 | +11/−9 |
| `raw/coverage` | 22.541 | 28.422 | 34.659 | 44.070 | 49.112 | 25.817 | 34.725 | 52.028 | +30/−180 |
| `raw/sharedOverlap` | 1.408 | 2.986 | 5.345 | 15.695 | 9.079 | 1.421 | 15.316 | 41.054 | +24/−517 |
| `old/coverage` | 24.569 | 29.955 | 36.496 | 45.582 | 51.598 | 27.875 | 37.864 | 53.266 | +29/−157 |
| `expanded/coverage` | 22.799 | 27.729 | 34.220 | 44.922 | 48.912 | 25.827 | 35.087 | 51.781 | +25/−180 |
| `expanded/linear` | 22.980 | 28.339 | 34.659 | 44.333 | 49.112 | 25.817 | 35.076 | 52.028 | +30/−180 |
| `expanded/iou` | 15.643 | 19.849 | 26.826 | 39.269 | 38.912 | 19.643 | 38.057 | 57.061 | +20/−260 |
| `expanded/axisIoU` | 22.706 | 27.311 | 34.319 | 44.504 | 48.930 | 25.827 | 35.093 | 51.781 | +28/−182 |
| `localOld/coverage` | 20.249 | 28.120 | 33.634 | 41.147 | 45.214 | 27.356 | 35.342 | 53.678 | +45/−206 |
| `local/coverage` | 21.266 | 29.340 | 35.886 | 44.802 | 48.602 | 28.668 | 38.116 | 54.916 | +47/−182 |
| `overlapDelta` | 1.885 | 3.791 | 6.544 | 13.980 | 11.748 | 2.914 | 11.183 | 36.599 | +26/−507 |
| `multiOverlap` | 17.797 | 25.360 | 32.572 | 43.394 | 47.318 | 23.868 | 32.018 | 51.781 | +31/−205 |
| `inherit+overlap` | 28.725 | 35.777 | 43.313 | 54.148 | 58.701 | 34.468 | 43.728 | 59.949 | +24/−71 |
| `jointCoverage` | 16.830 | 22.716 | 34.792 | 44.829 | 50.633 | 25.808 | 33.195 | 53.596 | +31/−179 |
| `jointElastic` | 16.830 | 22.716 | 34.792 | 44.829 | 50.633 | 25.808 | 36.578 | 52.853 | +31/−179 |

### Reconstruction and discrimination

Old-space overlap improved on direct raw overlap by 0.950 percentage points
on English and 1.837 on Chinese at R@20. Adding the new space lowered R@20 by
1.094 and 2.276 points relative to the old projector. The centered term
reconstruction residual P50 fell from 0.676 to 0.159 on English and from
0.444 to 0.123 on Chinese. Shared statistics reconstructed to near machine
precision at the median, while their direct and expanded R@20 were both
6.510% on English and 5.345% on Chinese. Higher fidelity therefore hurt
this readout or left it unchanged. Old projection may act as a useful
smoother on these inputs. The replay measures the combined change and cannot
isolate which suppressed variations matter.

Within-question candidate AUC for raw, old and expanded overlap was
0.8193, 0.8417 and 0.8377 on English, and 0.7423, 0.7588 and 0.7422 on
Chinese. Inherited AUC was 0.8954 and 0.8556. Expanded overlap beat its matched
linear arm in AUC on English (0.8377 versus 0.8175) while its R@20 was lower
(51.867% versus 52.342%). Median negative prediction fractions across the
observed lexical coordinates, including excess, were 33.49% and 33.60%.
For the 240 bounded English time queries, the raw and expanded time-only
R@20 were 20.282% and 20.398%. Expanded term-plus-time coverage was
67.260% versus 62.260% for the terms-only projected arm on this subset.
Inherited ranking reached 81.621%. The repeated Chinese data had no eligible
bounded interval, so its time-only score is uninformative.

Relative to old projected overlap, English expanded coverage gained 119
labels and lost 172. Candidates entering the Top-20 had mean overlap gains
of 0.0557 for evidence carriers and 0.0389 for others, but there were 171
evidence-carrying arrivals and 245 evidence-carrying exits. Chinese gained
five labels and lost 32, and evidence-carrying arrivals gained less overlap
than other arrivals (0.0168 versus 0.0271). The $\Delta O$-only score also
had poor recall (30.503% and 6.544%). The local innovation improved the
matching B-only control by 0.796 points on English and 2.252 on Chinese,
while falling below the full old-space projector on both. Fusion with the
inherited order was also weaker than inheritance on both datasets.

### Selection and performance

The English 4,096-character expanded-overlap arm scores 47.305% with static
packing, 45.311% with joint coverage, and 49.387% with elastic selection.
The corresponding Chinese rates are 35.087%, 33.195% and 36.578%. The
elastic arm's English benefits persisted at 16,000 (58.714% versus 57.158%),
while the strongest English long-budget region arm was expanded IoU at
68.337%. Its long-budget recall on Chinese was 57.061%. IoU's short-ranked
recall fell relative to the best earlier baselines in both cohorts.
On the 240 bounded English queries, exact interval union among selected
4,096-character evidence covered 25.69%, 26.40% and 26.36% of the query
interval on average for static, coverage and elastic respectively. Using
raw grid maxima on the same selected sets gives 25.43%, 26.01% and 25.96%.
This is time-region coverage, separate from gold-label recall.

| Stage | English P50 / P95 ms | Chinese P50 / P95 ms |
| --- | ---: | ---: |
| Context setup | 3.411 / 4.939 | 1.763 / 2.100 |
| One observation | 8.724 / 11.292 | 3.719 / 4.352 |
| Expansion and innovation check | 7.430 / 10.215 | 4.442 / 5.308 |
| Query-region preparation | 0.389 / 1.858 | 0.406 / 0.540 |
| Old projection | 0.064 / 0.108 | 0.026 / 0.039 |
| Incremental projection | 0.064 / 0.136 | 0.030 / 0.046 |
| Local projection and basis | 0.502 / 0.723 | 0.242 / 0.308 |
| Expanded overlap readouts | 0.396 / 0.720 | 0.273 / 0.438 |
| Rank fusion | 0.419 / 0.526 | 0.259 / 0.321 |
| Sort all score arms | 1.519 / 2.140 | 0.354 / 0.440 |
| Static 4,096-character selection | 0.030 / 0.044 | 0.023 / 0.031 |
| Joint 4,096-character coverage | 0.182 / 0.337 | 0.214 / 0.338 |
| Elastic 4,096-character selection | 0.191 / 0.325 | 0.204 / 0.302 |

Median numerical rank was 39→76 on English and 30→60 on Chinese, with
local ranks 7 and 4. Each query used 16 roots and generated 65 responses.
Median executed operator counts were 18 and 19. The retained response bank
plus innovation basis consumed 650 / 186 kB P50, with another 624 / 254 kB
P50 in the measured projection workspace. Array accounting excludes
transient workspace and the frozen replay inputs. The process peak working
set observed late in the run was 5.20 GB including those inputs and metrics.
The largest relative error against direct projection from the retained bases
was $2.79\times 10^{-15}$ across 66 sampled queries. Rebuilding the basis
from raw columns gave $8.75\times10^{-6}$ maximum and matched the retained
rank on all 66 queries. The numerical sensitivity check and the algebraic
invariant use different starting matrices.

### Finite family menu

| Cohort | Old best-per-query R@20 / union | Expanded best-per-query R@20 / union | Zero-loss families, old and expanded | Pool labels / annotated labels |
| --- | ---: | ---: | ---: | ---: |
| English | 57.032% / 2,676 | 55.531% / 2,585 | 3 / 3 | 5,128 / 5,365 |
| Chinese repeated | 38.420% / 456 | 37.403% / 447 | 2 / 2 | 830 / 1,175 |

In the expanded English menu, removing shared statistics lowered the finite
witness from 55.531% to 51.986%, and removing time lowered it to 55.301%.
The shared statistics can supply complementary witnesses despite weak
standalone performance. The label-guided menu still falls below the inherited
order's actual R@20 on both cohorts. These results locate a limit of the tested
region family. Other query coordinates, region definitions and broader
direction search spaces have separate reachability bounds.

## Reproduce

Reuse the [frozen inputs](inherited-qkv-expansion-2026-12-07.md#reproduce).

```powershell
$env:OPENBLAS_NUM_THREADS = '1'
$s = 'evals/retrieval/ranking-study'
python -B "$s/query_region_replay.py" --en-trace $trace --en-frozen $frozen --en-content $content --zh-trace $zh --out $out
python -B -m unittest discover -s $s
lean "$s/QueryRegionInvariants.lean"
```
