# Compute Graph Production Use Cases (Rolling Notes)

[简体中文](compute-graph-use-cases-notes.zh-CN.md) · [Terms](compute-graph-use-cases-notes.terms.yaml)

## Purpose and Scope

This rolling note records concrete production use cases of NMG's composable hierarchical compute
graph ([`compute-graph.ts`](../../../src/compute/compute-graph.ts)), tracking how three core
primitives—**orthogonal causal band stitching**, **shared-prefix memoization**, and
**multi-objective Pareto selection**—move from offline ablations into runtime defaults. Future
compute-graph recipes and measurements can be appended directly to this document.

## Core Compute Graph Building Blocks

| Component                | Symbol / Owner                                                                                                                                                               | Role in the Retrieval Loop                                                                                                                                                                     |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Orthogonal Band Stitcher | `causal_band_stitch`, `DEFAULT_PIECEWISE_RERANK_GRAPH`, `createPiecewiseRerankGraph` in [`piecewise-rerank.ts`](../../../src/engine/operators/piecewise-rerank.ts)                | Partitions ranking depths (`[1..5]`, `[6..20]`, `[21..100]`) into independent branches so head precision, mid diversity, and tail session recall compose additively without rank interference. |
| Shared-Prefix Cache      | `ComputeMemoCache`, `runGraphExperiments`, `runSyncGraphExperiments`, `VALIDATED_GRAPH_CACHE`, `INPUT_SIG_CACHE` in [`compute-graph.ts`](../../../src/compute/compute-graph.ts) | Hashes `(op \| params \| subgraph \| upstream signatures)` plus WeakMap topology/input caches so multi-recipe sweeps reuse upstream recall and shared branches without recomputation.          |
| Pareto Auto-Selector     | `findParetoOptimalGraphs`, `replaceGraphNode`, `diffGraphSpecs` in [`compute-graph.ts`](../../../src/compute/compute-graph.ts)                                                  | Derives candidate variants via single-node or subgraph swaps, diffs graph topology, and filters dominated variants across accuracy and latency objectives without manual scalar weights.       |

## Case 1: 3-Stage Hierarchical Retrieval and Rerank Ablation (2026-11-23)

- **Setup**: 1,867 frozen queries across LoCoMo (1,532), BEAM (235), and LongMemEval (100),
  evaluating 8 nested pipelines built from `[Recall Node] -> [Rerank Subgraph Node]`, where the
  mid-band operator (`MID_DEDUP_RECENCY_SUBGRAPH`: `r5_recency_boost -> r1_incremental_dedup`) is
  itself a nested subgraph inside `DEFAULT_PIECEWISE_RERANK_GRAPH`.
- **Measured Macro-Average Results**:

| Pipeline                   | Variant via `replaceGraphNode`                   |      All@1 |     All@20 |    All@100 |     MRR@20 | Net W/L@1 | Net W/L@20 | Net W/L@100 |     Cached p50/p95 |
| -------------------------- | ------------------------------------------------ | ---------: | ---------: | ---------: | ---------: | --------: | ---------: | ----------: | -----------------: |
| `A0_2COL_ID`               | 2-col FTS + `identity_rank`                      |     34.69% |     64.18% |     78.36% |     0.5908 |       0/0 |        0/0 |         0/0 |     1.55 / 2.62 ms |
| `G0_3COL_DATES_ID`         | Switch recall to 3-col `dates` FTS               |     35.15% |     64.75% |     78.58% |     0.5957 |      27/6 |       27/1 |        11/1 |     1.50 / 2.59 ms |
| `G1_HEAD_R3_ONLY`          | Only `[1..5]` `r3_intent_boost`                  |     35.22% |     64.75% |     78.58% |     0.5961 |      29/5 |       27/1 |        11/1 |     0.14 / 0.61 ms |
| `G2_MID_R1R5_ONLY`         | Only `[6..20]` `MID_DEDUP_RECENCY_SUBGRAPH`      |     35.15% |     65.04% |     78.58% |     0.5958 |      27/6 |       26/1 |        11/1 |     1.66 / 2.68 ms |
| `G3_TAIL_WS020_ONLY`       | Only `[21..100]` `w_session_pivot(0.20)`         |     35.15% |     64.75% |     78.71% |     0.5957 |      27/6 |       27/1 |        17/1 |     0.16 / 0.20 ms |
| **`G4_DEFAULT_PIECEWISE`** | Full 3-band default (`R3 + R1R5(40) + WS(0.20)`) | **35.22%** | **65.04%** | **78.71%** | **0.5962** |  **29/5** |   **26/1** |    **17/1** | **0.13 / 0.17 ms** |
| `G5_PIECEWISE_WS040`       | Tail weight `0.40`                               |     35.22% |     65.04% |     78.65% |     0.5962 |      29/5 |       26/1 |        21/2 |     0.16 / 0.22 ms |
| `G6_WIDE_MID_WS040`        | Mid `poolSize=80`, `endRank=30`                  |     35.22% |     65.04% |     78.65% |     0.5962 |      29/5 |       26/1 |        21/2 |     3.34 / 5.58 ms |

