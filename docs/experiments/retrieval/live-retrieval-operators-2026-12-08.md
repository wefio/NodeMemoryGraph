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

## Serial and parallel channel topologies

The live comparison fixes the SQLite full snapshot, exact dense response, FTS
BM25, deferred node hydration, and evidence protocol. The unbudgeted arms
report R@K through 100. A separate live pass runs each arm's actual 16K
selector with the same 100-record ceiling. In the unbudgeted output, 4K and
16K mean static first-fit coverage of that output.

| Topology | Dependency path |
| --- | --- |
| A | Two raw channels → TensorIDF and RankNorm in parallel → F0 residual |
| B | Two raw channels and eight masked Offset columns → the same parallel readout |
| C | Expanded frame → TensorIDF PoolA → bidirectional direction → projection |
| D | C → query-demand residual projection → length-weighted Expected Recall with rubber-band cost and backfill under budget |

A and B use the existing log-odds fusion and residual strength 0.15.
For C and D, PoolA is a unit TensorIDF direction in the min–max response
frame. The forward contrast uses the IDF-weighted difference between
positive and negative softmax pools, projected perpendicular to A. The
reverse contrast uses the two leave-one-out centroids and maps the
candidate-level signal back by a centered moment in the response frame.
The directional readout is a single projection with fixed amplitude 0.25
per unit contrast. This is a reduced Bidir port with the forward pool
contrast and reverse leave-one-out component. The original shared Q/M
rays, spectral basis and analytical light-cone brightness remain research
references.

Let \(X\) contain the normalized response columns and let \(a\) be the
unit IDF direction. Write \(g_\pm=\operatorname{softmax}(\pm 2 Z(Xa))\),
\(p_\pm=X^\top g_\pm\), and \(u_i=(X_i-p_+)/\|X_i-p_+\|_2\) with zero
vectors for zero norm. The reverse contrast is
\[
r_i=\frac{u_i^\top\sum_j g_{+,j}u_j-g_{+,i}\|u_i\|^2}{1-g_{+,i}}
    -\frac{u_i^\top\sum_j g_{-,j}u_j-g_{-,i}\|u_i\|^2}{1-g_{-,i}}.
\]
The implementation floors both denominators. The forward and reverse vectors
are the unit projections into \(a^\perp\) of
\(\mathrm{IDF}^2\odot(p_+-p_-)\) and \(X^\top Z(r)\), respectively.
A zero projected norm contributes a zero vector.

D estimates unsatisfied binary term needs using the current positive pool.
The standardized need response is mapped back into the same response frame
and made orthogonal to the direction it corrects. Its matching and Expected
Recall use the existing term matcher. This experimental arm pays for lexical
need matching in both its response and set nodes. Its live set selector
normalizes marginal net gain by length to the power 0.5. A–C and the packed
control use length density with the same exponent. New scored graphs pass
their actual score gaps to the selector. Historical graphs returning ranked
IDs continue to use their existing score-assignment contract.

The LowRank comparison averages a pair of unit family profiles over raw and
offset coordinates, folding the mean into a single projection. It tests
family balancing in the new frame. The production-frame profile coefficients
from the original LowRank experiment remain tied to that frame. The Pareto
search uses the existing tool to vary topology, RankNorm and Bidir presence,
family balancing, residual strength, and the length exponent. Graph-equivalent
parameters share the same evaluated plan.

The eight Offset coordinates are the fixed QKV expansion for this round.
S20, adaptive K expansion, query region overlap, DPP and OED remain
research comparators. The current frame has at most ten explicit coordinates.
The measured D topology uses Expected Recall as the set-family representative.

English full run, 2,639 questions. Chinese full repeat, 628 questions. All arms use the same candidate extent. The benchmark ran the language processes concurrently for part of the run. The rotation inside each language pairs timing across arms.

| No explicit budget | EN micro R@20 | EN P95 ms | ZH micro R@20 | ZH P95 ms |
| --- | ---: | ---: | ---: | ---: |
| Packed production | 57.17% | 89.58 | 30.47% | 403.19 |
| Previous parallel graph | 56.35% | 26.47 | 30.38% | 170.89 |
| A | 55.60% | 25.33 | 29.87% | 161.20 |
| B | 57.05% | 27.14 | 30.55% | 167.56 |
| C | 39.18% | 27.61 | 11.66% | 160.86 |
| C with LowRank mix | 48.26% | 27.82 | 20.51% | 185.78 |
| D | 43.86% | 36.48 | 11.91% | 238.07 |

| Live 16K selector | EN coverage | EN P95 ms | ZH coverage | ZH P95 ms |
| --- | ---: | ---: | ---: | ---: |
| Packed production | 69.56% | 85.10 | 35.83% | 395.52 |
| A | 68.00% | 19.98 | 35.40% | 154.70 |
| B | 69.64% | 22.41 | 35.83% | 171.97 |
| C | 59.37% | 22.88 | 19.91% | 171.89 |
| D | 63.47% | 44.54 | 20.09% | 268.50 |

The runs retain the packed lexical graph as the production control. The optional recipes are `channel-topology-a-v1` through `channel-topology-d-v1` and `channel-topology-c-mix-v1`. For the measured 16K settings use `channel-length-16000-v1` with A–C or `channel-expected-length-16000-v1` with D.

