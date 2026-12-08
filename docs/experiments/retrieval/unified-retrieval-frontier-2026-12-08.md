# Unified retrieval graph and physical execution frontier

[简体中文](unified-retrieval-frontier-2026-12-08.zh-CN.md)

## Operator inventory and migration boundary

Let $I(q)$ be the authorized, indexable memory rows satisfying the query.
SQLite reads lexical $b_i$ and exact vector response $v_i$ for $i\in I(q)$.
For a memory with multiple vector units the shared reducer is
$0.8\max_j v_{ij}+0.2\operatorname{mean}_j v_{ij}$. The shared evaluator applies
existing nonlinear calibration, effective feature contributions, and
position-sensitive selection. Write $A\in\mathbb R^{|I|\times d}$ for the
grouped response and $B\in\mathbb R^{d\times k}$ for the position curves.
The mean-curve arm orders $A\bar b$ using one stable sort. Greedy position
selection reads $A b_j$ after each removal, so averaging the curves generally
changes the greedy trajectory.

| Inputs and output | Operators | Runtime and research ownership |
| --- | --- | --- |
| Query, memory, fields, postings, vectors → candidate responses | Word and trigram BM25, FTS, vector cosine, chunk reducer, log-odds fusion, F0 and recency intercept | Shared production SQLite response read and candidate evaluation. F0 is a score group; it does not gate snapshot admission. |
| Terms, field lengths, query statistics → candidate vectors | BM25F, incremental BM25 QTF, token coverage, proximity, intent | Production feature scorer shares word statistics and saturation. Snapshot execution evaluates the full term pool. |
| Clock, lineage, states, source session and turns → candidate vectors and supplements | Recency, session, turn and sequence pivots, temporal and concept pivots, lineage, due reminders and deep-tail neighbors | Production feature scorer and assembly. Top anchors inside neighborhood features remain local inputs to those features. |
| Typed matching, metadata and relations → candidate × variable response | QKV factorization, tensor IDF, signed offsets, sparse relations and products, static and adaptive K, S20, exact basis and local orthogonal basis | Research owners and candidate seeds. A basis used after full feature construction changes representation without reducing matching cost. [QKV factorization](scorecard-qkv-factorization-2026-12-06.md) |
| Candidate × feature and candidate × direction → proposals and selected observation branches | Pooling A, forward and reverse illumination, bidirectional intersections, low-rank mixing and inheritance | Research owners. Register only with explicit shape and dependency contracts on candidate-aligned runtime data. [Bidirectional study](bidirectional-ray-study-2026-12-07.md) · [Adaptive expansion](adaptive-qkv-expansion-2026-12-07.md) |
| Candidate scores and query demand → candidate or set response | Rank normalization, residuals, region backprojection and overlap, DPP, A/C/E/Goal-OED and Noisy-OR expected recall | Fixed production mean-curve arm is a separate simplification. The research set/readout mechanisms remain reproducible under their existing owners. [Regions](qkv-query-region-2026-12-07.md) · [DPP](set-volume-dpp-study-2026-12-07.md) · [Goal-OED](goal-oed-study-2026-12-07.md) · [Expected recall](expected-recall-study-2026-12-07.md) |
| Ordered candidates or remaining demands, lengths and output budget → evidence set | Length density, elastic budget and backfill, current surface compositor | Current surface policy preserves the public output contract. OBLR, Simp4 and length-aware policies remain eligible search seeds. [Production seed results](lightweight-prod-combo-2026-12-07.md) · [Replacement ablations](replacement-vs-addition-study-2026-12-07.md) |

The production graph registry composes the existing scorer and replaces the
physical response reader. Backend snapshot isolation, eligibility and final
assembly remain explicit graph dependencies. A scope or date filter constrains
$I(q)$ before evaluation. BM25 and vectors no longer enforce shortlist admission
in the snapshot recipe. The snapshot implementation is dense in candidates
and computes individual feature channels on demand according to reranker
parameters. It shares one read page between hybrid evaluation and result
selection. Additional temporal recall can issue a second read for a separately
filtered page.

## Measurement

The runner calls the real `MemoryEngine.search` and SQLite retrieval code on
temporary copies of fixture databases. It preloads query vectors outside the
clock and rotates plans per question. The shortlist graphs must return the
same ordered memory IDs on every query. Text-matching corpora use the shared
OmniMemEval evidence matcher. The repeated Chinese check maps returned event
timestamps to turn IDs and applies the recorded causal cutoff. Report each
language separately because they use different evidence units and models.

Character coverage uses whole statements packed in sorted order under each
UTF-16 budget and reports the actual number of statement characters used.
Rendered HTTP markup and embedding computation are outside that latency and
character accounting. The integration tests separately exercise HTTP
`/add` and `/search` with deterministic fixture embeddings.

The finite Pareto comparison composes two physical selections with two rankers,
plus the rollback baseline, and uses the existing frontier evaluator across
macro R@20, micro 16000-character recall and P95. The numbers refer to measured
graphs. Continuous topology optimisation, selection-policy search and structural
migration of the experimental operators have separate outstanding work.

### Initial paired run

The first 250-query pass used the original 200-row precision-feature pool in
the snapshot recipe. The final recipe removes that internal cap. This historical
comparison isolates the initial upstream admission change.

