# One observation, innovation routing and inherited QKV scoring

[简体中文](inherited-qkv-expansion-2026-12-07.zh-CN.md) · [Terms](inherited-qkv-expansion-2026-12-07.terms.yaml)

The [adaptive expansion replay](adaptive-qkv-expansion-2026-12-07.md)
routed roots with relevance and rejected redundant responses after
execution. This follow-up feeds those measured residuals back to
the allocator and carries the original directions through ranking.
The new schedules run one global observation. A paired
second-observation run is a comparison.

The [query-innovation follow-up](qkv-query-innovation-2026-12-07.md)
fixes the expansion and contrasts the old top-set target with
query-side targets.

## Root allocation

The inputs are the frozen 67-coordinate response, sparse relations,
shared properties, and six signed-offset lanes. A single
bidirectional observation supplies $A$ and the previously defined
signed residual directions. Each of the 16-root comparisons
executes four chunks of four roots.

| Schedule | Allocation |
| --- | --- |
| Correlation | Use the previous covariance, origin and address prior |
| Probes | In each chunk, reserve two roots for broad family coverage and fill the rest by the correlation prior |
| Innovation | Use the same reserved probes, then multiply the correlation prior by the family's observed innovation estimate |

There are eight coarse families in the registry. They are typed offset,
literal tap, relation, saturation, maximum, product, subtraction and
shared properties. Each probe is the strongest candidate in its
family according to the initial prior. Reserved probe IDs cannot
be spent in exploitation slots. Duplicated graph roots and observed
same-span columns are filtered by the existing QKV plan and
numerical novelty check.

For a root emitting columns $v$, let $Q$ span the preceding
candidate response space. Its observed novelty is the mean of
$\lVert(I-QQ^\top)(v-\bar v)\rVert / \lVert v-\bar v\rVert$.
Constant outputs contribute zero. A root emitting multiple columns
contributes one observation. For a family with $n_f$ executed roots
and observed residual sum $s_f$, the next chunk uses the multiplier
$(1+s_f)/(1+n_f)$. The initial optimistic observation retains the
unseen family's ability to compete. The residual measurement is
algebraic and query-local. It is not an estimate of relevance gain.

The shared-property provider emits a bundle of responses for one
root ticket. The two probe arms open that same bundle, so their
difference isolates measured novelty relative to fixed exploration.
Response counts, executed nodes and elapsed time separately account
for the unequal work across root families.

## Inheritance and local updates

For each original ray form $w_j=A+\tfrac12B_j$ in the unit-response
coordinates and evaluate the centered scores $s_j=Xw_j$ before
expansion. The chosen ray maximizes the same p90 candidate utility
over its original Top-20 set. The chosen identity remains fixed
through the readout comparison. The zero-extended weight
$(w_j,0)$ preserves all old scores. Inference uses the earlier
score buffer for this control and verifies the expanded product
independently.

Let $G_j$ denote the original ray's Top-20 membership vector.
The squared-error target is $G_j-\bar G_j$, rescaled to the norm
of $s_j$. A constant membership vector contributes zero. Write
$E$ for the orthonormal accepted basis of new innovations, after
projection away from the old span. The local update is

$$
s_j'=s_j+EE^\top\frac{\lVert s_j\rVert}{\lVert G_j-\bar G_j\rVert}
                 (G_j-\bar G_j).
$$

This correction can only use evaluation directions absent from
the preceding span. Since its target and old scores are frozen,
the updates from orthogonal batches add exactly. In raw expanded
coordinates, $s+P_\perp Y\theta$ is equivalent to
$X(w-X^+Y\theta)+Y\theta$, where $X^+$ is the pseudoinverse.
The implementation uses the residual basis and does not refit the
old ranker. The target is a property of the original ray and can
reinforce its mistakes. The independent IDF readout measures
ordering without the inherited direction.

Candidate ranking uses actual score vectors and memory-ID ties.
Elastic packing uses the same candidate signal and query-term
deficits. Finite-oracle controls use 64 matched sparse signed
profiles. The first 16 use only the common 67 coordinates.
Evidence labels grade rankings and masks after scoring.

## Time and scope

