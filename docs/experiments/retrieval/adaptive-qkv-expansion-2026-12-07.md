# Adaptive QKV expansion from illumination directions

[简体中文](adaptive-qkv-expansion-2026-12-07.zh-CN.md) · [Terms](adaptive-qkv-expansion-2026-12-07.terms.yaml)

The [direction-search replay](qkv-direction-search-2026-12-07.md)
used illumination to find weights inside a fixed response space.
Here the direction chooses which generator to execute next. The
actual ranker uses the expanded responses and a shared tensor-IDF
readout. All choices use the frozen inputs and no evidence labels.

The [one-observation follow-up](inherited-qkv-expansion-2026-12-07.md)
uses realized innovation in the next batch and tests inherited scores
against recomputed IDF.

## Response and generator views

The program starts with the [67-column QKV realization](scorecard-qkv-factorization-2026-12-06.md).
The 58 original responses are a projection of that view. The 81-column
view selects the original columns and the shared core relation block.
The 258-column view selects the preceding generated representatives.
The complete signed-offset view traverses the address axis of six
frozen channels. The replay combines these generators in one registry.

| Layer | Input and ownership | Execution in the replay |
| --- | --- | --- |
| Matching | Frozen lexical, vector, positional and temporal responses | Common candidate order and structural masks |
| DAG roots | Existing typed offset, relation, saturation and interaction expressions | Compile selected roots together through the existing QKV plan |
| Unit taps | Six frozen response lanes and component-local signed addresses | Gather a selected signed offset and lane. Missing addresses read zero |
| Shared-property bundle | Existing term, interval, and masked property statistics | Call the existing shared core and cross-relation provider on demand |
| Evaluated responses | Candidate-by-coordinate matrix | Retain linearly novel sampled outputs for budgeted arms |

The eager reference executes every root in this finite registry. It
contains the typed graph grammar, all valid signed unit-tap parameters
and the shared provider. Its coordinates are an expanded control, and
may include constant or dependent columns. Adaptive experiments count
16 root selections. A root can emit several responses, so operator counts
and durations are reported as well as root budgets.
Random sampling is uniform over the same root registry. Its family
distribution consequently depends on available offset radius.

## Routing from B to K

Write $U_j=(V_j-l_j)/s_j$ for range-normalized response columns,
$X=U-\bar U$ for candidate-centered responses, and let $T$ be the rows
of the compact orthonormal basis. A residual row $b$ contributes the
weight row $w=bT$ in $U$ coordinates. Its candidate response is
$Xw^\top$. The raw-coordinate weight is $w_j/s_j$ on active columns,
up to a common score shift. These are explicit space maps.

Let $C_{jr}=\mathrm{corr}(X_j,Xw_r^\top)$. A branch receives the mean
absolute correlation of its source leaves with direction $r$. Existing
relation response correlations and the signed past/future contrast
adjust that priority for the corresponding addresses. A visit count
on root families discounts repeated requests. Branches from several
direction rows take turns. The forward bank, current public $A$ and
reverse target-cone proposals share this route. The reverse proposal
starts from the finite cone-conditional mean and projects against an
anchor cutoff rival before routing. It has neither a full cone
feasibility guarantee nor label access.

For root $g$, the exact priority is
$\overline{|C|}_{\text{leaves}(g)}(1+\overline{|C|}_{\text{relations}(g)})
[1+\operatorname{side}(g)(C_{\rm future8}-C_{\rm past8})/2]/(1+n_{\rm family(g)})$.
The relation term is zero when no relation channel is mapped.
The coefficients and root-family bins are fixed across both cohorts.

The use of $Xw^\top$ makes routing invariant to an orthogonal rotation
of the compact coordinates when $b$ and $T$ transform together. Signs
enter through the matched directional contrast. Correlation controls
the scale of the observed response, while generator ancestry determines
which leaves and addresses the signal can request. It gives a prior
over *uncomputed* responses, with no guarantee that those responses
are independent.

The executor tests an evaluated column against the existing candidate
span using its relative orthogonal residual. Near-zero and dependent
columns are rejected from budgeted arms, with both their execution
cost and rejection recorded. This is a numerical, query-local test.
It preserves linear span to tolerance, and the resulting coordinate
dictionary can change the behavior of positive weighting or sparse
sampling. Full-bank residuals use only the initial span as reference.
Budgeted residuals use the current span, so their mean values have
different denominators in the projection.

## Budgets and validation

The one-pass schedule keeps its first observation. The phased
schedule recomputes $A$ and the residual rows after eight roots, zero
extends old directions, then interleaves old and recalculated rows.
The old direction has exactly the same score under independent
per-column normalization and zero new weights. Four-root execution
chunks are common to both schedules. The equal-count run spends
16 tickets, and the time-limited replay takes only complete chunks
that fit 20 ms. Guidance pays for the initial observer and any
reobservation. Time starts with the frozen 67 responses and prepared
candidate topology. Final sort, elastic packing and diagnostic oracle
are tracked separately. The eager reference is one atomic batch.
The time-limited replay reads the measured prefix of the full run.