| Plan | Macro R@20 | Micro R@20 | Micro 4096 | Micro 16000 | P50 ms | P95 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Rollback | 61.46% | 55.21% | 48.03% | 57.95% | 31.83 | 56.38 |
| Shortlist / position | 61.46% | 55.21% | 48.03% | 57.95% | 31.83 | 55.44 |
| Shortlist / mean curve | 60.90% | 54.70% | 47.86% | 57.61% | 31.64 | 54.63 |
| Snapshot / position | 61.81% | 55.56% | 48.03% | 58.63% | 34.00 | 69.53 |
| Snapshot / mean curve | 60.98% | 54.70% | 48.72% | 58.46% | 33.40 | 68.81 |


## Final graph results

| Suite | Plan | Macro R@20 | Micro R@20 | Micro 4096 | Micro 16000 | P50 / P95 / P99 ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| EN | Legacy | 64.45% | 57.05% | 52.23% | 65.37% | 19.71 / 49.04 / 60.67 |
| EN | Shortlist / position | 64.45% | 57.05% | 52.23% | 65.37% | 19.78 / 49.59 / 61.20 |
| EN | Shortlist / mean curve | 64.00% | 56.72% | 52.13% | 64.88% | 19.74 / 48.74 / 59.96 |
| EN | Snapshot / position | 64.55% | 57.17% | 52.32% | 65.68% | 35.09 / 83.09 / 96.98 |
| EN | Snapshot / mean curve | 63.90% | 56.74% | 52.10% | 65.59% | 35.08 / 81.83 / 98.16 |
| ZH | Legacy | 30.91% | 30.98% | 32.26% | 36.09% | 57.95 / 81.99 / 95.34 |
| ZH | Shortlist / position | 30.91% | 30.98% | 32.26% | 36.09% | 57.44 / 80.55 / 93.65 |
| ZH | Shortlist / mean curve | 30.66% | 30.72% | 31.91% | 36.17% | 57.80 / 81.02 / 96.25 |
| ZH | Snapshot / position | 30.40% | 30.47% | 31.91% | 36.51% | 255.78 / 582.86 / 651.02 |
| ZH | Snapshot / mean curve | 30.15% | 30.21% | 32.00% | 36.51% | 263.82 / 592.10 / 647.60 |

[Machine-readable results](unified-retrieval-frontier-2026-12-08.json)

The full protocol contains 2,639 English questions across five corpora and 628
Chinese questions across two personas. All 3,267 queries passed ordered ID
parity on the shortlist plans. Relative to the shortlist plan, the
position-sensitive snapshot gained 0.12 percentage points of English micro R@20
at an additional 33.50 ms P95. Chinese micro R@20 fell by 0.51 percentage points
and P95 increased by 502.31 ms. The production binding defaults to snapshot
execution so all eligible SQLite memories can participate in hybrid evaluation.
The explicit shortlist's P95 was
0.55 ms above rollback on English and 1.44 ms below it on Chinese, both small
differences in these local runs. The Chinese rerun applies causal cutoffs over
the final indexes and regenerates the query embeddings with the same model
family, so compare its absolute scores separately from incremental ingestion.

The distinct candidate audit uses 50 English queries. Before ranking, shortlist
widths 40, 100 and 200 recover 57.34%, 80.42% and 93.01% of labeled evidence,
with mean eligible pool sizes of 67, 155 and 260. The full snapshot recovers
96.50% from a mean of 464 eligible rows. Each plan executes 58 channel reads.
These are membership ceilings with unlimited outputs within the observed
primary and temporal response pages. Coverage of historical captured pools,
neighbor supplements, and size-constrained oracle selection need their own
measurements. The frontier records measured R@20 separately from membership.

The write benchmark uses 40 batches of four statements, deterministic 384-D
embeddings, and a pinned reader to prevent WAL recycling. The rollback,
shortlist and snapshot plans each added 3,256,320 database bytes and wrote a
19,607,112-byte WAL. Batch P50 was 4.28 / 4.09 / 3.92 ms. Tail percentiles varied
under concurrent activity. WAL bytes divided by UTF-8 statement bytes is a
SQLite-level accounting proxy and excludes physical filesystem amplification.

### Reproduction and measurement boundaries

```sh
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --root <benchmark-root> --out <report.json>
python evals/retrieval/embed_chinese_frontier.py --release <dataset> --out <vectors.json>
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --chinese-release <dataset> --chinese-stores <stores> --chinese-vectors <vectors.json> --out <report.zh.json>
node --experimental-strip-types evals/retrieval/unified-graph-frontier.mts --root <benchmark-root> --sample 10 --candidate-audit --shortlist-widths 40,200 --out <audit.json>
node --experimental-strip-types evals/retrieval/unified-graph-writes.mts <writes.json>
```

The English root contains the official OmniMemEval data, retrieval stores and
the existing BGE embedding cache. The Chinese stores are the M01 and M02
SQLite fixture databases for the original baseline. The vectors JSON maps
exam IDs to locally generated Qwen3 embeddings using the production query
instruction and last-token pooling.

The ordinary run's 100-result limit measures returned evidence coverage.
The candidate audit separately scores membership before ranking and selection.
Separate Node processes on the same 50 English queries measured 1695 / 1693 / 1674 / 1681 / 1688 MiB
peak RSS in table order. These measurements include fixture loading and the runtime.
Use `--plan <id> --sample 10` to reproduce one isolated run.
