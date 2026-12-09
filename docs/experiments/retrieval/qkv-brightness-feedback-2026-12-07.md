# QKV brightness feedback and evidence selection

[简体中文](qkv-brightness-feedback-2026-12-07.zh-CN.md) · [Terms](qkv-brightness-feedback-2026-12-07.terms.yaml)

This experiment unifies forward direction generation, reverse reachability,
brightness transport and budgeted evidence selection in one offline graph.
The frozen production order and simple address pooling are the primary
comparisons. Inference uses no evidence labels and has no weight training.
The constants are fixed experimental choices, including the bandwidth,
beam count, damping and elastic penalty.

The [direction-search follow-up](qkv-direction-search-2026-12-07.md)
uses illumination to schedule exploration and independently varies the
direction bank and its probability weights.

## Data, responses and directions

The [QKV factorization](scorecard-qkv-factorization-2026-12-06.md) supplies
the matching sources and generators. The original 58 columns are response
providers. The 67-column realization adds the existing offset and relation
banks. The earlier 81-column realization appends the 23 shared relations
to the 58 providers. The 258-column menu selects existing generated DAG
outputs, and the full offset view expands a signed address axis across
six response channels. These are views of the same candidate-addressed
program. Only the 67-column realization is scored in this experiment.

The shared relation provider remains in
[shared_property_space.py](../../../evals/retrieval/ranking-study/shared_property_space.py).
Its lexical group reads sparse TF, presence and saturation on the matched
query terms, then applies weighted sums, ratios and a maximum. Its temporal
group reads masked event and mention intervals and applies endpoint
comparisons, distance, intersection and reductions. Its shared-property
group contracts masked $4\times4$ query and memory tensors using cosine,
mean products, signed differences or RMS. Pairwise interactions use
the same multiply, reduction and mask operations. The feedback graph
reads the masked shared-property tensors directly. Its explicit cross-space
map is the existing $\Sigma_{RM}(Q-P_M)$, evaluated with the query
property mask. It therefore has no need to materialize the 23 relation
score columns or the full offset dictionary.

Let $U$ be the range-normalized candidate response, $T$ the matrix
of orthonormal rows spanning $A$, the forward residuals and up to four
existing reverse spectral modes, and $Z=(U-\overline U)T^\top$.
For compact coordinates $a,b$, scores are $Z(a+b)$. The corresponding
weights in $U$ coordinates are $T^\top(a+b)$. Raw-coordinate weights
divide by the active column ranges. Constant columns supply no ranking
differences. The projected anchor is scaled to unit length. The query
property space has separate axes and never serves as a direct weight vector.

## Candidate-cone intersection and feedback

There are four initial beam centers. One is zero, and three are existing
forward residuals for contrast, property gap and neighbor complement,
projected into compact coordinates and scaled by one half. Each center
receives 16 fixed antithetic Gaussian offsets. Pure brightness uses the
same 64 offsets with every center at zero. The frozen draw bank supplies
a repeatable numerical quadrature, and each draw independently ranks
the entire candidate set with the memory-ID tie rule.

For $G_{ij}=\mathbf1[\mathrm{rank}_{a+b_j}(i)\le K]$ and normalized draw
weights $p$, $L=Gp$. The candidate-conditional direction is

$$
\overline b_i=\frac{\sum_j G_{ij}p_jb_j}{L_i},
$$

with zero when $L_i=0$. The membership event is exactly $b_j\in\Omega_i-A$
on the sampled support. For $N\ge K$, $\sum_i L_i=K$, since each
column of $G$ has $K$ ones. For smaller pools the mass is $N$.
The continuum probability is estimated from this fixed bank.

The fixed-threshold Gaussian control follows round 4. Its competitor
variant averages pairwise probabilities against a small nominal cutoff
window. For rival $j$, the standardized difference uses
$\sigma\lVert z_i-z_j\rVert_2$, which accounts for the common perturbation
moving both scores. It excludes self-competitors and shifts a scalar
intercept until the expected total is $K$. Individual rank memberships
still depend jointly on all competitors. Calibration cannot establish parity.