Every search compares the same 64 sparse signed profiles. Sixteen
profiles are shared on the old coordinates. New coordinate positions
share a sampling rule and seed. The production reference replays its
captured order. The offline oracle and query-level MIP see annotations,
while routing, rank selection and elastic packing do not. Character
coverage follows the existing UTF-16 statement protocol.

The numerical local rank for budgeted arms starts from a thin SVD and
adds accepted columns. For all arms we also estimate stable rank of
centered, range-normalized responses with 16 power iterations. The
sampled continuous diagnostic measures full local rank using SVD.
Stable rank and numerical dimension describe geometry. Coverage
describes a specific evidence protocol and weight search.
The signed-box MIP preserves a checked lower bound when moving to
a larger dictionary and a valid upper bound when moving to a smaller
one. Raw solver results and inclusion-adjusted intervals remain separate.

For $N$ candidates and a retained basis of size $r$, testing one
generated column costs $O(Nr)$. For $G$ roots and $b$ observation
directions, ancestry priority costs $O(Gb)$ with the fixed six lanes.
A selected unit tap reads $O(N)$ values. Sparse relation and common
subgraph costs follow the original kernels. Full materialization costs
$O(ND)$ space for $D$ emitted columns. The reported matrix memory
excludes persistent captures, shared topology and process allocation.
An unopened root may still be useful after a run of low residuals.
The current stop conditions are the explicit root or time budget.

[Lean identities](../../../evals/retrieval/ranking-study/AdaptiveQkvInvariants.lean)
verify score preservation under zero extension and common shifts.
Tests additionally exercise rotated bases, literal tap parity,
rank rejection, and distinct root selection. These are mathematical
or implementation checks, separate from retrieval measurements.

## Measurements

### Full English replay


| Policy | R@20 | Chars 4,096 | Chars 16,000 | Oracle R@20 | Reachable | Gain / loss vs 67 | 20 ms R@20 | 20 ms oracle |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fixed67 | 60.996% | 55.588% | 66.286% | 82.146% | 4885 | +0 / −0 | 60.996% | 82.146% |
| random/once | 60.550% | 54.319% | 65.698% | 81.962% | 4913 | +78 / −50 | 60.550% | 81.962% |
| random/phased | 60.550% | 54.319% | 65.698% | 81.962% | 4913 | +78 / −50 | 60.550% | 81.962% |
| A/once | 60.415% | 54.760% | 66.118% | 82.038% | 4924 | +85 / −46 | 60.429% | 82.053% |
| A/phased | 60.455% | 54.695% | 66.134% | 81.957% | 4915 | +80 / −50 | 60.572% | 81.878% |
| forward/once | 60.614% | 55.599% | 66.247% | 81.956% | 4911 | +79 / −53 | 60.597% | 81.984% |
| forward/phased | 60.441% | 55.831% | 66.545% | 81.744% | 4911 | +78 / −52 | 60.804% | 81.779% |
| reverse/once | 60.618% | 54.874% | 66.421% | 81.865% | 4931 | +90 / −44 | 60.586% | 81.872% |
| reverse/phased | 60.709% | 54.973% | 66.292% | 81.780% | 4913 | +77 / −49 | 60.869% | 81.790% |
| joint/once | 60.514% | 55.218% | 66.150% | 81.701% | 4913 | +82 / −54 | 60.506% | 81.742% |
| joint/phased | 60.826% | 55.405% | 66.350% | 81.832% | 4925 | +83 / −43 | 60.896% | 81.775% |
| full | 36.512% | 33.265% | 57.854% | 81.704% | 4972 | +166 / −79 | 45.600% | 81.928% |


