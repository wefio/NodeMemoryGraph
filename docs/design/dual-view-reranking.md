# Dual-View Residual Reranking

[English](dual-view-reranking.md) | [简体中文](dual-view-reranking.zh-CN.md) · [Terms](dual-view-reranking.terms.yaml)

**Status:** current
**Related:** [Converged retrieval default](../decisions/implemented/2026-12-09-converged-retrieval-architecture.md)

## Overview

`converged-bidir-cross-v3` is the default `memory.candidate_rerank` recipe. It pairs the smooth bidirectional hypergraph readout (`scoreSmoothHypergraphPrefix`) with a compact bounded residual MLP (`converged-mlp-bounded-21x24-rocchio-white5-v3`, implemented in `src/engine/operators/dual-view-rerank.ts`).

The residual network operates on 21 inputs (19 pruned base features plus two single-model, zero-reingest vector views), 24 `tanh` hidden units, and a single bounded output (553 total parameters):

\[
r(i) = 0.85 \cdot \tanh\!\left(W_2 \cdot \tanh(W_1 \cdot \tilde{x}_i + b_1) + b_2\right)
\]

Each candidate feature is standardized and clipped to \([-4, 4]\) before entering the hidden layer:

\[
\tilde{x}_{i,j} = \operatorname{clip}\!\left(\frac{\operatorname{finite}(x_{i,j}) - \mu_j}{\sigma_j},\,-4,\,4\right)
\]

Because both extra views derive strictly from the active embedding model's existing vectors in memory, the scorer requires no secondary embedder, no corpus re-ingestion, and no extra persistent index.

## Vector View 1: Corpus PCA Whitening (`zWhite5`)

Raw dense embeddings from a single model frequently exhibit anisotropy: all passages in a user's memory store share dominant mean and principal-component directions (common phrasing, speaker style, or domain background). `zWhite5` applies **All-but-the-Top** whitening with \(r = 5\) principal components, fitted with **zero-copy sampled 2-pass randomized block subspace iteration** (oversampling \(p = 5\), block width \(k = \min(10, d, M - 1)\), deterministic stride sample \(M = \min(N, 4096)\), followed by \(k \times k\) Jacobi eigendecomposition):

1. **Corpus mean \(\mu\)**: average of sampled alive unit-normalized vectors (never allocates an \(N \times d\) centered matrix).
2. **Top-5 principal components \(\{u_1, \dots, u_5\}\)**: deterministic sinusoidal initial sketch \(Q^{(0)}\), 2 streaming covariance multiplications \((X - \mathbf{1}\mu^\top)^\top (X - \mathbf{1}\mu^\top) Q\), Gram-Schmidt orthonormalization, and lifting of the top-5 eigenvectors from the projected \(k \times k\) covariance matrix.
3. **Exact algebraic scoring identity**: because \(P = I - U U^\top\) is symmetric and idempotent (\(P^\top = P, P^2 = P\)), the whitened query \(q_w = \operatorname{normalize}(P(q - \mu))\) satisfies \(P q_w = q_w\), yielding:
   \[
   q_w^\top \operatorname{whiten}(v_i) = \frac{q_w^\top v_i - q_w^\top \mu}{\|P(v_i - \mu)\|_2}
   \]
   The query-independent inverse norm \(1 / \|P(v_i - \mu)\|_2\) is stored as one `f32` per slot (~200 KB for 50k rows).
