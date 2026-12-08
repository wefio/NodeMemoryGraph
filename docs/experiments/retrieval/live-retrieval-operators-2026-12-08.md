# Live retrieval operator migration and physical execution

[简体中文](live-retrieval-operators-2026-12-08.zh-CN.md)

## Production graph and mathematical inventory

The response reader produces an eligible candidate axis and runs only the selected
SQLite channels. Raw score recipes order by SQLite BM25, exact embedding cosine
with existing chunk aggregation, or calibrated log odds over both channels.
Raw recipes omit the temporal and expansion nodes. The lexical math arm uses
the existing feature evaluator with a lexical-only input. The complete paths
call `MemoryEngine.search` on fixture copies. Gold labels are consumed only
by the offline evaluator.

| Existing mechanism | Live path, dimensions and limitations |
| --- | --- |
| BM25, embedding, F0 | Enabled independently on a common filtered SQLite snapshot. F0 in the smooth evaluator still includes its recency intercept. |
| Static curve and profile LowRank | One projection on the existing grouped features. The nine nearest multiplier profiles from #223 have mean $(1,1,1,1)$. With a shared precision curve the residual is the sum of the four lane vectors minus their slot-one projection. |
| RankNorm and TensorIDF / PoolA | Shared $N\times d$ grouped feature input. RankNorm applies competition reciprocal ranks and a mean/max readout. TensorIDF normalizes each active column to $[0,1]$ and projects along $\log((N+1)/(1+\sum_i u_i))$. The aggregated coordinates differ from the original 58-column replay. |
| QKV Offset | Reuses eight signed-offset kernel forms from #221. Matching gathers live lexical and vector channels within consecutive, unambiguous source-session runs. The ninth relation cross response and original channel calibration remain research dependencies. |
| Length-aware packing and Expected Recall | Production selector takes all ranked candidate scores before the return limit. Length density uses the published exponential relevance map. Noisy-OR uses sparse lexical needs, score gates, quadratic budget penalty and density backfill. The original temporal, light-cone and query-region need builders remain in research. |
| Shared Q/M, full 58/67, S20, Bidir, OBLR, Simp3/4 | The research variants remain reconstructible in their original scripts. Their additional fields and query-aligned geometry are still required for exact migration. |
| Adaptive K, orthogonal innovation, region reprojection, DPP and A/C/E/Goal-OED | The task-specific input spaces and selection state remain research-owned. |

A residual graph computes the grouped matrix once. Disabled branches have no
nodes. Score contracts share the candidate axis and a reader recipe can change
without rewriting the evaluator. The physical experiments never use golds for
routing or selection.

## Measured operator frontier

The paired operator pilots contain 120 English questions from five corpora and
24 Chinese questions, drawn across the two persona files. The Chinese suite is
a repeated check. Query vectors are loaded before timing. Corpus-level provider
latency is outside this evaluation. The result file includes all measured
plans, macro and micro K metrics through 100, nDCG, MRR, Any/All, character use
and sampled RSS. Character-budget plans have their own output cap; their K
metrics include the effect of their earlier budget selection.

| English arm | Macro R@20 | Micro R@20 | 4096 | 16000 | P95 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| bm25 | 55.72% | 48.08% | 41.03% | 53.53% | 10.87 |
| embedding | 52.41% | 46.15% | 43.27% | 54.49% | 10.78 |
| channel-fusion | 56.48% | 49.36% | 44.87% | 57.69% | 12.86 |
| lexical-math | 60.05% | 52.24% | 43.59% | 55.13% | 81.66 |
| production | 59.46% | 51.92% | 45.19% | 58.33% | 81.88 |
| mean-curve | 58.67% | 51.60% | 44.23% | 57.37% | 82.59 |
| profile-mix | 59.48% | 52.24% | 45.51% | 58.01% | 82.45 |
| grouped-rank | 59.89% | 52.56% | 45.51% | 58.01% | 82.11 |
| grouped-tidf | 59.19% | 51.92% | 45.51% | 57.05% | 82.38 |
| source-offset | 59.35% | 52.24% | 45.83% | 58.01% | 83.36 |
| combined-mean-curve-0.25 | 59.13% | 51.92% | 46.47% | 59.29% | 88.25 |
| length-16000 | 59.55% | 52.56% | 50.96% | 69.23% | 80.46 |
| expected-coverage-16000 | 56.41% | 49.36% | 41.99% | 66.03% | 99.61 |

