# Sparse full-corpus tensor retrieval

[简体中文](scorecard-unified-tensor-2026-12-06.zh-CN.md) · [Terms](scorecard-unified-tensor-2026-12-06.terms.yaml)

This study extends the [44-direction exhaustive replay](scorecard-reachability-2026-12-05.md#exhaustive-candidate-scoring-with-44-directions).
It asks whether a fixed content index can produce exact neighborhood scores
by projection and whether relation propagation and set selection expose
evidence beyond the existing scorecards. The prototype operates on offline
snapshots of 151 benchmark stores. The relational SQLite records, source
evidence, and vector data remain the authoritative inputs.

## Logical spaces and execution

| Object | Reference representation                                                                                                                                                                                                            |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| $X$    | Sparse full-vocabulary statement term counts and normalized term maps, plus stored node, session, turn and event-day attributes. Captured coarse and fine responses reuse the existing authorized retrieval and evidence contracts. |
| $A$    | Separate row-stochastic CSR operators for adjacent source turns, shared stored session, shared stored node, and nearby recorded event days.                                                                                         |
| $Q$    | A sparse selection of vocabulary coordinates, corpus IDF weights and explicit temporal scope. Calibration statistics for the existing scorecards are still read from the matched capture.                                           |
| $S$    | An item-by-response matrix. The replay retains the old 44 columns and 16 new columns, including distinct ordered relation contractions. Position curves are applied at selection time.                                              |
| $Z$    | Membership and ordered picks for the greedy replay. A separate exchange control holds $K$ fixed and scores changes to the set.                                                                                                      |

Content is captured once in memory-ID order without choosing vocabulary from
the queries. The snapshot exports anonymous term counts, group labels and
adjacency. The old capture retains exact gold matching and raw source
ownership. During replay, each query's count matrix, lengths and physical
edges are checked against the old capture in canonical ID order.
No intermediate candidate cutoff is added by the new operators. Historic
feature construction still includes the original upstream anchors and BM25
reference sample. Table columns count scoring directions. Corpus vocabulary
size, algebraic tensor rank, and task-effective support size describe
different objects.

## Operator decomposition

The following groups account for all 44 original columns. “Conditional”
means that part of the computation can be cached and the listed
query-dependent operation remains necessary to reproduce the captured score.

| Columns                                                                                                                         | Factorization and condition                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vector`, `termFts`, `trigramFts` (3)                                                                                           | Conditional. Individual unit-vector scores are dot products. A chunked record takes $0.8\max+0.2\operatorname{mean}$ over vector responses. FTS uses query-dependent matching and index statistics. Coarse fusion calibrates on the current scored population and distributes the centered lexical contribution across the two FTS routes.                                   |
| `bm25f`, `bm25Qtf` (2)                                                                                                          | Conditional. For fixed length statistics and BM25 parameters, store the saturated document-side value per term and put IDF and query frequency in the query vector. The implemented reranker derives corpus statistics and membership from an up-to-200 coarse-score sample and divides each variant by its own query maximum.                                               |
| `coverage`, `proximity`, `intent` (3)                                                                                           | Coverage is an exact projection of the implementation's term-presence map against the normalized query term set. Proximity reduces over the minimum span of distinct matched terms. Intent uses query-conditioned rules over the recorded attributes. Both can reuse indexes, token positions and stored attributes.                                                         |
| `recencyIntercept`, `recencyAmplitude` (2)                                                                                      | Exact scalar feature reuse for fixed reference time and eligible population. The two columns share a recency factor and have different slot curves.                                                                                                                                                                                                                          |
| `turn`, `chronology`, `concept`, `session`, `temporal`, `lineage` (6)                                                           | Conditional. Turn ordinals, concept sets, session keys, time attributes and lineage edges can be indexed. The current pivots or related measures depend on query-time anchors and candidate statistics. The new relation operators have their own edge definitions.                                                                                                          |
| `event.*` and `mentions.*` (16)                                                                                                 | Conditional. `exactMatch`, `grainMatch`, `tbm25` and `tbm25Grain` can project fixed interval-key lanes at a fixed population and grain. `endpoints`, `queryCoverage`, `recordCoverage` and `cutoff` use a query interval or boundary. Daily indicator overlap is a contraction for a single interval. The mention channel still takes a maximum across a record's intervals. |
| `neighbor.single`, `independent`, `joint`, `residual`, `hop1`, `hop2`, `separateHop1`, `jointHop1`, `arnoldi1`, `arnoldi2` (10) | The first eight admit precomputed content maps at fixed population, graph and length statistics. The saturation residual is a difference of fixed maps. Arnoldi residuals require query-time orthogonalization of response vectors.                                                                                                                                          |
| `dynamic.link`, `dynamic.redundancy` (2)                                                                                        | Selection-state dependent. Cache adjacency and pairwise similarity, then take the maximum over members of the current selected set.                                                                                                                                                                                                                                          |

The table distinguishes an algebraic decomposition from an implemented
replacement. This experiment measures numerical equivalence for the
neighborhood content maps and linear propagation. It reuses captured values
for production BM25F, vector fusion and the other old directions.

Write $H=h(X)$ for the sparse saturated word matrix and $w(Q)$ for query IDF
weights. At fixed normalization the direct lexical score is $Hw(Q)$.
For a fixed turn operator $P$, linear propagation can run before or after
projection:

$$
(PH)w=P(Hw).
$$

The exact-distance mean uses its own shell averaging matrix $M_d$. The pooled
joint score is $h(X+M_dX)w$. For nonlinear center–neighbor interaction,
write $G_{ij,t}=h(x_{it}+x_{jt})-h(x_{it})$. Averaging over neighbors or
taking the maximum separately per term gives a fixed, sparse map for
`pairMean` or `termMax`. The latter can use $h(x_{it}+\max_j x_{jt})-h(x_{it})$
by monotonicity. `pairMax` first projects edge rows and then takes the best
neighbor. When a shell has two neighbors, it equals the projected mean
plus the absolute value of the projected half-difference.

## Relations, escalation and selection

The physical turn graph uses adjacency from the prior experiment.
Session and node relations average the members of the same known group
including self. A shared database node is the only entity proxy in this run.
The time relation averages the nearest distinct recorded day on either side
within 30 days. Isolates preserve their input. The experiment keeps
$P_{\mathrm{turn}}P_{\mathrm{time}}S_0$ and
$P_{\mathrm{time}}P_{\mathrm{turn}}S_0$ as separate columns. A separate
distance family reads shells 4, 8 and 16 and averages all remaining
finite distances beyond 16. Walks propagate along edges and may return to
the root. Distance shells deduplicate vertices and exclude the root.

For $0\leq\alpha<1$ and $\lVert P\rVert_\infty\leq1$, the normalized
Neumann response is

$$
S_\alpha=(1-\alpha)\sum_{h=0}^{\infty}\alpha^hP^h S_0
         =(1-\alpha)(I-\alpha P)^{-1}S_0 .
$$

After step $H$ the elementwise error bound is
$\alpha^{H+1}\lVert S_0\rVert_\infty$. The code uses iteration at
$\alpha=1/2$ and checks the formula against a sparse solve on a fixture.
A stationary score with the $K$-th margin greater than twice that bound
certifies the same Top-$K$ membership in exact arithmetic.
The certificate is measured for the mean positional baseline plus the turn
resolvent of the vector response. It does not cover the complete dynamic
selection objective. The truncated local computation keeps all out-edges
needed by the target rows through depth $H$ and preserves their original
weights. Restricting those rows without renormalizing gives exact target
scores for the truncated series. Tests cover a boundary vertex.

The feedback control makes one lexical update in the sparse content
vocabulary. It projects the lexical response back through $H^\top$,
normalizes that vector to the original query's Euclidean norm and mixes
it at $\beta=1/4$. Repeated feedback and conflict estimation remain open.

The joint greedy replay applies the old position curves and dynamic
selection features under each profile. To isolate set choice, an independent
control averages the default first 20 positional scores into $r_i$ and
optimizes a fixed set objective with up to four improving single swaps:

$$
F(D)=\sum_{i\in D}r_i+
\lambda\sum_t w_t^{\rm cov}\,1[\exists i\in D:x_{it}>0]
-\rho\sum_{i<j\in D}\mathrm{Jaccard}(i,j).
$$

This control uses only query terms and content overlap during selection.
Gold annotations are used after the output is fixed. Weight profiles and
the exchange control are selected on existing discovery folds 0–3.
Held-out numbers reuse fold 4 from the prior work. The conditional profile
selector switches on whether the query carries an explicit time scope.
Sampled per-query optima are separate from that executable policy, and
the exact pool ceiling optimizes label coverage using the same $K$ cap.

## Results

The 60-column replay preserves all 2,648 prior profiles and adds 530
joint profiles. At $K=20$, the prior menu reproduces 82.952% sampled
oracle recall on the same candidate population. The new columns raise
that to 83.153%. They make 19 additional annotations reachable under at
least one profile. The discovery-selected fixed profile is unchanged and
reaches 66.409% on the reused fold 4. The time-gated policy reaches
66.495% on that fold.

| $K$ | Default | Prior menu oracle | Joint oracle | Pool ceiling | Additional reachable labels |
| --: | ------: | ----------------: | -----------: | -----------: | --------------------------: |
|   5 | 47.228% |           67.122% |      67.594% |      91.769% |                          44 |
|  10 | 57.097% |           76.202% |      76.464% |      95.836% |                          30 |
|  20 | 64.574% |           82.952% |      83.153% |      96.877% |                          19 |

| $K$ | Zero loss | 0.5 pp loss | 1 pp loss | 2 pp loss |
| --: | --------: | ----------: | --------: | --------: |
|   5 |        52 |          30 |        27 |        21 |
|  10 |        52 |          28 |        26 |        21 |
|  20 |        49 |          27 |        25 |        18 |

All cardinality bounds met for these finite menus. The zero-loss solution
is unique at each cutoff because each retained direction has positive
single-column deletion loss. At $K=20$, removing all four relation
responses costs 0.125 percentage points after reoptimization. Removing the
two mixed orders costs 0.058 pp. Deleting the beyond-16 feature costs
0.026 pp. The 16-hop column has zero recall loss and still removes one
annotation from the union of reachable evidence when deleted.
The maximum observed finite turn distance was 120.

The largest deviation between sparse precomputation and broadcast scoring
was $1.11\times10^{-16}$. The turn projection also commuted within that error.
The turn and event-time operators commuted in 141 of 151 stores. Their
ordered vector responses differed on 1,532 queries. Session and node
group means were idempotent in all stores. Four-step local propagation
matched the full computation on the selected targets in 151 store probes.
Its median dependency closure covered 8.6% of a store, with a 30.1% P95.
For the stationary cutoff certificate, 8 turn-resolvent steps suffice
for 2,034 of 2,639 queries at $K=20$ and 16 suffice for 2,634.

The selected exchange rule raises recall from 64.857% to 65.478% when
seeded by the mean positional score. When seeded by the selected joint
greedy profile, forced exchange drops recall from 66.409% to 65.152%.
The discovery policy with a keep-seed option selects that option for
the stronger seed. Even a relevance-only exchange with the mean positional
score loses recall on that seed. Improving the surrogate set objective
therefore does not preserve the positional policy's evidence coverage.

Concurrent index builds measured 49.1/120.2 ms P50/P95. The sparse arrays
occupy 697 MB across all stores or 7.30 MB in the largest store. Cached
interaction scoring took 0.258/0.613 ms P50/P95 versus 0.481/1.058 ms
for the equivalent broadcast kernel once query inputs were ready.
The serial fixed-profile replay took 12.56/18.28 ms and the six exchange
controls together took 5.01/7.01 ms. Those timings cover the offline
replay, excluding storage fetch and embedding generation. The serial
probe's measured process peak was 1.45 GB, including trace parsing.
On one 483-record store, a single term-count edit changed 482 normalized
rows and a reference rebuild took 22.4 ms. Incremental maintenance with
immutable statistics would have different invalidation behavior.

The finite-menu gains leave continuous weight bounds, production FTS and
vector precomputation, lexical and semantic graph relations, multi-swap
selection, and certified pruning of the dynamic policy open. A new
retrieval policy would also need validation on unconsumed folds or corpora.
[Replay data](scorecard-unified-tensor-2026-12-06.json) · [Execution data](scorecard-tensor-execution-2026-12-06.json)

The [budget sensitivity study](scorecard-budget-sensitivity-2026-12-06.md)
holds these 60 columns fixed and varies the output and coefficient budgets, and the
[algebraic basis study](scorecard-algebraic-basis-2026-12-06.md) proves their exact
global rank, local rank distributions, conical extreme rays, and Lean 4 certificates.

## Reproduce

Use the [full-corpus capture procedure](scorecard-reachability-2026-12-05.md#exhaustive-candidate-scoring-with-44-directions)
to prepare the exhaustive trace and the prior frozen capture and folds.
The new capture writes only the per-store sparse content map and query term
coordinates. It uses the same local cached query embeddings.

```powershell
$env:OPENBLAS_NUM_THREADS = '1'
python -B "$s/capture.py" --repo . --root $bench --tensor-content --out "$run/content.jsonl"
python -B "$s/unified_tensor.py" --content "$run/content.jsonl" --trace "$run/full-corpus.jsonl" `
  --frozen "$run/capture.json" --folds "$run/ranks.json" --workers 8 `
  --cache "$run/tensor-replay.npz" --out "$run/unified-tensor-results.json"
python -B "$s/tensor_execution.py" --content "$run/content.jsonl" --trace "$run/full-corpus.jsonl" `
  --frozen "$run/capture.json" --folds "$run/ranks.json" `
  --cache "$run/tensor-replay.npz" --out "$run/tensor-execution-results.json"
```