4. **DataFusion shared scan for whitening**. The Rust projection caches `(mu, pcs, inv_norms)` on `SegmentSnapshot`. One `vecDotBatch([q, q_w], 2)` computes both query products. The plan adds `white_inv_norm` via `withWhiteInvNorm`. The reranker consumes `precomputedWhiteScores` without fetching candidate vectors for whitening.

   For default v3, [readFeedbackVectors](../../src/engine/search-compute-graph.ts) skips the full vector map when SoA rows or DataFusion white scores are available. The vector projection consumes Arrow batches inside Rust and writes raw and optional white scores by native slot. Missing slots remain NaN. SQLite reuses a revision-bound row-to-slot translation for each complete candidate projection. Filtered reads build their own lookup. The scheduler charges 8 bytes per physical slot per score column and 4 bytes per candidate for the translation against concurrent scan capacity until the read finishes. This estimate excludes transient DataFusion batches and other JS allocations. Global calibration uses the mean and population standard deviation of positive scores in each channel. Segments can merge counts, means and sums of squared deviations before scoring. Constant channels use unit scale. Without positive vector scores, fusion uses only log1p of positive BM25 scores. Only the Rocchio probe list is bounded. All eligible rows remain available for final ranking. All feedback uses the scan revision and rechecks live visibility. [Rocchio](../../src/engine/operators/dual-view-rerank.ts) fetches up to 20 rows in batches of five for five valid anchors, then prepares the probe query before the bridge pass. At ingestion, two f64 inverse norms per slot preserve the different Rocchio and bridge reductions. Native snapshots lazily cache physical `(batch, row)` slot locations (`feedback_locations`) for feedback lookups, included in the 256 MiB resident budget while visibility and the live forget fence are rechecked on every call. Native feedback reductions (`feedbackMean`, `feedbackMax`, `scoreQueryForSlots`) parallelize across disjoint ranges with `std::thread::scope` (capped at `min(partitions, cores, 8)`). The first `feedbackMax` bridge pass fuses the optional Rocchio probe query into the same scan, writing bridge maxima followed by Rocchio scores and eliminating the separate `scoreQueryForSlots` scan. When `k` distinct sessions provide lower-bound witnesses, `prepareOrdinaryPrefix` pre-filters ordinary competition using exact upper bounds before the marginal selection loop while retaining every row for supplement rules. Query-local edge buffers are reused. Rebuild the native addon with the TypeScript client. Operators that explicitly require a vector map still request one.

   The deferred search path keeps eligible records in evidence order. It calibrates over the full set, then scores and projects each batch directly into reranker inputs. Host-dependent execution thresholds (`optimization.nativeTopologyMinRows`, `optimization.physicalOrderMinRows`) live in the scheduler configuration layer ([capability-config.ts](../../src/scheduler/config/capability-config.ts) / [parameter-config.ts](../../src/scheduler/config/parameter-config.ts)) with `affectsResult: false`: `nativeTopologyMinRows` defaults to CPU-core-adaptive auto sizing (`<= 2` cores: `4,096`, `<= 6`: `2,048`, `>= 7`: `1,024`, override via `NMG_NATIVE_TOPOLOGY_MIN_ROWS`), and `physicalOrderMinRows` defaults to `2,048` (override via `NMG_PHYSICAL_ORDER_MIN_ROWS`) so smaller pools stay score-sorted to preserve exact tie behavior. On the async DataFusion deferred path, parallel typed arrays (`MemoryHybridPage.columns`) bypass per-row wrapper allocation unconditionally with a lazy `page.candidates` getter, and `resolveSlots` reuses the already-validated aligned slot array when candidate IDs match sequentially. Narrow and wide Gaussian offsets share one fused pass with `1e-17` tap cutoff and bounded scratch reuse; literal scans build the CJK projection map only for CJK queries, borrow bounded hit scratch when native topology skips `RankScratch`, and omit unused `mlp_v3` columns (`litSatTurnProp`, `qGap20`, `qHeadStd`). Only selected rows acquire result objects and graph evidence. For oversized namespaces (`100k < N <= 500k` and statement text `<= 64 MiB`), SQLite builds a TAO-style lite resident projection (`buildLiteCandidateProjection`, managed by `ResidentMemoryBudget`) holding only scalar ranking shells, raw filter columns, turn metadata, normalized statements, and FTS rowid maps; non-deferred callers still fall back to full SQLite reads, and namespaces beyond those limits stream `readLiteHybridCandidates` per query. Winning IDs are hydrated in full via `hydrateMemoriesByIds`. The snapshot still supplies statements and metadata for lexical and neighborhood features. Unfiltered SQLite projections accumulate BM25 by row. Hybrid FTS5 BM25 strips pure grammatical stopwords (preserving temporal/negation cues) and adds a `0.25` `NEAR(..., 3)` proximity bonus over consecutive content-term pairs.

   The shared 256 MiB cache budget includes retained DataFusion vector batches, whitening arrays and feedback scales. It measures payload, excluding query scratch and allocator overhead. A single over-budget owner gets one second of idle time before eviction. Competing owners and explicit trims reclaim unpinned caches immediately. Managed plans release their snapshot on completion or failure. SQLite hydrates candidate records in batches of 1,024 and releases the cold vector mapping after the read transaction. Closing the backend drops its native cache immediately. V8 determines when unreachable JavaScript objects are collected.
5. **Drift-threshold lazy invalidation**: both Rust and the TypeScript `SegmentedVectorSoa` fallback refit PCA only on initial load, `compact`, or once accumulated mutations reach \(\max(64, \lfloor 0.05 \cdot N_{\text{basis}} \rfloor)\) (any mutation for tiny stores with \(N_{\text{basis}} < 64\)). Smaller incremental deltas update only the newly added rows' inverse norms in \(O(m \cdot r \cdot d)\).
6. **Standardization**: z-score normalize the valid whitened cosines over the candidate set. Candidates without vectors (or stores with \(d \le 5\) or \(N \le 6\), where centering leaves rank \(\le 5\) and would collapse to \(0/0\)) receive `0`.

## Vector View 2: Rocchio PRF Expansion (`zRocchio`)

`zRocchio` builds a query-local pseudo-relevance feedback view from the top-5 `f0` candidates that carry valid unit vectors (`combinedScore`, ties broken by ascending candidate index):

1. **Softmax anchor weights**:
   \[
   w_k = \frac{\exp(s_k - s_{\max})}{\sum_{j=1}^{K} \exp(s_j - s_{\max})}, \qquad K \le 5
   \]
