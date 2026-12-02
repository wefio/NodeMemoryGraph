# Put the shared autodiff module in Core

[简体中文](2026-11-18-autodiff-in-core.zh-CN.md) · [Terms](2026-11-18-autodiff-in-core.terms.yaml)

**Status:** implemented
**Approved:** explicit

## Problem

Hierarchical activation in Core imported the shared numerical module from Lab.
That path made a reusable dependency look like an experiment.

## Decision

Put the implementation in [Core](../../../src/compute/autodiff.ts), where both
hierarchical activation and Lab features can import it.

## Alternatives considered

Keeping autodiff in Lab would preserve a Core-to-Lab dependency. A separate
package would add a release boundary for the same callers.

## Consequences

The Core source inclusion rule packages autodiff. Feature admission belongs to
each consumer under the [Lite and Lab design](../../design/design.md).

Core owns the matrix-vector kernels. Grouping four JavaScript accumulators by
row reuses each query element with a single output store per row. This layout
reads the current weights directly, including weights updated in place during
training, and preserves the scalar accumulation order and rounding.
The [operator catalogue](../../design/design/learnable-routing-and-differentiable-query-graphs/uop-catalogue.md)
owns dispatch conditions and the Wasm workspace limit.
