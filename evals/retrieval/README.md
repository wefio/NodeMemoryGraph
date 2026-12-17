# Formalized retrieval-quality benchmark

[English](README.md) | [简体中文](README.zh-CN.md) · [Terms](README.terms.yaml)

This document records the pinned local SQLite retrieval protocol and its results.
For new evaluations, use the [NMG HTTP guide](../omnimemeval/README.md).

## Response equivalence audit

Run at the repository root with NumPy, the English stores and the embedding cache. Adjust the data root and use a fresh bank path. Keep numeric captures local. Capture materializes the full matrix, so its timings cannot represent online latency.

```sh
node evals/retrieval/unified-graph-frontier.mts --operators --http-study --budget 4096 --http-k 20 --pinned-read --root D:/Github/.benchmarks --sample 20 --plan http-baseline --response-bank responses.jsonl --out capture.json
node evals/retrieval/unified-graph-frontier.mts --operators --http-study --budget 4096 --http-k 20 --pinned-read --root D:/Github/.benchmarks --sample 32 --plan http-baseline,http-columns,http-bounded,http-rrf,http-ppr,http-polynomial,http-match-ppr,http-match-heat,http-offset-heat,http-entropy,http-ppr-after,http-ppr-multi,http-adaptive,http-feedback --queries-out paired.json --out summary.json
node evals/retrieval/unified-graph-frontier.mts --operators --http-study --budget 4096 --http-k 20 --pinned-read --root D:/Github/.benchmarks --sample 32 --plan http-anchor,http-anchor-triple,http-body,http-body-columns,http-body-bounded,http-body-feedback,http-bidir-cross-l15-k6,http-decay,http-decay-unmet,http-marginal,http-marginal-u2 --audit-members --queries-out body.json --out body-summary.json
python evals/retrieval/response_equivalence.py --bank responses.jsonl --queries paired.json --queries body.json --out audit.json
node evals/retrieval/response-substitution.mts responses.jsonl offset3=offset4 offset4=offset3 litIdf=litSatTfIdf litTurnProp=litSatTurnProp bm25=zBm25 vectorScore=zVector combinedScore=zF0
python evals/retrieval/test_response_equivalence.py
```

Each JSON line holds one rerank with aligned candidate rows. Center and unit-normalize columns within each query, zeroing constants. Truncate Gram eigenvalues at 1e-10 of the largest. Effective rank is exponential energy entropy. Predict each column from the other features, excluding anchor, residual and final score from predictors. Hold out one entire corpus at a time. Squared error divided by target energy can exceed one. The interaction probe adds products and squares of seven columns. Reconstruction does not measure relevance.

At 25747332, 20 queries per corpus yielded 47,163 rows. Across 32 features the median numerical rank was 21, effective rank 6.67 and 95% energy dimension 9. Pooled values were 25, 7.40 and 11. Held-out MLP residual error was 31.14% and dropped to 29.25% with interactions. Query constants can still modulate nonlinear readout. Substitution freezes upstream values and ranks raw scores with input-order ties independently of HTTP presentation. Replacing offset3 with offset4 changed four Top-20 sets, the reverse changed six, and removing the MLP changed 94. Substituting standardized values for the first three columns preserved all scores. Their first-layer weights are zero. Upstream consumers still need the raw signals.

A separate 32 queries per corpus gave 91 pairs across 14 HTTP plans. Compare ordered ID digests, gold positions and budgeted gold positions within each export only. Omit ID comparisons for older files without digests. HTTP already applies the budget so both position checks use the returned list. Baseline, columnar and bounded plans returned identical IDs and hit 197 of 393 labels. Feedback hit 200 (+8/−5), polynomial 198 (+5/−4). Sample parity does not prove universal equivalence.

