# Separate retrieval evaluation from physical candidate extent

[简体中文](2026-12-08-unified-retrieval-execution.zh-CN.md)

**Status:** implemented
**Approved:** explicit

## Problem

Hybrid evaluation used to receive a fixed per-channel shortlist from SQLite. Other registered evaluators had no way to score memory outside that handoff.

## Decision

Bind hybrid search to a registered response reader and a shared evaluation node.
The reader has two physical extents. `shortlist` preserves the indexed hybrid
read. `snapshot` reads every indexable memory that satisfies the query within
the authorized SQLite snapshot and computes both responses before ranking. Both
use the production evaluator, temporal and graph assembly, and the same result
limit. The registered graph requires the eligible snapshot capability for full
evaluation and uses existing recall for unsupported backends or explicit
evidence shortlists. Final results remain limited by the request. When no hybrid
response page is available, candidate recall uses the same configured
character-budget selector on fallback results, including lexical-only searches
without an embedding.

Use `unified-search-snapshot-v1` as the production binding so every eligible
SQLite memory can participate in hybrid evaluation. The explicit shortlist
matched legacy ordered memory IDs on 2,639 English and 628 Chinese queries.
The full snapshot with position-sensitive ranking gained 0.12 percentage points
in English micro R@20 and added 33.50 ms P95. Chinese micro R@20 fell by
0.51 percentage points and P95 increased by 502.31 ms.
The shortlist and legacy execution remain explicit rollback recipes.

Bind `memory.search` to the desired recipe in `nmg.config.json`, and allow that
recipe through `allowedAlgorithmicVariants` when required by the runtime policy.
`smooth-static-mean-curve-v1` is an independent `memory.candidate_rerank` recipe. Its fixed
projection uses the mean position curve prior to selection, so its ordering is
an experimental alternative to position-sensitive greedy selection.

To bind the rollback graph, use this configuration.

```json
{
  "allowedAlgorithmicVariants": ["legacy-engine-search-v1"],
  "bindings": {
    "memory.search": { "recipeId": "legacy-engine-search-v1" }
  }
}
```

## Ownership and boundaries

- `ENGINE_SEARCH_REGISTRY` owns the retrieval graph. The snapshot port carries
  eligibility and channel responses. SQLite owns the exact vector and lexical
  reads. The reranker owns evaluation and position-dependent selection.
- This migration adds no schema, index, write, wire, or authorization changes.
  The engine tests exercise both physical extents under the same query. Existing
  deep-tail supplementation protects ranks 1–80 when the limit exceeds 80.
- The complete catalogue and measured frontier are recorded in the
  [production evaluation](../../experiments/retrieval/unified-retrieval-frontier-2026-12-08.md).

## Alternatives considered

Keep the legacy handoff or promote the dense snapshot immediately. The former leaves the architecture tied to indexed selection. The latter increases measured tail latency. A shared evaluator with two physical reads preserves both operating points.

## Consequences

SQLite can execute all eligible candidates through the registered graph. Production compatibility follows from the shortlist read and evaluator parity.
