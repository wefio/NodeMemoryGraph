# Keep associative activation and memory GAT as opt-in compute operators

[中文](2026-11-27-associative-memory-gnn-experimental-operators.zh-CN.md) · [Terms used](2026-11-27-associative-memory-gnn-experimental-operators.terms.yaml)

**Status:** implemented
**Approved:** explicit

## Problem

NodeMemoryGraph retrieves direct semantic, lexical, and single-hop relational candidates efficiently in `DEFAULT_ENGINE_SEARCH_GRAPH`, yet agent tasks frequently fail when:

1. Root causes, past incidents, skills, tools, or operational constraints share zero lexical overlap with symptom queries.
2. Correct activation depends on conjunctive multi-parent cues, regulatory suppression of stale bypasses, or slot exclusion (`inclusionGroup`) rather than raw cosine proximity.
3. Unvalidated multi-hop message passing can still over-activate hub neighbors or degrade out-of-distribution on loose conversational transcripts.

Introducing a parallel graph store, a custom neural runtime, or replacing the `L0` production search default before verifying topology sensitivity would fragment ownership and regress open-domain recall.

## Decision

1. **Compose within the unified compute engine:** Express local subgraph extraction, deterministic World-Info gating (`sticky`, `cooldown`, `delay`, `AND`/`NOT` triggers), weighted conductive/regulatory spreading activation, stateful CMR working-context drift, structural model scoring, and `ActiveGraphBudget` packing as public operators under `MEMORY_COMPUTE_CONTRACTS["memory.associative_activation"]` and `ENGINE_SEARCH_REGISTRY`, lowered via `project_memories_with_topology` and `NMG_NAMED_RECIPES` (`associative-world-info-v1`, `associative-spreading-v1`, `associative-cmr-stateful-v1`, `associative-gnn-gat-v1`).
2. **Isolate trainable neural weights in `src/lab/`:** Keep `AssociativeGraphNetwork` (multi-layer query-conditioned edge-aware GAT implemented with `COMPILED_OPS`-compatible `Tensor` incidence ops from `src/core/autodiff.ts`) inside `src/lab/associative-gnn.ts` behind structural typing (`AssociativeScorerLike`), preserving `tests/core/compute-architecture-guardrails.test.ts` zero-coupling rules.
3. **Enforce four-way epistemic state separation:** Strictly isolate durable memory records, semantic `NodeRelation` / `MemoryRelationRecord` edges, outcome-verified `associative_prior` plasticity overlays (`AssociativePlasticityOverlay`), and ephemeral session context (`AssociativeSessionState`). Activation adjusts search disclosure order only—never invoking tools, never raising `truthConfidence`, and never bypassing scope/session visibility.
4. **Keep `DEFAULT_ENGINE_SEARCH_GRAPH` as L0 default:** Structured domain worlds benefit strongly from associative GNN propagation, whereas noisy co-token conversational graphs (`LongMemEval`) favor lexical-hybrid defaults; retain associative graphs as opt-in named recipes.

## Alternatives considered

1. **Promote `associative-gnn-gat-v1` to `DEFAULT_ENGINE_SEARCH_GRAPH`:** Rejected after evaluating `LongMemEval` conversational slices where uncalibrated co-token edges lowered multi-evidence coverage and recall relative to hybrid defaults.
2. **Build a dedicated external PyTorch/Python sidecar or separate memory graph table:** Rejected to keep zero extra LLM/sidecar dependencies, sub-5 ms Windows/portable execution, and unified `PLAN_CACHE` / `ComputeMemoCache` prefix sharing.
3. **Allow ungated Hebbian co-activation learning:** Rejected in favor of external counterfactual Rescorla-Wagner supervision (`updateOutcomeVerifiedPlasticity`) because ungated co-activation reinforces misleading distractors.

## Consequences

- Callers opt into deterministic recursive gating, stateful CMR, or zero-shot inductive GAT scoring via `NMG_NAMED_RECIPES` without changing storage schemas or L0 production search.
- Existing `HA` and `MGR` prototypes remain experimental references while canonical associative operators absorb reusable stateful gating, regulatory inhibition, and bounded disclosure.

## Deferred

- **Live multi-step agent credit assignment:** Attributing terminal task outcomes to intermediate associative hops across real multi-turn tool executions without synthetic proxies.
- **Dense embedding feature alignment:** Tracking how inductive GAT node/edge projections generalize when callers switch between hashing embeddings and dense provider vectors across model upgrades.
- **Ultra-dense hub sampling:** Adaptive degree-stratified neighbor sampling inside SQLite pushdown when personal stores exceed tens of thousands of co-occurring edges per node.
- **Governed overlay promotion:** Defining explicit contradiction/validation thresholds for promoting long-lived `associative_prior` weights into reviewed `NodeRelation` proposals.
