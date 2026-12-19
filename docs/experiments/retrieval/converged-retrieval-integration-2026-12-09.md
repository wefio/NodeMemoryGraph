# Converged retrieval integration

[English](converged-retrieval-integration-2026-12-09.md) | [简体中文](converged-retrieval-integration-2026-12-09.zh-CN.md) · [Terms](converged-retrieval-integration-2026-12-09.terms.yaml)

## Scope and protocol

This report records the full `MemoryEngine` comparison of the enabled converged graph with packed lexical, Topology B and B+literal controls. EN uses 2,639 frozen questions. The ZH run is explicitly `REPEATED_CROSS_LINGUAL_CHECK_NOT_UNSEEN_BLIND_TEST`, with 628 questions from M01/M02 and the already-built Qwen3-Embedding-0.6B query vectors. Live scoring does not read gold labels or dataset categories.

The final score is the Topology-B-anchored, scale-invariant bounded MLP documented in the [decision record](../../decisions/implemented/2026-12-09-converged-retrieval-architecture.md). Default and named budgeted graphs were measured against the same frozen stores. Benchmarks measure full `MemoryEngine.search`, with embeddings supplied from cache before timing.

## Full-engine results

### English (2,639 questions, 5,365 gold items)

| Arm                                    | micro R@5 | micro R@10 | micro R@20 | corpus-macro R@20* | 4K budget recall | 16K budget recall | P50 ms | P95 ms | P99 ms |
| -------------------------------------- | --------: | ---------: | ---------: | -----------------: | ---------------: | ----------------: | -----: | -----: | -----: |
| Converged default                      |    40.84% |     50.66% |     59.37% |             65.55% |           54.26% |            68.72% |  19.56 |  25.52 |  31.37 |
| Converged, 4K packed at exponent 0.75  |    36.33% |     47.83% |     55.34% |             63.00% |           58.43% |            58.43% |  16.18 |  21.84 |  25.57 |
| Converged, 16K packed at exponent 0.75 |    36.33% |     48.18% |     56.79% |             64.00% |           58.43% |            73.22% |  17.21 |  22.90 |  26.53 |
| Topology B                             |    39.03% |     48.41% |     57.06% |             64.00% |           52.73% |            65.76% |  15.64 |  20.43 |  24.69 |
| B + literal                            |    38.70% |     47.98% |     56.31% |             63.00% |           51.59% |            64.88% |  16.48 |  22.04 |  28.65 |
| Packed lexical rollback                |    38.77% |     48.91% |     57.17% |             65.00% |           52.32% |            65.68% |  33.15 |  75.20 |  89.27 |

`Corpus-macro` is the unweighted mean over corpus recall, not question-level macro recall.

### Chinese repeated cross-lingual check (628 questions, 1,175 gold turn labels)

| Arm                     | raw micro R@20 | candidate-pool ceiling | conditional R@20 / ceiling | 4K budget recall | 16K budget recall | P50 ms | P95 ms | P99 ms |
| ----------------------- | -------------: | ---------------------: | -------------------------: | ---------------: | ----------------: | -----: | -----: | -----: |
| Converged default       |         30.21% |                 38.13% |                      79.2% |           30.98% |            36.26% | 130.70 | 236.00 | 265.88 |
| Converged, 4K           |         25.28% |                 29.79% |                      84.1% |           30.04% |            30.04% | 130.83 | 234.32 | 258.98 |
| Converged, 16K          |         27.06% |                 34.98% |                      78.3% |           30.04% |            34.98% | 129.81 | 233.94 | 255.31 |
| Topology B              |         30.55% |                 39.06% |                      79.2% |           31.74% |            36.77% |  96.10 | 184.82 | 214.32 |
| B + literal             |         30.13% |                 38.04% |                      78.5% |           31.66% |            36.34% | 114.70 | 215.25 | 244.84 |
| Packed lexical rollback |         30.47% |                 38.04% |                      79.4% |           31.91% |            36.51% | 240.99 | 519.75 | 594.98 |

Candidate-pool ceiling is the corpus-weighted fraction of gold turn labels present among all candidates in the full returned evaluation window. Conditional recall divides raw R@20 hits by those reachable gold hits. This is a candidate reachability diagnostic, not full-store recall.

> [!WARNING]
> Chinese is a repeated cross-lingual check, not an unseen/blind test. Budget recalls measure budget-selected context, not rank-20 recall.

## Offline training evidence and interpretation

Store-grouped 5-fold CV over the frozen English exported pool selected the bounded MLP family. Its OOF family score before the final post-hoc Topology B anchor was R@20 58.55%. The earlier 59.40% for the final combined formula is a full-fit training-pool replay, not OOF. The corrected full-engine English run yielded R@20 59.37%. The final anchor-plus-bounded model was not retrained through nested OOF; the family CV result is model-family selection evidence, not an unbiased estimate of the final pipeline.

## Latency, memory, and writes

The English converged default P95 was 25.52 ms versus 75.20 ms for packed lexical. On the Chinese repeated check, Topology B had higher raw R@20 (30.55% vs 30.21%) and lower P95 (184.82 vs 236.00 ms).

Run-level maximum sampled RSS was 1,879,900,160 bytes for EN and 646,086,656 bytes for ZH. The deterministic 160-row write/WAL comparison reported equal WAL bytes (19,607,112) and database growth (3,256,320 bytes) for packed lexical and converged. Its P95 was 20.97 ms packed vs 87.42 ms converged; repeat the write measurement before causal attribution. The search graph changes no schema or index.

## Decision and follow-up

The converged default is retained provisionally: it improved full-engine English micro R@20 by 2.20 percentage points over packed lexical while reducing English P95 by 49.68 ms. Chinese favors Topology B on raw R@20 and latency, so this is an explicit EN/ZH tradeoff, not universal superiority. Repeat the write benchmark. A complete nested OOF evaluation of the final anchored bounded model remains open.

## Artifacts

- Machine-readable summary: `converged-retrieval-integration-2026-12-09.json`
- Full-engine outputs: `converged_eval/engine-en-ceiling.json`, `engine-zh-ceiling-v2.json`, `write-results.json` in conversation scratch.
- Contract tests: `tests/core/converged-retrieval.test.ts`.

## HTTP combination study

The HTTP study pairs the post-merge Converged scorer and rank-first admission
against alternative rankers and measured-length admission. It queries the
actual loopback HTTP handler and times through JSON parsing. Fixture query
vectors are supplied by a deterministic cache adapter. The character count
is the length of the complete rendered string in UTF-16 code units. Evidence
coverage uses the stored evidence associated with the IDs emitted in the
response. It measures which source IDs are reachable from the response.

### Research transfer inventory

| Study component                                                                | Runtime location and disposition                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Offset, RankNorm and TensorIDF                                                 | Channel operators in `src/engine/operators`. Converged uses these in its Topology B anchor and learned response frame. The independent B and B-TIDF graphs remain selectable.                                                                                                                                        |
| Bounded adjustment from the store-grouped study                                | The 32-column bounded MLP remains the default scorer. Its matching, turn addressing, feature evaluation and score readout now execute as separate ComputeGraph nodes.                                                                                                                                                |
| Bidir, PoolA and LowRank                                                       | The anchored forward/reverse correction and pooled directions have lightweight runtime versions. The Bidir graph is available as `channel-topology-b-bidir-v1`. The existing fixed blended projection folds its weight vector before the candidate reduction. These give partial coverage of the historical methods. |
| OBR, OBLR, Simp3 and Simp4                                                     | Original gain estimates in the lightweight study use replay and a different prior. The full recipes still require the original response maps and subspace or bounded readouts. This scan substitutes the existing runtime B and B+Bidir graphs.                                                                      |
| Adaptive directions and shared-query, positional and temporal response studies | Existing runtime feature adapters and reduced direction operators cover portions of these experiments. Full light-cone search, query-region backprojection and dynamic expansion remain research code.                                                                                                               |
| Expected Coverage, length selection and heavy set optimization                 | Expected Coverage remains a selectable engine graph. Length admission enters the single-clause HTTP selector. The historical DPP, information-volume and Fisher readouts remain offline given their cost and observed budget tradeoffs.                                                                              |

See the [lightweight replay](lightweight-prod-combo-2026-12-07.md), the
[live operator study](live-retrieval-operators-2026-12-08.md) and the
[converged decision](../../decisions/implemented/2026-12-09-converged-retrieval-architecture.md).

```mermaid
flowchart LR
  M["Matching responses"] --> K["32-column feature kernel"]
  A["Turn address"] --> K
  K --> V["Bounded MLP"]
  V --> F["Rank fusion when configured"]
  F --> B["Character admission"]
```

### Established algorithms screened and considered