- **Observed Effects Across the 3 Components**:
  1. **Orthogonal composition**: `G1` lifts `All@1` without hurting `All@20` or `All@100`; `G2` lifts
     `All@20` (`64.75% -> 65.04%`) without hurting `All@1`; `G3` lifts `All@100` (`78.58% -> 78.71%`)
     without perturbing the top 20. Combining all three in `G4_DEFAULT_PIECEWISE` preserves every
     band's peak simultaneously.
  2. **Shared-prefix cache speedup**: Across `85,882` node evaluations (`1,867 x 8` pipelines),
     `ComputeMemoCache` hit `37,341` times (**43.5% hit rate**), cutting total sweep latency from
     **33.16s to 12.70s (2.61x faster)**. Upstream recall and already-evaluated branches stayed warm
     so `G4` evaluated in `p50 = 0.13 ms / p95 = 0.17 ms`.
  3. **Automatic Pareto winner**: Both 3D quality `(All@1, All@20, All@100)` and 4D quality-latency
     `(All@1, All@20, All@100, -p95Ms)` calls to `findParetoOptimalGraphs` retained a single
     frontier recipe: **`G4_DEFAULT_PIECEWISE`** (`DEFAULT_PIECEWISE_RERANK_GRAPH`).

## Case 2: HTTP Multi-Clause Fusion and Tail Assembly Graph (`DEFAULT_HTTP_SEARCH_GRAPH`)

- [`http-search-graph.ts`](../../../src/host/http/http-search-graph.ts) encodes multi-clause HTTP
  retrieval fusion (`fuse_clause_hits -> select_supplemental_tail -> stitch_http_page`) as a
  swappable `ComputeGraphSpec` injected into [`HttpMemoryService`](../../../src/host/http/memory-http-service.ts)
  via `options.searchGraph`.
- Node-less HTTP imports now omit synthetic `AML session` nodes and populate `sourceSessionId`,
  while `w_session_pivot` clusters candidates via `sessionId -> sourceSessionId -> aml_session ->
nodeId -> evidenceId -> id` before `stitch_http_page` caps tail context scores monotonically.

## Case 3: 5-Layer Relational Projection, Context-Safe Caching & BM25F + Temporal Neighborhood Promotion (2026-11-23)

- **Architecture & Caching Hardening**:
  - Replaced single-table JSON `payload` dependencies in pivot projection with a 5-layer relational SQLite schema (`nmg_sources`, `nmg_memories`, `nmg_memory_evidence`, `nmg_memory_relations`, `nmg_memory_markers` in [`sqlite-relational.ts`](../../../src/backends/sqlite/sqlite-relational.ts)), adding `time`, `evidence`, and `actor` pivot dimensions plus implicit/explicit `semantic` edges (`memory_relation`, `supersedes`, `related_to`, `contradicts`, `shared_concept`) and node-free `engine.linkMemories`.
  - Fixed `ComputeMemoCache` ([`compute-graph.ts`](../../../src/compute/compute-graph.ts)) to fold execution `context` signatures (including function properties via source hash and cached array references) and `ComputeRegistry` per-operator registration fingerprints into node cache keys.
- **2,000-Row Relational Projection Benchmark** (800-row legacy JSON vs 5-layer SQLite):
  - **Ingest (2,000 rows, batch=100)**: `906.84 ms` (`2,205 rows/s`) with atomic synchronization into all 5 relational tables plus dual FTS5.
  - **Filtered + Paginated Pivot Query (`eventTimeFrom..To` + `sourceActor` + `memoryType`, `limit=200`, 200 matches)**: **`5.43 ms` p50 (`5.49 ms` avg)** via `nmg_memories_by_filter` vs **`8.62 ms` p50 (`8.77 ms` avg)** for full-table `JSON.parse(payload)` scan (**1.60x faster** even at 2,000 rows, scaling $O(\text{limit})$ instead of $O(N)$ with zero `JSON.parse(payload)` calls).
- **1,867-Query Compute-Graph Experiment (`bm25f_field_score` & New Neighborhood Operators)**:
  - Evaluated 11 compute-graph recipes derived via `replaceGraphNode` from `G4_DEFAULT_BASE` across LoCoMo (1,532), BEAM (235), and LongMemEval (100) using `RERANK_COMPUTE_REGISTRY` in [`bm25f-neighborhoods.ts`](../../../src/engine/operators/bm25f-neighborhoods.ts) and [`piecewise-rerank.ts`](../../../src/engine/operators/piecewise-rerank.ts):