Within each beam, conditional draw weights give a candidate response
$V_L$ on the same address axis as the lexical and temporal channels.
The relation plan averages available row-normalized turn, time and session
edges. It uses identity on isolates, honors existing eligibility masks
and uses the same sparse relation contraction as the QKV bank. Fusing
the fixed linear maps into one CSR operator preserves the result.
The propagated response need not have total mass $K$. Each lane is
renormalized into a candidate pooling measure before feedback.

The draw distribution is updated via the candidate/draw intersection
$G^\top P$. The direction update feeds a pooled conditional residual
and $PZ$ back to each initial center after Euclidean normalization.
Damping uses a half step on both the direction centers and probabilities.
Variants remove transport, remove damping, hold probabilities fixed,
or pool all beams before computing feedback. All compare with the
same initial joint state. No propagation term is added to final scores
in the feedback arms. The direct propagated readout is a separate control.

If a feedback map is contractive in a common norm with constant $c<1$,
the damped map with rate $\eta$ has a Lipschitz bound
$1-\eta+\eta c<1$. Hard ranking can change at a tie, and this graph
has no established global contraction bound. We measure successive
and lag-two brightness differences, direction displacement, effective
draw count, beam disagreement and correctness mass after inference.
[Lean identities](../../../evals/retrieval/ranking-study/BrightnessGraphInvariants.lean)
verify finite mass and residual translation over integer arithmetic.
Unit tests cover broadcasts, sparse plan parity, masks, ties and budgets.

## Dynamic evidence budget

The static control ranks by brightness and packs whole statements.
Dynamic selection consumes branch and query-term deficits after each
choice. The elastic ablation adds the marginal quadratic budget cost
$0.4[\Phi((c+l_i)/C)-\Phi(c/C)]$ to the selection objective as a
penalty. The last arm also removes selected entries from the beam state
and propagates residual brightness before the next choice. The loop
continues until no statement fits. Budget costs use actual UTF-16
statement length with the existing ranking-study evidence protocol.

## Measurements

### English full replay


| Arm | R@5 | R@10 | R@20 | R@50 | Any@20 | All@20 | char4096 | char16000 | P50/P95 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `production` | 47.23% | 57.10% | 64.57% | 75.23% | 79.97% | 59.05% | 59.24% | 69.16% | — |
| `simplePool` | 42.77% | 52.55% | 62.70% | 73.76% | 78.23% | 58.01% | 56.49% | 67.88% | 1.00 / 1.57 |
| `A` | 41.93% | 52.47% | 61.00% | 72.34% | 76.99% | 56.26% | 55.59% | 66.29% | 0.98 / 1.55 |
| `forwardAB` | 41.47% | 51.59% | 60.79% | 72.31% | 77.01% | 56.10% | 55.19% | 66.29% | 2.05 / 3.28 |
| `reverseLOO` | 40.00% | 50.57% | 59.98% | 71.85% | 76.77% | 54.55% | 55.55% | 67.71% | 1.45 / 2.29 |
| `fixedApprox` | 41.66% | 52.66% | 61.00% | 72.86% | 76.99% | 56.26% | 54.97% | 66.30% | 3.96 / 6.28 |
| `competitiveApprox` | 41.82% | 52.25% | 60.66% | 69.67% | 77.27% | 55.55% | 54.47% | 64.23% | 6.27 / 9.57 |
| `pureBrightness` | 41.42% | 51.75% | 61.42% | 71.96% | 77.49% | 56.54% | 54.22% | 65.69% | 5.73 / 8.85 |
| `joint0` | 39.94% | 51.28% | 61.07% | 71.04% | 77.45% | 56.26% | 54.93% | 65.59% | 5.69 / 8.71 |
| `dampedMulti1` | 36.48% | 49.18% | 60.82% | 71.94% | 77.22% | 55.75% | 54.61% | 65.84% | 9.59 / 14.42 |
| `dampedMulti2` | 35.51% | 48.43% | 60.31% | 72.17% | 76.50% | 55.59% | 54.39% | 65.81% | 11.48 / 17.28 |
| `dampedMulti4` | 34.39% | 47.94% | 60.30% | 72.09% | 76.48% | 55.63% | 53.58% | 65.61% | 15.35 / 23.08 |
| `dampedMulti8` | 34.28% | 47.69% | 60.21% | 72.23% | 76.52% | 55.66% | 53.17% | 65.58% | 22.75 / 34.44 |
| `unpropagated8` | 37.05% | 49.87% | 60.92% | 72.40% | 76.96% | 56.07% | 54.14% | 65.82% | 19.97 / 29.90 |
| `undamped8` | 34.05% | 47.67% | 60.08% | 72.23% | 76.35% | 55.59% | 53.27% | 65.64% | 22.74 / 34.20 |
| `residualOnly8` | 35.60% | 48.51% | 59.96% | 71.51% | 76.40% | 55.49% | 53.54% | 65.47% | 22.91 / 33.80 |
| `pooled8` | 34.35% | 47.98% | 60.25% | 72.27% | 76.43% | 55.87% | 53.31% | 66.00% | 22.89 / 33.82 |
| `propagatedReadout` | 37.30% | 47.22% | 58.66% | 70.06% | 75.79% | 54.41% | 53.69% | 65.34% | 7.63 / 11.50 |
| `dynamicResidual` | 34.65% | 46.50% | 58.81% | 71.54% | 75.49% | 54.34% | 51.79% | 63.56% | 26.52 / 39.72 |
| `elastic` | 34.65% | 46.50% | 58.81% | 71.54% | 75.49% | 54.34% | 40.80% | 53.06% | 31.85 / 47.85 |
| `elasticRepropagate` | 34.22% | 40.39% | 45.65% | 52.26% | 66.45% | 38.72% | 40.42% | 53.38% | 53.88 / 104.36 |