Under the separate body budget, the same 160 questions gave 55 pairs across 11 plans. `--audit-members` adds digests of sorted IDs and returned score sequences. All three digests agreed for `http-body` and `http-body-columns`. Both `http-body-bounded` and `http-body-feedback` apply feedback. Their ordered IDs agreed throughout, while 126 score sequences differed. `http-body` and `http-marginal` both hit 227/393, yet 159 sets changed with eight gains and eight losses. Compared with `http-anchor` at 217/393, `http-body` with the MLP gained 20 and lost 10. This evidence is specific to the sampled readout.

## Readout competition

Compare against v1 (`http-marginal`). In the smooth MLP only, v2 (`http-default-v2`) copies Offset3 into the Offset4 input before normalization (no4). The reverse intervention is no3. Both upstream columns remain. This measures sensitivity to the difference at fixed weights. It does not establish operator equivalence.

Use the English stores, cached embeddings and fresh output paths. Tested with Node 26.13, NumPy 2.5.2 and scikit-learn 1.9. Capture the first rerank per question (96 per corpus, 480 questions, 226,068 candidates, four second calls). Screen on raw Top-20. Hold out each corpus and distill the bounded residual on the other four. Compare eight-input linear and quadratic ridge models including squares and an eight-unit tanh network. A decision stump selects full, anchor, no3 or no4 by training hits using term count, head gap, head deviation, lexical–dense agreement and Offset disagreement. Validate through HTTP at K=20 with a 4,096-character body budget.

```sh
node evals/retrieval/unified-graph-frontier.mts --operators --http-study --budget 4096 --http-k 20 --pinned-read --root D:/Github/.benchmarks --sample 96 --plan http-baseline --response-bank .nmg/studyB.jsonl --readout-study --out .nmg/studyB.json
python evals/retrieval/readout_competition.py .nmg/studyB.jsonl .nmg/fit.json
node evals/retrieval/unified-graph-frontier.mts --operators --http-study --budget 4096 --http-k 20 --pinned-read --root D:/Github/.benchmarks --sample 96 --plan http-default-v2,http-marginal,http-study-full,http-study-anchor,http-study-no3,http-study-no4,http-study-linear,http-study-quad,http-study-tiny,http-study-gate --audit-members --profile --preview-audit --readout-models .nmg/fit.json --queries-out .nmg/study-live-q.json --out .nmg/study-live.json
node evals/retrieval/unified-graph-frontier.mts --operators --http-study --budget 4096 --http-k 20 --pinned-read --root D:/Github/.benchmarks --sample 48 --plan http-marginal,http-study-no4,http-study-quad,http-study-gate,http-study-anchor,http-study-no3,http-study-linear,http-study-tiny --audit-members --profile --preview-audit --readout-models .nmg/fit.json --exclude-sample 96 --queries-out .nmg/held-q.json --out .nmg/held.json
node evals/retrieval/unified-graph-frontier.mts --operators --http-study --budget 4096 --http-k 20 --pinned-read --root D:/Github/.benchmarks --plan http-marginal,http-study-no4,http-study-no3 --audit-members --profile --preview-audit --readout-models .nmg/fit.json --exclude-sample 96 --queries-out .nmg/remaining-q.json --out .nmg/remaining.json
python evals/retrieval/response_equivalence.py --queries .nmg/study-live-q.json --queries .nmg/held-q.json --queries .nmg/remaining-q.json --out .nmg/pairs.json
python evals/retrieval/test_readout_competition.py
```

| Readout | Initial HTTP hits / 1108 | Gain / loss | MRR | nDCG@20 | Follow-up hits / 490 |
| --- | ---: | ---: | ---: | ---: | ---: |
| v1 | 498 | 0 / 0 | .513629 | .496298 | 156 |
| anchor | 473 | 11 / 36 | .481377 | .473046 | 150 |
| no3 | 497 | 0 / 1 | .512072 | .495168 | 156 |
| no4 | 498 | 0 / 0 | .513652 | .496317 | 157 |
| linear | 478 | 5 / 25 | .496116 | .481148 | 148 |
| quad | 484 | 5 / 19 | .492458 | .481514 | 155 |
| tiny | 481 | 4 / 21 | .489937 | .479612 | 148 |
| gate | 481 | 4 / 21 | .498129 | .483685 | 154 |