The 20 ms prefix includes the original observation and completed
chunks of K evaluation. Final ranking is timed separately, and
the readout runs on the most recent completed expansion state.
Reported totals start with the frozen responses, shared properties
and address metadata ready. They exclude database retrieval,
diagnostic oracle work and evidence grading.

[Lean](../../../evals/retrieval/ranking-study/InheritedQkvInvariants.lean)
checks additivity of local update contributions and zero increment.
[Previous Lean checks](../../../evals/retrieval/ranking-study/AdaptiveQkvInvariants.lean)
cover zero extension. Numerical tests verify the paired probe IDs,
orthogonal-batch parity, root ownership and preservation of the
inherited order. Retrieval conclusions come from full English replay
and a repeated Chinese check.

## Measurements

### English full replay


| Arm | R@5 | R@20 | R@50 | char4096 | char16000 |
| --- | ---: | ---: | ---: | ---: | ---: |
| production | 47.228% | 64.574% | 75.232% | 59.237% | 69.165% |
| fixed67/IDF | 41.931% | 60.996% | 72.341% | 55.588% | 66.286% |
| inherited | 41.361% | 61.527% | 72.107% | 55.114% | 66.789% |
| correlation/IDF | 40.933% | 60.514% | 72.423% | 55.218% | 66.150% |
| correlation/inheritedUpdate | 40.709% | 61.622% | 72.339% | 55.155% | 66.525% |
| correlation/inheritedUpdate20ms | 40.671% | 61.645% | 72.379% | 55.196% | 66.525% |
| probes/IDF | 42.721% | 60.996% | 72.576% | 57.055% | 67.391% |
| probes/inheritedUpdate | 41.121% | 61.526% | 71.907% | 55.822% | 66.122% |
| probes/inheritedUpdate20ms | 41.018% | 61.531% | 71.992% | 55.731% | 66.158% |
| innovation/IDF | 42.865% | 60.952% | 72.596% | 57.117% | 67.199% |
| innovation/inheritedUpdate | 41.012% | 61.386% | 71.918% | 55.864% | 66.268% |
| innovation/inheritedUpdate20ms | 41.314% | 61.445% | 71.973% | 55.843% | 66.206% |
| reobserve/IDF | 40.994% | 60.826% | 72.255% | 55.405% | 66.350% |
| inherited/elastic | 41.361% | 61.527% | 72.107% | 36.817% | 50.263% |
| innovation/inheritedUpdateElastic | 41.012% | 61.386% | 71.918% | 36.676% | 49.925% |


| Schedule | Emitted P50 | Novel P50 | Nodes P50 | Oracle R@20 | Reachable | Gain / loss vs 67 | Total P50/P95 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| correlation | 16 | 9 | 18 | 82.165% | 4921 | +76 / −56 | 13.81 / 22.73 |
| probes | 65 | 35 | 18 | 81.661% | 4949 | +121 / −73 | 17.13 / 28.38 |
| innovation | 65 | 36 | 18 | 81.237% | 4945 | +119 / −75 | 17.16 / 28.85 |


### Repeated Chinese check


| Arm | R@5 | R@20 | R@50 | char4096 | char16000 |
| --- | ---: | ---: | ---: | ---: | ---: |
| production | 37.549% | 53.203% | 62.787% | 56.549% | 65.394% |
| fixed67/IDF | 26.124% | 47.064% | 57.792% | 48.148% | 63.662% |
| inherited | 26.582% | 47.218% | 57.869% | 47.956% | 63.744% |
| correlation/IDF | 26.294% | 46.470% | 57.710% | 46.641% | 63.497% |
| correlation/inheritedUpdate | 26.329% | 46.701% | 57.441% | 47.274% | 63.497% |
| correlation/inheritedUpdate20ms | 26.329% | 46.701% | 57.441% | 47.274% | 63.579% |
| probes/IDF | 28.517% | 46.536% | 56.139% | 49.193% | 63.827% |
| probes/inheritedUpdate | 27.747% | 47.223% | 56.408% | 47.551% | 63.662% |
| probes/inheritedUpdate20ms | 27.747% | 47.141% | 56.408% | 47.551% | 63.662% |
| innovation/IDF | 28.621% | 46.454% | 56.392% | 49.875% | 63.992% |
| innovation/inheritedUpdate | 27.500% | 46.883% | 56.232% | 47.561% | 63.579% |
| innovation/inheritedUpdate20ms | 27.582% | 46.800% | 56.232% | 47.561% | 63.579% |
| reobserve/IDF | 25.964% | 46.563% | 57.875% | 46.982% | 63.497% |
| inherited/elastic | 26.582% | 47.218% | 57.869% | 28.964% | 53.926% |
| innovation/inheritedUpdateElastic | 27.500% | 46.883% | 56.232% | 28.634% | 53.678% |