B gave the closest overall quality to the production reference among A–D.
Its full unbudgeted micro R@20 changed by −0.12 points in English and
+0.08 points in Chinese. Its live 16K coverage changed by +0.08 and 0.00
points respectively. Both languages place A, B and the packed control on
the matched 16K frontier. The C family mix recovered 9.08 and 8.85 points
of unbudgeted micro R@20 relative to C, and the query residual recovered
4.68 and 0.25. C and D still trailed B. This comparison supports keeping
B as the optional low-latency quality configuration.

In the direction ablation on 60 English and 24 Chinese repeat questions,
PoolA alone reached 45.52% and 20.00% micro R@20. The reduced Bidir correction
changed those values to 39.55% and 12.00%. Balancing the two families after
Bidir reached 44.03% and 20.00%. The query residual raised C to 42.54% and
14.00% on the same samples. This isolates the direction change from the
budget selector. It also indicates that PoolA by itself accounts for part
of the gap to B.

The actual 4K pass sampled 40 English and 16 Chinese repeat questions.
A and the packed baseline had the same aggregate budget coverage in each
language (46.96% and 27.59%). A's measured P95 was 16.49 ms and 142.77 ms,
against 75.41 ms and 418.25 ms for the packed baseline. The bounded search
evaluated 14 distinct plans on the English sample, and its 16K frontier
contained only A and B topologies. These sampled frontiers describe the
tested parameter menu.

## B as the research baseline

B evaluates the complete eligible SQLite snapshot. BM25, Dense and F0 serve as
responses and a prior, and the graph expands eight Offset columns once.
The two readouts consume that shared frame. The English screening sample had
30 questions across five corpora. NSGA-II searched 15 canonical live plans
over two generations, using that English sample only. The Chinese results
replay frozen parameters and are a transfer check on a previously used set.
They provide no parameter fitting data.

| Family | Mapping and evaluation in the B frame |
| --- | --- |
| Bidir | Pool around B or F0, combine the forward IDF contrast and reverse leave-one-out contrast, project out the prior, then add the bounded correction to B. PoolA and the anchored ray share a fitted frame. The original spectral and analytic light-cone variants remain research references. |
| Shared Q/M and relations | Explicit query years match event-year metadata. The relationship column aggregates Dense responses on authorized outgoing memory references and supersedes links. This is a temporal match and a directed response transfer. The matched embedding itself supplies the only direct semantic column in this experiment. |
| K expansion, S20 and compression | Metadata branches can be disabled. Year output is absent when the query has no year. Pivoted centered columns retain BM25 and Dense, then admit the largest innovation among the other columns. This executes after Offset and may reduce downstream sorts. It incurs the original expansion cost. Full S20 and ray-guided K expansion were outside this experiment. |
| RankNorm, TensorIDF, PoolA, LowRank | RankNorm has a graph-level removal. TensorIDF/PoolA share column fitting. A family-balanced profile projection is an alternate input to the anchored TensorIDF readout. Its two profile evaluations fold into one weight vector. |
| Query residual and region backprojection | The previous token-demand residual remains callable. Region backprojection additionally needs shared region geometry with masks and common scales. The year and link columns here do not furnish that geometry for general queries. |
| DPP and OED | These require candidate property vectors to survive through the set-selection boundary and use different log-volume or information-gain objectives. Their earlier implementations remain references. This round's live set ablation used Expected Recall. |
| Expected Recall | The existing Noisy-OR marginal selector runs after B, with length weighting, budget cost and backfill. |

If \(z\) is the centered prior and \(r\) the centered response obtained by
projecting the bidirectional direction, the correction is
\(r-z(z^\top r)/(z^\top z)\) for a nonzero prior. The fraction-free identity
\(\langle z,\|z\|^2 r - \langle z,r\rangle z\rangle=0\) is checked in
`BidirectionalRayInvariants.lean`. A zero gain prunes the entire ray branch.
The TypeScript checks cover the floating-point projection, exact duplicate
column selection and excluded relationship targets. Orthogonality describes
score vectors. A later ranking can still change.

The normalized English Gram matrices gave a median numerical rank of 10,
a median rank covering 90% of energy of 5, and median maximum absolute
off-diagonal correlation of 0.9986. The threshold for squared singular
values was \(10^{-9}\) relative to the largest. The time and relationship
columns were inactive in this geometry sample. The full property ablation
changed ordered IDs in one English corpus while preserving the number of
hits at 20 in aggregate. Chinese full ordered IDs matched B. These results
separate numerical dependence and task evidence. They give no estimate of
task effective rank or of the value of metadata in corpora rich in links.

### Full-run decision

All rows below used the same full SQLite cohort, evidence matching and
requested limit of 100. The packed arm at 4K ran in a separate process.
Its coverage is comparable. Treat latency across these separate runs as
descriptive. The packed 16K row is the prior live B comparison on the
same fixtures.