| Recipe (`Pipeline`)        | Graph Delta (`replaceGraphNode`)                                            |      All@1 |     All@20 |    All@100 |     MRR@20 | Net W/L@1 | Net W/L@20 | Net W/L@100 |
| -------------------------- | --------------------------------------------------------------------------- | ---------: | ---------: | ---------: | ---------: | --------: | ---------: | ----------: |
| `G4_DEFAULT_BASE`          | Baseline (`R3 + R1R5 + w_session(0.20)`)                                    |     35.22% |     65.32% |     78.71% |     0.5957 |       0/0 |        0/0 |         0/0 |
| `B1_BM25F_ONLY`            | Head -> `bm25f_field_score(0.12)`                                           |     35.27% |     65.32% |     78.71% |     0.5974 |       5/8 |        0/0 |         0/0 |
| `B2_HEAD_BM25F_R3`         | Head -> `bm25f(0.10) -> r3(0.12)`                                           |     35.36% |     65.32% |     78.71% |     0.5980 |       5/4 |        0/0 |         0/0 |
| `B3_HEAD_BM25F_R3_18`      | Head -> `bm25f(0.18) -> r3(0.12)`                                           |     35.36% |     65.32% |     78.71% | **0.5993** |       8/7 |        0/0 |         0/0 |
| `N1_TAIL_TEMPORAL`         | Tail -> `w_session(0.20) -> w_temporal_pivot(0.10)`                         |     35.22% |     65.32% |     78.75% |     0.5957 |       0/0 |        0/0 |         2/0 |
| `N2_TAIL_CONCEPT`          | Tail -> `w_session(0.20) -> w_concept_pivot(0.10)`                          |     35.22% |     65.32% |     78.57% |     0.5957 |       0/0 |        0/0 |         1/2 |
| `N3_TAIL_LINEAGE`          | Tail -> `w_session(0.20) -> w_lineage_pivot(0.14)`                          |     35.22% |     65.32% |     78.71% |     0.5957 |       0/0 |        0/0 |         0/0 |
| **`J1_BM25F_R3_TEMPORAL`** | **Head `bm25f(0.10)->r3(0.12)` + Mid + Tail `w_session->w_temporal(0.10)`** | **35.36%** | **65.32%** | **78.75%** | **0.5980** |   **5/4** |    **0/0** |     **2/0** |

- **Cache & Pareto Verdict**:
  - Across `110,153` node evaluations in the 11-arm sweep (`54.53 s`), `ComputeMemoCache` achieved **`52,276` hits (47.5% hit rate)**.
  - `findParetoOptimalGraphs` on `(All@1, All@20, All@100, MRR@20)` selected `['B3_HEAD_BM25F_R3_18', 'J1_BM25F_R3_TEMPORAL']`.
  - **`J1_BM25F_R3_TEMPORAL`** strictly dominates `G4_DEFAULT_BASE` on `All@1` (`+0.14%`), `All@50` (`71.90% -> 72.18%`), `All@100` (`2W/0L`), and `MRR@20` (`+0.0023`) with zero regressions, and is promoted to **`DEFAULT_PIECEWISE_RERANK_GRAPH`** (`HEAD_BM25F_R3_SUBGRAPH` + `MID_DEDUP_RECENCY_SUBGRAPH` + `TAIL_SESSION_TEMPORAL_SUBGRAPH`). Meanwhile `w_concept_pivot` (`1W/2L` at `@100`) remains registered as an opt-in experimental operator rather than a default.

## Case 4: Turn-Adjacency Operator (`w_turn_pivot`) & PersonaMem / HaluMem Evaluation (2026-11-23)

Evaluated all **2,719 queries across 5 frozen benchmarks** (`LoCoMo` 1,532 + `BEAM` 235 + `LongMemEval` 100 + `PersonaMem` 500 + `HaluMem` 352 [272 labeled / 496 golds]) to test turn-adjacency neighborhood ranking (`w_turn_pivot` in [`bm25f-neighborhoods.ts`](../../../src/engine/operators/bm25f-neighborhoods.ts)) and PersonaMem context tuning (`forget` marker admission + preference `recall_trigger` indexing).

- **Graph Delta (`replaceGraphNode`)**:
  - Added `turnOrdinal?: number | null` on `RerankCandidate` (populated in production from `nmg_sources.ordinal` via `readSourceTurnMetadata` in [`sqlite-relational.ts`](../../../src/backends/sqlite/sqlite-relational.ts) -> `SqliteMemoryBackend.hybridCandidates` -> [`engine.ts`](../../../src/engine/engine.ts)).
  - Chained `w_turn_pivot` (`maxRadius: 1`, `±1` adjacent dialogue turn within the same session) in **Mid** (`weight: 0.55, anchorTopK: 5`) and **Tail** (`weight: 0.35, anchorTopK: 6`), leaving the `Head` (`[1..5]`) untouched.
- **5-Benchmark Offline Comparison (`J1_CURRENT_DEFAULT` vs Promoted `W_055_035_R1`)**:

| Benchmark (Queries / Mode)                    | Graph Variant      |    R@1 |    R@5 |       R@10 |       R@20 |  All@1 |     All@20 |
| --------------------------------------------- | ------------------ | -----: | -----: | ---------: | ---------: | -----: | ---------: |
| LoCoMo (1,532)                                | `J1_DEFAULT`       | 25.47% | 48.25% |     56.77% |     66.27% | 31.14% |     69.45% |
| LoCoMo (1,532)                                | **`W_055_035_R1`** | 25.47% | 48.25% | **57.84%** | **67.50%** | 31.14% | **71.41%** |
| BEAM (235)                                    | `J1_DEFAULT`       |  6.48% | 15.73% |     23.89% |     33.13% |  8.94% |     28.51% |
| BEAM (235)                                    | **`W_055_035_R1`** |  6.48% | 15.73% | **24.49%** | **34.21%** |  8.94% | **30.21%** |
| LongMemEval (100)                             | `J1_DEFAULT`       | 55.29% | 86.47% |     94.71% |     97.65% | 66.00% |     98.00% |
| LongMemEval (100)                             | **`W_055_035_R1`** | 55.29% | 86.47% |     94.71% |     97.65% | 66.00% |     98.00% |
| HaluMem (352 / 272 labeled, no tail splice)   | `J1_DEFAULT`       | 27.22% | 59.27% |     70.97% |     78.43% |      - |     72.79% |
| HaluMem (352 / 272 labeled, no tail splice)   | **`W_055_035_R1`** | 27.22% | 59.27% | **71.98%** | **79.84%** |      - | **74.63%** |
| HaluMem (+ Tail Splice 2 `adjacentSources`)   | **`W_055_035_R1`** | 27.22% | 59.27% | **71.98%** | **81.05%** |      - | **76.47%** |
| PersonaMem (500, `forget` hidden, no splice)  | `J1_DEFAULT`       |  6.26% | 21.87% |     30.04% |     38.01% |      - |     11.00% |
| PersonaMem (500, `forget` hidden, no splice)  | **`W_055_035_R1`** |  6.26% | 21.87% | **30.76%** | **38.54%** |      - | **12.20%** |
| PersonaMem (+ Tail Splice 2, `forget` hidden) | **`W_055_035_R1`** |  6.26% | 21.87% | **30.76%** | **39.13%** |      - | **14.40%** |

- **PersonaMem Context-Tuning Analysis (`forget` Tag & Preference `recall_trigger`s)**:
  - **Privacy vs Revocation Recall (`ask_to_forget`, 100/500 questions)**: Pre-ingested PersonaMem stores mark explicit user forget requests with `markers: [{ kind: "forget" }]` (`97` gold snippet labels hidden by `visibleMemory` / `searchableMemory`). Admitting only the paraphrased constraint `statement` does not match verbatim `history.content` golds (`R@20 = 38.21%`), whereas combining **`forget` context admission + preference `recall_trigger` markers (`WmTqKO`) + `W_055_035_R1` (`w_turn_pivot`) + Tail Splice 2** boosts PersonaMem-500 overall metrics to **`R@1 = 6.59%`, `R@5 = 23.52%`, `R@10 = 34.39%`, `R@20 = 43.68%` (`+5.67%`), `All@20 = 27.00%` (`+16.00%`)**, driven by `ask_to_forget` rising from `68.11%` to **`84.69%+`** (pairing the user's revocation turn with the assistant's acknowledgment turn via `w_turn_pivot`).
- **Pareto & Promotion Verdict**:
  - `W_055_035_R1` strictly dominates `J1_CURRENT_DEFAULT` across all 5 benchmarks (zero regressions on any cutoff; LongMemEval exact parity at `97.65% R@20` / `98.00% All@20`), and is promoted to **`DEFAULT_PIECEWISE_RERANK_GRAPH`** (`MID_DEDUP_RECENCY_SUBGRAPH` + `TAIL_SESSION_TEMPORAL_SUBGRAPH`).

### Live End-to-End HTTP + LLM Evaluation (`auto/deepseek-v4-flash`, Concurrency 8, Thinking Off)

Verified the updated HTTP service (`local-memory-http.ts` wired with `createEmbeddingClientFromEnv()`, `nmg_sources` ordinal metadata, head `r5_recency_boost(0.02)`, and future-`eventTime` `defaultValidFrom` visibility fix in `model.ts`) end-to-end against `BAAI/bge-small-en-v1.5` + `http://127.0.0.1:3425/v1` (`auto/deepseek-v4-flash`, `thinking: { type: "disabled" }`, concurrency 8):