| Policy | Roots | Executed nodes | Emitted | Retained | 20 ms roots | Local rank | Stable rank | Residual | Generation ms | Reobserve ms | Ready-to-rank P50/P95 ms | Matrix MB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fixed67 | 0 | 0 | 0 | 0 | 0 | 39 | 3.491 | 0.000 | 0.000 | 0.000 | 0.32 / 0.62 | 0.304 |
| random/once | 16 | 16 | 16 | 10 | 16 | 48 | 3.936 | 0.420 | 1.739 | 0.000 | 3.93 / 7.86 | 0.354 |
| random/phased | 16 | 16 | 16 | 10 | 16 | 48 | 3.936 | 0.420 | 1.652 | 0.000 | 3.79 / 7.87 | 0.354 |
| A/once | 16 | 17 | 16 | 11 | 16 | 48 | 3.660 | 0.239 | 1.100 | 0.000 | 11.72 / 20.00 | 0.364 |
| A/phased | 16 | 17 | 16 | 10 | 12 | 48 | 3.669 | 0.228 | 1.162 | 8.391 | 20.44 / 33.66 | 0.364 |
| forward/once | 16 | 18 | 16 | 10 | 16 | 48 | 3.757 | 0.201 | 1.243 | 0.000 | 11.98 / 20.25 | 0.359 |
| forward/phased | 16 | 18 | 16 | 9 | 12 | 48 | 3.761 | 0.194 | 1.279 | 8.381 | 20.52 / 33.79 | 0.359 |
| reverse/once | 16 | 18 | 16 | 10 | 16 | 48 | 3.764 | 0.218 | 1.144 | 0.000 | 11.88 / 20.10 | 0.359 |
| reverse/phased | 16 | 18 | 16 | 9 | 12 | 47 | 3.741 | 0.198 | 1.211 | 8.371 | 20.48 / 33.51 | 0.354 |
| joint/once | 16 | 18 | 16 | 9 | 16 | 47 | 3.730 | 0.183 | 1.226 | 0.000 | 12.03 / 20.02 | 0.354 |
| joint/phased | 16 | 18 | 16 | 9 | 12 | 47 | 3.732 | 0.183 | 1.242 | 8.459 | 20.47 / 33.57 | 0.354 |
| full | 721 | 728 | 770 | 770 | 685 | — | 6.568 | 0.452 | 14.657 | 0.000 | 17.99 / 30.45 | 3.803 |


### Repeated Chinese check


| Policy | R@20 | Chars 4,096 | Chars 16,000 | Oracle R@20 | Reachable | Gain / loss vs 67 | 20 ms R@20 | 20 ms oracle |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fixed67 | 47.064% | 48.148% | 63.662% | 67.092% | 822 | +0 / −0 | 47.064% | 67.092% |
| random/once | 47.833% | 48.313% | 63.662% | 67.097% | 823 | +1 / −0 | 47.833% | 67.097% |
| random/phased | 47.833% | 48.313% | 63.662% | 67.097% | 823 | +1 / −0 | 47.833% | 67.097% |
| A/once | 47.838% | 47.983% | 64.074% | 66.855% | 823 | +2 / −1 | 47.838% | 66.855% |
| A/phased | 47.575% | 47.988% | 63.992% | 66.855% | 823 | +2 / −1 | 47.657% | 66.855% |
| forward/once | 46.558% | 47.312% | 63.497% | 66.751% | 823 | +3 / −2 | 46.558% | 66.751% |
| forward/phased | 46.640% | 47.642% | 63.497% | 66.756% | 821 | +1 / −2 | 46.640% | 66.756% |
| reverse/once | 47.229% | 47.653% | 63.579% | 66.927% | 821 | +0 / −1 | 47.229% | 66.927% |
| reverse/phased | 47.229% | 47.658% | 63.414% | 66.927% | 821 | +0 / −1 | 47.229% | 66.927% |
| joint/once | 46.470% | 46.641% | 63.497% | 66.674% | 822 | +1 / −1 | 46.470% | 66.674% |
| joint/phased | 46.563% | 46.982% | 63.497% | 66.674% | 821 | +0 / −1 | 46.563% | 66.674% |
| full | 46.393% | 48.164% | 63.662% | 67.097% | 827 | +7 / −2 | 46.393% | 67.097% |


| Policy | Roots | Executed nodes | Emitted | Retained | 20 ms roots | Local rank | Stable rank | Residual | Generation ms | Reobserve ms | Ready-to-rank P50/P95 ms | Matrix MB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fixed67 | 0 | 0 | 0 | 0 | 0 | 30 | 2.960 | 0.000 | 0.000 | 0.000 | 0.13 / 0.26 | 0.098 |
| random/once | 16 | 17 | 16 | 2 | 16 | 32 | 2.986 | 0.029 | 1.069 | 0.000 | 2.18 / 4.80 | 0.101 |
| random/phased | 16 | 17 | 16 | 2 | 16 | 32 | 2.986 | 0.029 | 1.051 | 0.000 | 2.14 / 4.63 | 0.101 |
| A/once | 16 | 17 | 16 | 5 | 16 | 36 | 2.958 | 0.082 | 0.796 | 0.000 | 5.69 / 9.53 | 0.106 |
| A/phased | 16 | 17 | 16 | 5 | 16 | 36 | 2.954 | 0.080 | 0.836 | 3.592 | 9.44 / 16.00 | 0.106 |
| forward/once | 16 | 18 | 16 | 5 | 16 | 35 | 2.891 | 0.058 | 0.767 | 0.000 | 5.68 / 9.96 | 0.105 |
| forward/phased | 16 | 18 | 16 | 5 | 16 | 35 | 2.880 | 0.059 | 0.779 | 3.558 | 9.31 / 15.53 | 0.105 |
| reverse/once | 16 | 18 | 16 | 5 | 16 | 35 | 2.873 | 0.063 | 0.764 | 0.000 | 5.67 / 10.14 | 0.105 |
| reverse/phased | 16 | 18 | 16 | 5 | 16 | 35 | 2.871 | 0.061 | 0.788 | 3.562 | 9.34 / 15.94 | 0.105 |
| joint/once | 16 | 18 | 16 | 5 | 16 | 35 | 2.877 | 0.059 | 0.766 | 0.000 | 5.69 / 9.66 | 0.105 |
| joint/phased | 16 | 18 | 16 | 5 | 16 | 35 | 2.868 | 0.059 | 0.786 | 3.629 | 9.39 / 15.90 | 0.105 |
| full | 241 | 248 | 290 | 290 | 241 | — | 3.267 | 0.082 | 3.672 | 0.000 | 4.11 / 7.29 | 0.528 |