Follow-up samples up to 48 per corpus (only four left for LongMemEval), totaling 196 questions contained in the remaining 2,159. Across those 2,159 questions (1,436 / 4 / 139 / 404 / 176), no4 improved hits from 1,693 to 1,695 of 4,257 (+2/−0), MRR from .361808 to .361928 and nDCG@20 from .371548 to .371659. Membership changed on 120 questions. No3 tied on hits. Raw initial hits fell from 657 to 655 for no4. The small gain under the actual output budget determined the v2 choice. Question IDs are disjoint. Users can overlap and the original teacher's training history is uncontrolled. Frozen Chinese data played no role in selection.

A separate v1 timing control alternated the 9d4269da scorer and the zero-column skip with eight-unit blocks in one process. All 480 ordered IDs, scores and gold positions agreed. Rerank P50/P95 fell from 0.422/0.888 to 0.292/0.711 ms and HTTP from 11.98/25.85 to 11.74/25.45 ms. Only 262 requests improved end to end. Separate 160-question runs with the skip alone both had a 0.456 ms median rerank. The commands reproduce quality comparisons. Historical kernel timings used a separate local loader.

## Protocol (pinned)

- **Retrieval path**: in-process `OmniMemEvalBridge` → shared
  `searchMemoryContext` → `store.searchContext` → shared exact-evidence Agent
  Surface. No benchmark-local retrieval or context renderer and no Python
  subprocess.
- **Retrieval mode**: the configured product path — record embeddings plus the
  bounded surface-anchor channel — is required and its `indexId` is recorded in
  the manifest. Ordinary word-level FTS remains a zero-configuration product
  fallback, not a benchmark arm. Surface anchors preserve explicit quoted
  phrases, paths, dotted or punctuated versions, mixed letter-digit technical
  identifiers, error codes, camelCase symbols, recall triggers, and 3+
  character CJK runs through a contentless Unicode-normalized trigram index;
  plain prose, bare numbers, ordinals, decades, and 12-hour clock tokens stay on
  the word/date FTS channel rather than triggering trigram matches.
  `--summaries` adds the leaf-block summary arm: after ingest, each block
  gets an LLM-written semantic summary (`NMG_SUMMARY_*` env, falling back to
  `NMG_JUDGE_*`; prompt version pinned in the manifest) and queries are routed
  over the block summary FTS index, pulling the block's verbatim members into
  the context (`leafBlockRouting`). A coarser node-summary tier (one summary
  per node, built from its block summaries, hysteresis-refreshed, ≥2
  summarized blocks to qualify) adds node FTS and node-vector routing behind
  the block hits.
  The summary text itself is index metadata and never appears as a candidate.
- **Budgets**: `topK = 20` mapped to the ranked evidence budget; appended chain
  and summary-routed evidence shares the smaller of a hard 16,000-character
  ceiling and `1024 + 0.75 × primary evidence characters`. Chain disclosure
  selects at most 4 MMR-diverse chains, follows at most one chain-intersection
  hop and two logical-DAG memory hops. Bridge defaults
  `secondPass: true`, `tieredDisclosure: true`, `maxTier: 3`, `graphHops: 1`,
  `expandChains: true`, `progressiveWarmDisclosure: false`.
- **Ingestion**: verbatim message storage (`statement = message.content`),
  no LLM supersession judge (deterministic). Stores persist under
  `.benchmarks/retrieval-stores/<dataset>/` and are reused across runs when
  the ingest manifest (dataset sha256 + sample rule) matches; mismatch or
  `--full`/`--limit` changes trigger a clean re-ingest. Dataset adapters
  normalize source-specific dates to ISO timestamps; Core keeps its strict
  temporal-validity contract.