| Scope | Graph | EN micro | ZH micro |
| --- | --- | ---: | ---: |
| No budget, R@20 | Packed lexical | 57.167% | 30.468% |
| No budget, R@20 | B | 57.055% | 30.553% |
| No budget, R@20 | B without RankNorm | 57.185% | 30.383% |
| No budget, R@20 | B with metadata | 57.055% | 30.553% |
| Actual 4K, evidence coverage | Packed lexical | 55.676% | 31.574% |
| Actual 4K, evidence coverage | B | 55.545% | 30.638% |
| Actual 4K, evidence coverage | B without RankNorm | 55.694% | 30.894% |
| Actual 4K, evidence coverage | B with metadata | 55.545% | 30.638% |
| Actual 16K, evidence coverage | Packed lexical, prior paired run | 69.56% | 35.83% |
| Actual 16K, evidence coverage | B | 69.637% | 35.830% |
| Actual 16K, evidence coverage | B without RankNorm | 69.487% | 35.830% |
| Actual 16K, evidence coverage | B with metadata | 69.655% | 35.830% |
| Actual 16K, evidence coverage | Frozen English-search profile | 69.301% | 35.319% |

Paired unbudgeted P95 for packed lexical, B and B without RankNorm was
81.85 / 22.33 / 21.25 ms in English and 458.70 / 157.60 / 145.54 ms in Chinese.
Removing RankNorm gained 20 and lost 13 English evidence slots at R@20.
On Chinese replay it gained 2 and lost 4. The frozen search profile reached
73.24% on the 30-question English 16K sample and fell below B on both full
runs. Family balancing preserved sample R@20 and 16K coverage on the same 30
English questions. Expected Recall did not improve 16K sample coverage and
had higher P95 than length-only B in both languages.

Isolated 20-query LoCoMo runs had a peak RSS of 231.6 MiB for packed, 226.9 MiB
for B and 231.8 MiB for B without RankNorm, including the process and fixture.
The 160-record write control measured identical 3,256,320-byte database
growth and 19,607,112-byte WAL for B, B without RankNorm and B with metadata.
The report keeps raw write timings, which vary under concurrent workloads.

Keep B as the quality/latency research reference. Register
`channel-topology-b-tidf-v1` as the optional graph that elides RankNorm.
The B default trial changed HTTP recent-update ordering and long-list
neighborhood completion. The packed default remains in place after the
trial, and the product suite passes with it. Batch retrieval metrics and
product-contract regressions are separate rollout criteria.

[Query-level results](live-retrieval-b-query-results-2026-12-08.json.gz)
contain corpus and question identifiers, evidence ranks, actual selected
characters, total latency and phase timings for the fixed arms and frozen
full replay. Query text, records and evidence content are excluded.

## Matching and mathematical operators