Costs and matrix sizes are medians unless marked P95. Response
generation includes compiling and executing the chosen DAG. Node counts
deduplicate within a batch and count the shared provider as two output
blocks. They are logical counts. The response-memory and K budgets
exclude common input and registry metadata preparation. The JSON also
reports ranking, elastic packing and diagnostic oracle costs. Full
local rank uses direct SVD on the MIP sample only.

### Expression gains and retrieval gains


On English, jointly guided phased expansion spends 16 roots and
retains a median of nine new independent response columns. Median
local rank rises from 39 to 47. Relative to fixed 67, it discovers
83 labels and loses 43 in the finite oracle menus. One-pass reverse
has the largest union among the budgeted arms, discovering 90
and losing 44. Full expansion discovers 166 and loses 79. Every
English expansion arm has a smaller best-single-ranked-list oracle
than the fixed 67 control's 82.146%.

Joint phased readout reaches English R@20 of 60.826%, above random
at 60.550% and below fixed 67 at 60.996%. At 20 ms it completes a
median of 12 roots and reaches 60.896%. The dense tensor-IDF readout
is 36.512%; it weights correlated and redundant dictionary columns
alongside the other responses. The frozen production order reaches
64.574% in English and 53.203% in Chinese. Chinese A once and random
reach about 47.84% versus 47.064% for fixed 67 and 46.563% for joint
phased on that repeated cohort.

Joint routing spends about 65% of English roots on relation
operators. Uniform random spends about 71% on signed unit taps.
The joint arm opens no shared-property block in English and
rarely enters interaction paths. It changes the executed graph
but provides no evidence of effective exploration of rare families.
The joint retained response matrix is about 9.3% of the eager
matrix. Joint root generation is 1.24 ms P50 versus 14.66 ms for
the eager graph. Ready-to-rank time is 20.47 ms versus 17.99 ms.
Reobservation alone takes 8.46 ms P50, on top of 7.88 ms for
the initial observer. Search and scheduling consume the saved
kernel time in this implementation.

On English, elastic coverage at 4,096/16,000 units is
36.887%/49.950% for fixed 67, 37.378%/50.328% for joint phased,
and 34.809%/47.873% for full. These values use the same budget
selection rule and are reported separately from static packing.

### MIP


| Policy | Direct interval | Nested interval | Timeouts | Unresolved | 64-profile oracle |
| --- | ---: | ---: | ---: | ---: | ---: |
| fixed67 | 23–23 | 23–23 | 0 | 0 | 19 |
| joint/phased | 23–23 | 23–23 | 0 | 0 | 19 |
| full | 17–23 | 23–23 | 10 | 0 | 17 |


The stratified English sample has 10 questions, 24 labels and
a Top-20 pool ceiling of 23. The signed box is $[-1,1]$, the margin
is 0.001, and each solve has a 0.25-second limit. Inclusion closes
all three intervals at **[23,23]**. Extra rank adds no joint
coverage on this sample. Eager solver timeouts leave its
expressivity unchanged. Median exact local rank on this sample
is 253 for full, 36 for fixed 67 and 41.5 for joint phased.

[Machine-readable results and per-query MIP diagnostics](adaptive-qkv-expansion-results-2026-12-07.json)

## Reproduce

Inputs match the [direction-search replay](qkv-direction-search-2026-12-07.md#reproduce).
The Chinese cohort is a repeated cross-lingual check.

```powershell
$env:OPENBLAS_NUM_THREADS = '1'
$s = 'evals/retrieval/ranking-study'
python -B "$s/adaptive_qkv_replay.py" --en-trace $trace --en-frozen $frozen --en-content $content --zh-trace $zh --out $out
lean "$s/AdaptiveQkvInvariants.lean"
```