| Chinese arm | Macro R@20 | Micro R@20 | 4096 | 16000 | P95 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| bm25 | 21.98% | 22.00% | 20.00% | 24.00% | 91.50 |
| embedding | 31.88% | 32.00% | 34.00% | 34.00% | 108.17 |
| channel-fusion | 33.74% | 34.00% | 32.00% | 34.00% | 120.45 |
| lexical-math | 20.45% | 20.00% | 24.00% | 26.00% | 473.78 |
| production | 33.74% | 34.00% | 32.00% | 34.00% | 512.53 |
| mean-curve | 33.74% | 34.00% | 32.00% | 34.00% | 500.65 |
| profile-mix | 33.74% | 34.00% | 34.00% | 34.00% | 480.82 |
| grouped-rank | 33.74% | 34.00% | 30.00% | 34.00% | 505.60 |
| grouped-tidf | 33.74% | 34.00% | 32.00% | 34.00% | 485.08 |
| source-offset | 33.74% | 34.00% | 34.00% | 34.00% | 517.00 |
| combined-mean-curve-0.25 | 33.74% | 34.00% | 34.00% | 34.00% | 518.53 |
| length-16000 | 31.88% | 32.00% | 34.00% | 34.00% | 513.92 |
| expected-coverage-16000 | 28.18% | 28.00% | 34.00% | 34.00% | 558.75 |

The separate 150-query English audit measured equal 96.26% pre-ranking coverage
across its full-snapshot arms. The existing Pareto implementation evaluates
the operator menu and also runs an evolutionary search over residual branch
mask, amplitude, curve, input channel, physical extent and budget selection.
The two-generation smoke search measured 16 configurations on just six LoCoMo
questions. It validates graph search execution; its frontier is exploratory.
The six-question outcome does not determine the production binding.

## Physical hot path

The profile separates candidate SQL, memory-record hydration, vector and BM25
responses, turn metadata, feature families and rank selection. In the
24-question Chinese operator sample the existing grouped feature P95 was
399.35 ms, candidate rows 43.90 ms, exact vector responses 31.44 ms and position
selection 1.37 ms. The grouped and feature-family timings are nested.

A subsequent paired comparison on 175 English queries and 40 Chinese queries
verified equal ordered IDs for lossless packed lexical keys, the alternate
eligible vector scan and deferred nodes. The explicit vocabulary-cache
comparison uses the same query sampling and also passed ordered-ID parity.

| Physical comparison | English P95 before → after | Chinese P95 before → after |
| --- | ---: | ---: |
| Packed UTF-16 keys | 78.55 → 77.85 ms | 464.48 → 385.80 ms |
| Eligible SQL vector scan | 84.57 → 81.82 ms | 494.61 → 491.60 ms |
| Deferred node hydration | 84.57 → 83.73 ms | 494.61 → 514.76 ms |
| Bounded vocabulary cache | 85.28 → 89.58 ms | 524.30 → 640.72 ms |

The packed variant is the production readout. It preserves the query vocabularies,
statistics and full-candidate evaluation. The exact integer key is
$65536c_0+c_1$, and the numeric domain is disjoint from full string keys.
The Chinese BM25F/QTF phase P95 in this pair drops from 269.14 to 185.63 ms.
The CTE vector read and delayed hydration remain selectable alternatives. The
vocabulary cache lowers median latency and adds tail cost in this run.

The full packed-key comparison then tested all 2,639 English and 628 Chinese
queries. The complete ordered ID lists returned with a limit of 100 match on all
3,267 queries.

| Full suite | Micro R@20 | P50 old → packed | P95 old → packed | P99 old → packed |
| --- | ---: | ---: | ---: | ---: |
| English | 57.17% | 45.01 → 45.50 ms | 86.04 → 84.36 ms | 116.91 → 116.06 ms |
| Chinese repeat | 30.47% | 324.92 → 295.99 ms | 580.29 → 453.76 ms | 660.82 → 494.29 ms |

The Chinese BM25F/QTF phase P95 dropped from 378.40 ms to 249.77 ms. The
40-batch, 160-record write benchmark produced identical 3,256,320-byte database
growth and a 19,607,112-byte WAL under the three graph configurations. These
are SQLite file measurements.

In separate processes, peak RSS on the same 50 English queries was 1,700 MiB for the string keys and 1,681 MiB for packed keys. These totals include fixture loading.

## Ablation without per-candidate lexical refinement

The channel-only graph reads full-snapshot BM25, exact embedding responses and
source-turn metadata. It uses the existing log-odds score as the anchor and
applies Offset, RankNorm and TensorIDF to the two raw channels. Each residual
is standardized before aggregation, with strength 0.15. The graph skips the
grouped feature producer, including BM25F, QTF, coverage and proximity. A
display lexical score is still computed for selected candidates. Bidir is
outside this ablation. This comparison replaces the whole grouped evaluator,
including its intent and temporal signals. Its quality difference measures a
graph replacement. The trace identifies the computation that was removed.