| Schedule | Emitted P50 | Novel P50 | Nodes P50 | Oracle R@20 | Reachable | Gain / loss vs 67 | Total P50/P95 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| correlation | 16 | 5 | 18 | 67.179% | 826 | +1 / −1 | 7.20 / 11.44 |
| probes | 65 | 30 | 19 | 67.273% | 826 | +2 / −2 | 9.46 / 15.30 |
| innovation | 65 | 30 | 18 | 67.020% | 828 | +2 / −0 | 9.37 / 14.79 |


With the same IDF readout, English one-observation correlation
and paired reobservation score 60.514% and 60.826% R@20. The
extra observation costs 8.67 ms P50. Their matched finite
oracles are 82.165% and 81.946% this round. One observation
with correlation routing and inherited refinement reaches
61.622% in 13.81 ms P50. Reobservation with IDF takes
22.30 ms P50. Inheritance alone reaches 61.527%, leaving
0.095 percentage points as the gain of this local correction.
With the same correction, the probe and innovation arms
reach 61.526% and 61.386%.

On the repeated Chinese trace, inheritance alone reaches
47.218%, innovation with inherited update reaches 46.883%,
and reobservation with IDF reaches 46.563%. English elastic
coverage for innovation with inherited update is
36.676%/49.925% at 4,096/16,000 units, versus
36.817%/50.263% for inheritance. Additional dimensions
and score inheritance therefore leave remaining readout
and packing problems.

Innovation changes the ordered root sequence on all 2,639
English questions. Relative to probes alone, median
novel columns rise from 35 to 36 and reachable labels
fall from 4,949 to 4,945. Relation roots fall from 18,132
to 7,783 and products rise from 2,639 to 5,606. Both
probe arms open shared properties on every query. The
49 extra emitted columns relative to correlation
also show how much of the expanded geometry comes from
granting that provider a probe.

### Symbolic redundancy ablation


Innovation increases direct differences from 2,639 roots to
6,778, despite their mean measured residual being below
$10^{-12}$. Each such root subtracts two existing columns.
Centering commutes with subtraction, so the result is
in the old span before execution. On 100 evenly stratified
English queries, the paired ablation keeps the mandatory
family probe and blocks these differences from exploitation.
Difference executions drop from 266 to 100 and median novel
columns rise from 36 to 38. The finite oracle union increases
from 190 to 192, R@20 oracle from 89.082% to 90.551%, and
actual inherited-update R@20 from 62.255% to 62.880%.
The filtered full cohort and a structural threshold for
triggering reobservation remain untested.

Zero-extension score parity holds on both cohorts. Maximum
absolute error is $4.44	imes10^{-15}$ on English and
$2.22	imes10^{-15}$ on Chinese.

[Full machine-readable results](inherited-qkv-expansion-results-2026-12-07.json) · [Paired symbolic redundancy ablation](inherited-qkv-span-ablation-2026-12-07.json)

## Reproduce

Reuse the frozen inputs from the [adaptive expansion study](adaptive-qkv-expansion-2026-12-07.md#reproduce).

```powershell
$env:OPENBLAS_NUM_THREADS = '1'
$s = 'evals/retrieval/ranking-study'
python -B "$s/inherited_qkv_replay.py" --en-trace $trace --en-frozen $frozen --en-content $content --zh-trace $zh --out $out
python -B "$s/inherited_qkv_replay.py" --en-trace $trace --en-frozen $frozen --en-content $content --span-ablation --out $ablation
lean "$s/InheritedQkvInvariants.lean"
```
