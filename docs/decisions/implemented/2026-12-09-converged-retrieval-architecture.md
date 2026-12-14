# Converged retrieval default

[English](2026-12-09-converged-retrieval-architecture.md) | [简体中文](2026-12-09-converged-retrieval-architecture.zh-CN.md) · [Terms](2026-12-09-converged-retrieval-architecture.terms.yaml)

**Status:** implemented
**Approved:** explicit

## Problem

The earlier retrieval experiments established that snapshot-wide candidate evaluation exposes useful lexical, vector, structural, and temporal signals, but no single hand-built objective was a reliable deployable default. A deployable scorer must avoid depending on one embedding model's raw score scale and must not override clear baseline evidence with an unbounded residual.

## Decision

- `memory.candidate_rerank` defaults to `converged-retrieval-v1`.
- `memory.search` defaults to unified snapshot evaluation with deferred node hydration; selected candidates are hydrated through the existing path, preserving provenance and version priority.
- The Converged graph has separate matching, turn-address, feature-kernel and bounded-score nodes. Only the Converged scorer requires its 32 columns. Adaptive fusion reads the shared array of match columns, and the graph filters accept a scored ranking from either readout plus turn addresses.
- Single-clause HTTP defaults to rank-first admission. A positive `searchLengthExponent` opts into statement-length selection before evidence assembly on the exhaustive snapshot path. `searchBudgetAdmission: "rendered"` restores length selection using measured rows after assembly for comparison. The compositor enforces the same absolute rendered ceiling and row count in both modes.
- `smooth-packed-lexical-v1` and `legacy-engine-search-v1` remain rollback recipes. Other operator recipes remain available for reproducible experiments, not as production defaults.
- No new embeddings, training at runtime, LLM reranking, index, or write path is introduced. Dataset category labels and gold labels are not features or inputs to live scoring.

### Optional execution and alternative readouts

- Bind `memory.candidate_rerank` to `converged-bounded-v1` to retain population matching, addresses and statistics. After the structural term, each anchor is Z(F0) + 0.15 clip(T, −4, 4) with radius 0.85 times the absolute residual scale. Evaluate ascending lower bounds until no remaining row can lower the minimum. Evaluate descending upper bounds until the shifted upper bound falls strictly below a threshold witnessed by K exact scores. Small pools, dense requests and unsupported scales use full scoring. Separate `converged-floor-v1` allows a different shift and possible rounding ties.
- Bind `memory.search` to `unified-cached-exact-v1` for reuse on the same backend, pinned reader, SQLite data_version and memory revision. Records require identical SQL predicates and bindings. Vectors require matching model, dimensions and ordered IDs. Recreate mutable records and score every vector on each query. Each backend retains one record domain and one vector domain. Admission limits are 100,000 records, 64 Mi UTF-16 units of statement and extension text, 150,000 vectors and 256 MiB of vector payload. Objects, relations and additional namespaces consume extra memory. Writes and reader rotation can reduce reuse.
- `structure-router-v1` chooses bounded Converged when contiguous turns or explicit links exist and Topology B otherwise. This gate, lexical late interaction, diffusion, entropy weights, RRF residuals and MMR can change ranking. Restore `unified-search-converged-v1` and `converged-retrieval-v1` to roll back. Closing the backend releases caches. No index migration is required.

## Alternatives considered

1. Keep the packed lexical graph as default. It is a dependable rollback baseline but showed materially higher English latency than the converged scorer in the full-engine evaluation.
2. Use Topology B alone. It is cheaper and transferred slightly better than the learned scorer on the repeated Chinese check, but had lower English recall in this evaluation.
3. Use an unbounded MLP residual. It achieved higher offline training-pool R@20, but moved clear exact/hybrid matches and source-neighbor fixtures incorrectly under embedder-scale and pool-distribution shifts.
4. Use a globally trained scorer without a held-out protocol. Rejected because it would not provide a trustworthy estimate of deployable recall.

## Consequences

- The scorer is a fixed TypeScript artifact; runtime search performs no model training or external model call.
- The bounded residual limits score perturbation, while the Topology B anchor retains a proven structural signal.
- The 32-feature extraction still carries meaningful computation and complexity; the implementation decomposes feature preparation into small helpers and keeps the candidate path O(N) aside from existing per-term scans.
- The default remains subject to the measured real-engine quality and latency comparison in the linked experiment report. The final post-hoc combined formula does not yet have a corresponding OOF retraining run; the report distinguishes it from the family-level CV result.
- The packed lexical and legacy execution recipes remain available for rollback.