### Chinese repeated check


| Arm | R@5 | R@10 | R@20 | R@50 | Any@20 | All@20 | char4096 | char16000 | P50/P95 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `production` | 37.55% | 45.87% | 53.20% | 62.79% | 64.88% | 45.88% | 56.55% | 65.39% | — |
| `simplePool` | 27.96% | 37.65% | 47.06% | 61.14% | 62.16% | 39.02% | 51.15% | 64.65% | 0.54 / 0.80 |
| `A` | 26.12% | 37.61% | 47.06% | 57.79% | 61.21% | 38.68% | 48.15% | 63.66% | 0.53 / 0.79 |
| `forwardAB` | 25.86% | 37.34% | 47.39% | 58.62% | 61.03% | 39.64% | 47.98% | 63.91% | 1.08 / 1.67 |
| `reverseLOO` | 19.31% | 31.16% | 42.21% | 54.63% | 55.32% | 34.09% | 44.77% | 62.59% | 0.80 / 1.23 |
| `fixedApprox` | 24.19% | 36.19% | 47.06% | 58.55% | 61.21% | 38.68% | 47.58% | 64.16% | 2.25 / 3.50 |
| `competitiveApprox` | 25.95% | 37.60% | 47.75% | 59.35% | 62.33% | 39.47% | 48.75% | 64.24% | 2.96 / 4.51 |
| `pureBrightness` | 24.29% | 36.27% | 47.31% | 58.72% | 61.99% | 38.68% | 47.32% | 64.16% | 2.77 / 4.16 |
| `joint0` | 28.15% | 38.79% | 48.25% | 58.96% | 62.77% | 39.65% | 48.97% | 64.57% | 2.74 / 4.21 |
| `dampedMulti1` | 28.63% | 39.91% | 49.61% | 59.55% | 63.42% | 41.25% | 50.48% | 65.31% | 4.40 / 6.66 |
| `dampedMulti2` | 28.60% | 40.16% | 49.86% | 59.72% | 63.09% | 41.57% | 49.73% | 65.56% | 5.00 / 7.42 |
| `dampedMulti4` | 27.27% | 39.80% | 49.70% | 59.79% | 62.94% | 41.58% | 50.40% | 65.64% | 6.13 / 9.02 |
| `dampedMulti8` | 26.14% | 39.80% | 49.87% | 60.06% | 63.26% | 42.04% | 49.47% | 65.39% | 8.34 / 12.25 |
| `unpropagated8` | 25.79% | 37.53% | 47.71% | 58.79% | 61.96% | 39.62% | 48.41% | 64.65% | 7.02 / 10.14 |
| `undamped8` | 26.22% | 39.55% | 49.80% | 60.15% | 63.26% | 42.05% | 49.47% | 65.48% | 8.18 / 12.10 |
| `residualOnly8` | 28.48% | 40.76% | 49.78% | 59.80% | 62.94% | 41.89% | 49.72% | 65.15% | 8.37 / 12.01 |
| `pooled8` | 26.23% | 39.81% | 49.97% | 60.06% | 63.27% | 42.05% | 49.14% | 65.64% | 8.33 / 12.44 |
| `propagatedReadout` | 19.08% | 28.88% | 40.49% | 52.93% | 55.40% | 31.10% | 42.13% | 60.94% | 3.81 / 5.95 |
| `dynamicResidual` | 18.91% | 28.25% | 46.61% | 58.89% | 60.29% | 38.90% | 40.66% | 64.07% | 11.26 / 16.36 |
| `elastic` | 18.91% | 28.25% | 46.61% | 58.89% | 60.29% | 38.90% | 31.16% | 54.01% | 13.64 / 20.51 |
| `elasticRepropagate` | 17.47% | 23.77% | 29.50% | 32.72% | 47.42% | 19.26% | 30.61% | 53.51% | 17.40 / 27.52 |


