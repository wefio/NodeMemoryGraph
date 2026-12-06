# Factorized QKV response generation

[简体中文](scorecard-qkv-factorization-2026-12-06.zh-CN.md) · [Terms](scorecard-qkv-factorization-2026-12-06.terms.yaml)

The offline study asks whether a small set of matching and evaluation
operations can generate a larger response space, and whether the larger
space improves evidence discovery for a fixed search budget. It uses the
same 2,639 questions, authorized full-corpus candidates, and 5,365 label
instances as the [previous QKV study](scorecard-qkv-2026-12-06.md).

## Representation and contracts

For this study Q is a match, K is an evaluator, and V is a response.
A first-stage match factors as $M(A(D(X)),q)$. $D$ selects a tensor and its
statistics, $A$ determines legal addresses, and $M$ evaluates a local
matching predicate or function. An address can also act on an earlier
$V$. A second-stage node may have multiple inputs. The evaluator
preserves the candidate axis and may reduce field, term, offset,
relation, or selected-set axes, depending on its contract.

| Data | Valid match and intermediate axes | Evaluation examples |
| --- | --- | --- |
| Field frequency and token positions | term equality on candidate × term × field or position | length correction, IDF-weighted saturation, presence, distinct-term span |
| Event and mention intervals | interval equality or intersection on candidate × interval pair | interval-key saturation, endpoint distance, coverage, cutoff |
| Stored semantic vectors | dot/cosine on candidate × chunk | max/mean, cohort calibration |
| Attributes and structure | comparison and indexed reads on candidate × attribute or query anchor | conditional scores and recency |
| Candidate-aligned response | signed offset index or sparse typed relation | contraction, local saturation, pairwise interaction |
| Selected-set state | adjacency or set intersection on candidate × selected candidate | max adjacency and negative overlap penalty |

The [typed implementation](../../../evals/retrieval/scorecard-study/qkv_factor.py)
defines axes, operator arity, and valid parameters. The result artifact
enumerates all 60 original directions, the nine prior additions,
and the generated DAGs. Twenty-four old columns are independently
recomputed through the previous QKV implementation. The other 36
retain their original capture or evaluator, including the two dynamic
scores. Eight prior offset kernels retain dense–sparse parity checks.
The ninth retains its sparse relation composition. The first-stage data
contracts distinguish sources, but the generator starts from already
matched candidate responses. Raw FTS, chunk embeddings, and positional
or temporal matches are outside its replacement scope.

The staged generator takes six responses, covering lexical saturation,
vector similarity, term coverage, term position, and two temporal
sources. It crosses them with signed offsets, boundary normalization,
and short or full-component windows. It also applies available sparse
relations, composes turn and time in both orders, moves saturation
before and after turn mixing, and crosses input pairs with product,
maximum and directed difference. Admissible combinations preserve
candidate alignment. Commutative arguments are sorted and idempotent
maxima and self-differences simplify before execution.

## Addressing, equivalence and execution

Pointwise matching commutes with a pure gather when it uses the same
query and source-independent parameters at every address. With zero
padding, the matching map must also preserve zero, or the mask must
follow matching. A fixed linear term projection commutes with a fixed
relation contraction on a different axis, $P(Xw)=(PX)w$. Neighbor
saturation depends on the order because a nonlinear map does not
distribute over arbitrary sums or averages. Relation order matters
unless the matrices commute. Session boundaries and missing turns
restrict the signed-offset gather to each connected run. Irregular
edges are evaluated through sparse relation matrices.

An unrestricted linear kernel on one channel and a fixed finite
offset domain spans exactly the columns of its unit-tap response
matrix. For each offset $d$, a unit tap isolates $M_{:,d}$ and any
kernel is their linear combination. The experiment checks all signed
nonzero offsets on one event-coverage lane across the cohort. It
does not extend this certificate to nonlinear or narrow parametric
families, or conflate signed offsets with graph walks.

Let $P_h$ be the fixed linear map for offset tap bank $h$, after its
own mask and optional absolute active-mass normalization. Let $w_{hc}$
be fixed mixing coefficients for response $s_c$. The fused plan is

$$
\sum_{h,c} w_{hc} P_h s_c =
\begin{bmatrix}\sum_h w_{h1} P_h & \cdots & \sum_h w_{hC} P_h\end{bmatrix}
\begin{bmatrix}s_1 \\ \vdots \\ s_C\end{bmatrix}.
$$

Merging raw signed kernels before their separate absolute normalizers
can change the function. Nonlinear and selected-state-dependent
operators cannot enter this fusion rule without an additional proof.
[Lean checks](../../../evals/retrieval/scorecard-study/QkvFactorization.lean)
cover matching/gather commutation with explicit mask conditions,
integer distributivity, canonical max, and finite counterexamples.