- **Suite 1 — Interleaved `ADD -> Search -> ADD (Update) -> Search` State Chain**: **`10/10 (100.0%)`** across variable overrides (`A: 1 -> 2 -> 3`), city relocations (`Austin -> Seattle -> Tokyo`), DB migration (`SQLite -> PostgreSQL`), and gateway port changes (`8080 -> 9443`). Running this live test exposed and fixed a visibility bug in `timeFields` ([`model.ts`](../../../src/engine/model.ts)) where future `eventTime` values (`> now`) had `validFrom > now` and were hidden by `visibleMemory`.
- **Suite 2 — HaluMem User 1 Live HTTP End-to-End (67 sessions, 164 questions, OmniMemEval prompts & judge)**:
  - **Batch (`ADD all -> Search all`, `240` char preview / `5,500` budget)**: **`139/164 = 84.76%`** (`+3.66 pp` over historical `trial17` `81.10%`; avg `255.2 ms` search, `1,924` prompt tokens).
  - **Interleaved (`ADD session -> Search session -> ADD next`, `240` char preview / `5,500` budget)**: **`146/164 = 89.02%`** (`+7.92 pp` over `trial17`; `189.7 ms` avg search, `1,912` prompt tokens): `Memory Boundary` `97.44%`, `Basic Fact Recall` `82.50%`, `Memory Conflict` `92.31%`, `Generalization & Application` `90.32%`, `Multi-hop Inference` `88.89%`, `Dynamic Update` `50.00%` (remaining `s52-q3` `23,000` salary detail was retrieved at rank 2 `[B]` but fell after `240`-char excerpt truncation).
  - **Controlled A/B — Compact (`240 / 5,500`) vs Unclipped (`searchPreviewCodePoints: 0`, `searchMaxCharacters: 32000`, `NMG_EMBED_CHUNK_CONCURRENCY=1`, `hybrid: 164/164`, `0` proxy errors)**: Compact scored **`147/164 = 89.63%`** (`avgItems=18.1`, `123` queries clipped below 20 items, `avgTokens=1,800`) vs Unclipped **`146/164 = 89.02%`** (`avgItems=19.9`, `avgTokens=2,383`, 4 vs 3 single-question flips; unclipping recovered truncated details like `s2-q2` pets `"dogs, cats, and parrots"`). An earlier cold run that scored `75.00%` (`123/164`) was traced to `ECONNRESET` against the single-threaded local `bge_server.py` under default `chunkConcurrency=4`, which caused `backfillVectors()` to swallow HTTP 500 errors and silently degrade part of the run to lexical-only retrieval.
- **Suite 3 — PersonaMem v2 Live HTTP Sample (5 personas, 129 multiple-choice questions)**:
  - **Baseline (`240` char preview, raw HTTP `/add`)**: **`32/129 = 24.81%`** (`ask_to_forget = 28.00%`, `therapy_background = 29.41%`, `neutral_preferences = 29.63%`, `health_and_medical_conditions = 29.41%`, `sensitive_info = 25.00%`).
  - **With HTTP Write Preprocessor + Unclipped Config (`preprocessMessages: true`, `searchPreviewCodePoints: 0`, `searchMaxCharacters: 32000`, producing `recall_trigger=221`, `forget_directive=85`)**: **`61/129 = 47.29%` (`+22.48 pp`)**, with `ask_to_forget` rising `28.00% -> 56.00%`, `therapy_background` `29.41% -> 58.82%`, `health_and_medical_conditions` `29.41% -> 58.82%`, `anti_stereotypical_pref` `12.50% -> 33.33%`, and `sensitive_info` `25.00% -> 50.00%`.

## Case 5: Geometric Blind-Spot Vector Windows, `MaxP+AvgP`, & PersonaMem v2 Pareto Sweep (2026-11-23)

- **Implementation & Configuration (`planEmbeddingWindows`, `0.8·MaxP + 0.2·AvgP`, & HTTP Config Summary)**:
  - Added [`text-chunking.ts`](../../../src/providers/text-chunking.ts) (`planEmbeddingWindows`, default `NMG_EMBED_CHUNK_CHARS=2000`, dropping window `0` already covered by the primary vector; `sentenceAlignedPreview`), companion sub-chunk table `nmg_memory_vector_chunks` + `0.8·MaxP + 0.2·AvgP` aggregation in [`sqlite-vectors.ts`](../../../src/backends/sqlite/sqlite-vectors.ts), sentence-aligned clipping in [`search-projection.ts`](../../../src/surface/search-projection.ts), optional `sortResultsByTime` in [`local-memory-http-config.ts`](../../../src/host/http/local-memory-http-config.ts) / [`local-memory-http.ts`](../../../src/host/http/local-memory-http.ts), and full bilingual HTTP/embedding configuration summaries in [`onlion/README.md`](../../../onlion/README.md) & [`onlion/README.zh-CN.md`](../../../onlion/README.zh-CN.md).
- **PersonaMem v2 Clean Live HTTP Comparison (`5` personas / `129q`, `NMG_EMBED_CHUNK_CONCURRENCY=1`, `proxyErrors=0`, `hybrid: 129/129`, `auto/deepseek-v4-flash`, thinking off, `preprocessMessages=false`, unclipped)**:
  - **Clean Unsplit Baseline (`W=0`)**: **`63/129 = 48.84%`** (`1,118` primary vectors, `avgTokens=4,376`, `ask_to_forget=68.00%`, `neutral_preferences=40.74%`, `anti_stereotypical_pref=37.50%`). (Separating concurrency errors proved clean `W=0` already accounts for most of the gain over the earlier noisy `24.81%` run.)
  - **1024-char Overlapping Sentence Chunks (`sortResultsByTime=false`)**: `58/129 = 44.96%` (`648` extra chunks, `avgTokens=4,901`), degraded by Max-of-K length bias toward verbose assistant replies (`sortResultsByTime=true` at `top_k=20`: `54/129 = 41.86%`; at `top_k=100`: `59/129 = 45.74%`).
  - **`W=2000` Geometric Blind-Spot Windows + Pure `MaxP`**: `61/129 = 47.29%` (`133` extra chunks, `avgTokens=4,936`), lifting `anti_stereotypical_pref` (`37.50% -> 41.67%`) and `neutral_preferences` (`40.74% -> 44.44%`), while `ask_to_forget` slipped to `56.00%`.
  - **`W=2000` Geometric Blind-Spot Windows + `0.8·MaxP + 0.2·AvgP`**: **`64/129 = 49.61%`** (`133` extra chunks, `avgTokens=5,134`), recovering **`ask_to_forget = 72.00% (18/25)`**, lifting `stereotypical_pref` to **`45.45% (5/11)`**, and holding `neutral_preferences` at **`44.44% (12/27)`**.