The small reconstruction controls validate decomposition. Graph selection uses
live recall, character coverage and cost. All evaluated matching graphs retain
the full eligible axis. New match signals enter as a residual on B-TIDF, with
strength 0.15 in the fixed menu. The plain candidate-pool BM25 control reads
the same frequency frame through its existing scorer. The FTS5 control is a
separate fixture, since production word and trigram matching use different
tokenizers, corpus statistics and phrase semantics. [SQLite FTS5 BM25](https://sqlite.org/fts5.html#the_bm25_function)

| Lane | Required observations | Mathematical readout |
| --- | --- | --- |
| SQLite FTS5 | Query phrases, per-field phrase instances, document token counts, full-table row and phrase frequencies | Weighted frequency, length-scaled saturation and clamped Robertson IDF per phrase, then sum. The fixture checks known phrases, field weights and order against native FTS5. |
| Production grouped BM25F | Field presence bits for statement, triggers and event-date text, distinct field lengths and union DF | Field-specific length normalization, sum across fields, saturation per query term, IDF and reduction. The legacy separate BM25F path also has a full-count path. |
| QTF and plain candidate-pool BM25 | Per-query-term frequencies, document lengths, candidate-pool DF and query counts | Length scaling, saturation, IDF and sum, with a query-frequency multiplier for QTF. Production grouped QTF and BM25F divide by their respective pool maxima. |
| TBM25 | Typed event and mention intervals with granularity and per-record interval-bag frequencies | Bucket intervals, count query matches, then apply length normalization and BM25 weighting. Interval overlap and endpoint distance require endpoints before reduction. |
| Neighborhood BM25 | Frequency vectors and a masked address relation | Joint scores apply saturation after adding neighborhood counts. Independent scores saturate first, then aggregate. |
| Multisource live prototype | Query-term hits, Dense record scores, explicit event-year demand and directed visible record links | Shared candidate-aligned projections with interval and Dense adapters. The Dense score is already aggregated upstream. The prototype does not expose vector chunks or general interval mentions. |

The multiplicative term path needs counts and a length denominator, saturation,
a term weight and a sum. Match supplies the statistics, including positions and
fields when the query grammar needs them. A collapsed score cannot recover
phrase positions, field membership, chunk scores, interval endpoints or typed
edges. The opt-in frame preserves discrete frequencies and has an optional
observed mask for continuous responses. Lexical zero is an observed non-match.
The time adapter retains missing-year metadata as unobserved. The current
Dense boundary supplies zero in some absent-vector cases, so downstream
operators cannot recover the missingness in those cases.

For fixed adjacency and mask, \((PX)w=P(Xw)\) when \(w\) is fixed along the
candidate axis. The finite scaled-contraction identity is checked in
`QkvIdentities.lean`. With \(h(x)=x/(1+x)\) and a uniform mean over \(x=(1,0)\),
\(h(Px)=1/3\), while \(Ph(x)=1/4\). Recomputed IDF and normalization that
depend on the transformed data also change the weights. The live comparison
holds the original document-length normalization fixed and switches only
the neighborhood mean and saturation. Turn addresses use a self-including
window within each contiguous session run. The directed relation pass uses
explicit visible links and the row itself. A composed pass applies turn
addressing before the relation pass. An unavailable value is excluded
from that coordinate's denominator.

For a nonconstant binary column, continuous TensorIDF becomes
\(\log((N+1)/(\mathrm{DF}+1))\). The current QTF lane uses
\(\log((N+1)/(\mathrm{DF}+0.5))\), while FTS5 has a different prior and floor.
For real responses, TensorIDF uses the total min–max normalized response,
which changes after saturation or propagation even when support is unchanged.
The no-IDF arm has the same min–max fit. Exact duplicate columns can amplify
one direction in the ordinary normalization. The dedup arm merges identical
responses, masks and, when term IDF is selected, DF. Near-collinear columns
and task redundancy require separate analysis.

The full token matcher reuses the production QTF statistics collector.
The lightweight literal matcher tests normalized statement substring
presence. It avoids full-document tokenization and discards token-boundary,
field and repeated-frequency information. The current experiment materializes
only the query-term slice, but it still allocates a dense slice. No new index
or write hook was introduced.

### Screening and full replay

The English search screened 40 questions across five corpora and used the
existing Pareto evaluator for 9 token-graph configurations and 8 literal-graph
configurations. The fixed menu included the production-style packed reference,
B, B-TIDF, and the term-IDF and no-IDF controls. The 16K screen gave 66.09%
for saturation before turn propagation and 65.22% for the reverse order. The
raw screen gave the reverse order a higher R@20. Normalization, saturation,
addressing and the readout can each move the quality–cost tradeoff. This
screening does not identify a universal order or establish that response
rarity can replace term rarity. The literal screen gave 66.96% for turn
propagation and 62.61% for self-only addressing against B's 65.22%.

The following paired full runs use the real MemoryEngine path with cached query
vectors. English covers 2,639 queries across five corpora. Chinese uses 628
queries from M01 and M02 and the same frozen graphs. English includes the
screening items. Each row compares B with one trial under the same character
budget. Coverage is micro-averaged over evidence slots. P95 includes the full
search using the supplied query vectors. Encoding and application transport are
outside the timer. The raw run is an unbudgeted retrieval reference.

| Language | Matching | Budget | R@20 | Budget coverage | P95 (ms) |
| --- | --- | ---: | ---: | ---: | ---: |
| English | Frequency | 4096 | 52.88% → 53.76% | 55.55% → 56.01% | 21.30 → 43.41 |
| English | Frequency | 16000 | 56.31% → 57.35% | 69.64% → 69.88% | 18.19 → 30.87 |
| English | Frequency | None | 57.05% → 57.93% | — | 44.59 → 66.40 |
| English | Literal presence | 4096 | 52.88% → 53.55% | 55.55% → 55.88% | 17.97 → 19.51 |
| English | Literal presence | 16000 | 56.31% → 56.74% | 69.64% → 69.69% | 25.22 → 29.04 |
| English | Literal presence | None | 57.05% → 57.69% | — | 18.96 → 21.34 |
| Chinese | Frequency | 4096 | 26.89% → 26.38% | 30.64% → 30.89% | 169.10 → 323.95 |
| Chinese | Frequency | 16000 | 29.70% → 29.11% | 35.83% → 36.17% | 140.79 → 252.58 |
| Chinese | Frequency | None | 30.55% → 30.64% | — | 259.57 → 372.29 |
| Chinese | Literal presence | 4096 | 26.89% → 26.81% | 30.64% → 31.23% | 155.82 → 180.14 |
| Chinese | Literal presence | 16000 | 29.70% → 29.62% | 35.83% → 36.17% | 290.56 → 355.01 |
| Chinese | Literal presence | None | 30.55% → 30.72% | — | 136.57 → 165.71 |

At 16K in English, the frequency graph gained 130 gold slots in the top 20
and lost 74. Literal presence gained 104 and lost 81. Chinese counts were
4 gained and 11 lost, and 8 gained and 9 lost, respectively. On English
multiple-gold questions, the net changes were +32 and −1. The event-ordering
slice changed by +6 and −1 slots across 40 BEAM questions.

Term extraction dominated the extra cost. At 16K for the saturation graph,
English P95 was 18.00 ms in match frequency, 0.86 ms in response transforms
and 0.48 ms in the readout. Chinese reported 113.77, 8.34 and 3.63 ms in those
phases. Literal presence cut match-stage P95 to 6.44 ms in its English pairing
and 56.25 ms in Chinese. Phase percentiles cannot be added; workload and host
timing vary between runs. Both trial graphs retain the B-TIDF FTS and Dense
dependencies, so the results measure adding pre-reduction matching and
propagation. Replacing either dependency remains untested. The new branches start from
B-TIDF, which omits RankNorm, so the comparison to B includes that substitution.
In the prior replay under the same 16K protocol B-TIDF scored 69.49% in English
and 35.83% in Chinese. Those quality references are in `baselineBStudy`.

A separate 30-question audit found equal eligible evidence coverage (98.59%)
before ranking, with 471.3 eligible records per question on average.
The query-term block had median width 9, median numerical rank 8.5 and
median 90%-energy dimension 7 before propagation. The latter was 7.5 for
saturation then turn mean, and 7 for the reverse order. Median maximum absolute
off-diagonal correlation rose from 0.428 to 0.472 and 0.481, respectively.
These are sample statistics for term responses. Task-effective dimension and
an independent comparison of relation and temporal sources remain unresolved.
The report includes event-ordering, multi-session, multi-hop and multiple-gold
slices. These labels describe task groups and do not certify that a particular
metadata channel was active. The synthetic masked year/link fixture directly
checks this activation behavior and excludes links outside eligible scope.

All arms share the same persisted indexes. In 40 HTTP-service write batches
of four messages, each produced 19,607,112 WAL bytes under a pinned snapshot
and 3,256,320 bytes of measured database growth. Tail write timings varied
widely under concurrent runs, so the byte comparison is the useful result
from this fixture. Isolated LoCoMo sample RSS is included in the machine
report, along with per-corpus raw, 4K and 16K replay, latency breakdowns and
paired evidence gains and losses.

For the tested deployment choice, B remains the preferred configuration.
The new branches increase coverage in some budgets at additional cost, and
Chinese head recall is weaker in the 16K run. The matching algebra still
provides a shared execution contract for frequency and continuous responses.
Broader interval matching, vector chunks, alternative relationship kernels,
sparse execution and version-priority behavior need separate validation.

## Independent matching and operator identities

The independent graph tests whether matching responses can rank eligible
memories without a BM25 score or F0 input. The indexed lane uses the existing
word FTS table for per-term presence, including its tokenizer, indexed fields,
and CJK bigrams. Eligibility is independently computed on the same read
snapshot. Nonmatches are observed zeros. The literal arm uses normalized
statement substrings. The token binary and frequency arms read statement term
counts and lengths. The Dense arm consumes the existing record-level vector
response with a presence mask. No engine mode in this experiment rewrites the
stored fields, term positions, text, time intervals or relationships.

### Exact graph reductions

Let (P) be an address matrix on eligible IDs. A mask fixed for a column can
be absorbed into its row coefficients. A row with no observed neighbors is
unobserved. With one common fixed matrix for every column and fixed readout
(w), ((PX)w=P(Xw)) by distributivity. Different column masks or
recomputed weights invalidate a common fused (P). For example, in a
two-candidate mean, a column with only its first value observed is averaged
with weight one, while a fully observed column uses weights one-half. A
pointwise monotone map commutes with max on nonempty supports, and a pointwise
map with (h(0)=0) commutes with zero-padded gather when the validity mask stays
attached. Mean does not commute with nonlinear saturation. Two fixed address
matrices commute only on a subspace annihilated by (PQ-QP). For instance,
let (P) copy the first row to both rows and (Q) copy the second row. Then
(PQ=Q) and (QP=P). Uniform shared boundaries are needed before assuming
shift-invariant convolution identities for time or session addresses.

For a stochastic row (p), (k>0), and (x_jge0), put
(mu=sum_jp_j x_j). For (h(x)=x/(k+x)), subtract the tangent at (mu)
and sum. Since (sum_jp_j(x_j-mu)=0), the exact gap is

[
h(mu)-sum_jp_j h(x_j)
=rac{k}{(k+mu)^2}sum_j p_jrac{(x_j-mu)^2}{k+x_j}.
]

The numerator identity follows from
((a+d)(a-d)+d^2=a^2) with (a=k+mu), (d=x_j-mu).
Each term is nonnegative and equality holds exactly for constant values on
the positive-weight support. If (mle x_jle M), the gap is between
(k,operatorname{Var}_p(X)/[(k+mu)^2(k+M)]) and the same fraction
with (k+m). At fixed (mu), distributions with equal variance can still
differ because of the denominator (k+x_j). For unnormalized finite
weights these statements apply after normalization. Negative affine weights
are outside the result. For example weights (2,-1) on values (1,0)
give (h(2)-2h(1)<0).

For binary input the formula simplifies to
(mu(1-mu)/[(k+mu)(k+1)]). This is a nonlinear function of the hit
proportion. It can add a linear response direction at three or more distinct
hit proportions while carrying no extra information given that proportion.
For continuous input, ((0,2)) and ((1,1)) with equal weights have
identical means and different gaps. The runtime exposes Jensen as a standalone
response and clamps tiny negative subtraction errors to zero. Lean checks
the cleared-denominator identity and closure of words under invariant
generators. The real-valued reductions above state the additional hypotheses.

For a nonconstant binary column, a shared strictly increasing pointwise map
followed by Min–Max yields the same binary column. The proof substitutes its
two values (h(0),h(1)) directly into the fraction. In particular saturation
with a common (k) can be removed. Item-specific length factors violate the
premise, even before propagation. Constant columns remain inert under either
path. A positive affine change (ax+b) preserves Min–Max and ordinary
z-scores. The implementation has a variance floor, so exact z-score equality
requires both scales to clear it, or the change to be a translation.
With fixed positive weights, multiplying all weights by a common positive
scalar cancels in the L2-normalized reduction.

Exact duplicate response coordinates with the same mask and readout statistic
can be assigned a single weight by policy. Ordinary TensorIDF changes when
one column is duplicated, since both its numerator coefficient and the L2
denominator change. A duplicate-aware graph may discard it while keeping
the dedicated ordinary-TensorIDF ablation. Linear dependence permits exact
change of basis under signed coefficients with correct transport of weights.
It does not preserve a constrained nonnegative cone, automatic IDF,
saturation or ranking under an unrelated readout. Numerical correlation and
lossless task ablation are measured properties. In the search, indexed
binaries use a canonical raw representative for pointwise normalization
invariants. Orders with identity address discard a redundant order bit
and the zero Jensen branch. Before-saturation ordering is active only when
the selected transform has a saturation stage and a nonidentity address.

### Local spaces and stopping

Keep postings (X_{
m term}:[N,T]), vector scores (X_{
m dense}:[N,1])
and masked time values in their local coordinates. The shared ID axis permits
addressing and normalized family-level projections. Mapping an entire family
to ([N]) is lossy. An address pullback sends a readout (u) to (P^*u)
under the selected inner product. It preserves
(langle u,Px
angle=langle P^*u,x
angle) for a fixed linear operator.
General nonlinear paths have only a local Jacobian pullback where
differentiable. In this interpretation an illumination proposal can select a
path to probe by its adjoint response or projected innovation. A reverse cone
for candidate inequalities transports by preimage through that same explicit
map. Residuals outside its range cannot be attributed to a source coordinate
without a further model. This interpretation is a design hypothesis and is
outside the scored experiment.

With fixed generators (P_1,ldots,P_m), let (U_0) be the span of the
starting responses and build
(U_{t+1}=U_t+sum_a P_a U_t).
Induction gives the span of all generator words of length at most (t)
on (U_0). If (U_{t+1}=U_t), each generator preserves (U_t) and every
longer word stays in it. Conversely every invariant subspace containing
(U_0) contains the iterates. There are at most (N-dim U_0) strict
expansions in exact arithmetic. For stochastic generators one may quotient the
constant vector for rank-only readouts since (P_amathbf 1=mathbf 1).
Per-column or changing masks require separate fixed generators for the
appropriate domain. This is the discrete generator version of invariant-space
construction in geometric control. [Geometric reachability of switched linear systems](https://skoge.folk.ntnu.no/prost/proceedings/ifac2002/data/content/00296/296.pdf#page=2)

An orthonormal basis (U) certifies exact closure when
((I-UU^	op)P_a U=0) for all generators. Small floating residuals are
diagnostics. For a fixed family of possible score corrections (e_iin[-b_i,b_i]),
ordinary Top-K is certified unchanged when every selected lower bound
(s_i-b_i) exceeds every excluded upper bound (s_j+b_j).
Character packing and dynamic set objectives require their own decision
bounds. The experiment stops algebraically equivalent graph generation.
It does not use approximate rank to prune actual candidates.

### Physical execution and protocol

The independent indexed reader runs per-term FTS MATCH and resolves postings
in the active namespace. It never asks for FTS rank. The no-address binary
readout walks posting lists and allocates one candidate score vector. The
propagated arm constructs query-term slices for its transforms. On the JS
side the sparse readout takes \(O(N+H)\) time and space including postings
for \(H\) retained hits. A dense propagation pass uses \(O((N+E)T)\)
work for \(E\) address entries and \(T\) active terms. SQLite may visit postings
outside the eligible set before filtering. Complete
Node and evidence assembly is deferred to selected rows. Full MemoryRecord
construction and its eligibility/relationship metadata reads are still paid
through the snapshot reader. The read uses existing indexes and the same
write path. Term frequency, field-resolved positions, raw vector chunks and
general time intervals are not exposed by the indexed presence adapter.
The standalone plans are opt-in, with no ranking changes to the default.

### Paired results

The 40-question English screen used 9 Pareto search evaluations and
optimized macro R@20, micro 16K coverage and P95. Turn propagation moved
indexed term presence from 53.91% coverage to 64.35%, against B's 65.22%.
Jensen alone scored 60.87% coverage and 35.65% R@20. The frozen full
replays use the indexed turn graph with and without Dense. Full English
covers 2,639 queries, including screening questions. Chinese covers 628
previously used M01/M02 questions. Counts are micro-averaged over gold
slots. Each budget is a separate MemoryEngine call. Arm order rotated
per query. P95 comparisons use the same paired run.

| Language | Character budget | Graph | R@5 | R@10 | R@20 | Coverage | P50 / P95 / P99 (ms) |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| English | 4096 | BM25 | 23.58% | 36.09% | 42.83% | 45.26% | 13.88 / 20.58 / 24.61 |
| English | 4096 | Dense | 30.40% | 38.62% | 46.15% | 50.49% | 14.15 / 21.28 / 26.14 |
| English | 4096 | B | 37.99% | 47.16% | 52.88% | 55.55% | 21.36 / 31.19 / 37.60 |
| English | 4096 | B-TIDF | 38.06% | 47.42% | 52.94% | 55.69% | 20.16 / 29.80 / 35.01 |
| English | 4096 | Index + turn | 23.93% | 37.63% | 45.39% | 48.11% | 14.92 / 22.23 / 27.44 |
| English | 4096 | Index + Dense + turn | 31.22% | 43.47% | 50.36% | 53.05% | 18.42 / 27.50 / 34.40 |
| English | 16000 | BM25 | 23.65% | 36.98% | 46.02% | 54.82% | 12.85 / 26.19 / 33.51 |
| English | 16000 | Dense | 30.49% | 39.24% | 48.37% | 67.27% | 12.42 / 26.67 / 33.83 |
| English | 16000 | B | 38.19% | 48.35% | 56.31% | 69.64% | 19.86 / 40.20 / 52.09 |
| English | 16000 | B-TIDF | 38.30% | 48.54% | 56.31% | 69.49% | 18.65 / 38.18 / 50.06 |
| English | 16000 | Index + turn | 23.93% | 37.91% | 47.49% | 62.33% | 14.34 / 32.46 / 41.70 |
| English | 16000 | Index + Dense + turn | 31.18% | 43.90% | 52.66% | 67.77% | 17.23 / 39.23 / 49.31 |
| Chinese | 4096 | BM25 | 4.00% | 7.32% | 10.47% | 19.15% | 89.52 / 185.09 / 209.67 |
| Chinese | 4096 | Dense | 14.13% | 21.19% | 25.11% | 28.77% | 100.43 / 233.63 / 258.40 |
| Chinese | 4096 | B | 11.83% | 21.70% | 26.89% | 30.64% | 133.01 / 290.55 / 324.93 |
| Chinese | 4096 | B-TIDF | 12.68% | 22.04% | 26.81% | 30.89% | 125.64 / 281.35 / 314.52 |
| Chinese | 4096 | Index + turn | 2.30% | 6.13% | 9.62% | 17.53% | 94.97 / 186.14 / 214.49 |
| Chinese | 4096 | Index + Dense + turn | 3.83% | 9.79% | 14.98% | 21.19% | 122.75 / 262.76 / 293.46 |
| Chinese | 16000 | BM25 | 4.00% | 7.32% | 12.77% | 26.30% | 98.62 / 208.27 / 231.73 |
| Chinese | 16000 | Dense | 14.13% | 21.19% | 26.38% | 32.51% | 112.65 / 238.70 / 273.83 |
| Chinese | 16000 | B | 11.83% | 21.79% | 29.70% | 35.83% | 151.15 / 304.17 / 339.48 |
| Chinese | 16000 | B-TIDF | 12.68% | 22.13% | 29.53% | 35.83% | 142.96 / 300.16 / 331.77 |
| Chinese | 16000 | Index + turn | 2.30% | 6.13% | 10.98% | 21.87% | 104.75 / 226.92 / 274.29 |
| Chinese | 16000 | Index + Dense + turn | 3.83% | 9.70% | 17.19% | 27.23% | 136.39 / 291.17 / 336.64 |

At 16K in English, indexed turn matching surpassed pure BM25 on character
coverage and trailed Dense. Adding indexed turn responses to Dense gained
0.50 points over Dense and trailed B by 1.86 points. In Chinese it lost
5.28 points against Dense. The combination propagates both families, so the comparison
with pure Dense does not isolate the lexical contribution. Both new graphs
missed the full 16K frontiers.
B remains the quality reference among the tested configurations. At 4K in
English, indexed turns with Dense made the measured frontier at 53.05%
coverage and 27.50 ms P95, versus B-TIDF at 55.69% and 29.80 ms. It did not
make the Chinese 4K frontier. The frontiers use macro R@20, budget coverage
and P95. A frontier membership is a tradeoff within this finite menu.

The 30-question English audit gave both B and indexed turns 98.59% eligible
evidence coverage before ordering, with 471.3 eligible rows on average.
For concatenated raw, turn, relation, composed address and Jensen blocks,
median centered Gram ranks were 8.5, 17, 17, 17 and 24 at eigenvalue
threshold (10^{-8}). Jensen added rank on all 30 questions, with median
increment 7.5. Its median maximum absolute cross-correlation with raw
terms was 0.631. No rank increase from the relation blocks was seen in
this sample. The results measure numerical directions and leave
task-effective rank and exact closure unresolved.

The indexed turn graph's English 16K phase P95s were 6.74 ms for SQLite
postings, 7.32 ms for record hydration, 0.86 ms for the response transform
and 1.13 ms for the readout. Phase quantiles are nonadditive. Isolated
LoCoMo sample peak RSS for B, indexed turns and indexed turns with Dense
was 227 / 236 / 227 MiB including the whole process. The service write fixture
produced 19,607,112 WAL bytes and 3,256,320 database growth in each graph
for 160 messages across 40 batches with a pinned read snapshot. Tail
write time varies under host load.

The [query archive](live-retrieval-independent-match-queries-2026-12-09.json.gz)
contains evidence ranks, returned characters and phase measurements. The
machine report contains macro and corpus breakdowns, paired evidence
gains and losses, and the measured frontier.

The [source runner](../../../evals/retrieval/unified-graph-frontier.mts) reuses
the existing Pareto search and question scoring. Use the existing datasets
and precomputed-vector setup from the reproduction section. A fixed 16K
screen and its full paired runs can be repeated with

```sh
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --operators --standalone-match --profile --budget 16000 --sample 8 --generations 1 --candidate-audit --root <root> --out <screen.json>
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --operators --standalone-match --profile --budget 16000 --plan b,b-no-rank,bm25,embedding,index-turn,index-dense-turn --queries-out <paired-queries.json> --root <root> --out <full.json>
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --operators --standalone-match --profile --budget 16000 --geometry --candidate-audit --sample 6 --plan b,index-turn --root <root> --out <geometry.json>
node --experimental-strip-types evals/retrieval/unified-graph-writes.mts <writes.json> --standalone-match
lean evals/retrieval/scorecard-study/QkvIdentities.lean
```

Replay a searched recipe by passing its canonical ID to `--standalone-id`
and `--plan`. Repeat the full command with `--budget 4096` and the frozen Chinese
fixture arguments separately. Gold labels enter only the offline evaluator.
Timings cover MemoryEngine with supplied embeddings. The phase counters and
per-question evidence ranks are available in the replay results.


## Reproduction

```sh
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --operators --profile --sample 24 --root <root> --out <english.json>
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --operators --generations 2 --plan production --sample 6 --dataset locomo --root <root> --out <search.json>
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --operators --profile --plan production,packed-lexical --root <root> --out <physical.json>
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --operators --profile --plan packed-deferred,channel-anchor,channel-residual --root <root> --out <channel-full.json>
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --operators --channel-topologies --profile --plan packed-deferred,channel-residual,topology-a,topology-b,topology-c,topology-d,topology-c-mix,packed-16000,topology-a-16000,topology-b-16000,topology-c-16000,topology-d-16000 --root <root> --out <topology-full.json>
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --operators --channel-topologies --profile --sample 8 --generations 2 --plan packed-4096,topology-a-4096,topology-b-4096,topology-c-4096,topology-d-4096 --root <root> --out <topology-search.json>
```

The B study reproduces the English-only search and the fixed full runs with:

```sh
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --operators --channel-b-study --profile --sample 6 --generations 2 --budget 16000 --plan b,packed,bm25,embedding,channel-fusion,a,b-no-rank,b-properties,b-bidir,b-expected --root <root> --out <english-search.json>
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --operators --channel-b-study --profile --plan packed,b,b-no-rank,b-properties --queries-out <queries.json> --root <root> --out <unbudgeted.json>
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --operators --channel-b-study --profile --budget 4096 --plan b,b-no-rank,b-properties --queries-out <queries-4k.json> --root <root> --out <budget-4k.json>
node --experimental-strip-types evals/retrieval/unified-graph-writes.mts <writes.json> --channel-b-study
lean evals/retrieval/ranking-study/BidirectionalRayInvariants.lean
```

Repeat the budget command with 16000 and the same fixed variants. Replay a
canonical ID from the English search using `--b-search-id <id> --plan <id>`.
Switch to the Chinese fixture arguments and omit `--generations` for transfer
evaluation. For the Gram matrices add `--geometry --sample 6 --plan b` and
compute eigenvalues of the B submatrix or its residualized blocks.

### Match-operator study

```sh
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --operators --match-study --profile --sample 8 --generations 1 --root <root> --out <match-screen.json>
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --operators --match-study --profile --sample 8 --generations 1 --budget 16000 --plan b,b-no-rank,literal-tidf,literal-offset-tidf,sat-offset-tidf --root <root> --out <match-literal-screen.json>
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --operators --match-study --profile --budget 16000 --plan b,sat-offset-tidf --queries-out <match-queries.json> --root <root> --out <match-full.json>
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --operators --match-study --profile --candidate-audit --geometry --sample 6 --plan b,sat-offset-tidf --root <root> --out <match-geometry.json>
node --experimental-strip-types evals/retrieval/unified-graph-writes.mts <match-writes.json> --match-study
lean evals/retrieval/scorecard-study/QkvIdentities.lean
```

Use the default plan with `--budget 16000` for the token-budget screening.
For each full pair, repeat with `--budget 4096` and with the budget flag
omitted. Use `--plan b,literal-offset-tidf` for the literal pair.
Keep the same plans and omit `--generations` when switching to the Chinese
fixtures. Query sidecars expose anonymized evidence slots for paired analysis.
The candidate audit is a separate run so its extra reads stay out of the
latency comparison.

For Chinese supply the release, stores and query vectors from the existing
[production frontier protocol](unified-retrieval-frontier-2026-12-08.md).
Use `--candidate-audit` to capture eligible coverage before ranking.
Samples from different runs have different tail timing; compare arms within
each paired run. The read change adds no persisted index or write hook.

[Machine-readable outcomes](live-retrieval-operators-2026-12-08.json) · [Decision](../../decisions/implemented/2026-12-08-live-retrieval-operators.md)