- The optional unified-row-memo-v1 plan reuses Converged NFKC text normalization within one engine under a separate estimated 32 MiB and 65,536 entry limit. Pool statistics, scores and addresses remain query-local. Full-suite latency did not improve, so this stays opt-in. The unified-cached-exact-v1 plan retains squared norms of high-dimensional vectors in the same pinned snapshot and preserves dot product and chunk reduction order.
- An optional budget limits retained bytes using a caller-supplied key and value estimate. Admission skips writes when pinned entries prevent eviction. RowMemo binds one pure kernel per engine. Its exact string input must encode all dependencies. Each call gathers results in current order and recomputes changed rows independently. Tracing records hits, misses, evictions, rejected writes, estimated byte deltas and time for lookup and mapping, evaluation and insertion.

- The exact snapshot plan groups primary and chunk vectors once as SQLite yields them. V8 Float32Array views share pages with a target of 1 MiB. Pages are allocated on demand under the existing vector budget. The first read also scores the original cursor. Warm reads reuse the groups, input order and norms. NumKong or the portable fallback computes each dot. Changing reduction order or shortlisting via vec0 would require separate parity evidence.

- The optional `memory.candidate_rerank` recipe `converged-columns-v1` keeps QKV responses as columns for an independent terminal Top-K. It reads zF0 and standardized topology TensorIDF to form the existing residual bound. The global minimum and Top-K witnesses demand individual rows. One scratch row serves all MLP calls. Date and number predicates and outgoing link reads are local. Their target index still spans every eligible candidate. Competition ranks of the first two lanes are reduced before adding the remaining eight, sharing two sorts without normalizing the partial sums in place. Population statistics, ranks and propagation never use the output mask. For fusion, budget selection, small pools and unsupported bounds, the scorer can materialize the full matrix. Roll back to `converged-bounded-v1` for dense inputs or `converged-retrieval-v1` for full scoring.

- The QKV address type preserves candidate length and can carry sorted, contiguous turn runs. Converged shares the runs between Offset and both literal channels. Gaps and duplicate ordinals break runs. Unaddressed rows keep their own literal response. Graph filters expand neighborhoods only when needed. Gaussian and exponential normalization overwrite private accumulators before publication.

### Opt-in evidence feedback

With the default deferred exhaustive hybrid search, `feedback_direction` takes the full Converged order and unit primary vectors from the same snapshot. It uses the mean of the first three as a second query and optionally subtracts the population mean. All rows contribute to response standardization. `feedback_readout` adds the standardized dot product clipped to ±3 times 0.5 (`evidence-feedback-v1`, or `evidence-raw-v1` without centering) or 0.25 (centered `evidence-light-v1`). Ties retain the input order. The dependency on the full ranking prevents terminal pruning. Missing, inconsistent, zero or nonfinite vectors or fewer than eight candidates leave the ranking unchanged. SQLite can copy primary rows during scoring. Chunks still affect the original ranking only. No embedding call, durable index or cross-request cache is added.