- **Datasets and pinned samples** (from `.benchmarks/official/OmniMemEval/data/`):
  - LoCoMo (`locomo/locomo10.json`): all 10 users; category-5 adversarial
    questions excluded (same as the legacy audit).
  - LongMemEval-S (`longmemeval/longmemeval_s_cleaned.json`): first 100
    questions (`--full` for all 500).
  - BEAM (`beam/beam_100k.json`, 20-conversation JSONL): all 20
    conversations; `probing_questions` Python literals are parsed natively.
  - PersonaMem v2 (`personamem_v2/benchmark/text/benchmark.csv`): first 500
    questions (`--full` for all rows). Each selected persona's official 32K
    chat is ingested once; system instructions are excluded.
  - HaluMem Medium (`halumem/HaluMem-Medium.jsonl`): first 2 users (`--full`
    for all users). This is explicitly a **gold-memory retrieval arm**: official
    `memory_points` are the indexed records and question evidence names those
    same records. It measures routing/ranking over an extracted memory set, not
    extraction quality or paraphrase matching against raw dialogue.

## Gold matching

Normalization matches the legacy audits (lowercase, fold non-alphanumeric
runs, trim). A candidate carries two text parts — `statement` and a bounded
verbatim `evidenceExcerpt` — and a hit on either part counts.

- **LoCoMo / BEAM** (`gold-in-candidate`): gold = the source message text of
  `evidence` dia_ids / `source_chat_ids`; hit when the gold text appears
  inside a candidate part.
- **LongMemEval** (`candidate-in-gold`): gold = the whole `answer_session_ids`
  session blob; hit when a candidate part appears inside the gold blob, i.e.
  the candidate is backed by a gold session.
- **PersonaMem v2** (`gold-in-candidate`): gold = each message in the official
  `related_conversation_snippet`; hit when that source message appears inside a
  candidate part.
- **HaluMem** (`gold-in-candidate`): gold = each official evidence
  `memory_content`; questions with no evidence (for example Memory Boundary)
  remain in reports but are excluded from gold-based rates.

Namesakes is intentionally not adapted here: it is an entity-resolution corpus
without the query-to-source-evidence contract required by this rank-aware
retrieval scorer. Its topology evaluation remains under `evals/topology/`.

## Metrics

Per gold evidence the report records both its first rank in the ranked retrieval
prefix and its first position in the complete rendered window. Chain and block
members appended after ranking never acquire a ranked position.

- **`R@k` (`recallAt`, k = 1, 5, 10, 20, 50, 100)**: evidence-level micro recall
  — fraction of all labeled gold evidences hit within rank `k`. On multi-gold
  questions (e.g. BEAM ~3.54 golds/question, PersonaMem ~3.04 golds/question),
  a single candidate matching one gold yields `1 / G`, capping `R@1` by `1 / G`.
- **`Any@k` (`anyAt`, `any@20` for max `k`)**: question-level hit rate —
  fraction of questions with at least one gold evidence hit within rank `k`.
  Measures whether retrieval touches a relevant clue at all inside the cutoff.
- **`All@k` (`allAt`, `all@20` for max `k`)**: question-level complete-evidence
  rate — fraction of questions whose every labeled gold evidence appears within
  rank `k`. Determines whether multi-hop questions receive every required fact.
- **`MRR(Q)` / `MRR(G)` (`mrrQuestion`, `mrrGold`)**: mean reciprocal rank `1 / rank`
  over each question's first-hit gold (`MRR(Q)`) or across all individual gold
  evidences (`MRR(G)`), with misses scored as `0`. Both measure top-of-list
  precision.
- **`nDCG@k` (`ndcgAt`, k = 10, 20)**: normalized discounted cumulative gain with
  binary relevance over deduplicated gold first-hit ranks (`max(rank_j, j + 1)`
  so one multi-fact candidate matching multiple golds counts at one position
  and stays bounded in `[0, 1]`). Rewards putting multiple distinct gold
  evidences near the top of the LLM context window.
