# Associative activation and experimental graph propagation

[中文](associative-activation.zh-CN.md) · [Terms used](associative-activation.terms.yaml)

**Status:** current
**Authority:** [System model](design.md) · [Unified Memory Compute Engine](unified-architecture/compute-engine.md)

## Execution pipeline and contract ownership

Associative recall extends the standard `ComputeGraphSpec` search DAG (`src/core/memory/associative-activation.ts`) behind the `memory.associative_activation` contract without changing `DEFAULT_ENGINE_SEARCH_GRAPH`:

```text
analyze_search_query -> recall_primary_candidates -> recall_temporal_window
  -> extract_associative_subgraph (SQLite topology pushdown or portable scan)
  -> propagate_* (world_info_recursive | weighted_spreading | stateful_cmr | associative_model)
  -> pack_associative_disclosure (threshold, inclusionGroup mutex, ActiveGraphBudget)
  -> assemble_search_context
```

- **Backend lowering parity:** `extract_associative_subgraph` declares `relational_query` (`project_memories_with_topology`) so `SQLITE_BACKEND_ADAPTER` lowers extraction to a single snapshot SQL read while `PORTABLE_BACKEND_ADAPTER` scans identically filtered records.
- **Unified informational node classes:** Memories carry ordinary facts (`knowledge`), `experience`, `procedure`, `skill`, `tool`, and `constraint` classes via `MemoryType`, `MemoryNodeKind`, `recall_trigger` markers, and optional `associative_meta` marker attributes (`inclusionGroup`, `stickyTurns`, `cooldownTurns`, `delayTurns`, `requireAllTriggers`, `excludeTriggers`, `preventRecursion`, `toolRef`).
- **Inductive neural scoring boundary:** `src/core/memory/associative-activation.ts` defines the structural `AssociativeScorerLike` interface (`id`, `scoreSubgraph`), allowing `AssociativeGraphNetwork` in `src/lab/associative-gnn.ts` to run differentiable message passing over core `autodiff` primitives without introducing core-to-lab dependencies.

## Four-way state separation

| State category | Owner and lifecycle | Mutation and isolation invariant |
| --- | --- | --- |
| Persistent memory content | `MemoryRecord` and `HistoryRecord` in STG/LTG | Read-only during retrieval and propagation |
| Authoritative semantic edges | `NodeRelation` and `MemoryRelationRecord` (`explicit`) | Propagation never creates or strengthens causal or factual edges |
| Learnable weights and plasticity | Shared `AssociativeGnnState` weights and `AssociativePlasticityOverlay` (`epistemicKind: "associative_prior"`) | Plasticity entries remain separate from truth relations and respond only to outcome-verified prediction error or explicit training steps |
| Ephemeral session activation state | `AssociativeSessionState` (bounded unit-norm CMR context vector, decaying node traces, `sticky`/`cooldown`/`delay` turns) | Memory-resident, caller/session scoped, evicted by trace cap |

## Propagation operators and competition

- **Deterministic recursive rules (`propagate_world_info_recursive`):** Keyword/cue triggers cascade recursively across statements and explicit conductive edges with cycle guards, `AND`/`NOT` trigger gates, `sticky`/`cooldown`/`delay` schedules, and `preventRecursion` stops.
- **Conjunctive weighted spreading (`propagate_weighted_spreading`):** Damped multi-round propagation over `conductive` edges attenuated by outgoing `fanDilution` (`1 + log(outDegree)`), saturating sum `1 - exp(-kappa * condSum)` to surface multi-clue intersections, and `regulatory` inhibition along `supersedes`, `contradicts`, and `exception_to` edges.
- **Stateful CMR drift (`propagate_stateful_cmr`):** Combines query signals with unit-normalized leaky context integration and decayed node traces before spreading.
- **Budgeted competition (`pack_associative_disclosure`):** Enforces `inclusionGroup` mutual exclusion (retaining only the top-ranked member per group) and `ActiveGraphBudget` token/node ceilings, recording provenance `EdgePathStep[]` chains on disclosed entries.

## Epistemic and security invariants

- Activating a `skill`, `procedure`, or `tool` entry only exposes text in `MemoryContext`; associative retrieval never invokes external tools or binaries.
- Activation never raises `truthStatus`, `confidence`, `residence`, or relation stability and never leaks records hidden by `searchableMemory` (`scope`, `sessionId`, retention, or time windows).
- All associative search recipes remain opt-in variants registered in `NMG_NAMED_RECIPES` (`src/integration/runtime-config.ts`).
