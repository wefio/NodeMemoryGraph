# Query-derived corrections in the QKV innovation space

[简体中文](qkv-query-innovation-2026-12-07.zh-CN.md) · [Terms](qkv-query-innovation-2026-12-07.terms.yaml)

The [inheritance study](inherited-qkv-expansion-2026-12-07.md)
projected the original Top-20 membership into the new response
span. This follow-up holds the inherited score and the actual
expansion fixed, then changes what the new coordinates are asked
to explain.

## Fixed expansion, varying targets

All arms use one bidirectional observation, 16 roots in four
batches, the innovation allocator and the symbolic filter for
differences of existing columns in exploitation slots. Candidate
IDs, masks, evidence protocol and expanded orthonormal basis
$E$ are identical across targets. The original direction is
chosen before expansion using the established candidate utility.
Its score $s$ is retained unchanged for the inheritance control.

The projection comparison uses three targets:

| Target | Candidate-axis signal |
| --- | --- |
| Old Top-20 | The inherited order's membership mask |
| Query coverage | Existing matched-term presence multiplied by normalized query IDF |
| Property fit | Existing negative RMS query–memory property distance over available shared coordinates |

For property fit, unavailable comparisons contribute zero
*after* centering the available scores. Missingness therefore
does not act as a perfect match. The shared-property provider
already runs in the expansion and its result is shared with the
target. Query coverage and property fit use current query and
candidate evidence proxies without consulting $s$, its ranks or
benchmark annotations.

For each target $t$ we use the same correction and scale:

$$
\delta_t = EE^\top\frac{\lVert s\rVert_2}{\lVert t-\bar t\rVert_2}(t-\bar t),
\qquad s'_t=s+\delta_t .
$$

A constant target has zero correction. A target lying entirely
in the old response space also has zero correction in exact
arithmetic. For a previously lower candidate $i$ to overtake
$j$, the new difference must exceed the old margin,
$\delta_i-\delta_j>s_j-s_i$. The readout places no restrictions
on which candidates can cross the Top-20 boundary. Ties use
the same memory-ID rule as the inherited ranking.

Each query-derived target is also evaluated as a direct ranker.
These controls separate usefulness of the target itself from
usefulness of its component in $E$. A score can overturn old
preferences while introducing different errors, so the replay
measures gains and losses separately.

## Evaluation discipline

Annotations enter only after rankings have been constructed.
Candidate turnover counts arrivals and departures from Top-20.
Label turnover counts evidence newly covered or no longer
covered across the entire set. Moving the same label between
two candidates gives zero label gain. Projection strength is
measured by the fraction of target energy in $E$, correction
norm relative to $s$, and cosine against $s$.

The deployed-style comparison fixes multiplier $\lambda=1$.
The offline audit also constructs every ranking for
$\lambda\in\{-2,-1,-0.5,-0.25,0,0.25,0.5,1,2\}$ before grading.
The best per-query result in this finite menu is a diagnostic,
and its annotations never choose the actual output. No continuous
optimality is inferred. Character coverage follows the existing
UTF-16 whole-statement policy. Chinese is a repeated cross-lingual check.

[Lean](../../../evals/retrieval/ranking-study/QueryInnovationInvariants.lean)
checks the pairwise reversal condition and shared-offset invariance.
Unit tests cover reversal by query-only evidence, a target entirely in
the old span, neutral missingness and label accounting with duplicate
evidence carriers.

## Measurements

### Full English replay


| Arm | R@5 | R@20 | R@50 | 4,096 chars | 16,000 chars | Labels gained / lost | Queries with arrivals |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| production | 47.228% | 64.574% | 75.232% | 59.237% | 69.165% | +432 / −301 | 2639 |
| inherit | 41.361% | 61.527% | 72.107% | 55.114% | 66.789% | +0 / −0 | 0 |
| oldTop20/projected | 41.388% | 61.437% | 72.058% | 55.989% | 66.340% | +26 / −43 | 1932 |
| queryCoverage/projected | 41.546% | 61.660% | 72.162% | 55.128% | 66.107% | +92 / −105 | 2505 |
| propertyFit/projected | 40.119% | 59.759% | 70.499% | 54.099% | 66.304% | +108 / −229 | 2616 |
| queryCoverage/direct | 36.143% | 51.875% | 62.196% | 46.969% | 55.149% | +202 / −847 | 2639 |
| propertyFit/direct | 1.827% | 8.309% | 21.217% | 16.585% | 39.268% | +122 / −2763 | 2639 |


