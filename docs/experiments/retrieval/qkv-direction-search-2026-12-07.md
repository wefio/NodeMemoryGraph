# Search directions with QKV illumination

[简体中文](qkv-direction-search-2026-12-07.zh-CN.md) · [Terms](qkv-direction-search-2026-12-07.terms.yaml)

This experiment tests illumination as a search schedule. It advances the
[brightness feedback study](qkv-brightness-feedback-2026-12-07.md).
The deployment-style readout uses the scores of chosen directions and
the existing candidate tie rule. Illumination contributes search state.

The [adaptive expansion follow-up](adaptive-qkv-expansion-2026-12-07.md)
uses observation directions to schedule generator roots and measures
which newly executed responses extend the candidate span.

## Geometry and execution contract

All arms share the same frozen 67-column QKV realization, candidate set,
column normalization, common direction $A$ and compact orthonormal
basis $T$ from forward residuals and reverse modes. The 58, 81, 258
and full-offset realizations remain alternative expansions of the
[operator graph](scorecard-qkv-factorization-2026-12-06.md). The
current arm changes the search schedule while fixing the response
providers. In compact coordinates the response is $Z=(U-\bar U)T^\top$
and candidate scores are $Z(a+b)$. Score comparisons use memory ID
to resolve equal scores.

For any candidate $i$, let $d_{ij}=z_i-z_j$. The residual region is a
union over sets of at most $K-1$ candidates allowed ahead of $i$:

$$
\Omega_i^{(K)}-a =
\bigcup_{|J|\le K-1}\bigcap_{j\notin J\cup\{i\}}
\{b:d_{ij}^\top(a+b)\ge 0\}.
$$

For a rival whose ID wins a tie, the inequality is strict. Exact
membership is computed by the shared Top-$K$ kernel. A single
pairwise constraint offers a cheaper proposal. For target $i$,
nominal cutoff rival $j$, seed $b_0$ and positive margin $\epsilon$,
its closest feasible point when $d_{ij}\ne0$ is

$$
b^\star=b_0+
\frac{[\epsilon-d_{ij}^\top(a+b_0)]_+}{\|d_{ij}\|^2}d_{ij}.
$$

If the seed is infeasible, Cauchy–Schwarz shows that the smallest
displacement is along $d_{ij}$. The projection only addresses
one rival. Sampling perturbations and the common radius cap can
also move a proposal across its boundary, so the exact hit matrix
is the final membership check.

## Matched exploration

Each arm receives 64 proposals in batches of eight. The first batch
is the same coarse Gaussian pilot with the same scores and hit sets.
Later batches share random draws and the same residual radius cap.

| Schedule | Proposal mechanism after the pilot |
| --- | --- |
| Random | Gaussian residual around zero |
| Forward | Existing forward pool centers with full-width perturbations |
| Reverse | Project around a single cutoff rival. Candidate priorities use fixed response utility divided by prior visits and targeting attempts |
| Mixture | Fixed forward/reverse split, with full-width perturbations and no hit-conditioned target priorities |
| Bidirectional | Recompute draw affinity $G^\top q$, where $q_i$ is response utility discounted by visits. Read the conditional residual only for selected targets and propose around those projections and high-affinity observed rays |

The bidirectional refinement uses half-width perturbations. Two
consecutive batches with no new candidate addresses switch the next
batch back to broad sampling. This rule detects exhausted address
coverage at the current resolution. It is a budget-allocation
heuristic. Candidate rows are accessed on demand for reverse
projections, and no new evaluation columns or large offset
expansions are generated. Runtime inputs are label-free.

The common readout chooses a direction by the utility of its
Top-20 set. Utility is the frozen $A$-independent p90 excess
pool statistic. A secondary readout greedily selects four
directions by marginal utility over addresses and interleaves
their actual score orders. Budgeted selection uses those score
responses and query-term deficits with the existing elastic
cost. All schedules use identical policies. Labels are only
read by diagnostics after directions have been scored.

Search clocks start from ready common responses and basis. They
charge proposal generation, dot products, sorting and search
state updates. Equal-time results take complete batches at
2, 5 and 20 ms, with the common $A$ order as fallback when
no batch fits. Selection and budget costs are reported separately
from these caps. For $N$ candidates, compact dimension $r$ and
$m$ proposals a full sort costs $O(mN\log N)$, scoring costs
$O(mNr)$ and retained score/hit storage costs $O(mN+Nr)$.
History reductions cost $O(Nm)$ per adaptive batch. Projections
read only the selected rows and cutoff rival and cost $O(r)$
per target after selection. These bounds apply to this reference
implementation and exclude upstream QKV matching.

