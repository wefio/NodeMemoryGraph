# Retrieval with the full QKV signed-offset dictionary

[简体中文](scorecard-qkv-offset-retrieval-2026-12-06.zh-CN.md) · [Terms](scorecard-qkv-offset-retrieval-2026-12-06.terms.yaml)

The [six-channel offset span](scorecard-qkv-factorization-2026-12-06.md#complete-signed-offset-dictionary-across-six-channels)
has numerical rank 1,066. This experiment tests how much of that
linear capacity can be used within fixed retrieval and search budgets.

## Matched retrieval protocol

All arms use the same 2,639 frozen questions, candidates, evidence
masks, and UTF-16 statement lengths. The scalar tail score uses
slot 26 for all arms and omits selected-state features. The 62-rank
control retains its 67 generators. The 203-rank arm adds the generated
representatives from the published factorization menu, retaining the
same base columns. Each offset arm adds every signed nonzero unit tap
through radius 4, 16, 32, 64, or the full connected turn component.
Only the six previously frozen response channels feed the taps.
Candidate-local addresses and missing-offset masks come from the
existing offset plan.

Each arm and domain uses 64 profiles per question with supports
1, 4, 8 and 16 in a fixed cycle. The initial 16 search the common
base with exactly shared draws. The remaining 48 draw across all
active coordinates in the arm. Random priorities, weight magnitudes,
and signs are keyed by coordinate so shared coordinates receive the
same draws. The two domains use positive or signed weights with
unit infinity norm. The arms discard locally constant columns and
apply the same per-query centering and maximum-absolute column scaling.
Tie-breaks use memory ID. This is an offline sampled oracle over
matched search rules. Table entries optimize each retrieval objective
over completed profiles.

Top-20 uses atomic candidate selection. The two character objectives
traverse the same order, skip oversized statements, and count actual
statement lengths against 4,096 or 16,000 UTF-16 code units. Product
headers and display markup have separate costs. Macro coverage is the
mean of corpus-level covered/gold ratios.

Time starts with the common baseline response planes, topology and
random draws ready. It charges arm-specific response generation,
normalization, active coordinate choice, score accumulation and full
ranking. The character objectives also pay for their own packing.
Evidence comparison and solver time are excluded from retrieval
caps. Only completed eight-profile batches count at 5 or 20 ms, so
an arm can return zero completed configurations. Per-query execution
order rotates to reduce fixed arm order effects. Response memory is
the maximum size of the materialized normalized matrix. Store caches,
prebuilt topology, database retrieval and other process memory are
outside this counter.

## Joint reachability protocol

Three equally spaced questions per corpus were chosen by frozen fold
file order before measuring scores. Each arm solves a single-score
threshold MIP with at most 20 selected candidates. Normalized weights
are in $[0,1]$ or $[-1,1]$, with a separation margin of 0.001 and a
0.35 s solver limit. The report verifies solver and sampler witnesses
by replaying separated prefixes and uses the exact candidate-pool
coverage limit to tighten the solver upper bound. A verified lower
bound also transfers to supersets of its dictionary. Timed-out solves
and intervals still open after adding witnesses are reported separately.

For a query with a baseline interval $[L_0,U_0]$ and an extended
interval $[L_1,U_1]$, the certified increase is at least
$\max(0,L_1-U_0)$ and at most $\max(0,U_1-L_0)$. The sums of these
per-query differences bound the extra jointly reachable evidence
on the sample. They describe this bounded strict-margin model.

## Retrieval and execution cost


Each triplet reports R@20, 4,096-character coverage and 16,000-character coverage, in percent.

### Nonnegative


| Space | 64 profiles | 5 ms | 20 ms |
| --- | ---: | ---: | ---: |
| 62-rank baseline | 80.892 / 75.210 / 84.027 | 80.688 / 74.684 / 83.629 | 80.892 / 75.210 / 84.027 |
| 203-rank menu | 83.297 / 77.476 / 87.191 | 70.408 / 61.138 / 70.774 | 83.297 / 77.476 / 87.191 |
| Radius 4 | 81.507 / 76.237 / 85.235 | 81.056 / 75.196 / 84.745 | 81.507 / 76.237 / 85.235 |
| Radius 16 | 81.441 / 76.498 / 85.865 | 78.805 / 72.922 / 82.734 | 81.441 / 76.498 / 85.865 |
| Radius 32 | 80.966 / 76.130 / 85.752 | 67.856 / 59.609 / 69.035 | 80.966 / 76.113 / 85.744 |
| Radius 64 | 81.094 / 76.333 / 85.605 | 50.462 / 42.383 / 49.977 | 80.973 / 76.195 / 85.435 |
| Full radius | 81.196 / 76.134 / 85.400 | 46.309 / 39.236 / 46.039 | 81.034 / 75.956 / 85.198 |


### Signed


| Space | 64 profiles | 5 ms | 20 ms |
| --- | ---: | ---: | ---: |
| 62-rank baseline | 82.222 / 76.959 / 87.046 | 81.596 / 75.644 / 86.578 | 82.222 / 76.959 / 87.046 |
| 203-rank menu | 82.468 / 77.482 / 87.506 | 68.094 / 60.257 / 71.090 | 82.468 / 77.473 / 87.506 |
| Radius 4 | 81.593 / 76.641 / 86.607 | 80.308 / 74.719 / 85.384 | 81.593 / 76.641 / 86.607 |
| Radius 16 | 81.136 / 76.241 / 86.777 | 77.966 / 71.783 / 83.006 | 81.128 / 76.241 / 86.777 |
| Radius 32 | 80.607 / 75.736 / 86.558 | 65.936 / 58.651 / 69.372 | 80.607 / 75.727 / 86.558 |
| Radius 64 | 80.404 / 75.514 / 86.087 | 49.422 / 41.747 / 50.099 | 80.283 / 75.376 / 85.885 |
| Full radius | 80.306 / 75.562 / 86.012 | 45.250 / 39.066 / 45.845 | 80.185 / 75.392 / 85.794 |


| Space | Setup P50 ms | 64-profile P50 ms | 64-profile P95 ms | 5 ms median profiles | Peak matrix MB | Reachable labels | Gain / loss vs baseline |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 62-rank baseline | 0.41 | 4.40 | 7.80 | 64 | 0.43 | 4528 | +0 / −0 |
| 203-rank menu | 3.30 | 7.36 | 12.20 | 24 | 1.66 | 4766 | +300 / −62 |
| Radius 4 | 0.77 | 4.83 | 8.71 | 64 | 0.74 | 4726 | +256 / −58 |
| Radius 16 | 1.63 | 5.92 | 10.85 | 48 | 1.66 | 4820 | +357 / −65 |
| Radius 32 | 3.25 | 7.62 | 13.13 | 24 | 2.89 | 4790 | +352 / −90 |
| Radius 64 | 3.99 | 8.39 | 15.90 | 8 | 4.76 | 4793 | +357 / −92 |
| Full radius | 4.18 | 8.61 | 16.57 | 8 | 5.38 | 4793 | +359 / −94 |


The cost table covers nonnegative Top-20 execution. With 64 configurations the
203-rank menu leads R@20 and character coverage in both domains. At 5 ms, radius
4 leads the nonnegative comparison across all three metrics, and the baseline
leads the signed comparison. The full dictionary completes a median of eight
profiles at 5 ms. Its nonnegative menu finds 359 labels that the baseline menu
misses and misses 94 that the baseline finds. Radius 16 reaches a larger union.
The union combines labels from different rankings. Each per-query optimum
measures simultaneous evidence coverage within one ranking.

### Joint reachability results


| Space | Nonnegative interval | Timeouts | Unresolved | Signed interval | Timeouts | Unresolved |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 62-rank baseline | 31–31 | 0 | 0 | 31–31 | 0 | 0 |
| 203-rank menu | 31–31 | 9 | 0 | 31–31 | 9 | 0 |
| Radius 4 | 31–31 | 5 | 0 | 31–31 | 2 | 0 |
| Radius 16 | 31–31 | 10 | 0 | 31–31 | 9 | 0 |
| Radius 32 | 31–31 | 13 | 0 | 31–31 | 10 | 0 |
| Radius 64 | 31–31 | 14 | 0 | 31–31 | 12 | 0 |
| Full radius | 31–31 | 14 | 0 | 31–31 | 14 | 0 |


The 15 questions have 34 labels and a candidate-pool Top-20 ceiling of 31.
The 62-rank baseline has replayable witnesses covering all 31 in both domains.
The expanded dictionaries retain the baseline coordinates, so those witnesses
also close the extended intervals. Every extension has an incremental
joint-coverage interval of **[0, 0]** on this sample. The full dictionary timed
out on 14 solves per domain, yet the transferred witnesses close every gap.
The finite full-cohort results still distinguish how easily a search menu
finds useful configurations.

[Machine-readable results and per-query solve records](scorecard-qkv-offset-retrieval-results-2026-12-06.json)

## Reproduce

Reuse the [factorization capture](scorecard-qkv-factorization-2026-12-06.md#reproduce).
The entry point checks input hashes against the published menu.

```powershell
$env:OPENBLAS_NUM_THREADS = '1'
$ref = 'docs/experiments/retrieval/scorecard-qkv-factorization-results-2026-12-06.json'
python -B "$s/qkv_offset_retrieval.py" --content "$run/qkv-content.jsonl" --trace "$run/full-corpus.jsonl" `
  --frozen "$run/capture.json" --folds "$run/ranks.json" --reference $ref --out "$run/qkv-offset-retrieval.json"
```