All arms use the same full eligible candidate set. The packed lexical control
below shares deferred node hydration with the new arms. Each language uses its
existing candidate stores and query-embedding cache. The matched samples contain
120 English questions and 48 Chinese repeat questions.

| Graph | EN micro R@20 | EN P95 ms | ZH micro R@20 | ZH P95 ms |
| --- | ---: | ---: | ---: | ---: |
| Packed lexical, deferred nodes | 51.92% | 100.01 | 29.03% | 387.03 |
| Channel anchor | 49.36% | 26.93 | 29.03% | 128.00 |
| Channel Offset | 50.00% | 34.99 | 30.11% | 150.01 |
| Channel RankNorm | 50.32% | 28.13 | 30.11% | 134.96 |
| Channel TensorIDF | 50.96% | 27.85 | 29.03% | 130.69 |
| All three channel operators | 51.92% | 36.34 | 30.11% | 156.56 |

For the three-operator graph, static 4K/16K character-budget coverage is
45.51%/58.33% in English and 32.26%/39.78% in Chinese.
Applying length-density selection at 16K reaches 66.35% in English and
36.56% in Chinese. Its cross-language effect is mixed. Offset is the most
expensive added operator, with P95 of 7.71 ms and 25.07 ms respectively in
the combined graph. Stage percentiles are measured separately.

The full paired run covered 2,639 English questions and 628 Chinese repeat
questions. Each arm used the same deferred node reads.

| Corpus | Graph | Macro R@20 | Micro R@20 | 4K | 16K | P95 ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| English | Packed lexical | 64.55% | 57.17% | 52.32% | 65.68% | 77.70 |
| English | Channel anchor | 62.87% | 55.45% | 51.46% | 65.07% | 20.81 |
| English | Three operators | 63.50% | 56.35% | 52.26% | 65.83% | 27.57 |
| Chinese | Packed lexical | 30.40% | 30.47% | 31.91% | 36.51% | 384.88 |
| Chinese | Channel anchor | 29.97% | 30.04% | 31.32% | 35.57% | 136.77 |
| Chinese | Three operators | 30.31% | 30.38% | 31.66% | 36.34% | 159.11 |

The combined graph reduced P95 by 64.5% in English and 58.7% in Chinese.
The micro R@20 difference was −0.82 and −0.09 percentage points. HaluMem and
BEAM had the largest English corpus-level percentage-point decreases. The graph is available as the
optional `channel-residual-readout-v1` recipe for `memory.candidate_rerank`.
The default uses the packed lexical graph to preserve its higher full-run R@20.

## Offset kernel execution

The eight Offset channels retain their signed, self-excluding weights and
per-candidate boundary normalization. Three box or signed windows use prefix
differences, the semantic mean uses the sum over the other turns, and two
exponential channels use forward and backward recurrences. For a one-sided
exponential with decay `a`, both the numerator and mass update as
`s[i+1] = a (s[i] + x[i])`, with `x[i] = 1` for the mass.
Each Gaussian uses symmetric direct convolution and a boundary mass computed
from the tap prefixes. It retains every positive Float64 coefficient from the
previous formula. Reordered sums agree within numerical tolerance.

For a contiguous run of length N, six channels take O(N) time. The Gaussian
work is O(N times the smaller of N and the last represented tap distance).
The normalization, gaps, duplicate-turn masks and session boundaries stay
the same. FFT was outside this comparison.

| Paired sample | Offset P95 before → after | Engine P95 before → after |
| --- | ---: | ---: |
| English, 120 questions | 6.87 → 2.31 ms | 34.54 → 27.97 ms |
| Chinese repeat, 48 questions | 29.02 → 9.98 ms | 211.08 → 158.61 ms |

All ordered IDs matched at the requested limit of 100, verified through
per-corpus digests. The control and optimized run both used `--operators
--profile --sample 24 --plan channel-residual` on the two revisions.
The direct numerical comparison includes a 500-turn run, short runs,
missing turns, duplicate ordinals and session boundaries.

## Reproduction

```sh
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --operators --profile --sample 24 --root <root> --out <english.json>
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --operators --generations 2 --plan production --sample 6 --dataset locomo --root <root> --out <search.json>
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --operators --profile --plan production,packed-lexical --root <root> --out <physical.json>
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --operators --profile --plan packed-deferred,channel-anchor,channel-residual --root <root> --out <channel-full.json>
```

For Chinese supply the release, stores and query vectors from the existing
[production frontier protocol](unified-retrieval-frontier-2026-12-08.md).
Use `--candidate-audit` to capture eligible coverage before ranking.
Samples from different runs have different tail timing; compare arms within
each paired run. The read change adds no persisted index or write hook.

[Machine-readable outcomes](live-retrieval-operators-2026-12-08.json) · [Decision](../../decisions/implemented/2026-12-08-live-retrieval-operators.md)