## Evidence diagnostics and feedback attribution

Search quality uses the union of hit labels across directions,
the best single direction, the best two-direction union, and the
earliest draw improving on $A$. The pair union can occupy up to
40 positions. The same evidence metric is measured for the fixed
label-free readouts. Count and time comparisons report new and
lost labels versus the paired random menu. The continuous signed
box MIP is sampled on the established fixed-response protocol.
Its solver intervals and strict witnesses have separate fields
from the finite-menu maxima.

For the earlier eight-step path, we cross $G_0,G_8$ with $p_0,p_8$.
At fixed $G$, positive reweighting preserves the reachable label
union. Moving the sampled centers can change it. The four
counterfactuals compare probability mass, brightness rankings,
single and pair search oracles, and the same label-free portfolio
readout based on the direction score matrix. Because the same
antithetic offsets are used in both frames of the earlier path,
the weight substitution couples corresponding draws.

[Lean](../../../evals/retrieval/ranking-study/DirectionSearchInvariants.lean)
verifies positive reweight support invariance, the diminishing
per-address marginal coverage condition and a counterexample to
using one rival as a complete certificate. The study's quantitative
rank and retrieval results are empirical.

## Measurements

### Full English replay


| Schedule | Single oracle | Two-ray union oracle | Reachable labels | Gain / loss vs random | Search P50/P95 ms | Single readout R@20 | Four-ray readout R@20 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| random | 79.263% | 84.943% | 4452 | +0 / −0 | 1.97 / 3.51 | 62.147% | 57.554% |
| forward | 79.776% | 85.705% | 4503 | +95 / −44 | 1.94 / 3.49 | 62.044% | 57.079% |
| reverse | 80.116% | 86.134% | 4550 | +131 / −33 | 2.61 / 4.66 | 61.587% | 57.571% |
| mixture | 79.857% | 85.725% | 4505 | +98 / −45 | 2.56 / 4.63 | 62.081% | 56.886% |
| bidir | 78.355% | 83.006% | 4298 | +52 / −206 | 2.93 / 5.31 | 61.903% | 58.000% |


| Schedule | 2 ms oracle / R@20 | 5 ms oracle / R@20 | 20 ms oracle / R@20 | 2 ms median draws |
| --- | ---: | ---: | ---: | ---: |
| random | 79.138% / 62.064% | 79.263% / 62.147% | 79.263% / 62.147% | 64 |
| forward | 79.550% / 61.916% | 79.776% / 62.044% | 79.776% / 62.044% | 64 |
| reverse | 79.538% / 61.575% | 80.035% / 61.587% | 80.116% / 61.587% | 48 |
| mixture | 79.420% / 61.877% | 79.857% / 62.055% | 79.857% / 62.081% | 48 |
| bidir | 77.451% / 61.847% | 78.274% / 61.895% | 78.355% / 61.903% | 40 |


### Repeated Chinese check


| Schedule | Single oracle | Two-ray union oracle | Reachable labels | Gain / loss vs random | Search P50/P95 ms | Single readout R@20 | Four-ray readout R@20 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| random | 64.959% | 66.663% | 785 | +0 / −0 | 0.63 / 1.50 | 46.640% | 45.254% |
| forward | 65.113% | 66.735% | 786 | +5 / −4 | 0.62 / 1.46 | 45.948% | 44.357% |
| reverse | 65.124% | 67.361% | 793 | +10 / −2 | 1.04 / 2.54 | 46.811% | 43.771% |
| mixture | 65.113% | 66.735% | 786 | +5 / −4 | 0.98 / 2.40 | 46.031% | 44.610% |
| bidir | 64.168% | 65.108% | 767 | +2 / −20 | 1.28 / 3.23 | 46.630% | 45.139% |