- **Zero-LLM Pure Recall@5..100 & 15-Arm ComputeGraph Pareto Sweep (`12.7s`)**:
  - Offline retrieval tracked live QA directionally (`W=0`: `R@20=48.74%`, `Any@20=61.24%` vs `W=2000 0.8·MaxP+0.2·AvgP`: `R@20=49.25%`, `Any@20=62.02%`), while `R@100` reached **`79.15%`** and `Any@100` reached **`85.27%`** (`110/121 = 90.9%` excluding 8 non-verbatim `sensitive_info` rows).
  - Sweeping 15 post/pre-graph variants (`p_role_length`, `p_rocchio_prf`, `p_semantic_prior` + `DEFAULT_PIECEWISE_RERANK_GRAPH`) produced Pareto frontier **`['SEM_100', 'SEM_200', 'COMBO_ALL']`**: `SEM_100` strictly dominated `BASE_DEFAULT` (`R@5`: `32.16% -> 32.66%`, `MRR@20`: `0.3544 -> 0.3558`), `Rocchio PRF` was falsified by noisy top-3 anchors, and linear rerankers plateaued around `R@20 = 50.00%–50.25%` — showing the remaining `+30 pp` gap between `R@20` and `R@100` is a `bge-small-en-v1.5` bi-encoder ceiling rather than reranker weights.

## Case 6: Authoritative Relational SQLite Cutover, Scale Benchmarks, and Storage–Compute Decoupling (2026-11-24)

- **Architecture Delta**: Cut over SQLite memory storage completely from `nmg_memory_entities` dual-write to normalized relational v2 tables (`nmg_sources`, `nmg_nodes`, `nmg_memories`, `nmg_memory_evidence`, `nmg_memory_relations`, `nmg_memory_markers`, `nmg_tesserae`, `nmg_receipts`, `nmg_schema_migrations`) with 22 core relational indexes, backup-verified idempotent `nmg_memory_entities` retirement, immediate deletion/forget/quarantine index purging, explicit cross-page `boundaryRelations`, and strict SQLite–`ComputeGraph` layer isolation (wave-parallel async execution, `sideEffect` and unfrozen mutable-memo safety).
- **Retrieval Parity Across 130 Migrated Stores (`1,867` Queries: `1,532` LoCoMo + `235` BEAM + `100` LongMemEval, `62.13s`)**:
  - Opening all 130 frozen SQLite stores via `openMemoryBackend` migrated every store transactionally and dropped `nmg_memory_entities` (`hasUnmigratedEntityTable === false` across `130/130` stores), with periodic `rebuildDerivedIndexes()` checks.
  - **`J1_BM25F_R3_TEMPORAL` macro parity vs pre-migration baseline (`0.0000` delta across all metrics)**: `R@1=29.08%`, `All@1=35.36%`, `R@3=42.57%`, `R@5=50.15%`, `All@20=65.32%`, `R@20=65.68%`, `R@100=84.44%`, `All@100=78.75%`, `MRR@20=0.5980`, `MRR@100=0.6010`.
- **2,000 / 10,000 / 100,000 Record Scale Comparison (`bench-relational-v2`, Legacy JSON vs Authoritative Relational v2)**:
  - **2,000 records**: write `11,505` vs `18,935 ops/s`; single read `p95=0.305` vs `0.071 ms`; 50-ID batch `p95=1.183` vs `0.455 ms`; multi-condition filter `p95=2.087` vs `8.121 ms` (**3.9x faster**); `projectGraph` offset 1k `p95=11.567` vs `13.394 ms`; neighborhood queries `p95=1.626` vs `12.876 ms` (**7.9x faster**); FTS5 rebuild `88.51` vs `42.56 ms`; DB size `8.03` vs `5.10 MB`.
  - **10,000 records**: write `8,312` vs `15,483 ops/s`; single read `p95=0.280` vs `0.093 ms`; 50-ID batch `p95=1.490` vs `0.529 ms`; multi-condition filter `p95=7.283` vs `36.928 ms` (**5.1x faster**); `projectGraph` offset 0 `p95=18.704` vs `40.387 ms`; `projectGraph` offset 1k `p95=20.965` vs `39.949 ms`; neighborhood queries `p95=2.234` vs `62.177 ms` (**27.8x faster**); FTS5 rebuild `312.36` vs `173.98 ms`; DB size `24.85` vs `25.14 MB`.
  - **100,000 records**: write `4,200` vs `6,258 ops/s` (`engine.rememberMany(100)` sample `p50=57.202 ms`, `p95=61.135 ms`); single read `p95=0.299` vs `0.152 ms`; 50-ID batch `p95=2.226` vs `0.787 ms`; multi-condition filter `p95=121.606` vs `499.521 ms` (**4.1x faster**); `projectGraph` offset 0 `p95=24.633` vs `512.026 ms` (**20.8x faster**); `projectGraph` offset 1k `p95=21.353` vs `780.557 ms` (**36.6x faster**); neighborhood queries `p95=8.344` vs `776.884 ms` (**93.1x faster**); FTS5 rebuild `3,336.98` vs `1,961.58 ms`; DB size **`220.18` vs `288.36 MB` (-23.6%)**; process RSS **`893.21` vs `1,235.36 MB` (-27.7%)**.