The generator shares source responses, caches DAG intermediates and
applies every offset map to a block of source channels. On 151 captured
topologies and seven seeded synthetic signal repetitions per store, the
108-output linear bank plus weighted sum took 0.990 ms P50. A precompiled
one-output CSR plan took 0.042 ms P50 with maximum error 1.99e-13.
Building the fused plan took 11.475 ms P50 and retained 382 kB P50.
These timings start with ready input responses and fixed coefficients.
Compiling per query can cost more than materializing the bank.
The benchmark preserves each tap bank's original boundary semantics.

## Space and retrieval controls

The grammar attempted 246 legal graphs and reduced them to 216
syntactically canonical graphs. Adding their columns to the 67 static
control columns yielded 255 distinct nonconstant positive response rays
on this capture. Deduplication used candidate-centered S20 responses.
Every retained ray keeps a list of interchangeable provenance paths.
An ablation removes a ray when every recorded path uses the deleted
component. Undiscovered replacement expressions are outside this test.

| Space | Centered global S20 rank | Median query-local slot-26 rank |
| --- | ---: | ---: |
| Original | 53 | 30 |
| Prior QKV | 62 | 39 |
| Generated | 203 | 126 |

The S20 rank tolerance was relative 1e-10. Of 216 generated columns,
191 had a relative orthogonal residual above 1e-10 against the prior
space. They added 141 dimensions jointly. Twelve other columns lay in
the prior span to that tolerance but had positive-cone residual above
1e-8. Those are empirical NNLS tests against the old generators.
The unrestricted 240-offset event-coverage dictionary had numerical
rank 84 at relative singular-value tolerance 1e-6, estimated via its
Gram matrix. That experiment analyzes a single fixed lane separately
from the generated grammar.

### Complete signed-offset dictionary across six channels

The follow-up traverses every available nonzero signed offset for all
six input channels. It centers each tap response within its query,
then sums the resulting Gram contributions across the same 2,639
queries and 151 stores. An offset absent from a store has a zero
column there. The maximum distance is 120, so the joint dictionary
has 1,440 columns, of which 1,084 are nonzero.

| Channel | Channel alone | Remaining rank after removing channel |
| --- | ---: | ---: |
| Lexical saturation | 240 | 826 |
| Semantic similarity | 240 | 826 |
| Query term coverage | 240 | 826 |
| Term proximity | 240 | 826 |
| Event query coverage | 84 | 982 |
| Mention endpoint similarity | 22 | 1,044 |

The joint numerical rank is 1,066 at relative singular-value
tolerances 1e-6 and 1e-7, and 1,064 at 1e-5. Every subset uses the
same cutoff relative to the joint largest singular value. Past and
future separately have rank 533 at 1e-6. Symmetric windows of
radii 4, 16, 32 and 64 have ranks 48, 182, 342 and 618. At this
resolution, the channel ranks sum to the joint rank, and each
leave-one-channel-out rank loses exactly its standalone rank.

This is the numerical span of fixed linear mixtures of the full
unit-tap dictionary. It excludes the zero-offset passthrough and
does not include row-dependent renormalization of fitted kernel
weights. It is a separate, query-centered response matrix from the
203-rank S20 graph space. Retrieval, cone sampling and joint
reachability below still evaluate the original generated menu.
[Offset spectra and subset ranks](scorecard-qkv-factorization-offset-span-2026-12-06.json)

The [matched offset retrieval follow-up](scorecard-qkv-offset-retrieval-2026-12-06.md)
evaluates the full dictionary and the radius subsets under common search budgets.

For retrieval and MIP, the comparison fixes the score to slot 26 and
omits the two dynamic features. Curves stay in the S20 rank analysis.
The optimizer receives the original generators for the 53- and
62-dimensional arms to preserve their positive cones. Each sampled
arm independently generates 64 profiles per question. Signed weights
sample the local orthonormal score span. The nonnegative menu mixes
one-, four-, eight-, sixteen- and full-support random profiles over
max-absolute centered response columns. Both menus keep memory ID as
the tie-break. The per-question best of these profiles uses offline
labels. The label-free control instead averages normalized responses.
Reachability counts the union of labels hit across a menu. Recall is
the mean of dataset-level covered/gold ratios.

The character experiment traverses the same static order, charging
the actual UTF-16 length of each atomic statement. It skips statements
that exceed the remaining budget. The 4,096 and 16,000 budgets count
statement text only. Metadata, assembled headers and display markup
belong to the product surface and are outside this experiment.

## Retrieval and ablation results

| Space | Nonnegative R@20 | Nonnegative reachable labels | Signed R@20 | Signed reachable labels | Fixed-policy R@20 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Original | 78.851% | 4,440 | 78.183% | 4,902 | 61.583% |
| Prior QKV | 80.381% | 4,517 | 77.423% | 4,907 | 61.340% |
| Generated | 82.296% | 4,746 | 73.914% | 4,987 | 59.050% |