| Schedule | 2 ms oracle / R@20 | 5 ms oracle / R@20 | 20 ms oracle / R@20 | 2 ms median draws |
| --- | ---: | ---: | ---: | ---: |
| random | 64.959% / 46.640% | 64.959% / 46.640% | 64.959% / 46.640% | 64 |
| forward | 65.113% / 45.948% | 65.113% / 45.948% | 65.113% / 45.948% | 64 |
| reverse | 64.954% / 46.893% | 65.124% / 46.811% | 65.124% / 46.811% | 64 |
| mixture | 65.025% / 46.036% | 65.113% / 46.031% | 65.113% / 46.031% | 64 |
| bidir | 63.992% / 46.552% | 64.168% / 46.630% | 64.168% / 46.630% | 64 |


With 64 draws, reverse search finds 131 labels missed by random and loses
33. Its single-direction oracle improves by 0.853 percentage points. A
direction improves on $A$ on 809 questions, compared with 795 for random.
The conditional median first-improvement draw is six for both, within
the shared pilot. The corresponding search times are 0.305 and 0.260 ms.
At 2 ms, forward and reverse have similar single-direction oracles;
reverse completes a median of 48 draws. The fixed English readout is led
by random. Production reaches 64.574%. In the repeated Chinese check,
reverse readout reaches 46.811%, random reaches 46.640% and production
reaches 53.203%. The English four-ray interleaving and elastic packing
arms trail their single-ray or static-budget counterparts. The complete
measurements include budget usage, redundancy and per-corpus results.

Bidirectional refinement finds 52 previously missed labels and loses
206 relative to random. Every arm has a median of 64 distinct Top-20
sets. Bidirectional broad restarts average just 0.0049 batches per
English query. New address sets can coexist with reduced evidence
coverage. On the 100-question matched ablation, changing only the
refinement width from 0.5 to 1.0 raises reachable labels from 165 to
174 and the single oracle from 83.815% to 85.955%. This isolates a cost
of early concentration. Full-width bidirectional ranking on the full
cohort remains unmeasured.

The English bidirectional retained arrays average 335,542 bytes per
query. Common preparation has 5.86/10.03 ms P50/P95 including the
historical pilot reused by counterfactual attribution. The 2, 5
and 20 ms caps apply to the new direction search.

### Previous feedback counterfactual


| Intervention | Evidence mass | Reachable labels | Light R@5 | Light R@20 | Light R@50 | Four-ray score R@20 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| original | 4.805% | 4517 | 39.941% | 61.065% | 71.043% | 56.870% |
| reweight | 5.275% | 4517 | 38.670% | 60.897% | 71.621% | 56.870% |
| move | 5.714% | 4375 | 35.993% | 60.412% | 71.852% | 57.393% |
| both | 6.097% | 4375 | 34.282% | 60.214% | 72.228% | 57.393% |


Probability reweighting alone raises evidence brightness from 4.805%
to 5.275%, preserving all 4,517 reachable labels. Moving directions
adds 47 labels and loses 189. Together these changes concentrate
brightness on evidence while reducing brightness-based R@5 and R@20.
Interleaving actual directional scores yields R@20 of 57.393%, up
from 56.870% before the move. This separates discovery of some new
evidence, net contraction of the direction bank, and a further
ranking effect from the scalar readout. The repeated Chinese union
moves from 789 to 790, with six new labels and five lost.

The stratified 15-question English MIP sample has 34 labels and a pool
ceiling of 31. In the active normalized 67-column space the signed box
is $[-1,1]$, with a 0.001 margin and 0.25-second limit. Bounds and
replayable witnesses close the interval at **[31,31]**, with one
timeout and zero unresolved queries. Each finite menu finds a
per-query total of 29. Adaptive expansion of the QKV generator
beyond the present response bank remains untested.

[Machine-readable results](qkv-direction-search-results-2026-12-07.json) · [Paired bandwidth ablation](qkv-direction-search-bandwidth-2026-12-07.json)

## Reproduce

The English full trace and repeated Chinese trace use the same
inputs as the [brightness replay](qkv-brightness-feedback-2026-12-07.md#reproduce).

```powershell
$env:OPENBLAS_NUM_THREADS = '1'
$s = 'evals/retrieval/ranking-study'
python -B "$s/direction_search_replay.py" --en-trace $trace --en-frozen $frozen --en-content $content --zh-trace $zh --out $out
python -B "$s/direction_search_replay.py" --en-trace $trace --en-frozen $frozen --en-content $content --bandwidth-ablation --out $ablation
lean "$s/DirectionSearchInvariants.lean"
```
