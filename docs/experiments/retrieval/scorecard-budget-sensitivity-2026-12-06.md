# Output and weight-search budgets

[简体中文](scorecard-budget-sensitivity-2026-12-06.zh-CN.md) · [Terms](scorecard-budget-sensitivity-2026-12-06.terms.yaml)

This experiment freezes the 60 columns and exhaustive candidate pools from
the [sparse tensor study](scorecard-unified-tensor-2026-12-06.md). It varies
the output budget $K\in\{5,10,20,50,100,200\}$ and the number of offline
weight configurations $B\in\{3000,10000,30000,100000\}$. The frozen queries,
evidence IDs, content features, coarse calibration and metric aggregation
are shared across all cells.

## Nested search and scoring

The first 3,178 configurations reproduce the prior joint menu. The first
3,000 are the smallest budget and the 3,178-prefix is retained separately
as a replay check. Beyond that prefix, a seeded Sobol sequence alternates
between positive perturbations around an inherited coefficient vector and
broad draws on that same support. Each draw keeps the exact nonzero column
set of its assigned inherited support. All budgets are prefixes of one
sequence. The larger menus explore coordinates within the inherited
supports. They do not newly admit all $2^{60}$ column subsets as distinct
profile supports. A continuous or fully unrestricted optimum remains open.

The first 25 places use the inherited position-sensitive greedy score and
selection state. The captured common tail curve at slot 60 then scores all
remaining candidates against the state after place 25. The tail has a
constant score per candidate, sorted by descending score and canonical
memory ID for ties. This extends the production constant-tail convention
to the two selection-state dimensions by freezing their state at the head
boundary. Every cutoff is a prefix of this single order for a profile.
When the pool has fewer than $K$ candidates the result is the entire pool.

The native reference kernel avoids explicitly sorting the tail. Once the
25 head winners are known, a relevant remaining candidate's exact rank
follows from the count of higher tail scores and earlier IDs with tied
scores. Other tail ranks cannot affect evidence coverage. The kernel
checks equivalence against a serial replay on test fixtures. The old
3,178 profiles are independently checked against the saved study at
$K=5,10,20$ for best hit counts and reachable label identities at each
query-local projected support.

## Budget-dependent estimands

For query $q$, cutoff $K$ and weight vector $p$, let $E_{qKp}$ be the set of
annotations covered by that single output. Let $F(p)$ be its nonzero
direction set after projecting away columns that are identically zero
for the query. The sampled oracle and evidence union answer distinct
questions:

$$
R^*_{B,K}(G)=
\frac{1}{|C|}\sum_{c\in C}\frac{1}{g_c}
\sum_{q\in c}\max_{p\leq B:\ F(p)\subseteq G}|E_{qKp}|,
\qquad
U_{B,K}=\sum_q\left|\bigcup_{p\leq B}E_{qKp}\right|.
$$

Canonical support aggregation keeps two quantities, the largest hit count
and the union of annotation identities. The hit count maximum never
combines annotations from different configurations. For a given projected
support, further profiles can be skipped once it reaches the exact
pool ceiling and the full available annotation union at every measured
cutoff. This saturation check changes execution cost while preserving both
statistics and the minimum-support problem. It reads gold annotations and
is only an offline evaluation shortcut.

The task-effective rank minimizes $|G|$ subject to
$R^*_{B,K}(G)\geq R^*_{B,K}(F)-\varepsilon$. We report zero loss and a
one-percentage-point tolerance. Lower and upper integers reflect a solver
certificate and an explicitly replayed feasible support. At 100,000
profiles we additionally minimize support at the fixed recall target
attained by the full 3,000-profile menu. Holding the target fixed separates
substitution under more thorough search from changes in the target itself.
The exact pool ceiling is a distinct upper bound on the retrieval oracle.

## Results

The 3,000 menu contains 1,933 raw supports. The three larger menus share
the same 2,060 supports. The 3,178-profile reference already has all 2,060
and yields 83.153% sampled oracle R@20. Exploring more coefficients on that
fixed support repertoire raises the oracle to 87.467%. The reference
reproduced the prior per-query, per-support results at 5, 10 and 20.