2. **Feedback centroid and expanded query** (\(\beta = 0.35\)):
   \[
   \mu_{\mathrm{prf}} = \sum_{k=1}^{K} w_k v_k, \qquad q_{\mathrm{prf}} = \operatorname{normalize}(q + 0.35 \cdot \mu_{\mathrm{prf}})
   \]
3. **Scoring and standardization**: compute \(q_{\mathrm{prf}}^\top v_i\) for every candidate with a valid vector and z-score normalize over valid candidates.

This view requires no session metadata and transfers directly to non-dialogue document retrieval.

## 21-Feature Schema

The 19 retained base indices from `CONVERGED_FEATURE_NAMES` are `[3, 4, 5, 6, 7, 8, 11, 14, 16, 17, 18, 19, 20, 21, 23, 24, 25, 27, 28]`:

| Slot | Feature | Role |
| ---: | --- | --- |
| 0–4 | `zBm25`, `zVector`, `zF0`, `rrf2`, `isHybrid` | Base lexical, dense, fused, rank, and overlap signals |
| 5–7 | `offset0`, `offset3`, `offset6` | Sparse conversational offset signals |
| 8–9 | `topoBTidf`, `topoBRank` | Topology B structural signals |
| 10–13 | `litIdf`, `litSatTfIdf`, `litFrac`, `litTurnProp` | Literal term coverage and turn propagation |
| 14–16 | `yearMatch`, `dateCueMatch`, `numCueMatch` | Temporal and numeric cue matches |
| 17–18 | `recencyNorm`, `logLen` | Recency and candidate length |
| 19 | `zWhite5` | All-but-the-Top corpus PCA whitened cosine (z-scored) |
| 20 | `zRocchio` | Top-5 `f0` softmax Rocchio expanded cosine (z-scored) |

Noisy redundant offset lanes (`offset1`, `offset2`, `offset4`, `offset5`, `offset7`), raw unnormalized scores (`bm25`, `vectorScore`, `combinedScore`), and `linkDense` / query-margin columns are excluded.

## Integration and Degradation

- `SmoothHypergraphOptions.residualModel` accepts `"mlp_v1"` or `"mlp_v3"`.
- `CONVERGED_BIDIR_CROSS_V3_GRAPH` sets `residualModel: "mlp_v3"`, `offset4From3: false`, `speakerPrior: true`, `sessionScatter: true`, and `selection: { sessionDecay: 0.04, unmetTailSlots: 1, neighborTailSlots: 1 }`.
- In `runMatrixReadout` (`src/engine/operators/converged-rerank.ts`), `"mlp_v3"` injects `createMlpV3Residual(matrix, context)` as `smoothResidual`. The smooth prefix scorer clamps residuals to \([-0.85, +0.85]\) and rejects non-finite outputs, preserving exact bounded Top-K pruning.
- **Pure lexical queries**: when `context.queryVector` is absent or empty (or fewer than 2 valid vectors exist for whitening), `zWhite5` and `zRocchio` both evaluate to `0` across all candidates without extra allocation or failure.
- **Rollback**: bind `memory.candidate_rerank` to `converged-bidir-cross-v2` (retains the 32×48 `mlp_v1` scorer with `offset4From3: true`) or `converged-bidir-cross-v1`.

## Validation Summary

Parameters were trained with multi-encoder listwise cross-entropy (`AdamW`, `lr = 0.015`, `weight_decay = 0.03`, `temp = 0.5`, cosine schedule, median best epoch `20`) using strict 5-fold CV (user-grouped on LoCoMo, LongMemEval, BEAM, PersonaMem; question-stratified on HaluMem; both encoders of a query in the same fold) across **5,164 query instances / 2,676,242 rows** (`BAAI/bge-small-en-v1.5` and `Qwen/Qwen3-Embedding-0.6B`):

| Model | Params | Avg R@20 (5-fold OOF) | Avg MRR(Q) | Avg nDCG@20 | BGE R@20 | Qwen3 R@20 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `no_mlp` | 0 | 69.13% | 0.5787 | 0.5641 | 67.20% | 71.06% |
| `baseline_old_mlp` (`v2`) | 1,600 | 70.70% | 0.5840 | 0.5770 | 69.87% | 71.54% |
| `mlp24_v3` (`plus_rocchio`) | 553 | **71.45%** | **0.5982** | **0.5899** | **70.44%** | **72.46%** |

Zero-shot OOD validation on BEIR (`nfcorpus`, `scifact`, `bright-pony`):

| Model | Avg nDCG@10 | Avg R@20 | BGE nDCG@10 | Qwen3 nDCG@10 |
| --- | ---: | ---: | ---: | ---: |
| `no_mlp` | 0.3839 | 39.86% | 0.3903 | **0.3774** |
| `baseline_old_mlp` (`v2`) | 0.3831 | 39.79% | 0.3899 | 0.3763 |
| `mlp24_v3` (`plus_rocchio`) | **0.3852** | **40.25%** | **0.3945** | 0.3758 |
