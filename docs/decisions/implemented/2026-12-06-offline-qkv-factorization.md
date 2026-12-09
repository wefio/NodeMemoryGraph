# Keep generated QKV operators in offline retrieval replay

[简体中文](2026-12-06-offline-qkv-factorization.zh-CN.md)

**Status:** implemented
**Approved:** explicit

## Problem

A larger response space can change both reachable evidence and the cost
of finding useful weights. The production reranker cannot isolate those
effects while also changing retrieval or rendering.

## Decision

Keep independent QKV combination and ablation in the existing scorecard
study. The typed DAG consumes frozen candidate-aligned responses and
component-local addresses. It can therefore compare query-time operators
without changing production ranking, eligibility or evidence rendering.
Capture only statement lengths to support the additional budget metric.

Keep symbolic equivalences and corpus-specific ray aliases separate.
The latter can remove duplicated coordinates from this replay but
do not authorize eliminating a product operator. A runtime fusion
requires fixed weights or measured compilation amortization and
compatibility with each kernel's normalization.

Evaluate the unnormalized signed unit-tap span separately from the
retrieval menu so that whole-window capacity and search cost keep
their own measures.

For retrieval comparisons, keep baseline generators shared by every
arm. Charge each arm's added response production and packing under
the same search rule and use separated ranking witnesses for MIP
lower bounds.

Treat candidate brightness as an intermediate response in offline
feedback. Share its address plan with the existing sparse QKV kernels
and measure the fixed-rank probability invariant before propagation.

Evaluate illumination as a direction search policy. Share the
responses, search budgets, and score readout across policies, and
measure fixed-support reweighting separately from center movement.

Use mapped observation directions to schedule operator roots in the
adaptive expansion study. Keep the 67-coordinate input and ranking rule
shared and distinguish emitted columns, measured rank and compute cost.

Use a single observation for local allocation experiments. Compare
fixed family probes with measured innovation feedback, and separate
recomputed weights from inherited scores and local corrections.

Evaluate query-derived targets on the same innovation basis and
inherited scores as the ranking-derived control. Track candidate
turnover separately from evidence gained and lost.

Compare signed source-mass redistribution, masked query-property
residuals and joint beam selection on the same single-observation
expansion. Keep [measured readouts](../../experiments/retrieval/qkv-local-readout-2026-12-07.md)
within the offline study.

Test [query-region backprojection](../../experiments/retrieval/qkv-query-region-2026-12-07.md)
after the same expansion. Use the retained basis to project centered, masked
targets and compare region coverage with linear and unprojected readouts.

Use the [support-region ablation](../../experiments/retrieval/qkv-query-support-2026-12-07.md)
to distinguish a captured scalar semantic lane from a query-addressed graph
region and from a joint embedding-space region.

## Alternatives considered

Running the generated bank in the product would mix experimental
operator changes with product search policy. Adding another capture
pipeline would repeat candidate matching and complicate parity.

## Consequences

The study reuses the existing candidates and evidence labels. Its
results govern the experiment. Adopting a kernel in the runtime requires
a separate integration and quality evaluation.

See the [experiment](../../experiments/retrieval/scorecard-qkv-factorization-2026-12-06.md)
for the generation grammar, verification, and reachability limits.
