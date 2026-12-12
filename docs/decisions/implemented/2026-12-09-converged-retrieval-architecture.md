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