### Repeated Chinese check


| Arm | R@5 | R@20 | R@50 | 4,096 chars | 16,000 chars | Labels gained / lost | Queries with arrivals |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| production | 37.549% | 53.203% | 62.787% | 56.549% | 65.394% | +131 / −61 | 628 |
| inherit | 26.582% | 47.218% | 57.869% | 47.956% | 63.744% | +0 / −0 | 0 |
| oldTop20/projected | 27.330% | 46.965% | 56.320% | 47.649% | 63.579% | +4 / −7 | 350 |
| queryCoverage/projected | 26.608% | 47.388% | 57.523% | 47.367% | 63.579% | +11 / −9 | 454 |
| propertyFit/projected | 25.349% | 43.595% | 54.329% | 45.680% | 61.351% | +12 / −55 | 626 |
| queryCoverage/direct | 22.541% | 34.659% | 44.070% | 34.725% | 52.028% | +30 / −180 | 628 |
| propertyFit/direct | 1.456% | 7.339% | 19.646% | 24.790% | 48.480% | +28 / −498 | 628 |


### Correcting errors and introducing errors

On English, query coverage recovers 92 labels missed by the
inherited Top-20, versus 26 for the old-mask projection.
The two corrections lose 105 and 43 labels respectively.
Query coverage improves 80 queries and degrades 97. Macro
R@20 rises from 61.527% to 61.660%, while pooled label hits
fall from 2,939 to 2,926. Macro recall gives equal weight to
corpus-level recalls, and the label total counts instances.

Property fit recovers 108 labels and loses 229, reducing
English R@20 to 59.759%. Its median target energy fraction in
the innovation space is 59.49%, compared with 3.65% for
query coverage and 9.39% for the old mask. This measures how
much of a target the new responses express. It does not
establish that the target will correct errors. The largest
absolute cosine between any correction and the inherited
English score is below $2\times10^{-15}$. The median expansion
retains 37 new orthogonal columns.

For repeated Chinese, query coverage gains 11 labels and
loses nine, with R@20 increasing from 47.218% to 47.388%.
These are fixed $\lambda=1$ outcomes, with character-budget
results reported independently.

### Magnitude diagnostic

Across the nine fixed multipliers, query coverage at
$\lambda=0.25$ reaches 61.970% on English and 47.564% on the
repeated Chinese set. This is an observed sensitivity
result, without a separate calibration cohort. The English
best-per-query finite-menu results are 66.111% for the old
mask, 65.156% for query coverage and 66.817% for property
fit. They show headroom in choosing when to trust a new
signal. Such oracle choices use labels and are excluded from ranking.

The English observer and K expansion take 8.94 and 8.04 ms P50.
Individual query coverage and property projections take 0.025 and
0.022 ms P50. The JSON contains corpus-level measurements,
candidate and label turnover, and all fixed multipliers.

[Machine-readable results](qkv-query-innovation-results-2026-12-07.json)

The [local readout comparison](qkv-local-readout-2026-12-07.md) tests
masked query deficits and signed source redistribution on the same expansion.

## Reproduce

Reuse the [inheritance study inputs](inherited-qkv-expansion-2026-12-07.md#reproduce).

```powershell
$env:OPENBLAS_NUM_THREADS = '1'
$s = 'evals/retrieval/ranking-study'
python -B "$s/query_innovation_replay.py" --en-trace $trace --en-frozen $frozen --en-content $content --zh-trace $zh --out $out
lean "$s/QueryInnovationInvariants.lean"
```