Allow the recipe ID in `allowedAlgorithmicVariants` and set `bindings["memory.candidate_rerank"].recipeId` to the same ID. Remove the override to restore `converged-retrieval-v1`. The [paired study](../../experiments/retrieval/converged-retrieval-integration-2026-12-09.md#evidence-feedback) found mixed transfer and higher latency, so the default remains unchanged.

### Explicit evidence admission

[Issue 232](https://github.com/wefio/NodeMemoryGraph/issues/232) motivates moving clipped previews onto literal query matches across both explicit search and automatic recall. `MemoryContext` and `CompactSearchContext` carry `query` directly into the Surface renderer (replacing the intermediate offset-map side channel), and both `flat` search and `context` automatic-recall material sections emit a single-line `query=...` chrome header (up to 120 code points) when a query is present. `sliceFocusedPreview` selects the densest multi-term match cluster within the active window, aligns ASCII word boundaries, and marks clipped edges with `…` while keeping an already visible term in place, preserving the prefix UTF-16 cost bound, and redacting `[forget]` records before disclosure.

Layout admission defaults to body-only character budgeting (`searchBodyOnly`) across explicit search, automatic recall, shared host context framing (`prepareContextSurface`), and HTTP `/search` (counting displayed candidate bodies in UTF-16 units while excluding IDs, labels, `query=...`, chrome lines, envelopes, and `omitted=N`; HTTP `"rendered"` restores a hard total-text ceiling). Automatic recall economy mode governs admission by item count (`3 | 5 | 10`) with 160-code-point focused previews rather than total-wrapper character caps, and density ranking operates on pure body lengths (`bodyLength`). See [HTTP configuration](../../../onlion/README.md#focused-explicit-search). The multi-clause HTTP projection has descriptive names. The package root keeps its previous AML export aliases and persisted identities remain unchanged.

### Two-pass feedback readout

The optional `evidence-bounded-v1` recipe keeps Converged's match, address and response operators. It computes a centered feedback response over all eligible primary vectors in candidate order. The earlier `evidence-feedback-v1` reduces in score order, so the two recipes can differ in floating-point rounding. Exact parity is defined against the same candidate-order graph with full demand.

For a terminal prefix with unique IDs, the existing bounded scorer finds the exact initial top three and global minimum. It caches each local MLP evaluation for this request. With anchor A, residual radius R, positive shift S and known feedback correction B, the final endpoints are `((A ± R) + S) + B` in that rounded order. Evaluated rows use their exact scores instead. Drop only upper bounds strictly below the Kth largest lower bound. Resolve ties by shifted base score and then input index. No row leaves the statistical domain. Missing or malformed vectors turn off feedback. Full demand, dependent selectors, small pools and unsupported bounds keep complete evaluation. See the [paired measurements](../../experiments/retrieval/converged-retrieval-integration-2026-12-09.md#second-evidence-and-two-pass-readout).

For `unified-cached-exact-v1`, SQL applies explicit event-time bounds before loading vector BLOBs. On a pinned read, only unseen IDs fetch primary and chunk rows. One backend-local pool shares immutable vector pages across overlapping filters on the same connection, data version, memory revision, model and dimension. Each query scores its own IDs and receives owned primary copies when required. A stamp change or failed fill discards reuse. Writer reads bypass it. The 256 MiB limit covers vector and norm payload, excluding object overhead.

### Joint matching on query-local hyperedges

The optional `joint` argument of `createConvergedRerankGraph` selects a relation and a response. The QKV evaluation kernel records sparse term indices during the existing literal match pass. It uses only eligible rows, before MLP scoring or Top-K. Distinct query terms are lexical proxies for needs. Pair and triple modes add a binary axis for vector z-score at least one. Bridge mode reserves that signal for a separate witness. No new index, writes or encoder calls.

Hyperedges are nonempty session keys, valid UTC event days, or windows of three consecutive turns within one session (also pairs for length-two runs). Mixed takes the maximum over turn, day, common primary evidence ID and explicit reference stars. Unknown endpoints, duplicate links and self references cannot create extra roles. Missing keys do not group. A session or day is a soft semantic hypothesis. Membership and role distinctness are hard conditions only for that contribution. Control markers and node identity do not certify shared meaning. No typed entity or requires relation is assumed.

Let row i support set A. Within an edge of size d, let M be all incidences (j,b) with b outside A. Write m for their count, f for counts by axis and h for counts by donor. Pair mode uses m. Triple mode counts ordered pairs of incidences with distinct donors and axes as `m² − Σ f² − Σ h² + m`. Bridge mode counts each incidence once per strong vector witness other than i and j. Multiply by |A| and divide by d−1 for pairs or (d−1)(d−2) for three roles. Map this nonnegative mass x to x/(1+x), maximize across incident edges and add to the standardized base channel before computing margins and scoring. This is a scoring change. The resulting anchor is known before bounded readout. All eligible rows remain in global statistics. The bound on the additional channel alone does not bound changes to the MLP.

For triples, skip edges with fewer than three active rows or axes. Otherwise eliminate donors using axis co-occurrences, or count the missing degrees directly when active width exceeds edge size or 128. The latter caps per-edge co-occurrence storage. Both compute the same integer counts within safe numeric range. See the [HTTP study](../../experiments/retrieval/converged-retrieval-integration-2026-12-09.md#joint-evidence-study).

Use `joint-anchor-v1` for the session triple response with no learned residual, or `converged-anchor-v1` for the same readout without joint matching. Allow the ID in `allowedAlgorithmicVariants` and bind it to `memory.candidate_rerank`. Remove the override to return to `converged-retrieval-v1`. Both anchor recipes preserve the existing fallback below five rows. On larger pools they skip the MLP and its feature matrix. The anchor-only control matches the original graph at residual scale zero.

When `placement: "readout"` is set on `joint` (with optional `weight` clamped to `[0, 2]`, defaulting to `1`), the scaled joint response is held out of `zF0` and added directly to the readout anchor after feature extraction (`prefixAnchor` and `scoreConvergedCandidates`, and in the tiny-pool fallback). All 32 MLP features remain identical to the no-joint baseline so the learned residual distribution is unchanged and bounded Top-K pruning stays exact with the existing `±0.85` MLP radius. The optional `joint-readout-v1` recipe binds session triple readout with `weight: 0.35` and `execution: "bounded"`.

Experimental `smoothHypergraph` (`"sparse"`, `"semantic"`, `"semantic_entity"`) and `setHypergraph` options on `createConvergedRerankGraph` (implemented in `src/engine/operators/hypergraph-joint.ts` and `scoreSmoothHypergraphPrefix` in `src/engine/operators/converged-scorer.ts`) also leave all 32 MLP features untouched. `smoothHypergraph` derives a full-corpus collaborative bridge or Gram-Schmidt orthogonal residual semantic hyperedge signal (`h2`) over eligible candidates and applies a monotonic smooth slot curve `lambda * sigmoid((slot - onsetK) / tau)` with exact bounded Top-K pruning (`baseAnchor + maxW * h2 + R >= cutoff`). `converged-retrieval-v1` remains the default production recipe.