| K | 3,000 | 10,000 | 30,000 | 100,000 | Pool ceiling |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 5 | 67.475% | 71.118% | 72.411% | 73.647% | 91.769% |
| 10 | 76.406% | 79.420% | 80.675% | 81.807% | 95.836% |
| 20 | 83.071% | 85.493% | 86.553% | 87.467% | 96.877% |
| 50 | 90.251% | 91.588% | 92.012% | 92.621% | 96.877% |
| 100 | 94.205% | 94.945% | 95.242% | 95.395% | 96.877% |
| 200 | 96.563% | 96.655% | 96.730% | 96.771% | 96.877% |

Zero-loss effective rank relative to each menu's own oracle follows.
Every cardinality bound meets its matching witness.

| K | 3,000 | 10,000 | 30,000 | 100,000 |
| ---: | ---: | ---: | ---: | ---: |
| 5 | 52 | 45 | 49 | 49 |
| 10 | 52 | 49 | 49 | 47 |
| 20 | 50 | 47 | 46 | 45 |
| 50 | 45 | 44 | 40 | 41 |
| 100 | 30 | 42 | 38 | 39 |
| 200 | 39 | 22 | 27 | 26 |

Effective rank allowing one percentage point of loss follows.

| K | 3,000 | 10,000 | 30,000 | 100,000 |
| ---: | ---: | ---: | ---: | ---: |
| 5 | 26 | 27 | 27 | 26 |
| 10 | 26 | 27 | 27 | 27 |
| 20 | 25 | 23 | 23 | 23 |
| 50 | 19 | 18 | 17 | 17 |
| 100 | 10 | 9 | 8 | 8 |
| 200 | 4 | 3 | 4 | 3 |

Reachable annotation counts are unions of hits across profiles.

| K | 3,000 | 10,000 | 30,000 | 100,000 |
| ---: | ---: | ---: | ---: | ---: |
| 5 | 3660 | 3935 | 4036 | 4185 |
| 10 | 4200 | 4453 | 4550 | 4645 |
| 20 | 4648 | 4807 | 4873 | 4939 |
| 50 | 5013 | 5059 | 5075 | 5090 |
| 100 | 5106 | 5116 | 5119 | 5121 |
| 200 | 5128 | 5128 | 5128 | 5128 |

### Fixed target and saturation

At the exact 3,000-profile oracle targets, the 100,000-profile menu needs
**7, 6, 5, 6, 7 and 7** directions at K=5, 10, 20, 50, 100 and 200.
At K=20, the three coarse columns and the two dynamic columns attain
83.354% with five directions. This surpasses both the 3,000-profile
target of 83.071% and the 3,178-profile reference target of 83.153%.
The five-direction lower bound for the smaller target therefore also
holds at the reference target. Preserving the larger menu's own
87.467% oracle requires 45 dimensions.

At K=20, consecutive search-budget increases yield 2.422, 1.060 and
0.914 percentage points, and expose 291 additional annotations across
the full expansion. The remaining distance to the pool ceiling is
9.410 points. The finite replay does not separate unsampled weight
regions from intrinsic score-space limits within that gap.

At K=200, all 5,128 pool-available annotations are reachable in
isolation at the smallest search budget. In the largest menu the oracle
matches the pool ceiling on 2,634 of 2,639 queries, with a remaining
macro gap of 0.107 percentage points. The union can saturate before the
same annotations can be placed together in one query output.
[Machine-readable results and feasible witnesses](scorecard-budget-sensitivity-2026-12-06.json)

## Reproduce

Prepare the exhaustive trace, sparse content and unified replay cache using
the commands in the [tensor study](scorecard-unified-tensor-2026-12-06.md#reproduce).
The budget tool builds a local C++17 replay library with GCC. Stores are
checkpointed by budget and completed stages can be reused.

```powershell
$env:OPENBLAS_NUM_THREADS = '1'
$budgetDir = "$run/budget-study"
foreach ($limit in 10000, 30000, 100000) {
  python -B "$s/tensor_budget.py" --trace "$run/full-corpus.jsonl" --frozen "$run/capture.json" `
    --content "$run/content.jsonl" --directory $budgetDir --target $limit --workers 9 `
    --out "$budgetDir/results.json" --score-only
}
python -B "$s/tensor_budget.py" --trace "$run/full-corpus.jsonl" --frozen "$run/capture.json" `
  --content "$run/content.jsonl" --directory $budgetDir --target 100000 --workers 9 `
  --reference-replay "$run/tensor-replay.npz" --out "$budgetDir/results.json"
```