### Calibration and feedback dynamics

Against exact Top-20 frequencies over the same finite draws, the English
mean absolute error falls from 0.0544 for the fixed threshold to 0.0397
for the competitive approximation. Absolute total-mass error falls from
22.09 to 0.000047, while Spearman correlation falls from 0.710 to 0.624
and R@20 from 61.00% to 60.66%. In Chinese, MAE improves from 0.0827 to
0.0629 and correlation falls from 0.856 to 0.829.

English evidence brightness on the damped multibeam path at steps
0, 1, 2, 4 and 8 is 4.805%, 5.524%, 5.826%, 6.030% and 6.097%. R@5 falls
from 39.94% to 34.28% and R@20 from 61.07% to 60.21%, while R@50 rises
from 71.04% to 72.23%. The increase in evidence brightness is useful
for a broader window, with reduced early ranking quality. Median
per-step brightness distance falls from 0.2644 to 0.0075 and direction
displacement from 0.2500 to 0.0064. Beam disagreement falls from 0.368
to 0.289 with about 59 effective draws still active. The final median
lag-two distance is 0.0170. Those changes describe slowdown on the
observed trajectory. Chinese R@20 on the same arm rises from 48.25%
to 49.87%, still 3.33 points below production. The pooled arm reaches
60.25% in English and 49.97% in Chinese.

### Selection, cost and reachability

Under the English 4,096-character budget, dynamic deficits reduce term
Jaccard redundancy from 0.082 for the static step-eight order to
0.074, with coverage falling from 53.17% to 51.79%. The elastic
penalty lowers it to 40.80%, reducing mean usage from 4,083 to
4,050 code units. At 16,000 it lowers coverage from 63.56% to
53.06% with usage from 15,987 to 15,913. Repropagating after each
pick further reduces early ranking quality and costs more.

Projected response and one retained state occupy 466,784/631,760 bytes
P50/P95 in English and 171,968/181,800 in Chinese. The result file
includes per-round costs and state changes, actual budget consumption,
redundancy and corpus-level coverage. Production timings are omitted
because its orders were already captured.

Three deterministically spaced questions per English corpus yield 15
questions with 34 labels and a pool ceiling of 31. The threshold MIP
uses the active normalized response columns with signed weights in
$[-1,1]$, a 0.001 separation and a 0.25-second limit. Solver bounds
and replayed witnesses close the interval at **[31, 31]** with no
timeouts or unresolved queries. The best per-query coverage among
64 directions totals **29** at each of steps zero and eight. Two
pool-feasible labels remain beyond this menu on the sample. The
larger-sample continuous optimum, adaptive beam counts and global
feedback convergence remain open.

[Machine-readable results and per-query MIP diagnostics](qkv-brightness-feedback-results-2026-12-07.json)

## Reproduce

Reuse the frozen #222 inputs. The Chinese cohort is a repeated
cross-lingual check. P50/P95 rank times start with response and property
inputs ready, and budget arms include the two budget selections.
The state memory counter records the projected response and one
retained ray state. It excludes input storage and process RSS.

```powershell
$env:OPENBLAS_NUM_THREADS = '1'
$s = 'evals/retrieval/ranking-study'
python -B "$s/brightness_graph_replay.py" --en-trace $trace --en-frozen $frozen --en-content $content --zh-trace $zh --out $out
lean "$s/BrightnessGraphInvariants.lean"
```
