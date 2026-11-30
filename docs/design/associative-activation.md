# Associative activation and experimental graph propagation

[中文](associative-activation.zh-CN.md) · [Terms used](associative-activation.terms.yaml)

**Status:** current
**Authority:** [System model](design.md) · [Unified Memory Compute Engine](unified-architecture/compute-engine.md)

## Execution pipeline and contract ownership

Associative recall extends the standard `ComputeGraphSpec` search DAG (`src/core/memory/associative-activation.ts`) behind the `memory.associative_activation` contract without changing `DEFAULT_ENGINE_SEARCH_GRAPH`:

```text
analyze_search_query -> recall_primary_candidates -> recall_temporal_window
  -> extract_associative_subgraph (SQLite topology pushdown or portable scan + dense vectorsForIds)
  -> propagate_* (world_info_recursive | weighted_spreading | stateful_cmr | associative_model)
  -> pack_associative_disclosure (threshold, inclusionGroup mutex, ActiveGraphBudget)
  -> assemble_search_context -> compactSearchContext ([assoc] + previewComplete)
```

- **Backend lowering parity:** `extract_associative_subgraph` declares `relational_query` (`project_memories_with_topology`) so `SQLITE_BACKEND_ADAPTER` lowers extraction to a single snapshot SQL read, batches stored embeddings through `MemorySnapshotPort.vectorEmbeddings` (`SqliteMemoryVectors.vectorsForIds`), and falls back identically to `PORTABLE_BACKEND_ADAPTER`.
- **Dimension-invariant dense geometry:** When semantic query and document embeddings are present, `buildAssociativeSubgraph` computes high-dimensional cosines and subgraph z-margins on the raw embedding dimensions, adds sparse inferred `semantic_knn` edges (`cosine >= 0.68`, top-2), and encodes dimension-invariant 14-d node / 12-d edge geometry features so learned GAT weights transfer across embedding sizes (`384d`/`768d`/`1536d`).
- **Unified informational node classes:** Memories unify `knowledge`, `experience`, `procedure`, `skill`, `tool`, and `constraint` classes via `MemoryType`, `MemoryNodeKind`, `recall_trigger` markers, and `associative_meta` (`inclusionGroup`, `stickyTurns`, `cooldownTurns`, `delayTurns`, `requireAllTriggers`, `excludeTriggers`, `preventRecursion`, `toolRef`).
- **Inductive neural scoring boundary:** `src/core/memory/associative-activation.ts` defines the structural `AssociativeScorerLike` interface (`id`, `scoreSubgraph`), allowing `AssociativeGraphNetwork` in `src/lab/associative-gnn.ts` to run differentiable message passing over core `autodiff` primitives without core-to-lab dependencies.

## Four-way state separation

| State category | Owner and lifecycle | Mutation and isolation invariant |
| --- | --- | --- |
| Persistent memory content | `MemoryRecord` and `HistoryRecord` in STG/LTG | Read-only during retrieval and propagation |
| Authoritative semantic edges | `NodeRelation` and `MemoryRelationRecord` (`explicit`) | Propagation never creates or strengthens causal or factual edges |
| Learnable weights and plasticity | Shared `AssociativeGnnState` weights and `AssociativePlasticityOverlay` (`epistemicKind: "associative_prior"`) | Separate from truth relations; updated only by counterfactual outcomes or truncation-aware `get` click attribution (`updateClickAttributionPlasticity`) |
| Ephemeral session activation state | `AssociativeSessionState` (bounded unit-norm hash + native dense CMR context vectors, decaying traces, `sticky`/`cooldown`/`delay` turns) | Memory-resident, caller/session scoped, evicted by trace cap |

## Propagation operators and competition

- **Deterministic recursive rules (`propagate_world_info_recursive`):** Keyword/cue triggers cascade across statements and explicit conductive edges with cycle guards, `AND`/`NOT` trigger gates, `sticky`/`cooldown`/`delay` schedules, and `preventRecursion` stops.
- **Conjunctive weighted spreading (`propagate_weighted_spreading`):** Damped multi-round propagation over `conductive` edges attenuated by outgoing `fanDilution` (`1 + log(outDegree)`), saturating sum `1 - exp(-kappa * condSum)` to surface multi-clue intersections, and `regulatory` inhibition along `supersedes`, `contradicts`, and `exception_to` edges.
- **Stateful CMR drift (`propagate_stateful_cmr`):** Mixes query cues with unit-normalized leaky context integration (preferring native dense embeddings when aligned) and decayed traces before spreading.
- **Budgeted disclosure and click attribution (`pack_associative_disclosure`, `updateClickAttributionPlasticity`):** Enforces `inclusionGroup` mutual exclusion and supports three disclosure modes: (1) `rerank` under `ActiveGraphBudget`, (2) SillyTavern-style `residual_budget` (`associative-tavern-residual-v1`) keeping direct hits intact and admitting hop-prioritized short cues in remaining chars until first overflow, and (3) `dedicated_outlet` (`associative-outlet-slotted-v1`) exposing ultra-short interleaved `[assoc:<class>]` cues (`MemoryContext.associativeCues`) split across context (`knowledge`/`experience`) and action (`skill`/`procedure`/`tool`/`constraint`) slots for on-demand `nmg get`. `updateClickAttributionPlasticity` protects concise `previewComplete` hits from false Good-Abandonment LTD while applying skip-above terminal-edge decay only to unclicked truncated previews.

## Epistemic and security invariants

- Subgraph extraction reserves capacity for direct recall seeds before filling the remaining slots from the recent-memory window.
- The cue outlet respects the search's exact `nodeName` filter. Explicit search pages fit primary results and bookmarks before cues, then admit the cue prefix that fits the remaining page budget. A page with only cues still renders the outlet.
- Activating a `skill`, `procedure`, or `tool` entry only exposes text in `MemoryContext`; associative retrieval never invokes external tools or binaries.
- Activation never raises `truthStatus`, `confidence`, `residence`, or relation stability and never leaks records hidden by `searchableMemory` (`scope`, `sessionId`, retention, or time windows).
- All associative search recipes remain opt-in variants registered in `NMG_NAMED_RECIPES` (`src/integration/runtime-config.ts`).