The generated space adds 229 sampled reachable labels in the
nonnegative arm by net count. The signed menu hits more labels
across profiles but covers fewer simultaneously in its best profile.
Within the nonnegative menu the 4,096/16,000 character results rise
from 74.791%/83.664% to 77.005%/86.457%. The corresponding signed
results fall from 73.153%/83.216% to 69.897%/80.587%.

The 2 ms cap charges application of the generated bank, local SVD
where used, scoring and sorting, and counts complete batches of 16.
It starts with the legacy response planes and prebuilt topology
available. Plans are shared across queries. The expanded nonnegative
arm completed a median of zero batches and scored 2.218% R@20 under
this cap, versus 79.473% for the prior space. This is a measurement of
eager execution under a tight budget. Under equal profile count, the
expanded cone meets the positive per-question target from the original
cone on 2,416 of 2,508 questions. Successful queries have a median
minimum observed support of one and a median first-hit time of 3.49 ms.
The prior cone also meets 2,416 targets, in 0.61 ms P50. The support
of one is an observation within the menu and successful subset.
Timing for ablations charges the shared generated bank when any of
its outputs are used. It does not estimate a pruned executor.

| Deleted dependency | Global S20 rank | Nonnegative R@20 | Reachable labels |
| --- | ---: | ---: | ---: |
| Signed-offset addressing | 109 | 79.115% | 4,548 |
| Sparse relation addressing | 161 | 82.181% | 4,729 |
| Both address families | 67 | 77.943% | 4,425 |
| Dot match | 166 | 79.704% | 4,576 |
| Temporal sources / interval match family | 141 | 82.873% | 4,735 |
| Full-component window | 173 | 82.276% | 4,738 |
| Saturation before relation mixing | 198 | 82.824% | 4,744 |
| Cross-channel interaction | 172 | 81.766% | 4,689 |
| Generated multistage graphs | 185 | 82.303% | 4,730 |

All ablated spaces resample their remaining weights. Full windows
contribute 30 numerical dimensions with a small observed Recall
change. Omitting the temporal family or early saturation improves
finite-menu Recall, which can happen when a smaller dictionary makes
sampling easier. It does not establish increased attainable coverage.
Offset addressing shows the largest sampled loss among individual
address families. The paired ablation measures their combined loss.

## Bounded joint reachability

On a deterministic stride sample of 11 questions and 21 labels, 20
labels occur in the pool. The reused solver maximizes label coverage
with a threshold and at most 20 candidates above it. The weights of
active max-absolute normalized columns are bounded by $[-1,1]$ or
$[0,1]$, with a minimum separation of 0.001 and a 0.2 s limit per
solve. The lower bound combines the solver incumbent with sampled
weights explicitly rescaled and checked against that margin.

| Space | Signed lower–upper | Signed unresolved | Nonnegative lower–upper | Nonnegative unresolved |
| --- | ---: | ---: | ---: | ---: |
| Original | 19–20 | 1 | 19–20 | 1 |
| Prior QKV | 20–20 | 0 | 18–20 | 1 |
| Generated | 4–20 | 10 | 18–20 | 1 |
| Without offsets | 10–20 | 8 | 18–20 | 1 |
| Without both address families | 17–20 | 2 | 19–20 | 1 |

The expanded solver timed out on ten queries in each domain.
An unresolved query has a remaining gap after adding sampled
witnesses. The expanded signed arm had just 12 margin-valid
profiles across its 704 attempts. These bounds apply to the
normalized, fixed-slot strict-margin model and this subset. They
leave the optimum over the larger response space unresolved and
do not establish improved label-free retrieval.

[Machine-readable results](scorecard-qkv-factorization-results-2026-12-06.json) ·
[Fusion timings](scorecard-qkv-factorization-fusion-2026-12-06.json)

## Reproduce

Use the [QKV capture instructions](scorecard-qkv-2026-12-06.md#reproduce)
to regenerate the sparse content sidecar, including UTF-16 statement
lengths. Reuse the original trace, frozen labels, and fold metadata.

```powershell
$env:OPENBLAS_NUM_THREADS = '1'
python -B "$s/qkv_factor_replay.py" --content "$run/qkv-content.jsonl" --trace "$run/full-corpus.jsonl" `
  --frozen "$run/capture.json" --folds "$run/ranks.json" --milliseconds 2 --out "$run/qkv-factor.json"
python -B "$s/qkv_factor_replay.py" --content "$run/qkv-content.jsonl" --trace "$run/full-corpus.jsonl" `
  --frozen "$run/capture.json" --folds "$run/ranks.json" --witness-menu "$run/qkv-factor.json" --out "$run/qkv-witness.json"
python -B "$s/qkv_factor_replay.py" --content "$run/qkv-content.jsonl" --fusion-only --out "$run/qkv-fusion.json"
python -B "$s/qkv_offset_span.py" --content "$run/qkv-content.jsonl" --trace "$run/full-corpus.jsonl" `
  --frozen "$run/capture.json" --out "$run/qkv-offset-span.json"
lean "$s/QkvFactorization.lean"
```