- **100k `EXPLAIN QUERY PLAN` Summary**: Verified B-tree `SEARCH` across `sqlite_autoindex_nmg_memories_1`, `nmg_memories_by_event_time` (streaming `projectGraph` without `TEMP B-TREE FOR ORDER BY`), `nmg_memory_evidence` / `nmg_memory_markers` primary keys, `nmg_memories_by_scope_state`, `nmg_memory_relations_edge_source`, and covering index `nmg_sources_by_session_msg` with zero unintended full-table scans or per-record N+1 loops.

## Case 7: Unified Memory Compute Engine, Physical Planner, and Production Graph Takeover (2026-11-24)

- **Architecture Delta**: Introduced logical contracts & conservative capability resolution (`compute-contracts.ts`), logical-to-physical compiler (`compute-planner.ts` with CSE, DCE, contract binding, `relational_query` SQLite pushdown/portable scan lowering, linear `fused_chain` fusion, resource-conflict wave partitioning, and ref-counted lifetimes), 9 runtime safety fixes + zero-hash uncached fast path (`compute-graph.ts`), retired unused `rank-fusion.ts`, and delegated all production `MemoryEngine` and `HttpMemoryService` search/view/projection/preprocess/write-plan flows through compute graphs (`search-compute-graph.ts`, `view-compute-graphs.ts`, `write-compute-graphs.ts`, `http-write-preprocess.ts`, `http-profile-view.ts`).
- **Framework Overhead & Granularity Benchmark (`bench-compute-engine`, Node `v26.13.0`, 2,000 Iterations)**:
  - Direct JS call `p50=0.10 us`; 1-node sync uncached fast path `p50=0.40 us` (`p95=0.70 us`); 1-node async `p50=1.00 us`.
  - 5-node chain: uncached zero-hash fast path `p50=0.80 us` (`p95=1.30 us`) vs memoized miss `p50=9.50 us` / hit `p50=7.90 us`.
  - Node granularity across identical 20-step work: `1` coarse node `p50=0.40 us`, `5` medium nodes `p50=0.70 us`, `20` fine nodes `p50=2.00 us`, compiled `fused_chain` (`enableLinearFusion: true`) **`p50=1.10 us` (-45%)**.
  - Ref-counted cleanup on a 10-stage pipeline over 2,000-element `Float64Array` buffers bounded live intermediate slots to **`3` / `11` (`+532.13 KB` heap delta)**.
  - 8-recipe x 100-query sweep (`1,500` hits / `2,600` executions, `36.6%` hit rate): unfrozen context hashing `627.49 ms` vs uncached `590.49 ms` (`0.94x`), whereas `Object.freeze()` candidates + `WeakMap` signature reuse ran in **`286.11 ms` (`2.06x` speedup)**.
- **Production Latency & Retrieval Parity**:
  - 2,000-row SQLite v2 production workload: `rememberMany(100)` `p50=69.988 ms` (`1,527 rows/s`), `get(50)` `p50=1.459 ms`, lexical `search(20)` `p50=12.746 ms` (`p95=17.949 ms`), hybrid `search(20)` `p50=25.091 ms` (`p95=33.691 ms`) vs `rerankGraph: false` `p50=22.592 ms` (`+2.5 ms` piecewise rerank overhead), and 32-way concurrent hybrid searches completed in `877.71 ms` (`36.5 qps`).
  - Re-ran the 130-store / 1,867-query retrieval parity suite: `J1_BM25F_R3_TEMPORAL` held exact `0.0000` delta across all 16 metrics (`R@1=29.08%`, `All@1=35.36%`, `R@20=65.68%`, `All@20=65.32%`, `R@100=84.44%`, `MRR@20=0.5980`).
  - Verified all 7 architecture evolution operations (adding a standalone operator, subgraph replacement, full search-graph replacement, third-party `adaptExternalAlgorithm` black-box wrap, removing superseded `rank-fusion.ts`, switching 3 plans against an immutable DB snapshot revision, and unified multi-recipe Pareto sweeps) with zero edits to `engine.ts` or SQLite schemas (`tests/core/compute-architecture-guardrails.test.ts`).

## Case 8: Incremental BM25+QTF, Prose-Numeric Trigram Filtering, and 176-Graph Pareto Promotion (2026-11-24)

