# Keep associative activation and memory GAT as opt-in compute operators

[中文](2026-11-27-associative-memory-gnn-experimental-operators.zh-CN.md) · [Terms used](2026-11-27-associative-memory-gnn-experimental-operators.terms.yaml)

**Status:** implemented
**Approved:** explicit

## Problem

NodeMemoryGraph retrieves direct semantic, lexical, and single-hop relational candidates efficiently in `DEFAULT_ENGINE_SEARCH_GRAPH`, yet agent tasks frequently fail when:

1. Root causes, past incidents, skills, tools, or operational constraints share zero lexical overlap with symptom queries.
2. Correct activation depends on conjunctive multi-parent cues, regulatory suppression of stale bypasses, or slot exclusion (`inclusionGroup`) rather than raw cosine proximity.
3. Without native dense embeddings or multi-distribution training, uncalibrated multi-hop message passing degrades out-of-distribution on noisy conversational co-token graphs (`LongMemEval`), while naive click-through attribution punishes concise short answers that agents read directly from previews ("Good Abandonment").

Introducing a parallel graph store, binding GAT weights to one fixed embedding dimension, or replacing `L0` production defaults prematurely would fragment ownership and hurt conversational latency.

## Decision

1. **Compose within the unified compute engine:** Express local subgraph extraction, native dense vector geometry (`MemorySnapshotPort.vectorEmbeddings` + `semantic_knn`), deterministic World-Info gating, weighted spreading, stateful CMR drift, structural model scoring, and `ActiveGraphBudget` packing under `MEMORY_COMPUTE_CONTRACTS["memory.associative_activation"]` and `NMG_NAMED_RECIPES`. Encode subgraph vectors into dimension-invariant `14d` node and `12d` edge geometry features so weights generalize across embedder dimensions.
2. **Isolate trainable neural weights in `src/lab/`:** Keep `AssociativeGraphNetwork` (multi-layer query-conditioned edge-aware GAT over `src/core/autodiff.ts`) inside `src/lab/associative-gnn.ts` behind `AssociativeScorerLike`, preserving `tests/core/compute-architecture-guardrails.test.ts` zero-coupling rules.
3. **Enforce four-way state separation with priority-protected cue outlets and truncation-aware attribution:** Strictly separate persistent truth, semantic edges, `associative_prior` plasticity overlays (`updateOutcomeVerifiedPlasticity`, `updateClickAttributionPlasticity`), and ephemeral `AssociativeSessionState`. Decouple internal graph computation, activation gates, and ultra-short cue disclosure (`associative-tavern-residual-v1` priority-protected residual budget and `associative-outlet-slotted-v1` context/action-slotted `[assoc:<class>]` outlet) so primary hits are never evicted while agents expand truncated cues on demand via `nmg get`. Protect `previewComplete` short previews from Good-Abandonment penalties.
4. **Keep `DEFAULT_ENGINE_SEARCH_GRAPH` as L0 default:** Joint dense training (`M4f`) heals conversational OOD drops (`0.6986` coverage) and slotted cue outlets (`C1-160c`, `C2-320c`) raise `LongMemEval` coverage above baseline (`0.7267 -> 0.7771`) with zero primary eviction, at `160c–320c` cue cost and follow-up `get` expansion trade-offs (`668`–`889` tokens vs `527` baseline tokens); retain associative graphs and slotted outlets as opt-in named recipes.

## Alternatives considered

1. **Promote `associative-gnn-gat-v1` to `DEFAULT_ENGINE_SEARCH_GRAPH`:** Rejected because even after joint dense training eliminates accuracy regression, sub-10 ms fast hybrid defaults still win latency on ordinary conversational recall.
2. **Project raw `384d`/`1536d` embedding vectors directly inside GAT input weights:** Rejected because every embedding provider switch or upgrade would invalidate persisted `AssociativeGnnState` checkpoints; dimension-invariant native-cosine geometry features keep weights portable.
3. **Allow ungated Hebbian co-activation or naive CTR attribution:** Rejected because ungated Hebbian amplifies distracting hubs and naive CTR falsely penalizes `100%` of short Good-Abandonment bridge previews (`0.0000` retention vs `1.0000` under truncation-cascade protection).

## Consequences

- The bounded evidence expansion experiment freezes the complete default page and compares ordinary one-hop discovery, fixed-subgraph propagation, and expansion after reading exact evidence under the same caps.
- The [adaptive policy experiment](../../experiments/retrieval/adaptive-associative-policy-2026-11-27.md) trains action selection in the evaluation harness. The action policy shares a frozen, applicability-filtered page with fixed baselines and uses the deterministic propagation operator.
- The [delayed read-value experiment](../../experiments/retrieval/associative-propagation-credit-2026-11-27.md) trains the lab GAT on graded candidate targets. The scorer can also traverse supplied query-local lookup links in the active subgraph.
- The [LoCoMo adjacency experiment](../../experiments/retrieval/learned-adjacency-locomo-2026-11-27.md) evaluates recovery of known rule links and discovery of rule-missed evidence on separate held-out measures.
- The [PersonaMem v2 adjacency experiment](../../experiments/retrieval/learned-adjacency-personamem-2026-11-27.md) applies the same comparison to aligned preference episodes, including cases with no evidence in the frozen primary.
- The [active-state selection experiment](../../experiments/retrieval/task-state-selection-2026-11-27.md) compares static rule mixtures with matched query, anchor, frozen-state, and read-updated scoring in the offline harness.
- The five-benchmark experiment can widen the ranking window through its own registry. It scores ranks before explicit page fitting, which keeps the display budget from capping @50 and @100.

- Seed-first admission keeps an older direct hit available for propagation when the recent window is full. Fitting cues after primary results and bookmarks extends the protected-outlet guarantee to the explicit search page. Matching the requested node at cue admission applies the same output filter as primary search.

- Callers opt into deterministic recursive gating, stateful CMR, or zero-shot inductive GAT scoring via `NMG_NAMED_RECIPES` and any dense embedding index without changing storage schemas or L0 production defaults.
- Downstream `[assoc]` previews surface associative provenance without inducing sycophancy or requiring a separate feedback tool round.

## Deferred

- **Live multi-step agent credit assignment:** Combining truncation-aware `get` click signals with objective downstream outcomes so concise Good-Abandonment facts are not out-competed by frequently clicked procedural cards.
- **Dense vs hybrid joint calibration at scale:** Evaluating larger multi-hop conversational benchmarks once dense indexing spans `10k+` heterogeneous memories per workspace.
- **Ultra-dense hub sampling:** Adaptive degree-stratified neighbor sampling inside SQLite pushdown when personal stores exceed tens of thousands of co-occurring edges per node.
- **Governed overlay promotion:** Defining explicit contradiction/validation thresholds for promoting long-lived `associative_prior` weights into reviewed `NodeRelation` proposals.