- **`any@full` / `all@full`**: question-level any/all golds found anywhere in
  the rendered window, including unranked chain/block supplements.
- **`legacy evid`**: evidence recall over the rendered context, with the same
  definition as the legacy audits, for cross-checking against historical
  numbers.
- **Cost**: `meanContextChars` and search latency `mean / p50 / p95` (`latencyMs`).

Metrics are stratified: LoCoMo by category, LongMemEval and HaluMem by
question type, BEAM by capability, and PersonaMem by preference type.

### Choosing metrics by test goal

- **Industry standard overlap vs memory-specific cutoffs**: `nDCG@10` (BEIR /
  MTEB primary ranking metric), `MRR` (MS MARCO single-answer metric), and
  `Recall@k` (`@5`, `@10`, `@20`, `@100`) are the standard IR metrics; memory
  benchmarks add `Any@k` and `All@k` to separate single-clue reachability from
  full multi-hop coverage.
- **Coarse candidate recall & channel fusion** (`k = 50, 100`): track **`R@50`**,
  **`R@100`**, and `all@full` to verify that vector, FTS5, and pivot expansion
  bring golds into the fusion pool (`k = 100` ceiling).
- **Single-hop lookup & entry routing** (`k = 1..10`): track **`Any@5`**,
  **`Any@10`**, **`R@1`**, and **`MRR(Q)`** to measure whether the primary clue
  lands at ranks 1–5 (typical LongMemEval / entry-session routing).
- **Multi-hop synthesis, preference aggregation & conflict checks** (`k = 10, 20`):
  track **`R@10`**, **`R@20`**, **`All@20`**, **`nDCG@10`**, and **`nDCG@20`**
  so missing secondary evidence in BEAM, PersonaMem, or HaluMem is not masked
  by `Any@k`.
- **Multi-objective compute-graph selection**: pass `[R@1, R@20, R@100, MRR(Q),
  nDCG@20, -latencyMs.mean]` into `findParetoOptimalGraphs` instead of optimizing
  a single scalar cutoff.

## Associative retrieval Pareto sweep

Run the [associative sweep](../associative-gnn/five-benchmark-pareto.ts) from the repository root with the five pinned datasets, their matching indexed stores, the shared BGE query cache, and a local offline BGE environment under the benchmark root.

```powershell
node --experimental-strip-types evals/associative-gnn/five-benchmark-pareto.ts --root D:/Github/.benchmarks --out D:/Github/.benchmarks/results/associative-pareto
```

The sweep migrates isolated copies of the stores and trains the joint GAT on eight LongMemEval cases outside the pinned evaluation split. The report compares ranked nDCG@20 with p95 search and page-rendering time. It also measures evidence coverage from selected records and displayed cues against latency and rendered characters. Use `--smoke-per-dataset 2` to check the inputs and execution path with two scored questions per dataset.

Pass `--window 100` to add @50 and @100. The experiment registry admits up to the requested number of primary records, including tier-2 records. The scorer measures ranking before the explicit page applies its character budget, and measures disclosure after fitting the page. The ranking frontier uses recall and nDCG at each recorded cutoff, question MRR, All@20, and p95 search plus rendering latency.

Pass `--models <models.json>` from a previous run to hold both GAT checkpoints fixed. The one-layer joint arm keeps the first message-passing layer and the trained readout from the two-layer joint checkpoint.

The [frozen-primary evidence expansion experiment](../../docs/experiments/retrieval/associative-evidence-expansion-2026-11-27.md) compares three bounded expansion policies and records the exact read that produced each follow-up lookup.

The [adaptive policy experiment](../../docs/experiments/retrieval/adaptive-associative-policy-2026-11-27.md) compares a fixed cascade with learned routing and stopping in held-out synthetic domains.