- **Graph Delta (`replaceGraphNode` / `surfaceAnchors`)**:
  - Added query-time incremental inverted-index scorer `IncrementalBm25Index` and pure ComputeGraph operator `incremental_bm25_score` (`src/core/memory/incremental-bm25.ts`) supporting standard BM25 (`k1=1.5, b=0.75`), BM25L, BM25+, ATIRE BM25, and BM25+QTF (`k3=8.0`), with `STEM_CACHE`, ASCII CJK-skip fast path, and `WeakMap` candidate token reuse.
  - Promoted `HEAD_QTF_R3_SUBGRAPH` (`incremental_bm25_score` `bm25_qtf`, `weight: 0.1`) into `DEFAULT_PIECEWISE_RERANK_GRAPH` (`src/core/memory/piecewise-rerank.ts`), keeping `HEAD_BM25F_R3_SUBGRAPH` exported.
  - Tightened `surfaceAnchors` (`src/core/store/search-ranking.ts`) to keep bare conversational numbers, ordinals, decades, and 12-hour clock tokens off `surface_fts` trigram while preserving quoted literals, paths, dotted/punctuated versions, mixed letter-digit identifiers, error codes, camelCase symbols, and 3+ CJK runs.
- **5-Benchmark Grid Sweep & Cache Reuse (`176` ComputeGraphs: `56` Track A Lexical + `120` Track B Hybrid, `2,639` Questions / `5,365` Golds, `992.13s`)**:
  - `ComputeMemoCache` hit rate reached **76.9%** on Track A (`527,800` hits / `158,340` execs) and **79.2%** on Track B (`1,955,499` hits / `514,605` execs).
  - Track A `paretoQuality8` was swept entirely by cross-engine piecewise stitching (`LPW_X_l1_porter20_fqtf100`: `[0..1] inc_bm25l -> [1..20] fts5_porter -> [20..100] RRF(fts5_bm25f, inc_bm25_qtf)`, lifting `MRR` `0.4799 -> 0.4853` and `nDCG@20` `0.4713 -> 0.4745`), while zero-SQLite `LPW_INC_L1_k1225_QTF100` hit `MRR=0.4801` in **`0.39ms`**.
  - Track B `pareto2D_nDCG20_Latency` progressed cleanly across `HYB_FTS5_HEAD_NONE` (`2.70ms`, `nDCG@20=0.5386`) -> `HYB_PROD_FTS5_BM25F` (`9.69ms`, `0.5391`) -> `GPW_FTS_qtfOnly_006_h4_mdef_m20_t_def` (`16.50ms`, `R@5=46.77`, `nDCG@20=0.5392`) -> `GPW_DUAL_fts5_porter_qtf5_m_def_t_def` (`16.78ms`, `MRR=0.5468`, `nDCG@20=0.5402`, `R@100=82.98`) -> `GPW_DUAL_fts5_porter_qtf5_m_qtf_006_t_def` (`21.96ms`, `R@20=63.65`, `nDCG@20=0.5404`), while `GPW_DUAL_fts5_porter_qtf1_l5_m_def_t_def` improved on all 12 metrics (`R@1=24.23, MRR=0.5469`).
- **Controlled Production Verification Across 5 Benchmarks (`67.80s`, Standalone Timing)**:
  - `PREV_PROD_BM25F` (`legacy surfaceAnchors` + `HEAD_BM25F_R3_SUBGRAPH`): `R@1=24.09`, `R@5=46.50`, `R@10=55.91`, `R@20=63.50`, `R@50=74.02`, `R@100=82.96`, `Any@5=65.54`, `Any@10=72.47`, `Any@20=79.87`, `MRR=0.5450`, `nDCG@10=0.5157`, `nDCG@20=0.5391`, `avg=11.44ms` (`p95=16.99ms`).
  - `NEW_PROD_WINWIN` (tightened `surfaceAnchors` + `HEAD_QTF_R3_SUBGRAPH`): `R@1=24.18`, `R@5=46.49`, `R@10=55.91`, `R@20=63.54`, `R@50=74.02`, `R@100=82.96`, `Any@5=65.43`, `Any@10=72.47`, `Any@20=79.87`, **`MRR=0.5461`**, **`nDCG@10=0.5164`**, **`nDCG@20=0.5398`**, `avg=11.78ms` (`p95=17.70ms`; BEAM dropped `23.63ms -> 20.30ms` from fewer noisy trigram queries).

## Template for Future Cases

When adding a new compute-graph experiment or production operator to this document, append a
dated section using the structure below:

```markdown
## Case N: <Short Experiment or Operator Name> (<YYYY-MM-DD>)

- **Graph Delta (`replaceGraphNode` / `diffGraphSpecs`)**: Which operator, subgraph, or band
  boundary changed relative to the active baseline.
- **Metrics & Cache Effect**: Quality metrics (`All@1`, `All@20`, `All@100`, `MRR`), `ComputeMemoCache`
  hit rate / speedup, and runtime `p50/p95`.
- **Pareto & Promotion Verdict**: Output of `findParetoOptimalGraphs` and whether the recipe is
  promoted to a default `ComputeGraphSpec`.
```