| Family                                                  | Fit to available response data                                                                                                                                                  | Scope in this study                                                                                                                                                                        |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Reciprocal Rank Fusion                                  | Existing lexical, Dense and Converged rankings provide the ranked inputs. The operator uses (k=60), competition ranks on tied observed channel scores and excludes absent hits. | Screened with rank-first and density-based admission. Its binding is `converged-rrf-v1`. [Original paper](https://doi.org/10.1145/1571941.1572114)                                         |
| Late interaction / MaxSim                               | A query-by-document token score matrix permits a maximum per query representation. The current vector record and document-chunk scorer supplies document-granularity scores.    | Existing chunk response remains reusable. Token MaxSim requires token-granular query and document vectors. [ColBERT](https://arxiv.org/abs/2004.12832)                                     |
| Personalized PageRank, graph filters and heat diffusion | A directed transition operator can reuse source, turn and relationship edges. Existing offsets provide local filters.                                                           | The reduced Bidir and Offset paths were screened. Infinite-horizon and heat kernels remain unmeasured in this HTTP comparison.                                                             |
| Query performance prediction and query-adaptive fusion  | Runtime has margins and score-spread properties. Predictor calibration needs a separate fit and validation protocol.                                                            | Converged uses fixed trained weights with those properties. No new gate was fitted.                                                                                                        |
| RankNet, LambdaRank, LambdaMART and XE-NDCG             | Grouped labels and split-aware training are required. A new training run would need leakage controls and a new held-out estimate.                                               | The fixed bounded MLP was reused.                                                                                                                                                          |
| MMR and submodular coverage                             | MMR requires a candidate-to-selected similarity, or coverage requires aligned term or semantic demand and overlap. Runtime has expected coverage by query terms.                | This scan compares measured-length greedy admission. Expected Coverage remains an engine alternative and is outside this rendered comparison. [MMR](https://doi.org/10.1145/290941.291025) |

The first HTTP experiment used rendered-length admission. The length exponent
changed admission order while preserving rank or the configured chronological
order in the output. An active cross-session tail kept its reserved prefix.
The multi-clause JSON route has a separate selection contract.

### Initial full HTTP paired replay

The English screening used 12 questions per corpus. It tested rank-first and
length admission with Converged, B and RRF, an exponent of 0.50 and a separate
B+Bidir check. At 4K, exponent 0.75 returned 47.01% evidence coverage versus
48.51% rank-first. At 16K, it returned 69.40% versus 68.66%. Neither the RRF
nor the reduced Bidir combination improved on Converged. The two frozen
admission policies were replayed on 2,639 English and 628 Chinese queries.

| Locale / budget | Admission    |            R@5 / 10 / 20 | Coverage | Mean characters | Gold hits per 1K chars |         P50 / 95 / 99 ms |
| --------------- | ------------ | -----------------------: | -------: | --------------: | ---------------------: | -----------------------: |
| English 4096    | Rank-first   | 35.68% / 42.55% / 48.80% |   48.97% |            4029 |                  0.247 |    28.28 / 43.39 / 49.64 |
| English 4096    | Length-aware | 35.64% / 42.55% / 49.00% |   49.32% |            4031 |                  0.249 |    42.57 / 68.53 / 78.70 |
| English 16000   | Rank-first   | 35.68% / 42.55% / 50.55% |   67.77% |           15933 |                  0.086 |    36.93 / 56.39 / 62.60 |
| English 16000   | Length-aware | 35.68% / 42.55% / 50.53% |   67.74% |           15932 |                  0.086 |    58.16 / 86.69 / 95.81 |
| Chinese 4096    | Rank-first   | 19.40% / 25.53% / 28.51% |   28.85% |            4015 |                  0.134 | 217.22 / 310.28 / 331.18 |
| Chinese 4096    | Length-aware | 18.89% / 24.60% / 27.83% |   28.09% |            4018 |                  0.131 | 332.05 / 460.10 / 501.81 |
| Chinese 16000   | Rank-first   | 19.40% / 25.53% / 30.21% |   36.85% |           15906 |                  0.043 | 245.58 / 373.11 / 429.47 |
| Chinese 16000   | Length-aware | 19.40% / 25.53% / 30.21% |   36.51% |           15854 |                  0.043 | 385.27 / 548.29 / 608.74 |

Eligible evidence ceilings were 95.58% in English and 100.00% in Chinese.
At 16K, conditional budget coverage changed from 70.90% to
70.87% in English and from 36.85% to 36.51% in Chinese.
At 4K, length admission gained 0.35 percentage points in English and lost
0.76 in Chinese. Both 16K runs moved slightly down. All four paired runs
showed higher P95. These measurements refer to the initial rendered-length
implementation. The bounded Converged score remains the default scoring kernel.
The machine report records Any@K, MRR, corpus and query-category results,
eligible denominators and measured frontiers.

Peak isolated RSS on 24 LoCoMo questions was 263 MiB rank-first and
251 MiB length-aware. In a separate traced pairing, evidence hydration
P95 increased from 2.38 ms to 7.40 ms. The budget path still hydrates
candidates before final admission. Both write fixtures produced 19,607,112
WAL bytes and 3,256,320 bytes of database growth for 160 messages. The
text index footprint was 147,456 bytes and the vector index footprint was
1,708,032 bytes in both fixtures. Write tail measurements vary under host load.

Historical comparison R recorded 58.65% R@20 on LoCoMo, a mean
context of 14277 characters and P50 23.8 ms. Its presentation and timing
boundaries differ. The machine report retains the corpus-level figures.

The full fixtures cover LoCoMo, LongMemEval, BEAM, PersonaMem and HaluMem,
plus the M01 and M02 Chinese transfer. ScriptMem and CLBench fixture stores
were unavailable in this run. Chinese cuts are injected at the fixture engine
boundary so later records remain ineligible. The HTTP sampler uses a read-only
fixture copy for assessment and bypasses backfill. Live embedding/provider
latency and traffic are outside the reported results.

The historical comparison R archive uses the same English gold protocol and
requested Top-K. It carries total context length only. Row lengths and
rendered lines are required for exact 4K/16K replay. The report retains its
rank and aggregate cost reference with those limits.

```sh
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --operators --http-study --sample 12 --budget 4096 --candidate-audit --root <root> --out <screen.json>
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --operators --http-study --budget 16000 --plan http-baseline,http-density --candidate-audit --queries-out <pairs.json> --root <root> --out <full.json>
node --experimental-strip-types evals/retrieval/unified-graph-writes.mts <writes.json> --converged
```

Use 4096 for the second full budget and the existing Chinese release,
store and cached-vector arguments for transfer. The sample was used for
selection. The English full replay contains those sampled items.

## Follow-up on pre-assembly admission and operator combinations

Statement admission runs the existing engine density selector with exponent
0.75 on the ranked candidate axis before node and evidence assembly on the
exhaustive snapshot path. It estimates cost using the UTF-16 length of the
statement. The formatter enforces the same absolute HTTP limit, including
previews, metadata and source supplements. A long statement can be rejected
even when its compact header would have fit. Conversely, provenance and
formatting may use more characters than the statement estimate. Admission
therefore changes the available rows and can change their rank in the response.

The two-channel adaptive readout accepts any number of candidate-aligned
response columns. The optional Offset kernel inserts eight columns using
existing addressing. Converged and adaptive readouts can feed the same
graph filter. For normalized score mass \(p\) and the row-stochastic turn
transition \(P\), the degree-two filter computes
\(0.6p+0.3P^\top p+0.1(P^\top)^2p\). The PPR variant uses 16 iterations
with restart probability 0.25. Turn edges stay inside contiguous session
runs. Converged shares its turn addresses between features and filters.
The coverage policy reuses Noisy-OR over query-term needs with fixed
candidate gates, length-scaled marginal gains and relevance backfill.
The diminishing-returns property applies to the Noisy-OR objective. The
character-weighted selector and backfill are empirical heuristics.
[PPR](https://arxiv.org/abs/1304.4658) · [Greedy submodular optimization](https://doi.org/10.1007/BF01588971)

### Learning-to-rank replay

LightGBM 4.6.0 trained LambdaMART and XE-NDCG trees on the same frozen
32-column export. Individual candidates used binary evidence labels.
English used five disjoint store folds. Chinese received the frozen
English fits. Recall counts distinct gold items across the selected results.
This replay evaluates scorer transfer on captured pools. It excludes HTTP,
character admission and online model latency.
[LightGBM ranker](https://lightgbm.readthedocs.io/en/v4.6.0/pythonapi/lightgbm.LGBMRanker.html) · [LambdaMART](https://www.microsoft.com/en-us/research/publication/from-ranknet-to-lambdarank-to-lambdamart-an-overview/)

| Scorer     | English R@5 / 10 / 20 (2,639) | Chinese R@5 / 10 / 20 (628) |
| ---------- | ----------------------------: | --------------------------: |
| F0         |      38.47% / 47.72% / 55.49% |    36.43% / 45.11% / 52.43% |
| LambdaMART |      41.04% / 50.14% / 59.05% |    33.36% / 43.15% / 51.49% |
| XE-NDCG    |      40.22% / 49.54% / 57.86% |    29.11% / 40.94% / 50.21% |

Both learned objectives improved on F0 in English and lost recall on the
Chinese transfer. The trained trees remain offline. OBR, OBLR, Simp3 and
Simp4 still have partial production counterparts through Offset, Topology B,
anchored Bidir and fixed profile mixing. The exact historical recipes,
token-level MaxSim, MMR and heat diffusion remain outside this follow-up.

```sh
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --operators --http-study --profile --budget 4096 --plan http-baseline,http-density,http-engine-density --queries-out <pairs.json> --root <root> --out <full.json>
python evals/retrieval/scorecard-study/train-lambdamart.py --english <live_features_en.jsonl> --chinese <live_features_zh.jsonl> --out <rankers.json>
```

Use the frozen Converged native feature export for the ranking replay.
Use LightGBM 4.6.0 with NumPy and scikit-learn. Pass `--sample 64`
and the listed screen plans for English screening. Repeat the three
admission plans with 16000 and the existing Chinese fixture arguments.

The 64-question Chinese combination screen is frozen transfer only. Its
rank-first 4K coverage was 28.40%; RRF was 30.04%, Topology B 31.28%, and
Bidir 32.10%. The screen frontier retained Topology B and Bidir. These
sampled HTTP results do not establish a new default. The 628-question paired
admission replay still favored rank-first. Adaptive fusion, PPR, polynomial
and query-term Expected Coverage did not reach that frontier. Expected
Coverage P95 was 264 ms in this sample. The fixture caps output at 100 rows,
so 16K can use the same character total as 4K when the captured result set
is shorter.

The full 2,639-question English replay did not reproduce the screening gain
for statement admission. Rank-first was 48.97% at 4K and 67.77% at 16K,
while statement admission was 47.64% and 65.07%. P95 moved from 29.52 to
27.41 ms at 4K and from 41.14 to 39.64 ms at 16K in the English run. The
frozen Chinese transfer yielded 28.85% versus 25.70% at 4K, and 36.85%
versus 34.55% at 16K. Chinese P95 changed from 225.28 to 223.61 ms at 4K
and from 249.74 to 249.33 ms at 16K. The previous
rendered-length replay remains a separate historical measurement. No
length-aware mode is the HTTP default. The default continues to be
rank-first, and statement admission is opt-in for direct comparison.
Machine-readable HTTP and ranking results are in
[the follow-up JSON](converged-retrieval-followup-2026-12-10.json).

## Query–Kernel–Value placement and exact execution

The [measurements](converged-qkv-2026-12-12.json) cover separate paired runs.
Use the arm keys under each run as the comma-separated plan. Compare timing
within a run. The processes overlapped other local workloads. RSS is sampled
for a shared process and cannot isolate each arm's incremental memory.

### Memory retrieval

The five English corpora above contribute 2,639 questions and 5,365 labels.
The 22-arm screen sampled 32 questions per corpus with K=100. The frontier
maximizes macro R@20 and micro evidence coverage at 4,096 rendered characters
and minimizes P95. It retained Topology B, match heat, entropy, the structure
router, relation and projected lexical interaction and adaptive fusion. Small
timing differences can move a point on or off this frontier.

Use rank votes as a residual only for experiments. RRF as the final readout
reached 44.27% micro R@20. Its bounded residual reached 47.84% against 48.35%
for Converged. The degree-six heat approximation reached 43.77% on matches,
36.90% on Offset expansion and 46.82% on final scores. A separate 60-question
K=20 screen reused all 28,235 query-need rows for Noisy-OR or MMR. Coverage
was 44.03% and 28.36% respectively against 51.49% for rank-first. Reuse saves
a matching pass, but the set objectives changed evidence selection.

For the full K=20 run, all four arms returned the same ordered candidate IDs.
Micro R@5/10/20 was 38.27/46.60/53.29%, MRR 0.4964 and nDCG@20 0.5028.
Mean rendered size was 3,958 characters. Full HTTP P50/P95/P99 was
20.70/35.76/42.90 ms. Exact bounds reduced it to 19.43/33.78/41.33 ms.
The median readout fell from 1.73 to 0.44 ms. The MLP evaluated 340,472 of
1,355,466 rows. Finding the exact minimum cost 3,936 evaluations. The floor
variant led on P95 at 33.63 ms but changed score digests. Keep exact scores.
The router chose the structured expert on all 2,663 English rank calls.

### Where propagation adds information

Use PPR as a source of extra responses. The multi-relation kernel joins the
two original columns with separate turn, session, event-day and reference
responses. The anchor variant expands Offset first and consumes the larger
space with TensorIDF and RankNorm. The after arm propagates adaptive scores.
No reference edges fired in the English 160-query screen. A missing signal
cannot establish the value of reference propagation. The session and day
projection shortcut agrees with 16 iterations within floating-point tolerance.

Freeze these seven arms for the 628 labeled M01/M02 questions from
benchmark-2.2 with query-specific cutoffs and cached Qwen vectors. Chinese
results are a repeated transfer check only. They were excluded from tuning,
frontier selection and promotion. These are retrieval metrics on public data,
not sealed answer scores. Parallel Chinese batches are unsuitable for latency
comparisons.

| HTTP            | EN R@20 | EN nDCG@20 | ZH R@20 | ZH nDCG@20 |
| --------------- | ------: | ---------: | ------: | ---------: |
| http-adaptive   |  48.46% |     0.4631 |  24.34% |     0.1862 |
| http-baseline   |  53.29% |     0.5028 |  28.68% |     0.2101 |
| http-bounded    |  53.29% |     0.5028 |  28.68% |     0.2101 |
| http-match-ppr  |  49.45% |     0.4625 |  24.68% |     0.1849 |
| http-ppr-after  |  51.54% |     0.4821 |  21.11% |     0.1651 |
| http-ppr-anchor |  51.65% |     0.4922 |  29.62% |     0.2216 |
| http-ppr-multi  |  49.51% |     0.4694 |  25.11% |     0.1863 |

### Document transfer and the HTTP bottleneck

BGE paired with SQLite FTS5 used all documents without manufactured turns.
The official BEIR evaluator at ef83d293 used graded test qrels. On SciFact
and NFCorpus, R@20 moved from 89.12/20.20% for Converged to 90.36/20.93%
for the structure router. It chose Topology B on all 623 queries. Lexical
late interaction reached 90.52/20.36%. This is weighted binary term matching
over legal neighbors. [ColBERT](https://github.com/stanford-futuredata/ColBERT/blob/main/colbert/modeling/colbert.py)
needs token vectors absent from these stores. A full OBR/OBLR or Simp3/4
reproduction would require the historical 67-coordinate responses, reverse
brightness, basis and anchor definitions. Live Bidir and Offset are partial
controls. The earlier held-out tree study already consumed TensorIDF features.
No new tree model was trained.

For [#231](https://github.com/wefio/NodeMemoryGraph/issues/231), a separate
test used the existing four Qwen HTTP namespaces on a database copy. One
warmup per arm preceded ten evenly spaced test queries per dataset. Timings
include a live local embedding request, HTTP and rendering at K=100 with
a 1,000,000 character ceiling. Response bytes agreed on every paired request.
With ten measurements P95 and P99 are both the maximum. Times are in ms.

| Dataset  |      N | Full P50 | Bounded P50 | Cached + bounded P50 | Cached + bounded P95 | First cached |
| -------- | -----: | -------: | ----------: | -------------------: | -------------------: | -----------: |
| SciFact  |  5,183 |      325 |         334 |                  263 |                  332 |          384 |
| NFCorpus |  3,593 |      247 |         245 |                  164 |                  244 |          259 |
| FiQA     | 57,598 |    3,531 |       3,320 |                1,363 |                1,621 |        3,606 |
| SCIDOCS  | 25,656 |    1,509 |       1,517 |                  697 |                  803 |        1,644 |

FiQA reused 61,449 vector rows including chunks per warm query. Sampled
process RSS reached 1,776 MiB. All vectors still contribute to calibration.
Use the cache for repeated reads with sufficient memory. The first request
pays population cost. Keep the default for write-heavy or unmeasured traffic.
These HTTP measurements preceded the final QKV adapter refactor. The
five-corpus and Chinese runs exercised that adapter.

[Lucene WAND](https://github.com/apache/lucene/blob/main/lucene/core/src/java/org/apache/lucene/search/WANDScorer.java),
[MaxScore](https://github.com/apache/lucene/blob/main/lucene/core/src/java/org/apache/lucene/search/MaxScoreBulkScorer.java)
and [threshold aggregation](https://www.sciencedirect.com/science/article/pii/S0022000003000266)
motivate a witnessed threshold. Corpus normalization and propagation still
need rows below that threshold. No term or vector block is skipped.
[Layer bounds](https://arxiv.org/abs/1810.12715) and tree suffix bounds
remain unmeasured. The cheap final activation bound already removes most
MLP work at small K.

### Reproduction

```sh
node evals/retrieval/unified-graph-frontier.mts --operators --http-study --profile --http-k 20 --budget 4096 --root <root> --plan http-baseline,http-bounded,http-adaptive,http-ppr-after,http-match-ppr,http-ppr-multi,http-ppr-anchor --out <en.json>
node evals/retrieval/beir-frontier.mts --root <root> --cache <bge.sqlite> --plan converged-retrieval-v1,converged-bounded-v1,structure-router-v1,channel-topology-b-v1,late-turn-v1 --runs <heads.json> --out <metrics.json>
python evals/retrieval/beir-official.py <heads.json>
node evals/retrieval/beir-http-exact.mts --database <copy.sqlite> --summary <fiqa.summary.json> --endpoint <local-qwen-v1> --sample 10 --out <paired.json>
```

For Chinese transfer replace the English root with the three Chinese flags
above. For the 22-arm screen use the stored screen plan, --sample 32 and
--http-k 100. BEIR uses its Python environment and the BGE fixture layout
under the benchmark root. Repeat --summary for each Qwen store manifest.

### Row reuse and vector execution

Repeat the five-suite HTTP command with --plan http-baseline,http-bounded,http-memo. With K=20 and 4,096 characters, all 2,639 paired queries matched in ordered IDs, scores and rendered lengths. The memo arm adds row normalization reuse to bounded scoring. Of 1,355,466 rows, 1,288,805 hit and 66,661 missed. There were no evictions. Estimated byte deltas sum across engines and do not measure peak RSS. Median lookup and mapping took 0.222 ms per request. Median matching fell from 0.448 to 0.361 ms. HTTP P50/P95/P99 in ms were 19.40/36.21/40.84 for baseline, 18.08/33.98/38.43 for bounded and 18.18/34.08/38.76 with memoization. BEAM P50 fell from 20.36 to 19.23 ms. LongMemEval had zero hits and rose from 20.92 to 22.72 ms. Concurrent local work and tracing can affect small timing differences.

Run `node evals/retrieval/vector-reuse.mts <database> <user>` on the FiQA Qwen HTTP store. The probe rotates four paths over 4,096 stored 1,024-dimensional vectors with four warmups and 32 timed document probes. Median ms and maximum absolute cosine differences relative to row scoring follow. The SQLite arm includes reads and row materialization. The other arms use resident inputs. These measurements exclude HTTP and record aggregation.

| Kernel                     | P50 ms | Max error |
| -------------------------- | -----: | --------: |
| NumKong row                |   8.12 |         0 |
| Row + norm                 |   4.28 |         0 |
| Packed + norm              |   2.29 |  2.22e-16 |
| SQLite vec_distance_cosine |  32.68 |   1.99e-6 |

### Snapshot layout with record aggregation

Run `node evals/retrieval/vector-reuse.mts <database> <user> --snapshot` on each Qwen HTTP store. Compare the same probe with sqlite-vectors.ts from 05d3fe1f and the paged implementation, in separate processes. A runs old first, B runs new first. Arrows always point from old to new. Probe 24 evenly spaced document vectors, discard the first four timings and include all main and chunk scores. All 24 ordered score digests matched in aggregate for each pair. RSS includes the reference scan. Measurements cover scoring and record aggregation only. First calls vary with the file cache. FiQA took 1,020 → 932 ms in A and 879 → 922 ms in B. No consistent cold-start gain.

| Dataset  |   Rows |    P50 A (ms) |    P50 B (ms) |    P95 B (ms) | Peak RSS B (MiB) |
| -------- | -----: | ------------: | ------------: | ------------: | ---------------: |
| SciFact  |  5,954 |   9.85 → 5.80 |   6.77 → 5.13 |   8.95 → 6.67 |        155 → 140 |
| NFCorpus |  4,153 |   4.61 → 3.44 |   3.96 → 3.14 |   6.77 → 5.22 |        127 → 115 |
| SCIDOCS  | 27,596 | 31.20 → 27.18 | 30.05 → 24.51 | 34.73 → 28.21 |        349 → 306 |
| FiQA     | 61,449 | 77.67 → 57.93 | 74.75 → 56.29 | 79.65 → 64.33 |        624 → 493 |

### Demand-driven Converged features

Repeat the five-suite HTTP command above with `--plan http-baseline,http-bounded,http-columns`. All 2,639 queries matched on ordered IDs, scores and rendered lengths at K=20 and 4,096 characters. Evidence coverage was 53.29%. Counts include 3,936 minimum witnesses in each bounded plan. The full pool still contributes to response statistics. Only row assembly and local predicates inherit the output and minimum demand. The 74.88% reduction in feature writes adds no further reduction in MLP calls. Median response generation fell from 3.94 to 3.57 ms, while the readout now includes assembly and rose from 0.46 to 0.52 ms. Timings are paired within this run with concurrent local activity. Small differences may reflect noise.

| Plan          | Feature rows |  MLP rows | P50 ms | P95 ms | P99 ms |
| ------------- | -----------: | --------: | -----: | -----: | -----: |
| http-baseline |    1,355,466 | 1,355,466 |  23.67 |  37.39 |  44.40 |
| http-bounded  |    1,355,466 |   340,472 |  22.38 |  36.18 |  42.77 |
| http-columns  |      340,472 |   340,472 |  22.26 |  35.78 |  41.73 |

For the BGE command use `--plan converged-retrieval-v1,converged-bounded-v1,converged-columns-v1`. All 623 ordered Top-20 lists and scores matched. Compared with dense bounded execution, SciFact assembled 56,357 of 1,554,900 rows and rerank P50 changed from 69.34 to 69.67 ms. NFCorpus assembled 119,103 of 1,173,459 rows and P50 fell from 25.69 to 24.04 ms. Shared SQL, vector and calibration costs are excluded. See columnReadout in the linked JSON. The column plan stays optional.

## Turn addressing and planar tensor costs

Compared with edaf1b24 on the same machine, the five-suite HTTP command with `--plan http-columns --profile` preserved both digests over 2,639 queries. Sharing sorted runs and normalizing private Offset buffers in place changed address P50 from 0.1270 to 0.1076 ms and response P50 from 2.8884 to 2.7829 ms. HTTP P50/P95/P99 changed from 17.44/22.68/28.51 to 17.26/22.86/28.56 ms. One pair supports no tail improvement claim. A separate rejected snapshot experiment packed row references and norms by record with Uint32 offsets. All eight paired vector digests across four Qwen stores matched. FiQA warm P50 regressed from 47.46 to 51.84 ms and from 45.99 to 49.79 ms in reverse order. Keep the original pages and groups.

Save this dense linear example and run `node evals/retrieval/tensor-geometry.mts problem.json` or pass `-` for stdin.

```json
{
  "equation": "qd,nd,mn->qm",
  "sizes": { "q": 1, "n": 128, "d": 1024, "m": 128 },
  "sites": [
    [0, 0],
    [3, 0],
    [0, 4],
    [3, 4]
  ],
  "copies": [{ "label": "d", "at": [1, 0] }],
  "orders": "all"
}
```

Each letter names an independent label in the contraction's coefficient tensor. Give each input and then the output a planar integer site (absolute coordinates up to one million, at most 12 sites). Use positive safe integer sizes. Remove private reductions and within-operand diagonals first. By [Theorem 1.1 and Proposition 5.2](https://github.com/openai/math/blob/main/preprints/Euclidean-geometry-in-the-asymptotic-spectrum-of-tensors-November-24-2026/paper.pdf), each label costs half its convex hull perimeter times log2(size), with a segment counted once. Each copy independently extends the original hull. An interior copy has zero geometric increment even if physical copying costs time.

Dividing total price by all-site width estimates a lower bound on log2 tensor rank. A collapsed placement gives null. Exact decimal bounds use the strongest flattening cut and the expansion over label assignments. For these independent labels the planar bound cannot beat the best cut, since projection ranges integrate crossing cuts. For `qd,nd->qn` with these sizes both exact bounds equal 131,072 when both inputs vary. This does not bind a fixed database or a nonlinear scorer.

Orders default to input order. Supply permutations such as `[[0,1,2],[1,2,0]]` or search all left-deep orders up to six inputs modulo the first swap. The Pareto objectives are additions plus multiplications and peak live temporary elements excluding inputs and output. Scoring first uses 147,456 multiplications and 128 temporary elements versus 16,908,288 and 131,072 for propagating dense vectors first. Actual Offset is structured. The model excludes sparsity, layout, floating-point reassociation and backend costs. It authorizes no pruning or automatic rewrite.

### Scheduler observations

Add `--sample 10 --profile` to the five-suite HTTP columns run. The engine forwards root graph diagnostics to the optional evaluation trace. In 50 serial requests, 300 nodes executed. Per-request node sums at P50 were 0.089 ms queued, 7.360 ms inline and 2.427 ms suspended. In a local stress probe each fixture sent four identical concurrent POSTs before advancing. All four data arrays matched and the ordered ID and score digests matched serial execution. Across 50 bursts, 1,200 nodes executed and **per-burst** P50 sums were 0.213, 23.841 and 8.507 ms respectively. Both runs had zero worker nodes and P95 resource wait of zero. The harness uses recorded embeddings. These sums may overlap and exclude admission before the compute graph. They cannot isolate event-loop delay, connection acquisition or mixed-user contention.

## Evidence feedback

The [operator decision](../../decisions/implemented/2026-12-09-converged-retrieval-architecture.md#opt-in-evidence-feedback) defines Base (current Converged), Raw (top-three direction) and Center (subtract the eligible mean). Feedback uses existing primaries as a new semantic address. It cannot discover records outside the eligible set. No extra online inference or training.

### Selection and attribution

The development screen sampled 48 English questions per suite. For 235/240, at least one first witness could be tracked in the exported ranking. This proxy follows that record before rendering, ignores other occurrences, and may only see the final pass of a multi-pass query. It overlaps the full evaluation. Top-20 witness counts were 311 for Base, 296 for BGE, 282/274/269/283 for direct/indirect/function/evidence instructions, 285 without prefix and 289 for the six-way mean. The best instruction residual reached 316. Each batch of 240 took 143–204 ms after warmup (peak CUDA allocation 307,416,064 bytes). Six views require five extra encodings per query.

Rocchio query plus half the centroid yielded 301. Standalone RM3 yielded 257 using eight posterior-weighted document models, 16 terms, 30% interpolation and Dirichlet likelihood. With clipped standardized residual weight 0.5, RM3/Raw/Center/Center+RM3 yielded 317/318/322/322. Combined weight 1 reached 324, insufficient evidence to justify rebuilding document language models online. Light remains a lower-weight control. The two primary recipes were fixed before checking Chinese. No language switch or labels enter production.

The first HTTP pass measures **retrievability via returned IDs**, including statement and source excerpt available on follow-up. It uses the historical prefix, K=20, 4096 rendered UTF-16 units, warmed cached query vectors and loopback requests through JSON parsing. Gains and losses are per gold. All counts complete multi-gold questions (EN 1243, ZH 421). English has 5365 golds across 2639 questions. Frozen Chinese has 1175 across 628 and is a repeated transfer check only.

| Pool | Recipe | R@5 / 10 / 20 (%)     | nDCG@20 / MRR (%) | + / −     | All | P50 / 95 / 99 ms         | chars |
| ---- | ------ | --------------------- | ----------------- | --------- | --- | ------------------------ | ----- |
| EN   | Base   | 38.27 / 46.60 / 53.29 | 50.28 / 49.64     | —         | 327 | 17.97 / 25.93 / 31.12    | 3958  |
| EN   | Raw    | 38.73 / 46.78 / 54.02 | 50.48 / 49.53     | 154 / 115 | 333 | 19.29 / 27.19 / 32.30    | 3948  |
| EN   | Center | 38.68 / 46.58 / 53.46 | 50.08 / 49.32     | 152 / 143 | 330 | 19.53 / 27.39 / 34.21    | 3960  |
| ZH   | Base   | 19.40 / 25.53 / 28.68 | 21.01 / 21.51     | —         | 70  | 154.24 / 203.07 / 216.17 | 3769  |
| ZH   | Raw    | 19.49 / 25.28 / 28.17 | 20.86 / 21.33     | 13 / 19   | 70  | 167.80 / 218.17 / 231.60 | 3752  |
| ZH   | Center | 20.00 / 26.30 / 29.79 | 21.47 / 21.67     | 17 / 4    | 76  | 169.54 / 217.80 / 244.41 | 3779  |

Raw moved 443 retained hits up and 427 down, completed 33 multi-gold questions and broke 27. Of 1868 golds observed outside both top-20 positive dense and lexical responses, Raw gained 49 and lost 38, Center gained 52 and lost 54. Another 237 lacked an observable match in either channel. This measures weak initial ranks, not reasoning ability. The original same-user messages lack 138 matches under the benchmark text rule. Base misses 2368 source-observable golds. Of its engine hits, 340 disappear at HTTP selection vs 304 for Raw. These differences include admission and ordering. They cannot all be attributed to length weighting, which was off.

Both feedback runs evaluated 1,355,466 rows across 2663 direction calls, the same MLP row count as Base. Copying 384 floats per primary amounts to 2.08 GB cumulative payload per run, plus transient maps and scalars. Sampled process RSS peaked around 2.25 GiB across interleaved arms, without per-arm isolation. All three write probes (40 × 4 messages) produced 19,607,112 WAL bytes and 3,256,320 database growth bytes each. Batch P50 was 4.16/3.62/3.78 ms for Base/Raw/Center. No write speedup inferred.

### Document transfer

Full eligible pools, binary relevance, no invented session graph or rendering. R@20 / nDCG@10 / rerank P50 ms exclude shared matching and encoding from latency. SciFact (300) Base 0.8879/0.7270/73.4, Raw 0.9086/0.7286/78.7, Center 0.8997/0.7286/81.9. NFCorpus (323) Base 0.0990/0.3510/25.4, Raw 0.1045/0.3564/29.7, Center 0.1059/0.3565/31.1. BRIGHT Pony (112, 7894 documents, per-query exclusions applied before calibration) Base 0.0901/0.0904/101.0 and Center 0.1086/0.1021/117.7. No STaRK, full BRIGHT, live model serving or statistical significance test.

### Feedback reproduction

Use the existing pinned stores, BGE environment with sentence-transformers, NumPy and PyTorch, and pyarrow for the [Pony documents and examples](https://huggingface.co/datasets/xlangai/BRIGHT/tree/8c3fa985016abc6b0e914d82dd01950e0669c0b7) (`pony-00000-of-00001.parquet` under each split). Set the three ZH paths to the release dataset, frozen stores and query vector JSON. The private bank contains raw text and requires a fresh path. Timings vary with prep, profiling and concurrency.

```powershell
$root = 'D:/Github/.benchmarks'
$runner = 'evals/retrieval/unified-graph-frontier.mts'
$common = @('--operators','--http-study','--profile','--budget','4096','--http-k','20')
$plans = 'http-baseline,http-feedback,http-feedback-raw'
node $runner @common --root $root --sample 48 --candidate-audit --prefix-preview --feedback-bank .nmg/feedback-bank.jsonl --plan http-baseline --out .nmg/screen-base.json
python evals/retrieval/feedback-screen.py --root $root --bank .nmg/feedback-bank.jsonl --out .nmg/f-screen.json
foreach ($ds in @('locomo','longmemeval','beam','personamem','halumem')) {
  node $runner @common --root $root --dataset $ds --plan $plans --prefix-preview --feedback-audit --candidate-audit --out .nmg/feedback-en-$ds.json --queries-out .nmg/pairs-$ds.json
  node $runner @common --root $root --dataset $ds --plan http-prefix,http-baseline,http-feedback,http-feedback-raw,http-body-feedback,http-body,http-body-raw --preview-audit --out .nmg/visible-en-$ds.json --queries-out .nmg/visible-$ds.json
}
node $runner @common --plan $plans --prefix-preview --chinese-release $env:ZH_RELEASE --chinese-stores $env:ZH_STORES --chinese-vectors $env:ZH_VECTORS --out .nmg/feedback-zh.json --queries-out .nmg/pairs-zh.json
node evals/retrieval/feedback-report.mts .nmg $root --zh --visible
node evals/retrieval/unified-graph-writes.mts .nmg/feedback-writes.json --feedback
$base = 'converged-retrieval-v1,evidence-feedback-v1'
node evals/retrieval/beir-frontier.mts --root $root --cache .nmg/beir-bge.sqlite --plan "$base,evidence-light-v1,evidence-raw-v1" --out .nmg/f-beir.json --runs .nmg/f-beir-runs.json
python evals/retrieval/prepare-bright.py .nmg/pony-documents.parquet .nmg/pony-examples.parquet "$root/beir/bright-pony"
node evals/retrieval/beir-frontier.mts --root $root --cache .nmg/bright-bge.sqlite --dataset bright-pony --plan $base --out .nmg/f-bright.json --runs .nmg/f-bright-runs.json
```

### Visible evidence after issue 232

The second English pass scores only `data[].preview` on admitted candidates, with K=20, per-row cap 240 code points and compact fallback 96. Body/page are mean UTF-16 units. Gains and losses compare against Prefix. Two independent dataset processes ran concurrently, so compare latency within this pass. Unconditional recentering initially dropped visible R@20 to 36.40% by expanding sentence-aligned prefixes. Focus only moves a clipped literal match within the original cost. This refinement used English results and needs independent replication.

| Plan           | R@5 / 10 / 20 (%)     | nDCG@20 / MRR (%) | + / −    | All | Body / page | P50 / 95 / 99 ms      |
| -------------- | --------------------- | ----------------- | -------- | --- | ----------- | --------------------- |
| Prefix         | 27.57 / 32.94 / 37.04 | 37.49 / 37.48     | —        | 221 | 2734 / 3958 | 18.34 / 24.39 / 29.19 |
| Focus          | 27.57 / 32.94 / 37.05 | 37.49 / 37.48     | 1 / 0    | 221 | 2734 / 3958 | 18.56 / 24.26 / 28.78 |
| Focus + Raw    | 27.92 / 32.86 / 37.45 | 37.63 / 37.50     | 89 / 67  | 227 | 2717 / 3948 | 19.75 / 26.20 / 30.17 |
| Focus + Center | 27.75 / 32.77 / 37.05 | 37.28 / 37.29     | 78 / 77  | 226 | 2747 / 3959 | 20.13 / 26.23 / 31.02 |
| Body           | 29.30 / 35.84 / 41.21 | 39.79 / 39.05     | 224 / 0  | 239 | 3124 / 4521 | 18.56 / 24.15 / 28.00 |
| Body + Raw     | 29.51 / 35.21 / 41.25 | 39.62 / 38.87     | 272 / 46 | 245 | 3096 / 4492 | 19.73 / 26.11 / 30.81 |
| Body + Center  | 29.75 / 35.41 / 41.27 | 39.70 / 38.96     | 276 / 49 | 243 | 3158 / 4555 | 20.03 / 26.00 / 30.26 |

Under a 4096-unit whole-page ceiling, Focus keeps all measured hits and Raw buys 22 net hits over Prefix at higher latency. Body instead caps visible content at 4096, preserves score order and spends an extra 563 page units on average relative to Prefix. Its large coverage gain cannot be credited to ranking. Body alone favors ranking quality, Body + Raw maximizes multi-gold completion, and Body + Center maximizes recall. These small differences do not establish a universal winner. Keep Converged with focused previews and strict page limits by default. Use [body admission](../../../onlion/README.md#focused-explicit-search) when the caller allows metadata overhead. No guarantee of lossless preview or selection on other queries.

## Second evidence and two-pass readout

Screen up to 200 questions per English suite (900 total), taking the first 16 per suite with multiple labels and exactly one visible gold in the original response. Keep Top 20, focused previews and 4096 UTF-16 body units in all arms. Reuse the cached 384-dimensional query and primary vectors. Keep lexical text fixed and search once more with `unit(unit(q) + 0.5 unit(seed))`. Exclude both the initial label and its record from secondary credit, without freeing their page space. The known seed uses labels only for diagnosis.

| Seed      | New / lost other labels | Both visible (questions) | First lost | Mean body | Extra P50 ms | Total P50 / P95 ms |
| --------- | ----------------------- | ------------------------ | ---------- | --------- | ------------ | ------------------ |
| Original  | 0 / 0                   | 0                        | 0          | 3281      | 0            | 19.12 / 27.60      |
| Rank 1    | 5 / 0                   | 4                        | 6          | 3269      | 19.29        | 38.50 / 50.78      |
| Known hit | 9 / 0                   | 9                        | 0          | 3215      | 18.87        | 38.20 / 53.04      |

63 questions had 168 outstanding labels. Other losses are zero by construction. All gains came from newly displayed records. LoCoMo, BEAM, PersonaMem and HaluMem contributed 16, 16, 16 and 15 questions with rank-one / known gains 1/2, 2/2, 0/1 and 2/4. No LongMemEval question qualified. Rank one was correct on 13 questions (two gains in both arms). The remaining 50 gave three versus seven. The known arm included all five rank-one gains. Seed fetch and arithmetic alone cost about 0.13 ms median. Totals sum per-question medians of three rotated loopback trials including the original request. No online encoding or writes. Keep the single search default.

```sh
node evals/retrieval/unified-graph-frontier.mts --operators --http-study --preview-audit --budget 4096 --http-k 20 --root D:/Github/.benchmarks --plan http-body --sample 200 --out .nmg/base.json --second-evidence .nmg/trials.json
node evals/retrieval/lexical-cost.mts 512 1024 48
node evals/retrieval/lexical-cost.mts 2048 1024 48
```

### Window reuse and language costs

The production feedback recipe is a separate experiment. Its three-seed centered correction is `0.5 × clip(z, -3, 3)`. Run the first command without `--preview-audit` or `--second-evidence`, setting `--sample 24 --pinned-read --profile --queries-out .nmg/trace.json --plan http-body,http-body-full,http-body-bounded`. For the isolated cache comparison use only `--plan http-body-bounded,http-body-cached-bounded`. For the frozen check replace `--root` and its argument with `--chinese-release <dataset> --chinese-stores <stores> --chinese-vectors <query-json>`. Use distinct output files. Pinned reads exercise the production reader on copied stores. Request-scoped fixtures bypass snapshot reuse.

English (120) and frozen Chinese (48) averaged 470 and 3824 SQL candidate rows per query, with 384 and 1024 dimensions. Subsequent eligibility left 470 and 2701 for scoring. In a profiled run with all five arms including both cache variants, uncached Converged mean ms (English / Chinese) were candidate SQL 1.91 / 36.53, hydration 2.20 / 18.33, vector cursor including BLOB delivery 1.10 / 14.00, decode or borrow 0.05 / 0.45, cosine 0.44 / 7.58, SQLite lexical 2.04 / 11.68, match 0.58 / 9.63, response kernels 4.30 / 26.49 and queue 0.06 / 0.08. Timers include probe overhead and exclude encoding. Cursor, decode and cosine nest inside vector time. Full and bounded feedback matched ordered ID and score digests. MLP rows fell from 56374 to 11416 and 129669 to 6286.

The synthetic test rotates three stores for 48 rounds after six warmups, with identical vectors and topic positions. Each document uses eight three-character terms and a serial number. With 2048 rows at 1024 dimensions, English / spaced Chinese / continuous Chinese median ms were 4.19 / 6.84 / 6.74 for SQLite lexical, 0.79 / 3.65 / 3.57 for graph match, 0.20 / 0.20 / 0.20 for decode and 44.67 / 52.22 / 53.14 for engine search. At 512 rows lexical took 1.18 / 2.05 / 1.98. Script, encoded byte length and generated terms vary. This controls workload size without claiming to reproduce natural language distributions.

With only one caching arm, bounded → cached bounded HTTP P50 / P95 ms were 22.43 / 33.55 → 20.98 / 34.33 for English and 179.76 / 294.00 → 158.74 / 255.21 for Chinese. Reused vector rows were 27397/56374 and 171530/183556. Ordered ID and score digests matched. This includes the recipe's existing record reuse. English tail latency increased slightly. Keep reuse opt-in.

## Conditional tail selection

For 480 English development queries, loopback HTTP with cached embeddings, K=20 and 4,096 body characters produced the following results. The control uses the same bidirectional graph without selection.

| Plan | Hits / 1,108 | Macro R@20 | MRR | nDCG@20 | Residual rows |
| --- | ---: | ---: | ---: | ---: | ---: |
| `http-bidir-cross-l15-k6` | 487 | 55.17% | .51264 | .49310 | 89,061 |
| `http-decay` | 497 | 56.14% | .51362 | .49599 | 56,864 |
| `http-decay-unmet` | 498 | 56.26% | .51362 | .49629 | 56,827 |
| `http-marginal` | 498 | 56.26% | .51363 | .49630 | 56,020 |

Session decay accounted for ten net hits. The rare-term quota added one. Neighbor selection changed ordering without adding net hits. The four-arm run averaged 14.31 ms for the control and 14.62 ms for the combined policy. The SciFact test compared all 300 queries over 5,183 documents. Every Top-20 ID and score matched, with nDCG@10 of .71760.

Frozen Chinese M01/M02 uses 24 questions each. Historical runs froze the snapshot at the English evaluation date even when the question supplied a later clock. Four gains from the external store-wide supplement replay involved rows outside that snapshot. With `--fixed-snapshot-clock` the paired HTTP result is 29 → 28 of 93. With snapshot validity evaluated at the question clock and the original event cutoff retained, it is 42 → 41. This is a transfer regression. No Chinese labels were used to select weights. One rare-term slot plus one neighbor picked 46 rare-term rows, versus 92 for two rare-term slots. Under the question clock, nine rendered rankings changed between those policies with identical gold ranks. Cold projection construction falls on the first arm of both stores. Compare both arms after excluding the first pair per store for warm latency.

Run `node evals/retrieval/unified-graph-frontier.mts --operators --pinned-read --http-study --profile --preview-audit --budget 4096 --http-k 20 --sample 96 --plan http-bidir-cross-l15-k6,http-decay,http-decay-unmet,http-marginal --root <root> --out <summary> --queries-out <rows>`. For Chinese use the frozen inputs described below, omit `--preview-audit`, and use `--sample 24 --plan http-bidir-cross-l15-k6,http-marginal,http-marginal-u2`. Compare `rankedIdsDigest` per query. For the document control run `node evals/retrieval/beir-frontier.mts --root <root> --dataset scifact --cache <bge-cache> --plan bidir-control,converged-bidir-cross-v1 --out <summary>`.

## Joint evidence study

### Protocol and selection

Use the same eligible snapshots, cached queries, focused previews, Top 20 and 4096 UTF-16 body units through loopback HTTP. English scores visible previews. The frozen Chinese release labels turns, so score returned turn IDs under the same body cap. It cannot establish whether each gold span survived clipping. No new writes or encoding. Multi-hit means at least two distinct first-hit ranks across gold labels. Complete means all labels hit. The indirect proxy includes only the existing multi_session_reasoning, Multi-hop Inference and multi-session categories in the evaluator. It is not a human audit of reasoning.

We compared pairs, triples with two distinct complementary witnesses, and a third independent dense witness on turn, session, UTC day and mixed edges. See the [formula and eligibility contract](../../decisions/implemented/2026-12-09-converged-retrieval-architecture.md#joint-matching-on-query-local-hyperedges). A 120-question screen gave 123/312 baseline hits. Triple mixed had the best nDCG@20 (0.4373 vs 0.4327) but lost four net labels. Session triples recovered two and lost four, with one extra question covering two labels. Requiring a separate semantic witness did not help (session 120, day 123, turn and mixed 120 hits). On the next 480, after removing the 24 overlapping IDs, baseline hit 444/1067 vs 443 session triples, 440 mixed triples and 442 day pairs. Carry session triples forward as the closest high-order challenger. Full-suite figures include the screen and serve as paired characterization. No training or tuning on Chinese.

### Elimination and measured cost

[HyperGraphRAG](https://arxiv.org/abs/2503.21322) motivates joint n-ary evidence. Here the relation is observed membership and the need axes are query-local proxies. The [Euclidean geometry paper](https://github.com/openai/math/tree/main/preprints/Euclidean-geometry-in-the-asymptotic-spectrum-of-tensors-November-24-2026) and the repository analyzer concern multilinear coefficient tensors. [Arithmetic tensor geometry](https://github.com/openai/math/tree/main/preprints/Arithmetic-tensor-geometry-December-11-2026) also gives a finite cut bound for shared indices. Neither paper certifies Top-K pruning or wall time.

In `evals/retrieval/tensor-geometry.mts`, optional `arithmetic` fields `denominatorBits` ($b$), `congruenceBits` ($q$) and `relativeError` ($ε$) assume $Y=Z+G+E$ for the coefficient tensor. Entries of $Z$ are multiples of $2^{-b}$, entries of $G$ are multiples of $2^q$, and the Frobenius norm of $E$ is at most $ε$ times that of $Y$. Multiply the strongest cut rank by `arithmetic.factorEstimate` to estimate the lower bound for the same cut of $Z$. At zero norm error, `arithmetic.rankLower` rounds the bound up exactly. For `nd,ed->ne` with 57,598 rows, 1,024 dimensions and five anchors the cut isolates the rows tensor and has rank 58,980,352. The illustrative parameters $(1,2,0)$ give 39,320,235. They do not model Float32 rounding or the subsequent maximum.

For 1024 rows, 64 disjoint 16-row groups and 32 axes, the analyzer priced the independent dense witness contraction `ej,ek,jb,kc,ib,ic,jk,bc->ei`. Its factors are two memberships, two supports, two complements and distinct-donor and distinct-axis masks. Two left-deep orders required 281545977823232 vs 4567531520 additions plus multiplications and 140737488355328 vs 4194304 peak temporary elements. These estimates exclude the final nonlinear transform. Actual supports, complements and masks are dependent. The kernel never allocates that dense network.

For the linear subproblem `ei,it,t->e`, dense feature-first vs edge-first took 195520 vs 4196288 modeled operations. A supplied exact rank-four factorization reduced the best dense plan to 138428. Sparse median ms were 0.074 vs 0.062 vs 0.011 with four repeated templates. A learned or truncated rank-four approximation on real data has no such guarantee. Independent enumeration vs sparse contraction measured 0.398/0.074 ms for pairs, 18.314/0.397 for triples and 2.663/0.103 for bridges. All outputs matched. Six warmups and 21 measured iterations. These synthetic times exclude support construction. The direct implementation is confined to small tests and benchmarks.

### HTTP results

Five English suites, 2639 questions, 5365 labels, 1243 multi-label questions and 97 indirect questions with 336 labels. RSS samples share a process and cannot isolate incremental memory. Body is mean visible body units. The base readout uses standardized F0, anchor adds clipped topology TensorIDF, and the learned control also applies the MLP. Joint variants modify the match channel before any readout. The MLP variant also sees changed margins.

| HTTP plan           | Hits | R@5 / 10 / 20 %          | MRR / nDCG@20 % | ≥2 / All  | Indirect | P50 / P95 / P99 ms    | RSS MiB | Body | MLP     |
| ------------------- | ---- | ------------------------ | --------------- | --------- | -------- | --------------------- | ------- | ---- | ------- |
| http-body           | 2211 | 29.301 / 35.843 / 41.212 | 39.054 / 39.795 | 366 / 239 | 183      | 17.47 / 23.23 / 27.16 | 2846    | 3112 | 1355466 |
| http-triple-session | 2202 | 29.301 / 35.788 / 41.044 | 38.913 / 39.701 | 362 / 240 | 179      | 16.46 / 22.03 / 27.12 | 2846    | 3104 | 318318  |
| http-base           | 2076 | 27.158 / 32.898 / 38.695 | 36.736 / 37.494 | 337 / 215 | 182      | 12.66 / 16.33 / 19.47 | 2845    | 3131 | 0       |
| http-base-triple    | 2107 | 27.325 / 33.215 / 39.273 | 36.536 / 37.589 | 347 / 225 | 182      | 13.65 / 18.67 / 22.85 | 2845    | 3120 | 0       |
| http-anchor         | 2122 | 27.791 / 33.663 / 39.553 | 37.476 / 38.305 | 353 / 228 | 182      | 13.11 / 17.06 / 20.51 | 2840    | 3130 | 0       |
| http-anchor-triple  | 2148 | 27.698 / 34.017 / 40.037 | 37.241 / 38.342 | 362 / 239 | 182      | 14.19 / 19.00 / 23.61 | 2845    | 3119 | 0       |

Adding triples gained/lost 47/16 labels for base, 50/24 for anchor, and 29/38 with the MLP. One-to-multiple vs reverse transitions were 17/7, 15/6 and 7/11. With anchor, MRR fell even while coverage improved. The MLP alone added 89 net hits over anchor. The combination does not improve indirect coverage. The earlier three-arm run showed why fewer MLP rows alone cannot guarantee speed. Complete, columnar bounded and triple bounded P50 were 18.38, 17.01 and 17.31 ms with 1355466, 340472 and 318318 MLP rows. The first two matched ordered IDs and scores. All three read 1355466 candidate rows. Only 49617 of 68527 session groups passed the triple necessary conditions. The kernel gathered 2050401 support incidences and counted 11374115 inner co-occurrence or donor visits. There is no SQL saving in this implementation.

Frozen Chinese, 48 questions and 93 turn labels. In table order hits were 26, 27, 27, 28, 28, 28 and P50 ms were 165.27, 156.23, 138.96, 141.60, 142.65, 150.04. Anchor plus triples kept 8 multiple-hit and 6 complete questions and raised nDCG@20 from 22.174% to 22.602% vs anchor. Process RSS samples were 422–425 MiB. No tuning on this check. Keep Converged for overall quality. The learned combination lost evidence and the nonlearned joint alternative trades recall for latency vs production. Neither validates a general reasoning improvement.

#### Post-MLP readout placement

To test whether keeping the 32-feature MLP distribution invariant avoids the `zF0` shift seen in `http-triple-session`, we evaluated `placement: "readout"` on session triples with weights `0.15`, `0.25`, `0.35` and `0.50` on a 96-question-per-corpus English screen (480 questions, 1,108 labels). Against `http-body` (483 hits, R@5/10/20 34.12/39.17/43.59%, gold MRR 25.38%, nDCG@20 49.18%, indirect 119, P50 18.39 ms), `http-triple-session` dropped to 482 hits (25.14% gold MRR, 48.89% nDCG@20, indirect 118), whereas `http-readout-triple-session-w35` (`weight: 0.35`) scored 482 hits (0 gained, 1 lost) with R@5/10/20 34.39/39.35/43.50%, gold MRR 25.41%, nDCG@20 49.20%, indirect 119 and P50 17.28 ms (55,886 vs 226,821 MLP rows).

Full 5-suite English (2,639 questions, 5,365 labels, max RSS 2,837 MiB) and isolated frozen Chinese (48 questions, 93 labels, max RSS 419 MiB) paired runs with `w = 0.35`:

| Corpus / Plan                        | Hits | R@5 / 10 / 20 %          | MRR / nDCG@20 % | ≥2 / All  | Indirect | P50 / P95 / P99 ms       | Body | MLP     |
| ------------------------------------ | ---- | ------------------------ | --------------- | --------- | -------- | ------------------------ | ---- | ------- |
| EN `http-body`                       | 2211 | 29.301 / 35.843 / 41.212 | 39.054 / 39.795 | 366 / 239 | 183      | 17.22 / 22.46 / 27.58    | 3112 | 1355466 |
| EN `http-triple-session`             | 2202 | 29.301 / 35.788 / 41.044 | 38.913 / 39.701 | 362 / 240 | 179      | 16.20 / 21.52 / 27.19    | 3104 | 318318  |
| EN `http-readout-triple-session-w35` | 2205 | 29.562 / 35.881 / 41.100 | 39.062 / 39.786 | 366 / 240 | 181      | 16.19 / 21.32 / 27.59    | 3111 | 335320  |
| ZH `http-body`                       | 26   | 21.505 / 26.882 / 27.957 | 23.890 / 22.256 | 7 / 6     | —        | 165.97 / 245.00 / 253.15 | 2670 | 129669  |
| ZH `http-triple-session`             | 27   | 21.505 / 27.957 / 29.032 | 24.768 / 23.052 | 7 / 7     | —        | 158.15 / 233.37 / 249.02 | 2662 | 5202    |
| ZH `http-readout-triple-session-w35` | 26   | 21.505 / 27.957 / 27.957 | 23.932 / 22.314 | 7 / 6     | —        | 145.78 / 228.46 / 240.60 | 2669 | 5837    |

In English, `readout` placement halved net hit loss vs `http-body` (`+7/-13` vs `+29/-38`), improved R@5 (+0.261 pp), R@10 (+0.038 pp) and question MRR (39.062% vs 39.054%), restored `≥2` coverage (366) while keeping `All` at 240, and cut MLP evaluations by 75.3%. In frozen Chinese without retuning, it had zero label losses vs `http-body` (`+0/-0`), raised R@10 (27.957% vs 26.882%), MRR (23.932% vs 23.890%) and nDCG@20 (22.314% vs 22.256%), and reduced P50 from 165.97 to 145.78 ms. Because total EN R@20 remained 0.112 pp below `http-body`, keep `converged-retrieval-v1` as default and expose this variant via opt-in `joint-readout-v1`.

#### Full-corpus sparse and orthogonal semantic hypergraphs

To test full-corpus multi-hop signals without disturbing early precision or MLP inputs, we evaluated greedy Top-40 set reranking (`http-hg-set`), smooth $k$-sensitive sparse collaborative bridge (`http-sparse-k-l15-k4`, `lambda: 1.5, onsetK: 4, tau: 2`), and Gram-Schmidt orthogonal residual semantic hyperedges (`http-sem-ortho-l15`, `lambda: 1.5, onsetK: 4, tau: 2`) under the same paired Top-20 4096-unit HTTP protocol against `http-body` and `http-body-bounded`:

| Corpus / Plan             | Hits | R@5 / 10 / 20 %          | MRR / nDCG@20 % | ≥2 / All  | Indirect | P50 ms   | MLP     |
| ------------------------- | ---- | ------------------------ | --------------- | --------- | -------- | -------- | ------- |
| EN `http-body`            | 2211 | 29.301 / 35.843 / 41.212 | 39.054 / 39.795 | 366 / 239 | 183      | 17.53    | 1355466 |
| EN `http-body-bounded`    | 2214 | 29.748 / 35.415 / 41.267 | —               | 369 / 243 | 185      | 17.80    | 274805  |
| EN `http-hg-set`          | 2202 | —                        | —               | —         | 187      | 17.60    | 658971  |
| EN `http-sparse-k-l15-k4` | 2213 | 29.432 / — / 41.249      | —               | 367 / 240 | 185      | 18.37    | 456876  |
| EN `http-sem-ortho-l15`   | 2214 | —                        | —               | 373 / 243 | 184      | 18.23    | 514708  |
| ZH `http-body`            | 26   | — / — / 27.957           | —               | —         | —        | ~168–172 | 129669  |
| ZH `http-body-bounded`    | 27   | — / — / 29.032           | —               | —         | —        | 193.38   | 6286    |
| ZH `http-hg-set`          | 26   | — / — / —                | 24.341 / —      | —         | —        | 155.97   | 13674   |
| ZH `http-sparse-k-l15-k4` | 27   | — / — / 29.032           | — / 22.533      | —         | —        | 153.83   | 11859   |
| ZH `http-sem-ortho-l15`   | 29   | 22.581 / — / 31.183      | —               | 8 / 7     | —        | 195.68   | 16831   |

Both smooth bounded variants beat `http-body` on English and zero-tuned frozen Chinese (`http-sparse-k-l15-k4` `+14/-12` EN, `+1/-0` ZH; `http-sem-ortho-l15` `+70/-67` EN tying `http-body-bounded` at 2214 hits with highest `≥2/All` `373/243`, and `+3/-0` ZH reaching R@20 31.183%). `http-hg-set` lifted EN Indirect hits to 187 (`+5/-1`) via session deduplication within Top 40, while trading 9 net total EN hits.

Follow-up paired evaluations under the same Top-20 4096-unit HTTP protocol compared zero-training 2-step KDA (`http-kda-2step-l15`), closure-gated tree search (`http-kda-tree-l15`), and bidirectional 1-step tail-to-tail meeting (`http-bidir-tail-l15`) against `http-body` and `http-sem-ortho-l15`:

| Corpus / Plan            | Hits | +/- vs `http-body` | R@5 / 10 / 20 %          | MRR / nDCG@20 % | ≥2 / All  | Indirect | P50 ms |
| ------------------------ | ---- | ------------------ | ------------------------ | --------------- | --------- | -------- | ------ |
| EN `http-kda-2step-l15`  | 2212 | +64/-63            | 29.189 / 35.303 / 41.230 | 38.825 / 39.562 | 372 / 243 | 183      | 27.23  |
| ZH `http-kda-2step-l15`  | 27   | +1/-0              | 20.430 / 25.806 / 29.032 | 23.722 / 21.398 | 8 / 6     | —        | 246.26 |
| EN `http-kda-tree-l15`   | 2211 | +36/-36            | 29.581 / 35.601 / 41.212 | 38.995 / 39.764 | 367 / 246 | 184      | 23.68  |
| ZH `http-kda-tree-l15`   | 29   | +3/-0              | 22.581 / 27.957 / 31.183 | 24.449 / 23.064 | 8 / 7     | —        | 280.24 |
| EN `http-bidir-tail-l15` | 2221 | +78/-68            | 29.413 / 35.881 / 41.398 | 39.068 / 39.778 | 374 / 243 | 183      | 22.59  |
| ZH `http-bidir-tail-l15` | 28   | +2/-0              | 23.656 / 26.882 / 30.108 | 23.786 / 21.947 | 8 / 7     | —        | 218.55 |

Per-corpus EN hit totals vs `http-body` (`locomo 1291, longmemeval 159, beam 127, personamem 206, halumem 428`): `http-kda-2step-l15` reached `1293, 163, 130, 204, 422`; `http-kda-tree-l15` cut churn nearly in half to `+36/-36` with top `All` coverage (`246`) and swept all ranking metrics on frozen ZH; `http-bidir-tail-l15` set a high of 2221 EN hits (`1290, 161, 132, 214, 424`, `secondGains/Losses 21/12`) at +0.77 ms P50 over `http-body` (`21.82 ms` in that run) and `28` hits (`+2/-0`, R@5 `23.656%`) on frozen ZH.

Adding coherence/lexical propagation constraints (`http-bidir-constrained-l15`) and cross-session bridge tail meeting (`http-bidir-cross-l15` and its slot/margin sweep) further cut losses while raising both EN and frozen ZH scores:

| Corpus / Plan                    | Hits | +/- vs `http-body` | R@5 / 10 / 20 %          | MRR / nDCG@20 % | ≥2 / All  | Indirect | P50 ms |
| -------------------------------- | ---- | ------------------ | ------------------------ | --------------- | --------- | -------- | ------ |
| EN `http-bidir-constrained-l15`  | 2222 | +77/-66            | 29.432 / 35.825 / 41.417 | 39.062 / 39.775 | 375 / 245 | 184      | 23.05  |
| ZH `http-bidir-constrained-l15`  | 29   | +3/-0              | 22.581 / 26.882 / 31.183 | 23.816 / 22.368 | 8 / 7     | —        | 215.30 |
| EN `http-bidir-cross-l15`        | 2224 | +76/-63            | 29.487 / 35.769 / 41.454 | 39.068 / 39.795 | 373 / 244 | 184      | 22.98  |
| ZH `http-bidir-cross-l15`        | 29   | +3/-0              | 21.505 / 26.882 / 31.183 | 23.747 / 22.339 | 8 / 7     | —        | 239.02 |
| EN `http-bidir-cross-l15-k6`     | 2223 | +76/-64            | 29.823 / 36.011 / 41.435 | 39.106 / 39.913 | 374 / 244 | 184      | 23.01  |
| ZH `http-bidir-cross-l15-k6`     | 29   | +3/-0              | 21.505 / 27.957 / 31.183 | 24.342 / 22.969 | 8 / 7     | —        | 245.70 |
| EN `http-bidir-cross-l12-k5`     | 2220 | +65/-56            | 29.823 / 35.974 / 41.379 | 39.093 / 39.908 | 373 / 243 | 184      | 22.88  |
| ZH `http-bidir-cross-l12-k5`     | 29   | +3/-0              | 21.505 / 27.957 / 31.183 | 24.406 / 23.010 | 8 / 7     | —        | 238.75 |
| EN `http-bidir-cross-margin-l15` | 2220 | +73/-64            | 29.655 / 35.825 / 41.379 | 39.126 / 39.861 | 373 / 243 | 182      | 22.95  |
| EN `http-bidir-cross-l18-k6`     | 2214 | +82/-79            | 29.786 / 35.862 / 41.267 | 39.072 / 39.813 | 373 / 240 | 183      | 23.05  |

In the paired EN tuning sweep (`http-body` P50 `20.90 ms`), `http-bidir-cross-l15` reached the highest hit count (`2224`, `+13` over `http-body`; `1289, 163, 130, 217, 425`), `http-bidir-constrained-l15` achieved top `≥2/All` coverage (`375/245`, `Indirect` `184` with `46` complete), and `http-bidir-cross-l15-k6` matched or strictly beat `http-body` on every ranking metric in both EN (`2223` hits, R@5 `29.823%`, R@10 `36.011%`, R@20 `41.435%`, MRR `39.106%`, nDCG@20 `39.913%`, `secondGains/Losses 21/13`) and frozen ZH (`29` hits `+3/-0`, R@10 `27.957%`, R@20 `31.183%`, MRR `24.342%`, nDCG@20 `22.969%` vs `http-body` `202.28 ms`).

#### Segmented SoA live vector projection

Paired pre-SoA (L1-fused pure JS loops) vs initial `SegmentedVectorSoa` (SoA-v1) vs chronological `SoaIdLookup` + `LiveCandidateProjection` + `scanIndexableMemories` / `ftsRowidToId` / `normalizedStatements` / complement-sum mean (SoA-v3) vs lossless sparse literal IDF + typed-array readout loops + in-memory `CjkBigramPostings` (SoA-v4) HTTP benchmarks on frozen ZH (`48` questions, `93` labels) and the 5-corpus EN-dev subset (`480` questions, `1108` labels, `96` per corpus vs `2,639` full EN) showed exact accuracy parity across every stage: ZH `http-body` `26` hits (micro R@20 `27.957%`), ZH `http-bidir-cross-l15-k6` `29` hits (`+3/-0`, `secondGains=1, secondLosses=0`, micro R@20 `31.183%`, macro R@20 `31.111%`, MRR@Q `24.342%`, nDCG@20 `22.969%`); EN-dev `http-body` `483` hits (micro R@20 `43.592%`), EN-dev `http-bidir-cross-l15-k6` `485` hits (`+14/-12`, micro R@20 `43.773%`, macro R@20 `55.120%`, indirect `56 Q` `122` hits `+5/-2`). Mean / P50 / P95 HTTP latency (ms):

| Corpus / Plan                    | Pre-SoA                  | SoA-v1                   | SoA-v3                   | SoA-v4                   | P50 Delta vs Pre-SoA |
| -------------------------------- | ------------------------ | ------------------------ | ------------------------ | ------------------------ | -------------------- |
| ZH `http-body`                   | 169.69 / 171.81 / 245.17 | 155.18 / 145.88 / 221.52 | 69.63 / 55.05 / 101.14   | 60.67 / 41.05 / 63.74    | -76.1% (warm 41.12 / 40.26 / 49.80, cold build 510.22) |
| ZH `http-bidir-cross-l15-k6`     | 187.57 / 190.00 / 268.65 | 168.17 / 167.23 / 243.38 | 66.84 / 64.49 / 99.20    | 46.38 / 46.77 / 54.59    | -75.4% (mean -75.3%, P95 -79.7%, RSS 540 MiB) |
| EN-dev `http-body`               | 19.52 / 19.35 / 26.03    | 18.72 / 18.03 / 26.54    | 15.37 / 12.86 / 29.29    | 14.03 / 11.38 / 27.60    | -41.2% |
| EN-dev `http-bidir-cross-l15-k6` | 20.97 / 20.95 / 29.02    | 19.89 / 18.96 / 29.53    | 16.49 / 14.03 / 30.25    | 15.21 / 12.86 / 28.46    | -38.6% (RSS 1849 MiB) |

On frozen ZH `http-bidir-cross-l15-k6`, per-phase mean timings dropped from Pre-SoA → SoA-v3 → SoA-v4 across `sqliteCandidateRows` (`31.35 → 0.85 → 0.73 ms`), `sqliteVectorResponses` (`24.96 → 2.70 → 2.52 ms`), `sqliteBm25Responses` (`9.49 → 5.80 → 5.23 ms`), `converged_match` (`7.69 → 0.97 → 0.88 ms`), `scheduler.asyncWallMs` (`40.38 → 8.50 → 8.15 ms`), `converged_responses` (`40.42 → 36.88 → 18.61 ms`, and `7.32 ms` on `http-body`), and `converged_rerank` (`1.54 ms` on `http-bidir-cross-l15-k6`).

Smoothing `computeConstrainedBidirTailResponse` across `TOP_ANCHORS = 5` exponentially decayed anchors (`exp(-0.5 * (topScore - score))`), tied top-2 anchor gap union (`zF0[0] - zF0[1] < 0.8`), Chinese single-Han OOV gap-term merging (`extractTermsWithZhOov`), and the coverage-gated continuous single-hop scale (`1 - coverage^2 * (1 - marginFactor)`) preserved full frozen ZH accuracy (`29/93`, `+3/-0` vs `http-body`, micro R@20 `31.183%`, macro R@20 `31.111%`, latency `48.94 / 48.42 / 59.18 ms`, RSS `534 MiB`) while improving EN-dev (480Q, 1108 labels) `http-bidir-cross-l15-k6` from `485/1108` (`+13/-11` vs `http-body`, micro `43.773%`, macro `55.120%`, MRR `51.219%`, latency `15.21 / 12.84 / 28.45 ms`) to **`487/1108`** (`+14/-10` vs `http-body`, `+9/-7` vs prior `bidir_cross`, micro `43.953%`, macro `55.171%`, MRR `51.264%`, nDCG@20 `49.310%`, latency `14.45 / 12.18 / 25.54 ms`, RSS `1866 MiB`). Adding the lossless sparse-zero fast path and callback-free descending sort to `reciprocalRankResponse` (`src/engine/operators/response-readout.ts`) further trimmed `converged_responses` with zero accuracy drift: ZH `http-body` `56.13 / 36.91 / 48.80 ms` (`converged_responses 5.11 ms`), ZH `http-bidir-cross-l15-k6` `46.15 / 46.36 / 53.87 ms` (`converged_responses 19.47 ms`, RSS `519 MiB`), EN-dev `http-body` `12.69 / 10.47 / 23.46 ms`, and EN-dev `http-bidir-cross-l15-k6` `14.07 / 11.76 / 25.42 ms`.

### Joint study reproduction

```sh
node evals/retrieval/joint-cost.mts
node evals/retrieval/unified-graph-frontier.mts --operators --pinned-read --http-study --profile --preview-audit --budget 4096 --http-k 20 --plan http-body,http-body-columns,http-triple-session --root D:/Github/.benchmarks --out .nmg/joint-all-speed.json --queries-out .nmg/joint-all-profile.json
node evals/retrieval/joint-cost.mts .nmg/joint-all-profile.json
node evals/retrieval/unified-graph-frontier.mts --operators --pinned-read --http-study --profile --preview-audit --budget 4096 --http-k 20 --plan http-body,http-triple-session,http-readout-triple-session-w35 --root D:/Github/.benchmarks --out .nmg/joint-readout-en-speed.json --queries-out .nmg/joint-readout-en-profile.json
node evals/retrieval/joint-cost.mts .nmg/joint-readout-en-profile.json
```

For the readout ablation replace the plan list with `http-body,http-triple-session,http-base,http-base-triple,http-anchor,http-anchor-triple`. For the initial screen use `--sample 24`, retaining `http-body` alongside each family `http-{joint,triple,bridge}-{turn,session,day,mixed}` (expand the names). For the second screen use `--sample 96 --plan http-body,http-body-columns,http-triple-session,http-joint-day,http-triple-mixed`. Give each run separate output paths. Pass the initial question profile as a second path to `joint-cost.mts` to omit overlap. For a different control, pass a dash as the second path and the control plan ID as the third argument. For the frozen check remove `--preview-audit`, replace `--root` and its argument with `--chinese-release <dataset> --chinese-stores <stores> --chinese-vectors <query-json> --sample 24`.