The [delayed read-value experiment](../../docs/experiments/retrieval/associative-propagation-credit-2026-11-27.md) holds the retrieval schedule fixed and compares propagation scorers under matched clue interventions.

The [LoCoMo adjacency experiment](../../docs/experiments/retrieval/learned-adjacency-locomo-2026-11-27.md) learns typed rule adjacency and measures discovery of rule-missed cross-session evidence under a shared candidate budget.

The [PersonaMem v2 adjacency experiment](../../docs/experiments/retrieval/learned-adjacency-personamem-2026-11-27.md) applies the same runner to the pinned 500-question slice and separates recall of explicit forget directives from recall of other turns in the episode.

The [active-state selection experiment](../../docs/experiments/retrieval/task-state-selection-2026-11-27.md) compares three-read rule baselines and tests whether frozen or read-updated context improves the next evidence choice.

The [agent problem-solving external attention study](../../docs/experiments/retrieval/associative-agent-problem-solving-2026-11-28.md) compares all seven associative mechanisms with a live tool-calling agent across fixed and supplemental budget Pareto curves.

## Historical output and reproducibility

Reports land in `evals/results/retrieval/<run-id>/` (gitignored):
`report.json` (manifest + per-question id/query/ranks for spot checks) and
`table.md`. The manifest pins dataset sha256, git commit (+dirty flag), Node
and NMG versions, retrieval mode and every budget knob.

The historical setup and commands are in the
[archived retrieval README](https://github.com/wefio/NodeMemoryGraph/blob/codex/archive-legacy-memory-engine-3cf3bec2/evals/retrieval/README.md).

## Environment

The environments and service settings for these results belong to the archived
local runner. For a NMG HTTP run, the selected service owns embedding and
retrieval configuration.

## Results

Formal run results are recorded as dated experiments under `docs/`:

- [Lexical tie ranking and neural ranker outcome](../../docs/experiments/retrieval-quality/lexical-tie-ranking-2026-09-30.md)
  — paired five-dataset lexical evaluation and the failed local neural ranking arm.

- [Retrieval-quality baseline 2026-08-16](../../docs/experiments/retrieval-quality/baseline-2026-08-16.md)
  — first pinned run, lexical arm, the original three-dataset protocol.
- [Retrieval-quality hybrid arm 2026-08-16](../../docs/experiments/retrieval-quality/hybrid-2026-08-16.md)
  — hybrid (external-embedding) arm on all three datasets + LME full-500
  runs for both arms; includes the supersede-scan O(N²) fix measurements.
- [Retrieval-quality summaries arm 2026-08-18](../../docs/experiments/retrieval-quality/summaries-2026-08-18.md)
  — leaf-block summary arm (`--summaries`) and stacked arm
  (`--hybrid --summaries`); LoCoMo R@20 24.1% → 48.6%, BEAM 16.9% → 27.0%.
- [Retrieval-quality node-summary tier 2026-08-24](../../docs/experiments/retrieval-quality/node-summaries-2026-08-24.md)
  — node summaries (from block summaries, hysteresis refresh); BEAM stacked
  27.0% → 27.4%, LoCoMo unaffected (degenerate 1-block nodes).
- [Retrieval-quality cross-block chain pull 2026-08-24](../../docs/experiments/retrieval-quality/chains-2026-08-24.md)
  — ±1-hop chain neighbors (edges + positional) pulled into the block-member
  budget; BEAM 27.4% → 27.7%, historical `any@full` (then mislabeled
  `any@20`) 65.1% → 80.0%, ctx 51.1k → 159.4k chars.
- [Retrieval-quality activation-gated chain expansion 2026-08-25](../../docs/experiments/retrieval-quality/chain-activation-2026-08-25.md)
  — whole-chain `expandChains` replaced by activation gating (proximity +
  query overlap + importance, hard cap); BEAM ctx 159.4k → 93.9k chars at
  ~40% of the coverage gain; event_ordering back to the no-chain level.
